// skills.continuous-learning.v1 — D4 injection-discipline runtime helpers.
//
// Two host-side seams that keep the right-time skill hints conservative WITHOUT changing the
// pure scorer in `skill-hints.ts`:
//
//   1. sessionSuppressedSkillSlugs — the read-side mirror of host-integration's
//      persistSkillHintOutcomes. Hook events stamp every OFFERED hint as `metadata.skillHints`
//      and every LOADED skill as `metadata.loadedSkillNames` (same session + actor + surface).
//      This helper folds the PRIOR same-session events into the set of slugs a later frame must
//      not re-offer (the session-adaptive throttle + already-loaded dedup). Bounded lookback,
//      deterministic. SessionStart (the first frame) has no prior events, so it is naturally
//      unaffected — callers additionally skip it there by design.
//
//   2. resolveSkillHintAnnCandidates — the LIVE wiring for D2's inert ANN seam. A caller holding
//      the store resolves the ANN top-K here and passes the result into the hint scorer. The
//      catalog's live embedding space is REMOTE (openai-compatible), so a query-time embedding is
//      an HTTP call on a hook / session-start hot path. This is handled deliberately:
//        - no remote call at all unless a remote provider is explicitly configured (env gate);
//        - a bounded timeout with a graceful skip — any failure/timeout degrades to today's
//          lexical + retrieval behavior, never blocking or throwing;
//        - per-session caching by normalized task text so repeated frames pay one embed.
//      With no remote provider the arm is fully dormant (zero cost, byte-stable behavior).
import { normalizeSkillHintTaskText } from "./skill-hints.js";
import { resolveSkillEmbeddingSearchLimit } from "../skill-forge/retrieval.js";
import {
  prepareSkillForgeEmbeddings,
  skillForgeRemoteEmbeddingsConfigured
} from "../skill-forge/prepare-embeddings.js";
import { slugifySkillName } from "../skills.js";
import { isoInstantToEpochNanos } from "../iso-instant.js";
import { knobNumber } from "../tuning/accessors.js";
import type { SearchSkillsByEmbeddingInput } from "../contracts/repositories.js";
import type { HookEventRecord, SkillCandidate, SkillEmbeddingMetadata, UUID } from "../types.js";
import type { HubTuning } from "../tuning/types.js";

// ---------------------------------------------------------------------------------------------
// 1. Session-adaptive throttle + already-loaded dedup (read side).
// ---------------------------------------------------------------------------------------------

export interface SessionHintScope {
  workspaceId: UUID;
  projectId?: UUID;
  sessionId?: UUID;
  actorId: UUID;
  surface: HookEventRecord["surface"];
}

export interface SessionSuppressedSkillSlugsOptions {
  /**
   * Max number of most-recent matching hook events to scan (deterministic bound so a long-lived
   * session never turns hint assembly into an unbounded history walk). Default 40.
   */
  lookback?: number;
  /**
   * Lens-scoped throttle (skills adoption run, 2026-07-11). When set, a prior OFFER suppresses
   * re-offering only if it was stamped under the SAME task-token lens (its event's
   * `metadata.skillHintTaskTokenHash`) — a material task pivot makes previously-offered skills
   * re-eligible instead of one mistimed offer silencing a skill for the whole session. Offers
   * on events WITHOUT a lens stamp (no-basis fallback prewarm) stay suppressed session-wide,
   * and LOADED skills always suppress (already-loaded dedup is lens-independent). Omit the
   * option to keep the legacy session-wide semantics (the PostCompact restore path does — a
   * compaction continues the same work, so re-nagging there is never right).
   */
  currentTaskTokenHash?: string;
}

const DEFAULT_SESSION_HINT_LOOKBACK = 40;

// Same session AND same actor + surface (mirrors host-integration.sameSessionActorSurface): a
// shared `sessionId: undefined` across sibling actors must not cross-attribute offers/loads.
function matchesSessionScope(event: Pick<HookEventRecord, "workspaceId" | "projectId" | "sessionId" | "actorId" | "surface">, scope: SessionHintScope): boolean {
  return event.workspaceId === scope.workspaceId &&
    (event.projectId ?? undefined) === (scope.projectId ?? undefined) &&
    (event.sessionId ?? undefined) === (scope.sessionId ?? undefined) &&
    event.actorId === scope.actorId &&
    event.surface === scope.surface;
}

function addOfferedSlugs(metadata: Record<string, unknown> | undefined, out: Set<string>): void {
  const offered = metadata?.skillHints;
  if (!Array.isArray(offered)) return;
  for (const item of offered) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const record = item as Record<string, unknown>;
    if (typeof record.slug === "string" && record.slug.trim()) out.add(slugifySkillName(record.slug));
    else if (typeof record.name === "string" && record.name.trim()) out.add(slugifySkillName(record.name));
  }
}

function addLoadedSlugs(metadata: Record<string, unknown> | undefined, out: Set<string>): void {
  const loadedSources = metadata?.loadedSkillSources;
  if (Array.isArray(loadedSources)) {
    for (const item of loadedSources) {
      if (!item || typeof item !== "object" || Array.isArray(item)) continue;
      const record = item as Record<string, unknown>;
      const source = typeof record.slug === "string" && record.slug.trim()
        ? record.slug
        : typeof record.name === "string" && record.name.trim() ? record.name : undefined;
      if (source) out.add(slugifySkillName(source));
    }
  }
  const loaded = metadata?.loadedSkillNames;
  if (!Array.isArray(loaded)) return;
  for (const name of loaded) {
    if (typeof name === "string" && name.trim()) out.add(slugifySkillName(name));
  }
}

/**
 * The set of skill slugs a LATER same-session frame must not re-offer: every skill OFFERED in a
 * prior same-session hook event under the current task lens (the throttle — offered for this
 * task, so don't nag again; see `currentTaskTokenHash` for the lens-scoped semantics) unioned
 * with every skill LOADED this session (already-loaded dedup). Deterministic and bounded by
 * `lookback`.
 *
 * The first frame of a session (SessionStart) has no prior events → an empty set → unaffected.
 */
export function sessionSuppressedSkillSlugs(
  events: readonly HookEventRecord[],
  scope: SessionHintScope,
  options: SessionSuppressedSkillSlugsOptions = {}
): Set<string> {
  const suppressed = new Set<string>();
  const lookback = typeof options.lookback === "number" && Number.isFinite(options.lookback)
    ? Math.max(0, Math.floor(options.lookback))
    : DEFAULT_SESSION_HINT_LOOKBACK;
  if (lookback === 0) return suppressed;
  const matching = events
    .filter((event) => matchesSessionScope(event, scope))
    .map((event) => ({ event, instant: isoInstantToEpochNanos(event.createdAt) }))
    // Actual instants sort newest first; unavailable timestamps do not displace dated evidence.
    // Equal instants use binary IDs, independent of offset spelling and host locale.
    .sort((left, right) => {
      if (left.instant !== right.instant) {
        if (left.instant === null) return 1;
        if (right.instant === null) return -1;
        return left.instant > right.instant ? -1 : 1;
      }
      const leftId = left.event.id ?? "";
      const rightId = right.event.id ?? "";
      return leftId > rightId ? -1 : leftId < rightId ? 1 : 0;
    })
    .slice(0, lookback)
    .map(({ event }) => event);
  for (const event of matching) {
    const offerLens = typeof event.metadata?.skillHintTaskTokenHash === "string"
      ? event.metadata.skillHintTaskTokenHash
      : undefined;
    const offerSuppresses =
      options.currentTaskTokenHash === undefined || // legacy caller: session-wide throttle
      offerLens === undefined ||                    // lens-less offer (fallback prewarm): session-wide
      offerLens === options.currentTaskTokenHash;   // same lens: already offered for this task
    if (offerSuppresses) addOfferedSlugs(event.metadata, suppressed);
    addLoadedSlugs(event.metadata, suppressed);
  }
  return suppressed;
}

// ---------------------------------------------------------------------------------------------
// 2. Live ANN arm (query-time embedding + store ANN top-K), latency-safe.
// ---------------------------------------------------------------------------------------------

export interface SkillHintAnnCacheEntry {
  queryEmbedding: number[];
  queryEmbeddingMetadata: SkillEmbeddingMetadata;
}

/** Per-session cache of query embeddings, keyed by normalized task text. Caller owns its lifetime. */
export type SkillHintAnnCache = Map<string, SkillHintAnnCacheEntry>;

export type SkillHintAnnStatus =
  | "skipped-budget"
  | "skipped-no-task"
  | "skipped-no-provider"
  // W0.7/W0.3 fix 4: the audience filter is the arm's only actor scoping, and it used to fail
  // OPEN when the caller supplied no actor. An arm with no actor identity is now not run at all.
  | "skipped-no-actor"
  // W0.3 fix 2: the caller DECLARED this event lexical-only (claude-code's SessionStart payload
  // carries no task, so there is no query text to embed). Distinct from `skipped-no-task` so the
  // paired capture stops reading 288/288 boots as a failing semantic arm.
  | "skipped-lexical-only"
  // W0.3 G0 off-switch: `skillForge.annHintArmEnabled` is 0 for this workspace, so the hook path
  // must not spend a budget or send prompt text anywhere. Distinct from `skipped-no-provider` so
  // "the operator has not enabled the arm yet" never reads as "this deploy has no provider".
  | "skipped-disabled"
  // W0.3 F10: arm-eligible by event NAME, but this boot's evaluation branch discards the shortlist
  // (a compact-restore SessionStart, or an event with no harness profile). Counted, never paid for.
  | "skipped-unused-boot"
  | "ok"
  | "empty"
  | "timeout"
  | "error";

export type SkillHintAnnStage = "preflight" | "embedding" | "search" | "complete";

export type SkillHintAnnCacheStatus = "not-checked" | "disabled" | "hit" | "miss";

/** True when the arm was never attempted (a preflight skip), so no budget was spent. */
export function skillHintAnnSkipped(status: SkillHintAnnStatus): boolean {
  return status === "skipped-budget" ||
    status === "skipped-no-task" ||
    status === "skipped-no-provider" ||
    status === "skipped-no-actor" ||
    status === "skipped-lexical-only" ||
    status === "skipped-disabled" ||
    status === "skipped-unused-boot";
}

/** Additive, secret-free execution evidence for the latency-sensitive ANN arm. */
export interface SkillHintAnnExecution {
  status: SkillHintAnnStatus;
  /** Terminal stage, or the stage active when an error/timeout won the race. */
  stage: SkillHintAnnStage;
  elapsedMs: number;
  /**
   * Whole-arm wall-clock bound: an explicit caller override, else `embedTimeoutMs +
   * searchTimeoutMs`. Zero means the guard is disabled.
   */
  timeoutMs: number;
  /** Per-stage budget for the query embedding (W0.3 split). Zero disables the stage guard. */
  embedTimeoutMs: number;
  /** Per-stage budget for the ANN search (W0.3 split). Zero disables the stage guard. */
  searchTimeoutMs: number;
  /** Measured embedding-stage wall clock; absent when the arm never reached the stage. */
  embedMs?: number;
  /** Measured search-stage wall clock; absent when the arm never reached the stage. */
  searchMs?: number;
  searchLimit: number;
  cacheStatus: SkillHintAnnCacheStatus;
}

export interface ResolveSkillHintAnnResult {
  annCandidates: SkillCandidate[];
  status: SkillHintAnnStatus;
  /** True when the arm attempted but failed/timed out — hints degrade to lexical+retrieval. */
  degraded: boolean;
  reason?: string;
  execution: SkillHintAnnExecution;
}

export interface ResolveSkillHintAnnInput {
  store: { searchSkillsByEmbedding(input: SearchSkillsByEmbeddingInput): Promise<SkillCandidate[]> };
  workspaceId: UUID;
  projectId?: UUID;
  /**
   * The actor the caller filters the shortlist for. Forwarded to the store as `viewerActorId` so
   * its identity is resolved with the candidates; it is not a filter here (SEC-1.c).
   */
  actorId?: UUID;
  task: string | undefined;
  env?: Record<string, string | undefined>;
  tuning?: HubTuning;
  limit?: number;
  includeArchived?: boolean;
  /**
   * Explicit bound for the WHOLE arm (embed + ANN). Omit to let the per-stage budgets define it
   * (`embedTimeoutMs + searchTimeoutMs`); supplying it caps both stages to what remains of it.
   */
  timeoutMs?: number;
  /**
   * W0.3 budget split. One 400ms envelope for embed+search is what killed 76 of 77 live attempts:
   * the query embedding is a remote HTTP call, while the ANN search is a local-ish store call.
   * Both are paid COLD on the installed hook path — a wire hook is one process per event, so
   * `cache` cannot survive to the next prompt and no wired caller supplies one; warm hits only
   * exist inside a long-lived process (MCP server, bench run). Budget for the cold case. Default
   * from `skillForge.annEmbedTimeoutMs` / `skillForge.annSearchTimeoutMs`.
   */
  embedTimeoutMs?: number;
  searchTimeoutMs?: number;
  /** Per-session query-embedding cache keyed by normalized task text. */
  cache?: SkillHintAnnCache;
  /**
   * Test/host seam: resolve the query embedding. Injecting this bypasses the remote-provider env
   * gate (tests force the deterministic provider), so the ANN path can be exercised hermetically.
   * Returning undefined skips the arm (no bad-space vectors).
   */
  embedQuery?: (text: string) => Promise<SkillHintAnnCacheEntry | undefined>;
}

const ANN_EMBED_TIMEOUT_KNOB = "skillForge.annEmbedTimeoutMs";
const ANN_SEARCH_TIMEOUT_KNOB = "skillForge.annSearchTimeoutMs";
const ANN_HINT_ARM_ENABLED_KNOB = "skillForge.annHintArmEnabled";
/** Hard ceiling on any single stage budget, knob or caller supplied — the arm rides a hook. */
const ANN_STAGE_TIMEOUT_CEILING_MS = 5_000;

/**
 * W0.3 G0 off-switch. The arm's only enable gate used to be the SHARED
 * `SERAI_SKILL_FORGE_EMBEDDING_PROVIDER` env — which skill-forge dedup/embedding already sets on the
 * live workspace — so wiring the hook path would have flipped per-prompt third-party egress on with
 * no operator act. This knob is the workspace-level switch: default 0 (off), flipped deliberately
 * for the dogfood window. Read it through here so the two hook evaluators cannot drift on it.
 */
export function skillHintAnnArmEnabled(tuning?: HubTuning): boolean {
  return knobNumber(ANN_HINT_ARM_ENABLED_KNOB, tuning) > 0;
}

export interface SkillHintAnnTimeouts {
  embedTimeoutMs: number;
  searchTimeoutMs: number;
  /** Whole-arm bound: the explicit `timeoutMs`, else the sum of the two stage budgets. */
  overallTimeoutMs: number;
}

function boundedStageTimeout(value: number): number {
  if (!Number.isFinite(value) || value <= 0) return 0;
  return Math.min(Math.floor(value), ANN_STAGE_TIMEOUT_CEILING_MS);
}

/**
 * Resolve the arm's split budget. Caller overrides win over the knobs; both are bounds-checked
 * (negative/NaN → 0 = stage guard disabled, > ceiling → ceiling) so a bad override can never hand
 * a hook an unbounded remote call by accident.
 *
 * W0.3 F7: a per-stage `0` means "this stage has no budget of its own — ride the whole-arm bound",
 * which the knob rationale has always claimed. Zeroing BOTH stages used to derive an overall bound
 * of 0, i.e. an UNBOUNDED remote call on a hook: two in-bounds knob values composing into no guard
 * at all. The derived bound therefore floors at the hard stage ceiling, so the claim holds for every
 * knob combination. An EXPLICIT `timeoutMs` stays authoritative (including an explicit 0) — that is
 * a caller deliberately taking the guard off, not two knobs quietly cancelling out.
 */
export function resolveSkillHintAnnTimeouts(input: {
  timeoutMs?: number;
  embedTimeoutMs?: number;
  searchTimeoutMs?: number;
  tuning?: HubTuning;
}): SkillHintAnnTimeouts {
  const embedTimeoutMs = boundedStageTimeout(input.embedTimeoutMs ?? knobNumber(ANN_EMBED_TIMEOUT_KNOB, input.tuning));
  const searchTimeoutMs = boundedStageTimeout(input.searchTimeoutMs ?? knobNumber(ANN_SEARCH_TIMEOUT_KNOB, input.tuning));
  const derivedOverallMs = embedTimeoutMs + searchTimeoutMs;
  const overallTimeoutMs = input.timeoutMs === undefined
    ? (derivedOverallMs > 0 ? derivedOverallMs : ANN_STAGE_TIMEOUT_CEILING_MS)
    : Number.isFinite(input.timeoutMs) ? Math.max(0, input.timeoutMs) : 0;
  return { embedTimeoutMs, searchTimeoutMs, overallTimeoutMs };
}

/**
 * The execution record for an arm that was never attempted. Single-sourced here so every
 * preflight skip (no task / no provider / no actor / declared lexical-only) reports the same
 * shape — including the budget it WOULD have spent, which is what makes the paired capture able
 * to tell "dormant by config" apart from "died at the budget".
 */
export function skippedSkillHintAnnExecution(
  status: SkillHintAnnStatus,
  input: { timeoutMs?: number; embedTimeoutMs?: number; searchTimeoutMs?: number; tuning?: HubTuning; limit?: number } = {}
): SkillHintAnnExecution {
  const timeouts = resolveSkillHintAnnTimeouts(input);
  return {
    status,
    stage: "preflight",
    elapsedMs: 0,
    timeoutMs: timeouts.overallTimeoutMs,
    embedTimeoutMs: timeouts.embedTimeoutMs,
    searchTimeoutMs: timeouts.searchTimeoutMs,
    searchLimit: resolveSkillEmbeddingSearchLimit(input.limit, input.tuning),
    cacheStatus: "not-checked"
  };
}

/**
 * Whether a REMOTE query embedding may be computed for this env. Mirrors
 * createSkillForgeEmbeddingProvider's remote branch: an explicit `remote|openrouter|openai|
 * openai-compatible` provider selection with a key present, never in test/demo mode. Key presence
 * alone never flips the arm on — the live space is a deliberate config/deploy step (D1).
 */
export function remoteSkillHintEmbeddingEnabled(env: Record<string, string | undefined> = process.env): boolean {
  const requested = env.SERAI_SKILL_FORGE_EMBEDDING_PROVIDER?.trim().toLowerCase();
  const demoMode = env.SERAI_RUNTIME_MODE === "demo" || env.SERAI_FORCE_DEMO === "1" || env.VEGRUN_FORCE_DEMO === "1";
  const testMode = env.NODE_ENV === "test" || Boolean(env.VITEST);
  if (demoMode || testMode) return false;
  const remoteAliases = new Set(["remote", "openrouter", "openai", "openai-compatible"]);
  if (!requested || !remoteAliases.has(requested)) return false;
  return skillForgeRemoteEmbeddingsConfigured(env);
}

/** Normalized cache key for the query embedding (folds whitespace/case so paraphrase-identical tasks hit). */
export function normalizeSkillHintAnnCacheKey(task: string): string {
  return normalizeSkillHintTaskText(task);
}

class AnnTimeoutError extends Error {
  constructor(readonly stage: SkillHintAnnStage) {
    super(`skill-hint ANN ${stage} timed out`);
    this.name = "AnnTimeoutError";
  }
}

/**
 * Guard ONE stage. `timeoutMs <= 0` means the guard is disabled for this stage (the caller has
 * already decided the remaining overall budget allows it). A stage that loses the race rejects
 * with AnnTimeoutError, so the caller returns immediately and the orphaned provider/store promise
 * can never go on to start the next stage or commit to the caller-owned cache.
 */
function withStageTimeout<T>(work: Promise<T>, timeoutMs: number, stage: SkillHintAnnStage): Promise<T> {
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) return work;
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new AnnTimeoutError(stage)), timeoutMs);
    // Do not keep the event loop alive on account of the guard timer.
    (timer as unknown as { unref?: () => void }).unref?.();
    work.then(
      (value) => { clearTimeout(timer); resolve(value); },
      (error) => { clearTimeout(timer); reject(error); }
    );
  });
}

/**
 * Resolve the live ANN candidate shortlist for the hint scorer. NEVER throws and never blocks the
 * caller beyond `timeoutMs`: on a blank task, an un-configured provider, a timeout, or any error it
 * returns an empty shortlist and the hint pipeline degrades to today's lexical + retrieval sourcing.
 */
export async function resolveSkillHintAnnCandidates(input: ResolveSkillHintAnnInput): Promise<ResolveSkillHintAnnResult> {
  const startedAt = Date.now();
  const { embedTimeoutMs, searchTimeoutMs, overallTimeoutMs: timeoutMs } = resolveSkillHintAnnTimeouts(input);
  const searchLimit = resolveSkillEmbeddingSearchLimit(input.limit, input.tuning);
  let stage: SkillHintAnnStage = "preflight";
  let cacheStatus: SkillHintAnnCacheStatus = "not-checked";
  let embedMs: number | undefined;
  let searchMs: number | undefined;
  const execution = (status: SkillHintAnnStatus, terminalStage: SkillHintAnnStage = stage): SkillHintAnnExecution => ({
    status,
    stage: terminalStage,
    elapsedMs: Math.max(0, Date.now() - startedAt),
    timeoutMs,
    embedTimeoutMs,
    searchTimeoutMs,
    ...(embedMs === undefined ? {} : { embedMs }),
    ...(searchMs === undefined ? {} : { searchMs }),
    searchLimit,
    cacheStatus
  });
  /**
   * The guard this stage actually gets: its own budget, clipped to whatever is left of the overall
   * bound (so a slow embed cannot let the search spend a fresh full budget on top — the invariant
   * the single shared envelope used to provide). `0` = unbounded, negative = already expired.
   */
  const stageGuardMs = (stageBudget: number): number => {
    if (timeoutMs <= 0) return 0;
    const remaining = timeoutMs - Math.max(0, Date.now() - startedAt);
    const budget = stageBudget > 0 ? Math.min(stageBudget, remaining) : remaining;
    return budget <= 0 ? -1 : budget;
  };
  const empty = (
    status: SkillHintAnnStatus,
    degraded: boolean,
    reason?: string,
    terminalStage: SkillHintAnnStage = stage
  ): ResolveSkillHintAnnResult => ({
    annCandidates: [],
    status,
    degraded,
    ...(reason ? { reason } : {}),
    execution: execution(status, terminalStage)
  });

  const task = input.task?.trim();
  if (!task) return empty("skipped-no-task", false);

  const env = input.env ?? process.env;
  const hasInjectedEmbedder = typeof input.embedQuery === "function";
  // No remote provider AND no injected embedder → the arm is dormant: no HTTP, byte-stable.
  if (!hasInjectedEmbedder && !remoteSkillHintEmbeddingEnabled(env)) {
    return empty("skipped-no-provider", false);
  }

  const cacheKey = normalizeSkillHintAnnCacheKey(task);
  cacheStatus = input.cache ? "miss" : "disabled";

  try {
    // W0.3: embed and search get SEPARATE budgets, each additionally clipped to the remaining
    // overall bound. A cache hit skips the embed stage entirely (and its budget with it) — but only
    // a long-lived caller can ever get one, so the DEFAULTS are sized for the cold path.
    stage = "embedding";
    const cached = input.cache?.get(cacheKey);
    if (cached) cacheStatus = "hit";
    const embedStartedAt = Date.now();
    let embedded: SkillHintAnnCacheEntry | undefined;
    if (cached) {
      embedded = cached;
      embedMs = 0;
    } else {
      const embedGuardMs = stageGuardMs(embedTimeoutMs);
      if (embedGuardMs < 0) throw new AnnTimeoutError("embedding");
      embedded = await withStageTimeout(
        input.embedQuery ? input.embedQuery(task) : defaultRemoteQueryEmbedding(task, env),
        embedGuardMs,
        "embedding"
      );
      embedMs = Math.max(0, Date.now() - embedStartedAt);
    }
    if (!embedded?.queryEmbedding?.length) return empty("empty", false);

    stage = "search";
    const searchInput: SearchSkillsByEmbeddingInput = {
      workspaceId: input.workspaceId,
      projectId: input.projectId,
      queryEmbedding: embedded.queryEmbedding,
      queryEmbeddingMetadata: embedded.queryEmbeddingMetadata,
      limit: searchLimit,
      includeArchived: input.includeArchived,
      ...(input.actorId ? { viewerActorId: input.actorId } : {})
    };
    const searchGuardMs = stageGuardMs(searchTimeoutMs);
    if (searchGuardMs < 0) throw new AnnTimeoutError("search");
    const searchStartedAt = Date.now();
    const annCandidates = await withStageTimeout(
      input.store.searchSkillsByEmbedding(searchInput),
      searchGuardMs,
      "search"
    );
    searchMs = Math.max(0, Date.now() - searchStartedAt);
    // Committed only on a stage that actually completed: a timeout rejects above, so a late
    // provider settle can never write the caller-owned cache behind a degraded caller's back.
    if (!cached) input.cache?.set(cacheKey, embedded);
    stage = "complete";
    if (annCandidates.length === 0) return empty("empty", false, undefined, "complete");
    return {
      annCandidates,
      status: "ok",
      degraded: false,
      execution: execution("ok", "complete")
    };
  } catch (error) {
    if (error instanceof AnnTimeoutError) return empty("timeout", true, error.message, error.stage);
    return empty("error", true, error instanceof Error ? error.message : String(error));
  }
}

// ---------------------------------------------------------------------------------------------
// 3. The per-event arm decision, shared by every host evaluator.
// ---------------------------------------------------------------------------------------------

/** Hook events whose evaluation sources skill hints, and so can carry the semantic arm. */
const SKILL_HINT_ARM_EVENTS = new Set(["SessionStart", "UserPromptSubmit"]);

export interface SkillHintArmRequest {
  /** False → this event never sources skill hints; do not resolve a plan at all. */
  eligible: boolean;
  /** The query text to embed: the explicit task, else the task hint. Blank collapses to undefined. */
  task?: string;
  /** Eligible but with no query text to embed — declared lexical-only (see `skipped-lexical-only`). */
  lexicalOnly: boolean;
}

/**
 * W0.3 fixes 1+2, single-sourced: the CLI's harness lifecycle path and its hook-event verb path are
 * two independent evaluators that have drifted before, and the semantic arm was WIRED on one and
 * dead on the other. Both now derive the arm decision here, so "which events run the arm", "what
 * text is embedded", and "when is a task-less boot lexical-only rather than a failed attempt" can
 * only ever have one answer.
 */
export function resolveSkillHintArmRequest(input: {
  eventName: string;
  task?: string;
  taskHint?: string;
}): SkillHintArmRequest {
  if (!SKILL_HINT_ARM_EVENTS.has(input.eventName)) return { eligible: false, lexicalOnly: false };
  // claude-code's SessionStart payload carries no task; its taskHint (fleet lane / delegation task)
  // is the only query text a boot ever has, and on an interactive boot there is none.
  const task = input.task?.trim() || input.taskHint?.trim() || undefined;
  return { eligible: true, ...(task ? { task } : {}), lexicalOnly: !task };
}

async function defaultRemoteQueryEmbedding(task: string, env: Record<string, string | undefined>): Promise<SkillHintAnnCacheEntry | undefined> {
  // disableDeterministicFallback: a remote failure must never stamp a lexical query vector — a
  // deterministic query can never match the remote-space catalog anyway (guarded by space).
  const prepared = await prepareSkillForgeEmbeddings({ queryText: task, env, disableDeterministicFallback: true });
  const queryEmbedding = prepared.queryEmbedding;
  if (!queryEmbedding?.vector?.length) return undefined;
  return { queryEmbedding: queryEmbedding.vector, queryEmbeddingMetadata: queryEmbedding.metadata };
}
