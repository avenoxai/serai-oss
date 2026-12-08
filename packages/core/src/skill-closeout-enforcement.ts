import { createReceipt, sha256 } from "./receipt.js";
import { classifySkillPublicationStatus, isNoiseSkillCandidateName, slugifySkillName } from "./skills.js";
import {
  countTestingStageNotesForSession,
  renderTestingStageCloseout,
  testingStageTransportForSurface,
  TESTING_STAGE_OFF,
  type TestingStageConfig
} from "./testing-stage.js";
import type {
  AgentHarnessProfile,
  HookEvaluation,
  HookEventRecord,
  HubDataset,
  SkillAttributionEvent,
  SkillCandidate,
  SkillForgeCluster,
  SkillForgeObservation,
  SkillImprovementRecommendation,
  SkillOutcomeEvent,
  SkillStatus,
  SkillUsageRecord,
  ToolCallReceipt,
  UUID,
  Workspace
} from "./types.js";

/**
 * skills.continuous-learning.v1 D9 — closeout enforcement mode.
 *
 * The Stop closeout (rate loaded skills, forge action or no_skill_reason) is a contract, but an
 * LLM can silently skip it. This module gives a workspace a governed dial over how hard the hub
 * pushes back at Stop on the claude-code surface:
 *
 *   - "off":        never compute the closeout reminder (any surface).
 *   - "remind":     default — today's behavior: non-blocking Stop, reminder on the evaluation.
 *   - "block_once": the FIRST Stop with closeout owed returns a blocking decision with an
 *                   instructive reason; the second Stop always passes (stop-loop safety outranks
 *                   ritual compliance — the doctrine default stays a nudge, this is the opt-in
 *                   bounded exception).
 *
 * IMPORTANT dependency budget: this module is pulled into the slim `@serai/core/hook` bundle via
 * the harness Stop path. It must import only skills/receipt/types — never context/skill-hint-runtime
 * (which eagerly imports embedding preparation) or anything else heavy.
 */

export type SkillCloseoutEnforcementMode = "off" | "remind" | "block_once";

export type SessionlessSkillOutcomesTransport = "cli" | "mcp" | "harness";

export type SessionlessSkillOutcomesResolution =
  | { ok: true }
  | { ok: false; remediation: string };

/**
 * Single invariant for every closeout-rating writer: Stop/PreCompact outcomes must carry the
 * session they rate. CLI and MCP remediations are protocol strings pinned by their existing
 * public tests; the installed harness gets a non-throwing warning because lifecycle hooks must
 * refuse only the rating, never the event.
 */
export function resolveSessionlessSkillOutcomes(input: {
  eventName: HookEventRecord["eventName"];
  skillOutcomes?: readonly unknown[];
  sessionId?: UUID;
  transport: SessionlessSkillOutcomesTransport;
}): SessionlessSkillOutcomesResolution {
  if (
    !input.skillOutcomes?.length ||
    (input.eventName !== "Stop" && input.eventName !== "PreCompact") ||
    input.sessionId
  ) {
    return { ok: true };
  }

  if (input.transport === "cli") {
    const command = input.eventName === "Stop" ? "hook-stop" : "hook-precompact";
    return {
      ok: false,
      remediation: `${command} with --skillOutcomes requires --session <sessionId> — without it the ratings persist session-unscoped and once-per-session closeout checks re-fire. Pass --session with the harness session id, or use the installed --harness hook, which reads session_id from the hook payload.`
    };
  }
  if (input.transport === "mcp") {
    return {
      ok: false,
      remediation: `hub_hook_event requires sessionId when skillOutcomes are supplied at ${input.eventName} — sessionless ratings persist session-unscoped and once-per-session closeout checks re-fire. Pass the session id you received at session start.`
    };
  }
  return {
    ok: false,
    remediation: `Serai ignored skill_outcomes at ${input.eventName} because the hook payload has no session_id. The lifecycle event still ran; pass session_id with the harness session id to persist closeout ratings.`
  };
}

/**
 * skr-p0-0905 SKR-2 — "the lane could not rate skills" is a PLUMBING condition, not a verdict.
 *
 * Live evidence (2026-09-05): 131 of the 172 forge-ledger actions ever recorded were `no-skill`
 * carrying the sentence "Skill outcomes are unavailable because this lane has no session scope."
 * — the boilerplate every sessionless fleet lane brief handed out. A closeout that could not be
 * rated tells us nothing about whether a reusable skill existed, so recording it as a no-skill
 * DECISION poisoned every ledger/adoption number that counts no-skill verdicts.
 *
 * A closeout-unavailable outcome therefore: (a) never mints a `forge_action_events` row, (b) never
 * carries a `noSkillReason`, and (c) satisfies the Stop/PreCompact closeout contract only when it
 * names one of the governed codes below.
 */
export const SKILL_CLOSEOUT_UNAVAILABLE_CODES = [
  "no_session_scope",
  "no_skills_loaded",
  "harness_unsupported"
] as const;

export type SkillCloseoutUnavailableCode = (typeof SKILL_CLOSEOUT_UNAVAILABLE_CODES)[number];

/**
 * The `SkillForgeAction` recorded for a closeout that could not be rated. Deliberately NOT
 * `record-no-skill`: the forge-action ledger only writes rows for `record-no-skill`, so choosing a
 * distinct action is what keeps the unavailable closeout out of the ledger without a DB enum
 * migration (`forge_action_kind` is a Postgres enum — see supabase/migrations/…_forge_action_ledger.sql).
 */
export const SKILL_CLOSEOUT_UNAVAILABLE_ACTION = "closeout-unavailable";

/** One human sentence per code — the explanation shown NEXT TO the command, never a reason payload. */
export const SKILL_CLOSEOUT_UNAVAILABLE_EXPLANATIONS: Readonly<Record<SkillCloseoutUnavailableCode, string>> = {
  no_session_scope: "Skill outcomes are unavailable because this lane has no session scope.",
  no_skills_loaded: "Skill outcomes are unavailable because no skills were loaded in this session.",
  harness_unsupported: "Skill outcomes are unavailable because this harness cannot report skill loads."
};

export function isSkillCloseoutUnavailableCode(value: unknown): value is SkillCloseoutUnavailableCode {
  return typeof value === "string" && (SKILL_CLOSEOUT_UNAVAILABLE_CODES as readonly string[]).includes(value);
}

/** Narrows an arbitrary value to a code or throws with the allowed set — the shared CLI/MCP/core chokepoint. */
export function assertSkillCloseoutUnavailableCode(value: unknown): SkillCloseoutUnavailableCode {
  const raw = typeof value === "string" ? value.trim() : "";
  if (!isSkillCloseoutUnavailableCode(raw)) {
    const received = typeof value === "string" ? value : String(value);
    throw new Error(
      `Invalid skill closeout unavailable code "${received}". Expected one of: ${SKILL_CLOSEOUT_UNAVAILABLE_CODES.join(", ")}.`
    );
  }
  return raw;
}

/**
 * Which carrier supplied the session id, mirroring the CLI's `resolveSessionIdentity` vocabulary.
 *
 * The distinction is load-bearing for the contradiction guard below: `flag` (`--session X`) and
 * `env-serai` (`SERAI_SESSION_ID`, which the fleet supervisor deliberately DELETES from a
 * sessionless lane) are the caller ASSERTING scope. `env-host` is not — a codex lane always inherits
 * `CODEX_THREAD_ID` and Claude Code always exports `CLAUDE_CODE_SESSION_ID`, so treating those as an
 * assertion would reject the very command the sessionless fleet brief hands every lane.
 */
export type SkillCloseoutSessionScopeSource = "flag" | "env-serai" | "env-host" | "none";

/** Only a caller-asserted carrier can contradict a `no_session_scope` claim. */
function sessionScopeAsserted(sessionId: string | undefined, source: SkillCloseoutSessionScopeSource | undefined): boolean {
  if (!sessionId) return false;
  // An omitted source means a direct caller handed us an id with no carrier story — treat that as
  // an assertion, so the guard fails CLOSED for anything but the ambient-host case we know about.
  return source === undefined || source === "flag" || source === "env-serai";
}

/**
 * The same narrowing, plus the one claim the hub can actually CHECK.
 *
 * `no_session_scope` is a factual assertion about the closeout, and the caller's own scope resolution
 * can falsify it: a session that HAS scope could have rated its loaded skills. Left unguarded the
 * flag would be a cheaper dodge than the thing it replaces — a fixed token that satisfies the Stop
 * contract, writes no ledger row, and is counted nowhere, versus `--noSkillReason`'s ≥20-character
 * sentence that lands in `forge_action_events` where an auditor can read it.
 *
 * Only `no_session_scope` is checkable this way. `no_skills_loaded` and `harness_unsupported` are
 * perfectly true of a session that holds an id — a harness that cannot enumerate skill loads still
 * has a session — so they pass unchanged and no honest caller is blocked.
 */
export function assertSkillCloseoutUnavailableClaim(input: {
  code: unknown;
  sessionId?: string;
  sessionIdSource?: SkillCloseoutSessionScopeSource;
}): SkillCloseoutUnavailableCode {
  const reasonCode = assertSkillCloseoutUnavailableCode(input.code);
  const sessionId = input.sessionId?.trim();
  if (reasonCode === "no_session_scope" && sessionScopeAsserted(sessionId, input.sessionIdSource)) {
    throw new Error(
      `--skillCloseoutUnavailable no_session_scope contradicts the resolved session scope (${sessionId}); this closeout CAN be rated. ` +
      `Close out honestly instead: rate the skills you loaded with --skillOutcomes '[{"slug":"<slug>","outcome":"helped|neutral|misled|stale"}]', ` +
      `or record a real verdict with --noSkillReason "${DECLARED_NO_SKILL_REASON_SHAPE}". ` +
      `If this harness genuinely cannot report skill loads, say so precisely: --skillCloseoutUnavailable no_skills_loaded or harness_unsupported.`
    );
  }
  return reasonCode;
}

/**
 * The sentence in-flight fleet lane briefs still carry. Kept as the CANONICAL text for
 * `no_session_scope` so the renderer, the classifier and the deprecation path cannot drift apart.
 */
export const LEGACY_SESSIONLESS_NO_SKILL_REASON = SKILL_CLOSEOUT_UNAVAILABLE_EXPLANATIONS.no_session_scope;

const LEGACY_NO_SESSION_SCOPE_PATTERN = /no session scope/i;

/**
 * Legacy bridge: a `--noSkillReason` that is really the sessionless boilerplate is reclassified as
 * `closeout-unavailable/no_session_scope` rather than recorded as a verdict. Fleets already in
 * flight carry the old brief, so this keeps the data clean from the day it lands.
 */
export function classifyLegacyCloseoutUnavailable(reason: string | undefined): SkillCloseoutUnavailableCode | undefined {
  const text = reason?.trim();
  if (!text) return undefined;
  return text === LEGACY_SESSIONLESS_NO_SKILL_REASON || LEGACY_NO_SESSION_SCOPE_PATTERN.test(text)
    ? "no_session_scope"
    : undefined;
}

/** One line, emitted on the closeout envelope whenever the legacy bridge above fires. */
export const SKILL_CLOSEOUT_LEGACY_DEPRECATION_NOTE =
  "Deprecated: --noSkillReason carrying the sessionless boilerplate is recorded as closeout-unavailable/no_session_scope. Use --skillCloseoutUnavailable no_session_scope; a lane that cannot rate skills has not decided that no skill was worth writing.";

/** Shortest reason that can plausibly name what was done and why it is not reusable. */
export const DECLARED_NO_SKILL_REASON_MIN_LENGTH = 20;

/** The shape the rejection message asks for — one string so CLI, MCP and tests cannot drift. */
export const DECLARED_NO_SKILL_REASON_SHAPE =
  "one sentence naming what was done and why it is not reusable";

// Deliberately a small closed vocabulary, not a classifier: a reason built ONLY from these words
// ("nothing", "n/a", "none", "no skill", "nothing durable") says nothing an auditor can use.
const GENERIC_NO_SKILL_REASON_TOKENS: ReadonlySet<string> = new Set([
  "a", "n", "na", "n/a", "nil", "no", "none", "nothing", "null", "not", "applicable",
  "durable", "reusable", "needed", "new", "reason", "required", "skill", "skills", "tbd", "unknown"
]);

function isGenericNoSkillReason(reason: string): boolean {
  const tokens = reason.toLowerCase().split(/[^a-z0-9/]+/u).filter(Boolean);
  return tokens.length > 0 && tokens.every((token) => GENERIC_NO_SKILL_REASON_TOKENS.has(token));
}

/**
 * The floor on a REAL no-skill verdict. A legacy sessionless sentence is returned untouched — it is
 * reclassified as closeout-unavailable downstream and must not be rejected on its way there.
 */
export function assertDeclaredNoSkillReason(value: string): string {
  const reason = value.trim();
  if (classifyLegacyCloseoutUnavailable(reason)) return reason;
  if (reason.length < DECLARED_NO_SKILL_REASON_MIN_LENGTH || isGenericNoSkillReason(reason)) {
    throw new Error(
      `--noSkillReason must be ${DECLARED_NO_SKILL_REASON_SHAPE} (at least ${DECLARED_NO_SKILL_REASON_MIN_LENGTH} characters, and not built only from generic words like "nothing", "n/a" or "no skill"); received "${reason}". ` +
      `If the lane could not rate skills at all, that is not a no-skill verdict — use --skillCloseoutUnavailable <${SKILL_CLOSEOUT_UNAVAILABLE_CODES.join("|")}>.`
    );
  }
  return reason;
}

/** Reads the governed code off a persisted `skillForgeCloseout` envelope (hook metadata or receipt). */
export function readSkillCloseoutUnavailableCode(closeout: unknown): SkillCloseoutUnavailableCode | undefined {
  if (!closeout || typeof closeout !== "object" || Array.isArray(closeout)) return undefined;
  const record = closeout as Record<string, unknown>;
  const nested = record.closeoutUnavailable;
  const candidate = nested && typeof nested === "object" && !Array.isArray(nested)
    ? (nested as Record<string, unknown>).reasonCode
    : record.reasonCode;
  return isSkillCloseoutUnavailableCode(candidate) ? candidate : undefined;
}

/** Metadata key stamped on the persisted Stop hook event when a block was emitted. */
export const CLOSEOUT_ENFORCEMENT_METADATA_KEY = "closeoutEnforcement";
/** Metadata value marking "this session already spent its one block". */
export const CLOSEOUT_ENFORCEMENT_BLOCKED = "blocked";
/** Metadata value marking that this session recorded a rating or Skill Forge closeout. */
export const CLOSEOUT_ENFORCEMENT_SATISFIED = "satisfied";

/**
 * autoskill-0912 — HOW the closeout was satisfied, stamped beside the marker.
 *
 * The marker VALUE stays `satisfied` on purpose: the Supabase bounded point read filters
 * `metadata->>closeoutEnforcement in (blocked, satisfied)` (`supabase-store.ts`) and the local
 * mirror compares against the same constant, so a third marker value would make an
 * auto-satisfied closeout invisible to both and the reminder would re-fire forever. The basis is a
 * SIBLING key — additive, read by nothing that gates, and the audit answer to "who closed this
 * out, the agent or the hub?".
 */
export const CLOSEOUT_ENFORCEMENT_BASIS_METADATA_KEY = "closeoutBasis";
/** The agent said so: explicit ratings, a no-skill reason, or a governed unavailable code. */
export const CLOSEOUT_ENFORCEMENT_BASIS_DECLARED = "declared";
/** The hub said so, from what it observed. Zero required calls (DESIGN D11 / S4). */
export const CLOSEOUT_ENFORCEMENT_BASIS_OBSERVED = "observed";
/** Metadata key carrying the rendered one-liner the agent reads at Stop. */
export const CLOSEOUT_OBSERVED_LINE_METADATA_KEY = "skillCloseoutLine";
/** Receipt metadata key carrying the per-slug read-time facts (facts, never outcome rows). */
export const CLOSEOUT_OBSERVED_FACTS_METADATA_KEY = "skillCloseout";

export const RECEIPT_SESSION_ATTRIBUTION_CAP = 64;

/**
 * The bounded SESSION-EVENT slice Supabase supplies for a Stop: capped hook events, observations and
 * receipts for one session. It deliberately carries no skill families — `skills`,
 * `skillAttributionEvents` and `skillOutcomeEvents` come from the local hydration, which is why
 * `host-integration` overlays them from `store.snapshot()` before scanning (autoskill-0912 S3 review
 * MAJOR-1: without that overlay the Stop receipt and the Stop line disagreed about which skills the
 * session loaded, because the receipt path scans the full snapshot).
 */
export interface ReceiptSessionAttribution {
  cap: number;
  complete: boolean;
  hookEvents: HookEventRecord[];
  skillForgeObservations: SkillForgeObservation[];
  receipts: ToolCallReceipt[];
}

export interface SessionCloseoutSignals {
  authoritative: boolean;
  blockedMarkerPresent: boolean;
  satisfiedMarkerPresent: boolean;
  ratedOutcomesPresent: boolean;
  /** Positive-only proof that this session already wrote at least one scratchpad note. */
  testingStageNotePresent?: true;
  /** Optional bounded input for Stop eligibility; absence preserves full-snapshot backends. */
  receiptSessionAttribution?: ReceiptSessionAttribution;
  /**
   * FU1 — slugs an earlier Stop of this session already asked to confirm a repair for, from every
   * place the read looked (`skillRepairConfirmationAsked` hook-event metadata).
   */
  repairAskedSlugs?: string[];
  /**
   * FU1 — set only by a read that provably covered every place a peer process's ask marker can
   * sit: for the local mirror its snapshot, pending outbox and drain sidecar; for Supabase a
   * complete bounded session slice. A store with a point read that did not set it cannot rule out
   * an earlier ask, so the Stop withholds the ask rather than repeat it (review G1).
   */
  repairAskEvidenceComplete?: true;
}

/** The evidence half of {@link SessionCloseoutSignals} — what a dataset actually proves. */
export type SessionCloseoutEvidence = Omit<
  SessionCloseoutSignals,
  "authoritative" | "receiptSessionAttribution" | "repairAskedSlugs" | "repairAskEvidenceComplete"
>;

/**
 * FU1 — the slugs this session's hook events already asked about. Shared by every reader that
 * unions ask markers (the persist spine, the local mirror's point read, the Supabase slice).
 */
export function repairAskedSlugsFromHookEvents(
  hookEvents: readonly Pick<HookEventRecord, "workspaceId" | "sessionId" | "metadata">[],
  scope: { workspaceId: UUID; sessionId?: UUID }
): string[] {
  const slugs = new Set<string>();
  for (const event of hookEvents) {
    if (event.workspaceId !== scope.workspaceId || (event.sessionId ?? undefined) !== scope.sessionId) continue;
    const asked = event.metadata?.[SKILL_REPAIR_CONFIRMATION_ASKED_METADATA_KEY];
    if (!Array.isArray(asked)) continue;
    for (const slug of asked) if (typeof slug === "string" && slug.length > 0) slugs.add(slug);
  }
  return [...slugs].sort();
}

export interface SessionCloseoutEvidenceScope {
  workspaceId: UUID;
  sessionId: UUID;
  /**
   * Optional narrowing for outcome rows only. Dataset scans that already hold the acting project
   * pass it and keep project isolation; bounded point reads (Supabase, the local mirror) omit it and
   * match the session alone — the superset they have always returned, which is safe because callers
   * consult signals only to SUPPRESS on positive evidence.
   */
  projectId?: UUID;
  /**
   * autoskill-0912 A13 — the stable identity a mid-run session re-key does NOT change. Supplied by
   * a caller that holds the hook payload; otherwise derived from this session's own persisted
   * receipts (see {@link deriveCloseoutSessionIdentity}).
   */
  identityFallback?: CloseoutIdentityFallback;
  /** Now, for the identity-fallback window. Defaults to wall clock; tests pin it. */
  now?: string;
}

/**
 * autoskill-0912 A13 — the stable-identity fallback for the satisfied/blocked markers.
 *
 * Live 2026-09-12 (E10): a Claude Code session recorded its closeout under session id
 * `5e57c2a8…` and the Stop hook then re-fired under `5e0f6b93…`, because the harness re-keyed the
 * session MID-RUN. Satisfaction is keyed on `(workspaceId, sessionId)` — correct and deliberately
 * surface/actor-blind (see {@link resolveSessionCloseoutEvidence}) — so the paid debt became
 * invisible and a second ceremony was demanded for the same run.
 *
 * The fallback is deliberately narrow: the same actor, surface, transcript or working directory,
 * and a lifecycle event inside the window. It matches markers and the original session's testing
 * feedback, never outcome rows (which carry no host identity).
 */
export interface CloseoutIdentityFallback {
  actorId: UUID;
  surface: HookEventRecord["surface"];
  /** Claude Code's `transcript_path` — per-session, so it matches only when the host reuses it. */
  transcriptPath?: string;
  /** The hook payload `cwd` — the discriminator that survives a session re-key in one repo. */
  cwd?: string;
  /** Defaults to {@link CLOSEOUT_IDENTITY_FALLBACK_WINDOW_MS}. */
  withinMs?: number;
}

/**
 * How long a closeout recorded under a DIFFERENT session id may still pay this session's debt.
 * 90 minutes: the canonical E10 report re-fired Stop ~50 minutes after the original closeout, which
 * the first 30-minute window missed. Still far too short to let yesterday's closeout in the same
 * repository excuse today's. Callers that hold better evidence can narrow it per call (`withinMs`).
 */
export const CLOSEOUT_IDENTITY_FALLBACK_WINDOW_MS = 90 * 60_000;

/** The harness telemetry block `attachHarnessTelemetry` stamps on every lifecycle receipt. */
function harnessIdentityFromReceipt(receipt: ToolCallReceipt): { transcriptPath?: string; cwd?: string } | undefined {
  const harness = receipt.metadata?.harness;
  if (!harness || typeof harness !== "object" || Array.isArray(harness)) return undefined;
  const record = harness as Record<string, unknown>;
  const transcriptPath = typeof record.transcriptPath === "string" && record.transcriptPath.trim()
    ? record.transcriptPath.trim()
    : undefined;
  const cwd = typeof record.cwd === "string" && record.cwd.trim() ? record.cwd.trim() : undefined;
  if (!transcriptPath && !cwd) return undefined;
  return { ...(transcriptPath ? { transcriptPath } : {}), ...(cwd ? { cwd } : {}) };
}

function identityMatches(
  left: { transcriptPath?: string; cwd?: string },
  right: { transcriptPath?: string; cwd?: string }
): boolean {
  // A transcript match is sufficient, never required: Claude Code writes one transcript per session
  // id, so a mid-run re-key (E10) arrives with a NEW transcript path and only the cwd survives it.
  if (left.transcriptPath && right.transcriptPath && left.transcriptPath === right.transcriptPath) return true;
  return Boolean(left.cwd && right.cwd && left.cwd === right.cwd);
}

/**
 * Recover the current session's host identity from what is already persisted, so the A13 fallback
 * needs no new transport field: every harness lifecycle receipt carries `metadata.harness.cwd` and
 * `metadata.harness.transcriptPath`, and every lifecycle hook event points at its receipt. The
 * newest same-session event wins; a session with no telemetry yields nothing and the fallback stays
 * off (fail-closed — an unidentified session never borrows another session's closeout).
 */
export function deriveCloseoutSessionIdentity(
  dataset: Pick<HubDataset, "hookEvents"> & Partial<Pick<HubDataset, "receipts">>,
  scope: { workspaceId: UUID; sessionId: UUID }
): CloseoutIdentityFallback | undefined {
  if (!dataset.receipts?.length) return undefined;
  const receiptsById = new Map(dataset.receipts.map((receipt) => [receipt.id, receipt]));
  let best: { time: number; fallback: CloseoutIdentityFallback } | undefined;
  for (const event of dataset.hookEvents) {
    if (event.workspaceId !== scope.workspaceId) continue;
    if ((event.sessionId ?? undefined) !== scope.sessionId) continue;
    if (!event.receiptId) continue;
    const receipt = receiptsById.get(event.receiptId);
    if (!receipt) continue;
    const identity = harnessIdentityFromReceipt(receipt);
    if (!identity) continue;
    const time = parsedTime(event.createdAt) ?? Number.NEGATIVE_INFINITY;
    if (best && time <= best.time) continue;
    best = { time, fallback: { actorId: event.actorId, surface: event.surface, ...identity } };
  }
  return best?.fallback;
}

/**
 * Find other session ids with lifecycle evidence for the same host identity inside the window,
 * together with any closeout markers they carry.
 */
function markerFromIdentityFallback(
  dataset: Pick<HubDataset, "hookEvents"> & Partial<Pick<HubDataset, "receipts">>,
  scope: SessionCloseoutEvidenceScope,
  fallback: CloseoutIdentityFallback
): { blockedMarkerPresent: boolean; satisfiedMarkerPresent: boolean; sessionIds: Set<UUID> } {
  const result = { blockedMarkerPresent: false, satisfiedMarkerPresent: false, sessionIds: new Set<UUID>() };
  const receiptsById = new Map((dataset.receipts ?? []).map((receipt) => [receipt.id, receipt]));
  const now = parsedTime(scope.now) ?? Date.now();
  const withinMs = fallback.withinMs ?? CLOSEOUT_IDENTITY_FALLBACK_WINDOW_MS;
  for (const event of dataset.hookEvents) {
    if (event.workspaceId !== scope.workspaceId) continue;
    if ((event.sessionId ?? undefined) === scope.sessionId) continue;
    if (event.actorId !== fallback.actorId) continue;
    if (event.surface !== fallback.surface) continue;
    const eventTime = parsedTime(event.createdAt);
    if (eventTime === undefined || now - eventTime > withinMs || eventTime > now) continue;
    const receipt = event.receiptId ? receiptsById.get(event.receiptId) : undefined;
    const identity = receipt ? harnessIdentityFromReceipt(receipt) : undefined;
    if (!identity || !identityMatches(identity, fallback)) continue;
    if (event.sessionId) result.sessionIds.add(event.sessionId);
    const marker = event.metadata?.[CLOSEOUT_ENFORCEMENT_METADATA_KEY];
    if (marker === CLOSEOUT_ENFORCEMENT_BLOCKED) result.blockedMarkerPresent = true;
    else if (marker === CLOSEOUT_ENFORCEMENT_SATISFIED) result.satisfiedMarkerPresent = true;
  }
  return result;
}

export function emptySessionCloseoutEvidence(): SessionCloseoutEvidence {
  return { blockedMarkerPresent: false, satisfiedMarkerPresent: false, ratedOutcomesPresent: false };
}

/**
 * THE closeout-evidence predicate. Both Stop channels — the bounded blocking decision and the
 * non-blocking ratings reminder — plus every store-level signal read resolve satisfaction through
 * this one function, so the two can never answer "does this session still owe a closeout?"
 * differently again (live 2026-08-14: they did, and the reminder re-fired on a satisfied session).
 *
 * Keyed on `(workspaceId, sessionId)` ONLY — deliberately NOT surface or actor. A session id already
 * identifies one agent run, while surface DETECTION drifts: the live rating that paid this session's
 * debt persisted under surface `codex` while the Stop hook that kept nagging evaluated as
 * `claude-code`. Requiring the surface to match made the paid debt invisible. Project scope stays
 * available as an OPTIONAL narrowing (see {@link SessionCloseoutEvidenceScope.projectId}) so dataset
 * scans keep their isolation while bounded point reads keep matching the session alone.
 */
export function resolveSessionCloseoutEvidence(
  dataset: Pick<HubDataset, "hookEvents" | "skillOutcomeEvents"> &
    Partial<Pick<HubDataset, "scratchpadNotes" | "receipts">>,
  scope: SessionCloseoutEvidenceScope
): SessionCloseoutEvidence {
  let blockedMarkerPresent = false;
  let satisfiedMarkerPresent = false;
  for (const event of dataset.hookEvents) {
    if (event.workspaceId !== scope.workspaceId) continue;
    if ((event.sessionId ?? undefined) !== scope.sessionId) continue;
    const marker = event.metadata?.[CLOSEOUT_ENFORCEMENT_METADATA_KEY];
    if (marker === CLOSEOUT_ENFORCEMENT_BLOCKED) blockedMarkerPresent = true;
    if (marker === CLOSEOUT_ENFORCEMENT_SATISFIED) satisfiedMarkerPresent = true;
  }
  // Session ids that logged testing-stage feedback (scratchpad notes) in scope.
  const noteSessionIds = new Set<UUID>();
  for (const note of dataset.scratchpadNotes ?? []) {
    if (note.workspaceId !== scope.workspaceId || !note.sessionId) continue;
    if (scope.projectId !== undefined && (note.projectId ?? undefined) !== scope.projectId) continue;
    noteSessionIds.add(note.sessionId);
  }
  let testingStageNotePresent = noteSessionIds.has(scope.sessionId);
  // A13: the session-keyed scans stay primary. The identity fallback runs only for what they did
  // not find — a missing marker, or testing feedback this session id has not logged while notes
  // under other session ids exist — so a session carrying its own evidence never pays the scan.
  const markerMissing = !blockedMarkerPresent && !satisfiedMarkerPresent;
  const noteMissing = !testingStageNotePresent && noteSessionIds.size > 0;
  if (markerMissing || noteMissing) {
    const fallback = scope.identityFallback ?? deriveCloseoutSessionIdentity(dataset, scope);
    if (fallback) {
      const recovered = markerFromIdentityFallback(dataset, scope, fallback);
      if (markerMissing) {
        blockedMarkerPresent = recovered.blockedMarkerPresent;
        satisfiedMarkerPresent = recovered.satisfiedMarkerPresent;
      }
      if (noteMissing) {
        testingStageNotePresent = [...recovered.sessionIds].some((sessionId) => noteSessionIds.has(sessionId));
      }
    }
  }
  const ratedOutcomesPresent = dataset.skillOutcomeEvents.some((event) =>
    event.workspaceId === scope.workspaceId &&
    (event.sessionId ?? undefined) === scope.sessionId &&
    (scope.projectId === undefined || (event.projectId ?? undefined) === scope.projectId)
  );
  return {
    blockedMarkerPresent,
    satisfiedMarkerPresent,
    ratedOutcomesPresent,
    ...(testingStageNotePresent ? { testingStageNotePresent: true as const } : {})
  };
}

/** The session already paid its closeout debt: it rated outcomes or recorded a Skill Forge closeout. */
export function sessionCloseoutSatisfied(evidence: SessionCloseoutEvidence): boolean {
  return evidence.satisfiedMarkerPresent || evidence.ratedOutcomesPresent;
}

export interface SessionCloseoutSignalReadInput {
  workspaceId: UUID;
  sessionId?: UUID;
}

export interface SessionCloseoutSignalStore {
  snapshot(): Pick<HubDataset, "hookEvents" | "skillOutcomeEvents"> & Partial<Pick<HubDataset, "scratchpadNotes">>;
  /** Supabase overrides this with a bounded point read; local stores use their full snapshot. */
  readSessionCloseoutSignals?(input: Required<SessionCloseoutSignalReadInput>): Promise<SessionCloseoutSignals>;
}

/**
 * The mirror's durable positive evidence exists but no readable replica remains.
 * Callers must not turn this into an authoritative negative closeout verdict.
 */
export class SessionCloseoutEvidenceUnavailableError extends Error {
  readonly code = "session_closeout_evidence_corrupt";

  constructor(message: string) {
    super(message);
    this.name = "SessionCloseoutEvidenceUnavailableError";
  }
}

export function isSessionCloseoutEvidenceUnavailableError(
  error: unknown
): error is SessionCloseoutEvidenceUnavailableError {
  return error instanceof SessionCloseoutEvidenceUnavailableError || (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    error.code === "session_closeout_evidence_corrupt"
  );
}

function emptySessionCloseoutSignals(authoritative: boolean): SessionCloseoutSignals {
  return {
    authoritative,
    blockedMarkerPresent: false,
    satisfiedMarkerPresent: false,
    ratedOutcomesPresent: false
  };
}

/** Read closeout evidence by `(workspaceId, sessionId)` only. */
export async function readSessionCloseoutSignalsOnStore(
  store: SessionCloseoutSignalStore,
  input: SessionCloseoutSignalReadInput
): Promise<SessionCloseoutSignals | undefined> {
  if (input.sessionId === undefined) return undefined;
  if (store.readSessionCloseoutSignals) {
    try {
      return await store.readSessionCloseoutSignals({ workspaceId: input.workspaceId, sessionId: input.sessionId });
    } catch (error) {
      if (isSessionCloseoutEvidenceUnavailableError(error)) throw error;
      return emptySessionCloseoutSignals(false);
    }
  }

  // A store WITHOUT the point read holds its whole world in the snapshot (in-memory / JSONL /
  // SQLite), so its scan is authoritative. Lagging caches (the local hook mirror) must NOT reach
  // this branch — they implement the method and report authority only for evidence they found.
  return {
    authoritative: true,
    ...resolveSessionCloseoutEvidence(store.snapshot(), { workspaceId: input.workspaceId, sessionId: input.sessionId })
  };
}

/**
 * autoskill-0912 D11 — the hub closes out what it observed, so the agent owes ZERO calls.
 *
 * Stamps the satisfied marker with `closeoutBasis: "observed"` and the rendered one-liner when a
 * genuine, eligible Stop/PreCompact carried no explicit ratings, no `noSkillReason` and no governed
 * unavailable code. Refuses in exactly the cases where the hub must NOT decide for the agent:
 *
 *   - the closeout is not eligible yet (a preload-only turn boundary — the existing
 *     `deferSkillCloseoutUntilWork` contract),
 *   - a loaded skill's named tool FAILED after the load and no rating followed: that is the one
 *     signal only the agent carries, and it is what still earns a `block_once` Stop,
 *   - anything explicit was supplied: the declared path keeps precedence, always.
 *
 * Writes no outcome row and no attribution row. The facts ride the Stop RECEIPT as facts; the
 * harness separately turns them into labeled, verdict-free observed evidence rows
 * (`planObservedCloseoutSkillEvidence`, DEC0924-C-NEW-2), which this marker does not depend on.
 */
export function stampObservedCloseout(input: {
  event: HookEventRecord;
  receipt?: ToolCallReceipt;
  facts: SessionSkillCloseoutFacts;
  /** True when the caller supplied ratings, a no-skill reason, or an unavailable code. */
  declared: boolean;
}): { basis: typeof CLOSEOUT_ENFORCEMENT_BASIS_DECLARED | typeof CLOSEOUT_ENFORCEMENT_BASIS_OBSERVED; satisfied: boolean } {
  const { event, facts } = input;
  const basis = input.declared ? CLOSEOUT_ENFORCEMENT_BASIS_DECLARED : CLOSEOUT_ENFORCEMENT_BASIS_OBSERVED;
  if (event.eventName !== "Stop" && event.eventName !== "PreCompact") return { basis, satisfied: false };
  if (facts.facts.length === 0) return { basis, satisfied: false };
  if (input.receipt) {
    input.receipt.metadata = {
      ...(input.receipt.metadata ?? {}),
      [CLOSEOUT_OBSERVED_FACTS_METADATA_KEY]: {
        basis,
        eligible: facts.eligible,
        facts: facts.facts
      }
    };
  }
  if (input.declared || !facts.eligible) return { basis, satisfied: false };
  if (unratedLinkedFailures(facts.facts).length > 0) return { basis, satisfied: false };
  if (event.metadata?.[CLOSEOUT_ENFORCEMENT_METADATA_KEY] === CLOSEOUT_ENFORCEMENT_BLOCKED) {
    return { basis, satisfied: false };
  }
  event.metadata = {
    ...(event.metadata ?? {}),
    [CLOSEOUT_ENFORCEMENT_METADATA_KEY]: CLOSEOUT_ENFORCEMENT_SATISFIED,
    [CLOSEOUT_ENFORCEMENT_BASIS_METADATA_KEY]: CLOSEOUT_ENFORCEMENT_BASIS_OBSERVED,
    [CLOSEOUT_OBSERVED_LINE_METADATA_KEY]: renderSessionSkillCloseoutLines(facts.facts).join("\n")
  };
  return { basis, satisfied: true };
}

/** Stamp durable satisfaction evidence immediately before shared hook-event persistence. */
export function stampSatisfiedCloseoutMarker(
  evaluation: HookEvaluation,
  options: { allowForgeCloseout?: boolean } = {}
): void {
  if (evaluation.event.eventName !== "Stop" && evaluation.event.eventName !== "PreCompact") return;
  if (evaluation.event.metadata?.[CLOSEOUT_ENFORCEMENT_METADATA_KEY] === CLOSEOUT_ENFORCEMENT_BLOCKED) return;

  const value = evaluation.event.metadata?.skillForgeCloseout;
  const closeout = value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
  const recordedAction = typeof closeout?.action === "string" ? closeout.action.trim() : "";
  // skr-p0-0905 SKR-2: a sessionless lane CANNOT rate skills, so `closeout-unavailable` closes the
  // contract — but only when it names a governed code. An unlabeled "unavailable" is an unfinished
  // closeout, not an excuse, and must keep owing the reminder.
  const forgeActionRecorded = recordedAction === SKILL_CLOSEOUT_UNAVAILABLE_ACTION
    ? readSkillCloseoutUnavailableCode(closeout) !== undefined
    : recordedAction.length > 0;
  const noSkillReasonRecorded = typeof closeout?.noSkillReason === "string" && closeout.noSkillReason.trim().length > 0;
  const outcomesApplied = (evaluation.skillOutcomeSummary?.applied.length ?? 0) > 0;
  const forgeCloseoutAllowed = options.allowForgeCloseout !== false;
  if (!outcomesApplied && (!forgeCloseoutAllowed || (!forgeActionRecorded && !noSkillReasonRecorded))) return;

  evaluation.event.metadata = {
    ...(evaluation.event.metadata ?? {}),
    [CLOSEOUT_ENFORCEMENT_METADATA_KEY]: CLOSEOUT_ENFORCEMENT_SATISFIED
  };
}

function coerceCloseoutEnforcementMode(value: unknown): SkillCloseoutEnforcementMode | undefined {
  return value === "off" || value === "remind" || value === "block_once" ? value : undefined;
}

function configuredCloseoutEnforcementMode(dataset: HubDataset, workspaceId: UUID): SkillCloseoutEnforcementMode | undefined {
  const workspace = dataset.workspaces.find((item) => item.id === workspaceId);
  const raw = workspace?.settings?.skillForge;
  const config = raw && typeof raw === "object" && !Array.isArray(raw) ? raw as Record<string, unknown> : undefined;
  return coerceCloseoutEnforcementMode(config?.closeoutEnforcement);
}

/** Narrows an arbitrary value to a SkillCloseoutEnforcementMode or throws with the allowed set —
 * the single validation chokepoint the CLI verb and the settings mutator share. */
export function assertSkillCloseoutEnforcementMode(value: unknown): SkillCloseoutEnforcementMode {
  const mode = coerceCloseoutEnforcementMode(value);
  if (!mode) {
    throw new Error(`Invalid skill closeout enforcement mode "${String(value)}". Expected one of: off, remind, block_once.`);
  }
  return mode;
}

/** Reads `settings.skillForge.closeoutEnforcement`; missing workspace/settings/malformed → "remind"
 * (the doctrine default: closeout stays a nudge unless the operator opts into more or less). */
export function resolveSkillCloseoutEnforcementMode(dataset: HubDataset, workspaceId: UUID): SkillCloseoutEnforcementMode {
  return configuredCloseoutEnforcementMode(dataset, workspaceId) ?? "remind";
}

export interface WorkspaceSkillCloseoutEnforcementStore {
  snapshot(): HubDataset;
  appendWorkspace(workspace: Workspace): Workspace;
  appendReceipt(receipt: ToolCallReceipt): ToolCallReceipt;
}

export interface ApplyWorkspaceSkillCloseoutEnforcementInput {
  workspaceId: UUID;
  actorId: UUID;
  mode: SkillCloseoutEnforcementMode | string;
  now?: string;
}

export interface WorkspaceSkillCloseoutEnforcementResult {
  workspace: Workspace;
  closeoutEnforcement: SkillCloseoutEnforcementMode;
  previousMode: SkillCloseoutEnforcementMode;
  receipt: ToolCallReceipt;
}

/**
 * The governed mutation path for a workspace's closeout enforcement mode
 * (`settings.skillForge.closeoutEnforcement`), symmetric to applyWorkspaceSkillAutonomyModeOnStore:
 * validate the mode, merge onto existing settings (never clobbering sibling keys), persist the
 * workspace, and write a `hub_update_workspace_skill_closeout_enforcement` receipt.
 */
export function applyWorkspaceSkillCloseoutEnforcementOnStore(
  store: WorkspaceSkillCloseoutEnforcementStore,
  input: ApplyWorkspaceSkillCloseoutEnforcementInput
): WorkspaceSkillCloseoutEnforcementResult {
  const mode = assertSkillCloseoutEnforcementMode(input.mode);
  const dataset = store.snapshot();
  const workspace = dataset.workspaces.find((item) => item.id === input.workspaceId);
  if (!workspace) throw new Error(`Workspace ${input.workspaceId} not found.`);
  const previousMode = resolveSkillCloseoutEnforcementMode(dataset, input.workspaceId);
  const now = input.now ?? new Date().toISOString();
  const priorSettings = workspace.settings && typeof workspace.settings === "object" && !Array.isArray(workspace.settings)
    ? workspace.settings
    : {};
  const rawSkillForge = priorSettings.skillForge;
  const priorSkillForge = rawSkillForge && typeof rawSkillForge === "object" && !Array.isArray(rawSkillForge)
    ? rawSkillForge as Record<string, unknown>
    : {};
  const nextWorkspace: Workspace = {
    ...workspace,
    settings: {
      ...priorSettings,
      skillForge: { ...priorSkillForge, closeoutEnforcement: mode }
    }
  };
  const persisted = store.appendWorkspace(nextWorkspace);
  const receipt = store.appendReceipt(createReceipt({
    workspaceId: input.workspaceId,
    actorId: input.actorId,
    toolName: "hub_update_workspace_skill_closeout_enforcement",
    riskLevel: "write",
    status: "executed",
    completedAt: now,
    input: { workspaceId: input.workspaceId, closeoutEnforcement: mode, previousMode },
    outputHash: sha256({ workspaceId: input.workspaceId, closeoutEnforcement: mode }),
    metadata: {
      settingsKey: "skillForge.closeoutEnforcement",
      closeoutEnforcement: mode,
      previousMode,
      modelAuthority: "hub-records-state-only",
      hubGeneratesSkillBody: false
    }
  }));
  return { workspace: persisted, closeoutEnforcement: mode, previousMode, receipt };
}

export interface CloseoutEnforcementScope {
  workspaceId: UUID;
  projectId?: UUID;
  sessionId?: UUID;
  actorId: UUID;
  surface: HookEventRecord["surface"];
  /**
   * A13 — the host identity a session re-key does not change (`transcript_path` / `cwd` off the
   * hook payload). Omitted → derived from this session's own persisted lifecycle receipts.
   */
  identity?: { transcriptPath?: string; cwd?: string };
  /** Now, for the identity-fallback window. Defaults to wall clock; tests pin it. */
  now?: string;
}

export interface CloseoutBlockDecision {
  blocked: boolean;
  reason?: string;
  loadedSkills?: string[];
}

// Same session AND same actor + surface. Deliberately the full triplet (mirrors
// host-integration.sameSessionActorSurface and skill-hint-runtime.matchesSessionScope, inlined
// here for the hook-bundle dependency budget): a shared `sessionId: undefined` across sibling
// actors must never cross-attribute loads — or blocks — between concurrent agents.
/**
 * The fields that place a hook event in one session: the scope every closeout scan matches on. Each
 * is compared for equality, so an absent `actorId`/`surface` matches only events that carry none
 * (the `collectSessionLoadedSkillSlugs` contract).
 */
export interface SessionHookScope {
  workspaceId: UUID;
  projectId?: UUID;
  sessionId?: UUID;
  actorId?: UUID;
  surface?: string;
}

function sameSessionScope(
  event: SessionHookScope,
  scope: SessionHookScope
): boolean {
  return event.workspaceId === scope.workspaceId &&
    (event.projectId ?? undefined) === (scope.projectId ?? undefined) &&
    (event.sessionId ?? undefined) === (scope.sessionId ?? undefined) &&
    event.actorId === scope.actorId &&
    event.surface === scope.surface;
}

/**
 * autoskill-0912 S4 / D11 — the READ-TIME load→work join for ONE loaded slug.
 *
 * This is the shape both renderers below consume: the Stop line the agent reads, and
 * `hub skill doctor`. It is computed on every read and **persisted nowhere**.
 *
 * HARD RULE (DESIGN §11 S4): the join "a load row plus any later receipt ⇒ an outcome" is the
 * mechanism this repository DELETED on 2026-07-11 (`host-integration.ts` — see the
 * `persistVerifiedReceiptSkillAttributions is GONE` note there): it made every loaded skill
 * promotable from a load plus an unrelated tool call, and the router loads `serai-agent-bootstrap`
 * in every single session. Nothing here may write an outcome row, an attribution row, or an
 * inferred `helped`. `helped` is not even a value this module can produce: the only verdicts it
 * reads back are the two the model alone owns (`misled`, `stale`) in {@link contradicted}.
 *
 * DEC0924-C-NEW-2 (2026-09-24) narrows what the rule forbids without reopening the door: the
 * harness now hands these facts to `planObservedCloseoutSkillEvidence` (the attribution module),
 * which records them as `evidenceKind: "observed"` rows — verdict-free, neutral, never v2, never a
 * `skill_outcome_events` row or a usage-counter bump, and superseded by any agent verdict. What
 * stays forbidden is the inference: a verdict, a rating, or promotable evidence from a load.
 */
export interface SessionSkillCloseoutFact {
  slug: string;
  /**
   * How the hub knows this slug was loaded — and therefore how much of the rest of this row is
   * anchored in time:
   *
   * - `observed` — a persisted hook event reported the slug (`metadata.loadedSkillNames`, the
   *   transcript scanner or a host report) and/or W0-4's attribution ledger carries a load row.
   *   There is a load BOUNDARY, so "work after the load" is an ordering claim.
   * - `declared` — the slug arrived only in THIS closeout's payload (`--loadedSkill`, `loadedSkillNames`
   *   on the call). The hub has the agent's word for it and no boundary, so the work window is the
   *   whole session and no failure is ever linked to it (see {@link linkedFailure}).
   */
  source: "observed" | "declared";
  /**
   * Durable load rows for `(session, skill)` when the attribution ledger is in the dataset (W0-4's
   * native-load writer plus the offer path), otherwise 1 for any slug this session loaded. Never an
   * event count — the transcript scanner re-reports the whole loaded set on every prompt, which
   * would inflate it. Round 1 of this lane returned 0 for a declared load, which printed
   * "loaded 0× · no work" for a session that had pushed a branch: a false claim, not an unknown.
   */
  loadedCount: number;
  /** Absent for a `declared` load: there is no observed boundary to report. */
  firstLoadAt?: string;
  /**
   * Governed work observed strictly AFTER this slug's first load, or — for a `declared` load with no
   * boundary — the session's governed work, counted from session start.
   *
   * OPTIONAL since autoskill-0912 S3/SKR-38: absent means the hub ran NO session scan for this slug
   * (the degraded reminder a sessionless / codex / hermes Stop gets, which used to hand-build a
   * literal `0` here and print "no work" as a fact about a session it had never read). Absent is
   * rendered "work unknown"; `0` keeps meaning a scan ran and found nothing after the load.
   */
  workAfterLoadCount?: number;
  firstWorkAfterLoadAt?: string;
  /** The first work RECEIPT in that window, so the rendered line cites something checkable. */
  workReceiptId?: UUID;
  /** An explicit rating that contradicts the observation. Only the model can assert these two. */
  contradicted?: "misled" | "stale";
  /**
   * A FAILED receipt after the load whose tool this skill's own text names (A10's linkage
   * predicate). The one condition that still earns a blocking Stop — so it is only ever set for an
   * `observed` load: without a boundary the hub cannot tell whether the failure came before or
   * after the skill was opened, and interrupting on a coin flip is worse than not interrupting.
   */
  linkedFailure?: { receiptId: UUID; toolName: string; at: string };
}

export interface SessionSkillCloseoutFacts {
  eligible: boolean;
  loadedSkills: string[];
  latestLoadAt?: string;
  workEvidenceAt?: string;
  facts: SessionSkillCloseoutFact[];
}

/** Back-compatible alias: the eligibility half callers already consume. */
export type SessionCloseoutEligibility = SessionSkillCloseoutFacts;

/**
 * Everything the join reads. `hookEvents`/`skillForgeObservations`/`receipts` are the bounded
 * session slice Supabase already supplies; `skills`, `skillOutcomeEvents` and
 * `skillAttributionEvents` are OPTIONAL so that slice keeps working — a missing source degrades a
 * fact to "unknown", never to a false claim.
 */
export type SessionSkillCloseoutDataset =
  Pick<HubDataset, "hookEvents" | "skillForgeObservations" | "receipts"> &
  Partial<Pick<HubDataset, "skills" | "skillOutcomeEvents" | "skillAttributionEvents">>;

function parsedTime(value: string | undefined): number | undefined {
  if (!value) return undefined;
  const time = Date.parse(value);
  return Number.isFinite(time) ? time : undefined;
}

/**
 * A10's linkage predicate: does the skill's own text NAME the provider tool that failed?
 *
 * This is the ONLY thing that can still interrupt a Stop, so it has to be genuinely narrow. A
 * length floor is not narrow enough — round 1 of this lane shipped a ≥5-character SUBSTRING match
 * and `Write` (5) is a substring of `rewrite`, `writes` and `overwrite`, so every skill whose body
 * said "rewrite the brief" linked to any failed `Write` call and earned a spurious hard block,
 * blaming an unrelated skill. Two rules close it:
 *
 *  1. **Separator-qualified only.** The name must carry a `.` or `_` — a provider-qualified tool
 *     (`github.push_branch`, `stripe.create_charge`, `mcp__provider__verb`). A bare host verb
 *     (`Write`, `Read`, `Bash`, `Grep`, `WebFetch`, `Task`) appears in ordinary prose and in nearly
 *     every procedural body, so matching it is the circularity S4 forbids, not a causal link.
 *  2. **Never the hub's own surface.** `hub_invoke_tool` and its siblings are named by nearly every
 *     Serai skill by construction (the doctrine mandates routing through them), so linking a failed
 *     governed invoke to "the skill that mentioned it" identifies nothing.
 *
 * Matching is word-bounded on both sides, so a longer identifier that merely contains the tool name
 * (`mygithub.push_branch`) does not link either.
 */
function skillTextNamesTool(text: string, toolName: string): boolean {
  const trimmed = toolName.trim().toLowerCase();
  if (!/[._]/u.test(trimmed)) return false;
  if (trimmed.startsWith("hub_") || trimmed.startsWith("hub.")) return false;
  const haystack = text.toLowerCase();
  const variants = new Set([trimmed, trimmed.replace(/_/gu, "."), trimmed.replace(/\./gu, "_")]);
  for (const variant of variants) {
    const escaped = variant.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
    if (new RegExp(`(^|[^a-z0-9])${escaped}([^a-z0-9]|$)`, "u").test(haystack)) return true;
  }
  return false;
}

function skillSearchText(skill: {
  name: string;
  description?: string;
  triggerReason?: string;
  draftContent?: string;
}): string {
  return [skill.name, skill.description, skill.triggerReason, skill.draftContent]
    .filter((part): part is string => typeof part === "string" && part.length > 0)
    .join("\n");
}

/**
 * The load boundaries the skill-attribution ledger already holds for this session, keyed by slug.
 *
 * Why this exists (autoskill-0912 S3 / W0-4#2): `metadata.loadedSkillNames` is populated only by
 * hook-observed loads (the claude-code transcript scanner and the PostToolUse capture, which since
 * LOADREG-F8 also sees Hermes `skill_view` and Codex shell reads of a SKILL.md), and BOTH
 * host-integration load writers funnel through `collectSessionLoadedSkillSlugs`, which is purely
 * names-driven — so a session whose load went through the hub (MCP, `hub skill get`) arrives with
 * an EMPTY loaded set. The writer those sessions DO reach is the serve-boundary
 * checkpoint (`skill-attribution.createSkillServeBoundaryCheckpoint`, live from `hub skill get` /
 * `skill use` and the MCP `hub_skill` tool), which mints a real `load` row. The closeout went silent
 * for exactly those sessions. Reading the rows invents nothing: a `load` row says the agent opened
 * the skill and carries its own `occurredAt` boundary. It stays a LOAD — no outcome, no application,
 * no `helped` (the mechanism deleted on 2026-07-11 must not return).
 *
 * Deliberately narrow — this is the FIRST reader to let an attribution row decide set MEMBERSHIP
 * (the pre-existing `loadRowCounts` below only adjusts a count for a slug already proven loaded), so
 * every gate the writer applied has to hold on the way back out:
 *  - no session id ⇒ no row key to be bounded by, so nothing is read at all;
 *  - **the row must belong to the closing actor** (`metadata.actorId`, which every load writer
 *    stamps — `skill-attribution.createSkillLoadAttributionEvent` folds it in unconditionally and the
 *    serve-boundary checkpoint sets it explicitly). Session ids are caller-supplied and only
 *    shape-validated, so without this gate actor B passing A's session id to `hook-stop` would get
 *    A's slugs named in B's line and receipt — and, on claude-code under `block_once`, a block off
 *    another actor's skill. A row with no actor is skipped: fail closed, not "probably fine";
 *  - **no pre-publication draft of another actor** — the writer gates every row with
 *    `isSkillLoadableByActor`, whose SEC-05A half makes a `candidate`/`draft`/`testing` skill
 *    readable only to its owner. This reader holds a bounded dataset and cannot resolve seats, so it
 *    refuses to name one unless the skill row's own `actorId` matches; `deprecated`/`archived` are
 *    never named either. Residual, documented: an audience that was widened at load time and
 *    narrowed afterwards is not re-checked here (that needs the viewer resolution this bounded read
 *    deliberately does not carry);
 *  - a `skillId` that does not resolve to an in-scope hub skill is skipped rather than named;
 *  - hook-event boundaries WIN (they carry the load receipt), so this only fills slugs the event
 *    stream never reported — and a ledger boundary carries the row's OWN receipt, so the load's
 *    receipt is excluded from the work window instead of being counted as work after the load.
 */
function sessionLedgerLoadBoundaries(
  dataset: SessionSkillCloseoutDataset,
  scope: CloseoutEnforcementScope
): Map<string, { time: number; value: string; receiptId?: UUID }> {
  const boundaries = new Map<string, { time: number; value: string; receiptId?: UUID }>();
  if (scope.sessionId === undefined) return boundaries;
  const rows = dataset.skillAttributionEvents ?? [];
  if (rows.length === 0) return boundaries;

  const slugBySkillId = new Map<UUID, string>();
  for (const skill of dataset.skills ?? []) {
    if (skill.workspaceId !== scope.workspaceId) continue;
    if (skill.projectId && skill.projectId !== scope.projectId) continue;
    if (!isLedgerNameableSkill(skill, scope)) continue;
    slugBySkillId.set(skill.id, slugifySkillName(skill.name));
  }

  for (const event of rows) {
    if (event.eventKind !== "load") continue;
    if (event.workspaceId !== scope.workspaceId) continue;
    if ((event.sessionId ?? undefined) !== scope.sessionId) continue;
    if (ledgerRowActorId(event) !== scope.actorId) continue;
    const slug = slugBySkillId.get(event.skillId);
    if (slug === undefined) continue;
    const value = event.occurredAt ?? event.createdAt;
    const time = parsedTime(value);
    if (time === undefined) continue;
    const receiptId = event.receiptIds.find((id): id is UUID => typeof id === "string" && id.length > 0);
    const existing = boundaries.get(slug);
    if (existing === undefined || time < existing.time) {
      boundaries.set(slug, { time, value, ...(receiptId ? { receiptId } : {}) });
    }
  }
  return boundaries;
}

/** The acting agent a load row was written for, or undefined when the row does not say. */
function ledgerRowActorId(event: { metadata?: Record<string, unknown> }): string | undefined {
  const actorId = event.metadata?.actorId;
  return typeof actorId === "string" && actorId.length > 0 ? actorId : undefined;
}

/**
 * SEC-05A, applied with the signals a bounded closeout read actually holds: a retired skill is never
 * named from a ledger row, and a pre-publication draft is named only when the row's skill is the
 * closing actor's own. Seat/crew audience resolution needs `resourceMarkings` plus a viewer, which
 * this dataset does not carry — so the unresolvable cases degrade to silence, never to a name.
 */
function isLedgerNameableSkill(
  skill: { status: SkillStatus; actorId?: UUID },
  scope: CloseoutEnforcementScope
): boolean {
  const statusClass = classifySkillPublicationStatus(skill.status);
  if (statusClass === "retired") return false;
  if (statusClass === "published") return true;
  return skill.actorId !== undefined && skill.actorId === scope.actorId;
}

/**
 * DEC0924-C-NEW-2 — receipts the closeout and rating paths mint ABOUT skills, not work done WITH
 * them. Before this, a preload-only Stop's own `hub_evaluate_skill_forge` receipt made the next Stop
 * read "work followed" for every earlier load, so the Stop line claimed work that never happened
 * and the observed evidence rows would have cited the hub's bookkeeping as the use boundary.
 */
const CLOSEOUT_BOOKKEEPING_TOOL_NAMES: ReadonlySet<string> = new Set(["hub_evaluate_skill_forge", "hub_skill_rate"]);

/**
 * The same principle for the host's own skill-load tool: loading skill B is not work done with
 * skill A. Live 2026-09-24, 24 of 257 fact-bearing closeouts cited a `Skill` load as the first
 * "work" after fable-orchestration's load (the router loads the next skill straight away). Matched
 * by the tool names `loadedSkillSourcesFromToolCall` treats as a native skill load, case-insensitive:
 * Claude Code's `skill` and Hermes's `skill_view` (LOADREG-F8). A `skill_view` of a linked reference
 * is reading skill material, not work either, so the name alone decides here.
 */
const NATIVE_SKILL_LOAD_TOOL_NAMES: ReadonlySet<string> = new Set(["skill", "skill_view"]);

function isSkillLoadToolName(toolName: string | undefined): boolean {
  return typeof toolName === "string" && NATIVE_SKILL_LOAD_TOOL_NAMES.has(toolName.trim().toLowerCase());
}

/** A slug's first load boundary in one session: the earliest hook event that reported it. */
export interface SessionSkillLoadBoundary {
  time: number;
  value: string;
  receiptId?: UUID;
}

/** This session's hook events, oldest first (ties by id); an unparseable time sorts last. */
function sortedSessionHookEvents(hookEvents: readonly HookEventRecord[], scope: SessionHookScope): HookEventRecord[] {
  return hookEvents
    .filter((event) => sameSessionScope(event, scope))
    .sort((left, right) =>
      (parsedTime(left.createdAt) ?? Number.POSITIVE_INFINITY) -
        (parsedTime(right.createdAt) ?? Number.POSITIVE_INFINITY) ||
      left.id.localeCompare(right.id)
    );
}

function firstSeenAtFromSessionEvents(sessionEvents: readonly HookEventRecord[]): Map<string, SessionSkillLoadBoundary> {
  const firstSeenAt = new Map<string, SessionSkillLoadBoundary>();
  const authored = new Set<string>();
  for (const event of sessionEvents) skillNameSlugsInto(event.metadata?.[AUTHORED_SKILL_NAMES_METADATA_KEY], authored);
  for (const event of sessionEvents) {
    const eventTime = parsedTime(event.createdAt);
    if (eventTime === undefined || !Array.isArray(event.metadata?.loadedSkillNames)) continue;
    const genuine = new Set<string>();
    if (authored.size) nonBodyReadLoadSlugsInto(event.metadata.loadedSkillNames, event.metadata.loadedSkillSources, genuine);
    for (const name of event.metadata.loadedSkillNames) {
      if (typeof name !== "string" || !name.trim()) continue;
      const slug = slugifySkillName(name);
      if (authored.has(slug) && !genuine.has(slug)) continue;
      if (!firstSeenAt.has(slug)) {
        firstSeenAt.set(slug, { time: eventTime, value: event.createdAt, receiptId: event.receiptId });
      }
    }
  }
  return firstSeenAt;
}

/**
 * B-LOAD-EVIDENCE-HARDEN (LOADREG-F12) — each loaded slug's first load boundary in the session: the
 * earliest hook event (ties broken by id) whose `metadata.loadedSkillNames` names it. For a
 * session-authored slug, only a genuine non-body load establishes that boundary; an earlier
 * authoring read never backdates use. The one scan
 * both the closeout facts ({@link resolveSessionCloseoutEligibility}) and the native load ledger
 * (`persistNativeSkillLoads`, which stamps a load row at this boundary rather than at the
 * UserPromptSubmit/Stop/PreCompact that observed it) read, so the two cannot disagree on when a
 * skill was loaded. Pure.
 */
export function sessionSkillFirstSeenAt(
  hookEvents: readonly HookEventRecord[],
  scope: SessionHookScope
): Map<string, SessionSkillLoadBoundary> {
  return firstSeenAtFromSessionEvents(sortedSessionHookEvents(hookEvents, scope));
}

/**
 * Hook-event metadata key naming the skills a PostToolUse AUTHORED — wrote, edited, patched or copied
 * onto their SKILL.md (LOADREG-F7). Stamped by the harness PostToolUse capture beside, never instead
 * of, `loadedSkillNames`.
 */
export const AUTHORED_SKILL_NAMES_METADATA_KEY = "authoredSkillNames";

function skillNameSlugsInto(value: unknown, out: Set<string>): void {
  if (!Array.isArray(value)) return;
  for (const name of value) {
    if (typeof name !== "string" || !name.trim()) continue;
    out.add(slugifySkillName(name));
  }
}

/** LOADREG-F7 — every slug a PostToolUse of this session stamped as authored. Pure. */
export function sessionAuthoredSkillSlugs(
  hookEvents: readonly (SessionHookScope & { metadata?: Record<string, unknown> })[],
  scope: SessionHookScope
): Set<string> {
  const slugs = new Set<string>();
  for (const event of hookEvents) {
    if (!sameSessionScope(event, scope)) continue;
    skillNameSlugsInto(event.metadata?.[AUTHORED_SKILL_NAMES_METADATA_KEY], slugs);
  }
  return slugs;
}

/**
 * Add to `loads` every slug one load report names through something other than a skill-body read: a
 * native skill tool, an explicit or transcript report, a hub load, or a name with no source at all
 * (a report that predates `loadedSkillSources`, or a projection that dropped them, counts as a load).
 */
function nonBodyReadLoadSlugsInto(names: unknown, sources: unknown, loads: Set<string>): void {
  const bodyRead = new Set<string>();
  if (Array.isArray(sources)) {
    for (const source of sources) {
      if (!source || typeof source !== "object" || Array.isArray(source)) continue;
      const record = source as Record<string, unknown>;
      const raw = typeof record.slug === "string" && record.slug.trim()
        ? record.slug
        : typeof record.name === "string" ? record.name : "";
      if (!raw.trim()) continue;
      const slug = slugifySkillName(raw);
      if (record.sourceKind === "skill_body_read") bodyRead.add(slug);
      else loads.add(slug);
    }
  }
  if (!Array.isArray(names)) return;
  for (const name of names) {
    if (typeof name !== "string" || !name.trim()) continue;
    const slug = slugifySkillName(name);
    if (!bodyRead.has(slug)) loads.add(slug);
  }
}

/**
 * LOADREG-F7 — the slugs a session must not count as LOADED: authored in the session (see
 * {@link AUTHORED_SKILL_NAMES_METADATA_KEY}) and reported only through skill-body reads. Agents must
 * Read a file before they Edit it, so editing a skill reads it first; that read is authoring, not use.
 * A native skill-tool load, an explicit/transcript report or a hub load of the same slug still counts,
 * as does a body read of a skill the session never wrote. The order does not matter: a read after the
 * edit (checking the result) is authoring too.
 *
 * `current` is the not-yet-persisted event's report, when the caller holds one.
 *
 * Bound, by design: nothing already minted is retracted. A load row or observed evidence written at a
 * UserPromptSubmit/Stop that fell between the Read and the Edit stays, and the closeout's ledger fill
 * (`sessionLedgerLoadBoundaries`) still names that slug from its row.
 */
export function sessionAuthoringOnlySkillSlugs(input: {
  hookEvents: readonly (SessionHookScope & { metadata?: Record<string, unknown> })[];
  scope: SessionHookScope;
  currentLoadedNames?: unknown;
  currentLoadedSources?: unknown;
}): Set<string> {
  const authored = sessionAuthoredSkillSlugs(input.hookEvents, input.scope);
  if (authored.size === 0) return authored;
  const loads = new Set<string>();
  nonBodyReadLoadSlugsInto(input.currentLoadedNames, input.currentLoadedSources, loads);
  for (const event of input.hookEvents) {
    if (!sameSessionScope(event, input.scope)) continue;
    nonBodyReadLoadSlugsInto(event.metadata?.loadedSkillNames, event.metadata?.loadedSkillSources, loads);
  }
  return new Set([...authored].filter((slug) => !loads.has(slug)));
}

/**
 * A turn-boundary Stop may ask for ratings only after the agent had a chance to apply the newest
 * loaded skill. The first event that reports a slug is its conservative load boundary; a later
 * PostToolUse observation or non-hook receipt is work evidence. Payload-only slugs are current-turn
 * loads and therefore remain ineligible until a later boundary. Explicit session-end transports can
 * set `genuineSessionEnd` to preserve mandatory closeout even when no later work was observable.
 *
 * Since autoskill-0912 W2-C this ALSO returns the per-slug read-time facts (`facts`) the Stop line
 * and `hub skill doctor` render. Same single scan — two renderers, one truth (the two answers drifted
 * once before; see the comment on {@link resolveSessionCloseoutEvidence}).
 */
export function resolveSessionCloseoutEligibility(input: {
  dataset: SessionSkillCloseoutDataset;
  scope: CloseoutEnforcementScope;
  payloadLoadedSkillNames?: readonly string[];
  genuineSessionEnd?: boolean;
}): SessionSkillCloseoutFacts {
  const sessionEvents = sortedSessionHookEvents(input.dataset.hookEvents, input.scope);
  const firstSeenAt = firstSeenAtFromSessionEvents(sessionEvents);
  // LOADREG-F7: reading a skill in order to edit it is authoring, not a load.
  for (const slug of sessionAuthoringOnlySkillSlugs({
    hookEvents: sessionEvents,
    scope: input.scope,
    currentLoadedNames: input.payloadLoadedSkillNames
  })) {
    firstSeenAt.delete(slug);
  }

  // The ledger fills only what the event stream never reported (see sessionLedgerLoadBoundaries).
  for (const [slug, boundary] of sessionLedgerLoadBoundaries(input.dataset, input.scope)) {
    if (!firstSeenAt.has(slug)) firstSeenAt.set(slug, boundary);
  }

  let payloadIntroducedLoad = false;
  for (const name of input.payloadLoadedSkillNames ?? []) {
    if (typeof name !== "string" || !name.trim()) continue;
    const slug = slugifySkillName(name);
    if (!firstSeenAt.has(slug)) payloadIntroducedLoad = true;
  }
  const loadedSkills = [...new Set([
    ...firstSeenAt.keys(),
    ...(input.payloadLoadedSkillNames ?? [])
      .filter((name): name is string => typeof name === "string" && name.trim().length > 0)
      .map((name) => slugifySkillName(name))
  ])].sort();
  if (loadedSkills.length === 0) return { eligible: false, loadedSkills, facts: [] };

  const loadReceiptIds = new Set(
    [...firstSeenAt.values()].map((entry) => entry.receiptId).filter((id): id is UUID => Boolean(id))
  );
  // Receipts that record a skill LOAD (the host Skill tool): never work, and neither is the
  // PostToolUse observation minted from the same call (it cites the hook receipt).
  const skillLoadReceiptIds = new Set<UUID>([
    ...sessionEvents
      .filter((event) => event.eventName === "PostToolUse" && isSkillLoadToolName(event.toolName) && event.receiptId)
      .map((event) => event.receiptId as UUID),
    ...input.dataset.receipts
      .filter((receipt) => isSkillLoadToolName(receipt.toolName))
      .map((receipt) => receipt.id)
  ]);
  // Work evidence, kept as (time, receiptId?) pairs so a per-slug line can cite the receipt the
  // agent can actually look up instead of only a timestamp.
  const workEvidence: Array<{ time: number; receiptId?: UUID }> = ([
    ...sessionEvents
      .filter((event) => event.eventName === "PostToolUse" && !isSkillLoadToolName(event.toolName))
      .map((event) => ({ time: parsedTime(event.createdAt), receiptId: event.receiptId })),
    ...input.dataset.skillForgeObservations
      .filter((observation) =>
        observation.workspaceId === input.scope.workspaceId &&
        (observation.projectId ?? undefined) === (input.scope.projectId ?? undefined) &&
        observation.sessionId === input.scope.sessionId &&
        observation.actorId === input.scope.actorId &&
        observation.surface === input.scope.surface &&
        observation.eventName === "PostToolUse" &&
        !observation.sourceReceiptIds.some((id) => skillLoadReceiptIds.has(id))
      )
      .map((observation) => ({ time: parsedTime(observation.createdAt), receiptId: undefined })),
    ...input.dataset.receipts
      .filter((receipt) =>
        receipt.workspaceId === input.scope.workspaceId &&
        (receipt.projectId ?? undefined) === (input.scope.projectId ?? undefined) &&
        receipt.sessionId === input.scope.sessionId &&
        receipt.actorId === input.scope.actorId &&
        !loadReceiptIds.has(receipt.id) &&
        !receipt.toolName.startsWith("hub_hook_") &&
        !CLOSEOUT_BOOKKEEPING_TOOL_NAMES.has(receipt.toolName) &&
        !skillLoadReceiptIds.has(receipt.id)
      )
      .map((receipt) => ({ time: parsedTime(receipt.completedAt ?? receipt.startedAt), receiptId: receipt.id }))
  ] as Array<{ time: number | undefined; receiptId?: UUID }>)
    .flatMap((entry) => (entry.time === undefined ? [] : [{ time: entry.time, ...(entry.receiptId ? { receiptId: entry.receiptId } : {}) }]))
    .sort((left, right) => left.time - right.time);

  const facts = buildSessionSkillCloseoutFacts({
    dataset: input.dataset,
    scope: input.scope,
    loadedSkills,
    firstSeenAt,
    loadReceiptIds,
    workEvidence
  });

  if (input.genuineSessionEnd === true) return { eligible: true, loadedSkills, facts };
  if (payloadIntroducedLoad || firstSeenAt.size === 0) return { eligible: false, loadedSkills, facts };

  const latestLoad = [...firstSeenAt.values()].sort((left, right) => right.time - left.time)[0];
  if (!latestLoad) return { eligible: false, loadedSkills, facts };
  const firstWorkAt = workEvidence.find((entry) => entry.time > latestLoad.time)?.time;
  return {
    eligible: firstWorkAt !== undefined,
    loadedSkills,
    latestLoadAt: latestLoad.value,
    ...(firstWorkAt !== undefined ? { workEvidenceAt: new Date(firstWorkAt).toISOString() } : {}),
    facts
  };
}

/** Same scan, named for the renderers. A pure read: it appends nothing to any store. */
export function resolveSessionSkillCloseoutFacts(input: {
  dataset: SessionSkillCloseoutDataset;
  scope: CloseoutEnforcementScope;
  payloadLoadedSkillNames?: readonly string[];
  genuineSessionEnd?: boolean;
}): SessionSkillCloseoutFacts {
  return resolveSessionCloseoutEligibility(input);
}

function buildSessionSkillCloseoutFacts(input: {
  dataset: SessionSkillCloseoutDataset;
  scope: CloseoutEnforcementScope;
  loadedSkills: readonly string[];
  firstSeenAt: Map<string, { time: number; value: string; receiptId?: UUID }>;
  loadReceiptIds: ReadonlySet<UUID>;
  workEvidence: ReadonlyArray<{ time: number; receiptId?: UUID }>;
}): SessionSkillCloseoutFact[] {
  const { scope } = input;
  // Slug → the in-scope hub skill rows that carry it (global everywhere, project rows only inside
  // their own project) — the same audience-free scope the load ledger uses for resolution.
  const skillsBySlug = new Map<string, Array<{
    id: UUID;
    name: string;
    description?: string;
    triggerReason?: string;
    draftContent?: string;
  }>>();
  for (const skill of input.dataset.skills ?? []) {
    if (skill.workspaceId !== scope.workspaceId) continue;
    if (skill.projectId && skill.projectId !== scope.projectId) continue;
    const slug = slugifySkillName(skill.name);
    if (!input.loadedSkills.includes(slug)) continue;
    const bucket = skillsBySlug.get(slug);
    if (bucket) bucket.push(skill);
    else skillsBySlug.set(slug, [skill]);
  }

  const sessionFailures = input.dataset.receipts
    .filter((receipt) =>
      receipt.workspaceId === scope.workspaceId &&
      (receipt.projectId ?? undefined) === (scope.projectId ?? undefined) &&
      receipt.sessionId === scope.sessionId &&
      receipt.actorId === scope.actorId &&
      receipt.status === "failed" &&
      !input.loadReceiptIds.has(receipt.id) &&
      !receipt.toolName.startsWith("hub_hook_")
    )
    .map((receipt) => ({
      id: receipt.id,
      toolName: receipt.toolName,
      at: receipt.completedAt ?? receipt.startedAt,
      time: parsedTime(receipt.completedAt ?? receipt.startedAt)
    }))
    .filter((entry): entry is { id: UUID; toolName: string; at: string; time: number } => entry.time !== undefined)
    .sort((left, right) => left.time - right.time);

  const loadRowCounts = new Map<UUID, number>();
  for (const event of input.dataset.skillAttributionEvents ?? []) {
    if (event.eventKind !== "load") continue;
    if (event.workspaceId !== scope.workspaceId) continue;
    if ((event.sessionId ?? undefined) !== scope.sessionId) continue;
    loadRowCounts.set(event.skillId, (loadRowCounts.get(event.skillId) ?? 0) + 1);
  }

  return input.loadedSkills.map((slug) => {
    const load = input.firstSeenAt.get(slug);
    const candidates = skillsBySlug.get(slug) ?? [];
    const ledgerLoads = candidates.reduce((total, skill) => total + (loadRowCounts.get(skill.id) ?? 0), 0);
    // Contract item 1: W0-4's load rows when present, the declaration otherwise. A slug in
    // `loadedSkills` WAS loaded — by a hook event, by the ledger, or by the agent's own payload —
    // so the honest count is never 0. Only the BOUNDARY is unknown for a declared load, and the
    // window below widens to the whole session rather than collapsing to "no work".
    const source: SessionSkillCloseoutFact["source"] = load ? "observed" : "declared";
    const loadedCount = ledgerLoads > 0 ? ledgerLoads : 1;
    const after = load
      ? input.workEvidence.filter((entry) => entry.time > load.time)
      : [...input.workEvidence];
    const firstWork = after[0];
    const firstWorkReceipt = after.find((entry) => entry.receiptId !== undefined)?.receiptId;

    const skillIds = new Set(candidates.map((skill) => skill.id));
    let contradicted: "misled" | "stale" | undefined;
    for (const event of input.dataset.skillOutcomeEvents ?? []) {
      if (event.workspaceId !== scope.workspaceId) continue;
      if ((event.sessionId ?? undefined) !== scope.sessionId) continue;
      if (!skillIds.has(event.skillId)) continue;
      if (event.outcome !== "misled" && event.outcome !== "stale") continue;
      // `misled` outranks `stale`: it is the stronger correction.
      if (event.outcome === "misled" || contradicted === undefined) contradicted = event.outcome;
    }

    let linkedFailure: SessionSkillCloseoutFact["linkedFailure"];
    if (load && candidates.length > 0) {
      const text = candidates.map((skill) => skillSearchText(skill)).join("\n");
      const failure = sessionFailures.find((entry) =>
        entry.time > load.time && skillTextNamesTool(text, entry.toolName)
      );
      if (failure) linkedFailure = { receiptId: failure.id, toolName: failure.toolName, at: failure.at };
    }

    return {
      slug,
      source,
      loadedCount,
      ...(load ? { firstLoadAt: load.value } : {}),
      workAfterLoadCount: after.length,
      ...(firstWork ? { firstWorkAfterLoadAt: new Date(firstWork.time).toISOString() } : {}),
      ...(firstWorkReceipt ? { workReceiptId: firstWorkReceipt } : {}),
      ...(contradicted ? { contradicted } : {}),
      ...(linkedFailure ? { linkedFailure } : {})
    };
  });
}

/** The longest a rendered closeout line may be before it is split per slug. */
export const SKILL_CLOSEOUT_LINE_MAX_CHARS = 160;

/**
 * The same ceiling in bytes. `SKILL_CLOSEOUT_LINE_MAX_CHARS` counts UTF-16 code units, which is the
 * right budget for a slug line but undercounts a line carrying a non-ASCII separator — the inbox
 * line's em dash is three bytes. Both are checked so the budget cannot be widened by punctuation.
 */
export const SKILL_CLOSEOUT_LINE_MAX_BYTES = 160;

/**
 * The ONE sentence that tells the agent what to do — and it is never "rate everything".
 *
 * The hub records what it observed; the agent's only job is to CONTRADICT it when a skill actually
 * misled it or was stale. Deliberately carries no JSON array, no `helped`, and no scope flags: every
 * id in an example is an id a future agent believes is required (L3 §5), and the four-choice
 * placeholder array is the ~300-character ceremony this replaces.
 */
export const SKILL_CLOSEOUT_CORRECTION_LINE =
  'correct it only if wrong: hub skill rate <slug> misled|stale --why "<text>"; no skill: hub skill forge --noSkillReason "<one sentence, 20+ chars>"';

/**
 * The same sentence for a transport that has no shell. `hub_hook_event` already accepts both fields,
 * so the MCP correction names the tool and the two verdicts the agent owns — and still never shows a
 * prefilled array or `helped`.
 */
export const SKILL_CLOSEOUT_CORRECTION_LINE_MCP =
  'correct it only if wrong: call hub_hook_event with skillOutcomes naming the slug and misled or stale; no skill: pass noSkillReason instead.';

function shortReceiptId(receiptId: string): string {
  return receiptId.length > 12 ? `${receiptId.slice(0, 10)}…` : receiptId;
}

function closeoutFactSegment(fact: SessionSkillCloseoutFact): string {
  const loaded = fact.loadedCount > 1 ? `loaded ${fact.loadedCount}×` : "loaded";
  // An absent count is an UNKNOWN, never a zero: nothing scanned this session's work, so the line
  // says so instead of asserting the session did nothing (autoskill-0912 S3/SKR-38).
  const work = fact.workAfterLoadCount === undefined
    ? "work unknown"
    : fact.workAfterLoadCount === 0
      ? "no work"
      : fact.workReceiptId
        ? `work followed (${shortReceiptId(fact.workReceiptId)})`
        : "work followed";
  const parts = [fact.slug, loaded, work];
  if (fact.contradicted) parts.push(`you rated it ${fact.contradicted}`);
  else if (fact.linkedFailure) parts.push(`${fact.linkedFailure.toolName} failed after the load`);
  return `${parts[0]} ${parts.slice(1).join(" · ")}`;
}

/**
 * Renderer A — the Stop line. One `skills:` line while it fits in
 * {@link SKILL_CLOSEOUT_LINE_MAX_CHARS}, one line per loaded slug when it does not, then the single
 * correction sentence for the caller's transport. Never prints `helped`, never prints a JSON array,
 * never prints a scope flag. Both Stop channels — the blocking decision and the non-blocking
 * reminder — render through this one function.
 */
export function renderSessionSkillCloseoutLines(
  facts: readonly SessionSkillCloseoutFact[],
  options: { transport?: "cli" | "mcp" } = {}
): string[] {
  if (facts.length === 0) return [];
  // Each per-slug segment is bounded too, not just the joined form: a pathological slug must not
  // produce a line over budget once the joined form has already been split.
  const segments = facts.map((fact) => {
    const segment = closeoutFactSegment(fact);
    const room = SKILL_CLOSEOUT_LINE_MAX_CHARS - "skills: ".length;
    return segment.length <= room ? segment : `${segment.slice(0, room - 1)}…`;
  });
  const joined = `skills: ${segments.join(" | ")}`;
  const lines = joined.length <= SKILL_CLOSEOUT_LINE_MAX_CHARS
    ? [joined]
    : segments.map((segment) => `skills: ${segment}`);
  return [
    ...lines,
    options.transport === "mcp" ? SKILL_CLOSEOUT_CORRECTION_LINE_MCP : SKILL_CLOSEOUT_CORRECTION_LINE
  ];
}

/**
 * The Stop line's own copy of the prefilled save. The full brief lives in
 * `skill-forge/lesson-layer.ts`, but this module is on the slim `@serai/core/hook` closure and that
 * closure is at its pinned ceiling (`apps/cli/test/hook-import-graph.test.ts`), so importing the
 * brief here would buy one string with one more module on every governed tool call. The two copies
 * are pinned equal by `packages/core/test/skill-lesson-brief.test.ts` instead.
 */
function skillInboxSaveCommand(slug: string): string {
  return `hub skill save ${slug} --contentFile -`;
}

export interface SkillInboxStopLineOptions {
  workspaceId: UUID;
  projectId?: UUID;
  /**
   * Durable clusters, for the evidence join. A row carries its `clusterId` but not the counts, and
   * parsing them back out of the human `detail` string would make the ranking depend on prose.
   * Absent → every row ranks as zero-evidence and recency decides.
   */
  clusters?: readonly SkillForgeCluster[];
}

interface RankedSkillInboxRow {
  row: SkillImprovementRecommendation;
  observationCount: number;
  sessionCount: number;
  loadedThisSession: boolean;
}

function skillInboxRowInScope(
  row: SkillImprovementRecommendation,
  scope: { workspaceId: UUID; projectId?: UUID }
): boolean {
  if (row.workspaceId !== scope.workspaceId) return false;
  if (row.scope === "global") return row.projectId === undefined;
  return Boolean(row.projectId && scope.projectId && row.projectId === scope.projectId);
}

/**
 * Renderer C — the cluster inbox line (autoskill-0912 §13 N23).
 *
 * `buildSkillForgeImprovementQueue` has projected crossed-the-floor Forge clusters into
 * `skill_improvements` since it shipped, and nothing has ever read them back (L1 T34): the rows
 * accumulate in an inbox no Stop, no hook, and no agent surface renders. This is the consumer, and
 * it is deliberately ONE line.
 *
 * Ranked by evidence — most observations, then most distinct sessions, then most recently
 * refreshed — with the loaded set as the last tiebreak only, so a session that already has the
 * target's body in context gets offered that one when two rows are otherwise identical.
 *
 * Read-only by construction: it takes rows and clusters, and returns strings. Renders nothing when
 * no OPEN row is in scope, and nothing (rather than a truncated, unrunnable command) when a
 * pathological slug would push the line past the closeout budget.
 *
 * A proposal row for a NEW skill (no `skillId`) whose name has a forbidden shape
 * ({@link isNoiseSkillCandidateName}: a hook event summary, a tool name, prompt text, a task id) is
 * neither offered nor counted, whatever its evidence (FORGE-NOISE-0925: the line offered
 * `hub skill save posttooluse-tool-bash` in every session). A row that targets an existing skill
 * carries that skill's real name and is never judged by its shape (review F1).
 */
export function renderSkillInboxStopLine(
  facts: readonly SessionSkillCloseoutFact[],
  inboxRows: readonly SkillImprovementRecommendation[],
  options: SkillInboxStopLineOptions
): string[] {
  const open = inboxRows.filter((row) =>
    row.status === "open" && skillInboxRowInScope(row, options) && !(!row.skillId && isNoiseSkillCandidateName(row.skillName)));
  if (open.length === 0) return [];
  const clusterById = new Map((options.clusters ?? []).map((cluster) => [cluster.id, cluster]));
  const loadedSlugs = new Set(facts.map((fact) => fact.slug));
  const ranked: RankedSkillInboxRow[] = open.map((row) => {
    const cluster = row.clusterId ? clusterById.get(row.clusterId) : undefined;
    return {
      row,
      observationCount: cluster?.observationCount ?? 0,
      sessionCount: cluster?.sessionCount ?? 0,
      loadedThisSession: loadedSlugs.has(slugifySkillName(row.skillName))
    };
  });
  ranked.sort((left, right) =>
    right.observationCount - left.observationCount ||
    right.sessionCount - left.sessionCount ||
    right.row.updatedAt.localeCompare(left.row.updatedAt) ||
    Number(right.loadedThisSession) - Number(left.loadedThisSession) ||
    left.row.id.localeCompare(right.row.id)
  );
  const top = ranked[0]!;
  const line = `skills: ${open.length} cluster(s) ready — ${skillInboxSaveCommand(slugifySkillName(top.row.skillName))}`;
  // Both budgets: the existing renderer counts code units, and an em dash costs three bytes.
  if (line.length > SKILL_CLOSEOUT_LINE_MAX_CHARS) return [];
  if (new TextEncoder().encode(line).length > SKILL_CLOSEOUT_LINE_MAX_BYTES) return [];
  return [line];
}

/**
 * Stop hook-event metadata key naming the slugs this session was asked to confirm a repair for
 * (FU1, wave-vq-0924). A slug on any earlier Stop of the session spends that skill's ask.
 */
export const SKILL_REPAIR_CONFIRMATION_ASKED_METADATA_KEY = "skillRepairConfirmationAsked";

/** At most this many skills are asked about on one Stop; the rest wait for a later Stop. */
export const SKILL_REPAIR_CONFIRMATION_MAX_ASKS_PER_STOP = 3;

/**
 * True for a gardener row that waits on ratings to confirm a repair: a skill-targeted row (a
 * `skillId`, no `clusterId`) that the resolve closed while its low-effectiveness source was
 * verified `pending-outcome-window`. The same three filters the gardener's deferred reconcile
 * applies before it reads the ratings since the repair; pinned against the real
 * resolve → rate → confirm loop in `skill-gardener.test.ts` so the two cannot drift apart.
 */
export function isAwaitingRepairConfirmation(row: SkillImprovementRecommendation): boolean {
  if (row.status !== "resolved") return false;
  if (!row.skillId || row.clusterId) return false;
  return row.sources.some((source) =>
    source.kind === "low-effectiveness" && source.verification?.result === "pending-outcome-window");
}

/**
 * When the repair a gardener row awaits confirmation of was opened: its pending low-effectiveness
 * verification, else the resolve, else the row's last update. The single definition the starved-
 * repair alarm (`skill-adoption`) and {@link skillRepairConfirmationKey} share.
 */
export function repairOpenedAt(row: SkillImprovementRecommendation): string {
  const pending = row.sources.find((source) =>
    source.kind === "low-effectiveness" && source.verification?.result === "pending-outcome-window");
  return pending?.verification?.checkedAt ?? row.resolvedAt ?? row.updatedAt;
}

/**
 * B-SKILLEV-ASK-CAP — which repair an ask is about: `<row id>:<repairOpenedAt>`. A new resolve that
 * leaves the row awaiting again moves the key, so the ignored-ask count starts over.
 */
export function skillRepairConfirmationKey(row: SkillImprovementRecommendation): string {
  return `${row.id}:${repairOpenedAt(row)}`;
}

/**
 * B-SKILLEV-ASK-CAP (operator decision 2026-09-25, Coach rule 3): after this many ignored asks — asks
 * whose session got no agent verdict for the skill — an actor is not asked about the same repair
 * again. Counted per (actor, skill, repair key).
 */
export const SKILL_REPAIR_CONFIRMATION_MAX_IGNORED_ASKS = 2;

/**
 * Skill usage metadata key holding the per-actor ask history:
 * `{ [actorId]: { repairKey, asks: [{ sessionId, askedAt }] } }`. Usage metadata is jsonb that the
 * Stop closeout unit already writes, so the history needs no table or column; the hook-event marker
 * cannot carry it, because the hook window holds a Stop only for hours.
 */
export const SKILL_REPAIR_CONFIRMATION_ASKS_USAGE_KEY = "repairConfirmationAsks";

/** The newest asks kept per (skill, actor). */
export const SKILL_REPAIR_CONFIRMATION_ASK_HISTORY_LIMIT = 5;

export interface SkillRepairAskEntry {
  sessionId: string;
  askedAt: string;
}

export interface SkillRepairAskHistory {
  repairKey: string;
  asks: SkillRepairAskEntry[];
}

function skillRepairAskHistoryFrom(value: unknown): SkillRepairAskHistory | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const record = value as Record<string, unknown>;
  if (typeof record.repairKey !== "string" || !record.repairKey) return undefined;
  const asks = Array.isArray(record.asks)
    ? record.asks.flatMap((ask): SkillRepairAskEntry[] => {
        if (!ask || typeof ask !== "object" || Array.isArray(ask)) return [];
        const entry = ask as Record<string, unknown>;
        return typeof entry.sessionId === "string" && entry.sessionId && typeof entry.askedAt === "string"
          ? [{ sessionId: entry.sessionId, askedAt: entry.askedAt }]
          : [];
      })
    : [];
  return { repairKey: record.repairKey, asks };
}

/** Every actor's well-formed ask history on a usage record; malformed entries are dropped. */
export function skillRepairAskHistories(
  record: Pick<SkillUsageRecord, "metadata"> | undefined
): Record<string, SkillRepairAskHistory> {
  const raw = record?.metadata?.[SKILL_REPAIR_CONFIRMATION_ASKS_USAGE_KEY];
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const histories: Record<string, SkillRepairAskHistory> = {};
  for (const [actorId, value] of Object.entries(raw as Record<string, unknown>)) {
    const history = skillRepairAskHistoryFrom(value);
    if (history) histories[actorId] = history;
  }
  return histories;
}

/** One actor's ask history on a skill's usage record, or undefined when it has none. Pure. */
export function skillRepairAskHistory(
  record: Pick<SkillUsageRecord, "metadata"> | undefined,
  actorId: UUID
): SkillRepairAskHistory | undefined {
  return skillRepairAskHistories(record)[actorId];
}

/** The gardener's own scope rule: a global or project-less row is visible to every project. */
function repairScopeVisible(
  resource: { workspaceId: UUID; projectId?: UUID; scope?: string },
  scope: { workspaceId: UUID; projectId?: UUID }
): boolean {
  if (resource.workspaceId !== scope.workspaceId) return false;
  if (resource.scope === "global" || !resource.projectId) return true;
  return Boolean(scope.projectId && resource.projectId === scope.projectId);
}

export interface SkillRepairConfirmationAsk {
  slug: string;
  skillId: UUID;
}

/**
 * Every rendered ask starts with this, so a renderer that has to shrink the Stop reminder (the
 * Claude Code token-cap collapse) can keep the ask instead of dropping it unseen.
 */
export const SKILL_REPAIR_CONFIRMATION_LINE_PREFIX = "repaired skill awaits a verdict";

/**
 * An agent verdict row in the attribution ledger: a `verified_outcome` that is not the hub's own
 * observed row. Mirrors `isObservedSkillEvidence` in the attribution module, which this hook-bundle
 * module may not import; both read the same two labels.
 */
function isAgentVerdictAttributionRow(event: SkillAttributionEvent): boolean {
  if (event.eventKind !== "verified_outcome") return false;
  return event.metadata?.evidenceKind !== "observed" && event.metadata?.evidenceModel !== "closeout-observed.v1";
}

/**
 * The repair key of every skill a visible gardener row is awaiting confirmation for. When two rows
 * await the same skill, the most recently opened repair (then the larger row id) names it.
 */
export function awaitingRepairConfirmationKeys(
  skillImprovements: readonly SkillImprovementRecommendation[],
  scope: { workspaceId: UUID; projectId?: UUID }
): Map<UUID, string> {
  const newest = new Map<UUID, SkillImprovementRecommendation>();
  for (const row of skillImprovements) {
    if (!isAwaitingRepairConfirmation(row) || !repairScopeVisible(row, scope)) continue;
    const current = newest.get(row.skillId!);
    if (
      !current ||
      repairOpenedAt(row).localeCompare(repairOpenedAt(current)) > 0 ||
      (repairOpenedAt(row) === repairOpenedAt(current) && row.id.localeCompare(current.id) > 0)
    ) {
      newest.set(row.skillId!, row);
    }
  }
  return new Map([...newest].map(([skillId, row]) => [skillId, skillRepairConfirmationKey(row)]));
}

/**
 * FU1 (wave-vq-0924, operator decision GO) — the verdicts the Stop may ask for.
 *
 * The observed closeout writes evidence, never a rating, so a repaired skill whose confirmation
 * needs ratings since the repair (`outcomeConfirmMinRatings` from two or more sessions) would wait
 * forever in a hub whose agents owe no ratings call. This returns the skills to ask about on this
 * Stop, ordered by slug and capped at {@link SKILL_REPAIR_CONFIRMATION_MAX_ASKS_PER_STOP}, and only
 * those for which every guard holds:
 *
 * - the gardener is awaiting that skill's repair confirmation ({@link isAwaitingRepairConfirmation});
 * - the hub OBSERVED the load and governed work after it (`source: "observed"`,
 *   `workAfterLoadCount > 0`) — a skill that was merely loaded has nothing to confirm;
 * - the agent has not already rated it in this session, or contradicted it;
 * - no earlier Stop of this session names its slug under
 *   {@link SKILL_REPAIR_CONFIRMATION_ASKED_METADATA_KEY}: at most one ask per (session, skill),
 *   made at the first Stop where the skill qualifies (review D4) — not only at the session's first
 *   closeout, since domain skills usually load mid-session;
 * - given the closing actor and usage records, this actor has not ignored
 *   {@link SKILL_REPAIR_CONFIRMATION_MAX_IGNORED_ASKS} earlier asks about the same repair in other
 *   sessions (B-SKILLEV-ASK-CAP): an ask the agent answered with any verdict does not count, a new
 *   repair key starts over, and another actor's history is its own.
 *
 * Pure: returns the asks, writes nothing. Rendering, delivery, the marker and the usage-metadata
 * ask history belong to the caller.
 */
export function resolveSkillRepairConfirmationAsks(input: {
  facts: readonly SessionSkillCloseoutFact[];
  skills: readonly SkillCandidate[];
  skillImprovements: readonly SkillImprovementRecommendation[];
  skillOutcomeEvents: readonly SkillOutcomeEvent[];
  /**
   * The attribution ledger. Its agent-verdict `verified_outcome` rows also count as "already rated",
   * so a runtime that does not hydrate `skill_outcome_events` still sees the session's ratings.
   */
  skillAttributionEvents?: readonly SkillAttributionEvent[];
  /** Earlier hook events; this filters them to the session itself. */
  priorHookEvents: readonly HookEventRecord[];
  /** Asked slugs a cross-process point read found beyond `priorHookEvents` (review G1). */
  alreadyAskedSlugs?: readonly string[];
  /**
   * B-SKILLEV-ASK-CAP — the closing actor and the skills' usage records. With both, a skill this
   * actor was already asked about, under the same repair, in {@link SKILL_REPAIR_CONFIRMATION_MAX_IGNORED_ASKS}
   * other sessions that gave no verdict is not asked about again. Without them, no cap applies.
   */
  actorId?: UUID;
  skillUsage?: readonly SkillUsageRecord[];
  scope: { workspaceId: UUID; projectId?: UUID; sessionId?: UUID };
}): SkillRepairConfirmationAsk[] {
  const { workspaceId, sessionId } = input.scope;
  // Without a session there is no "once per session" to bound the ask with.
  if (!sessionId) return [];
  const alreadyAsked = new Set<string>([
    ...repairAskedSlugsFromHookEvents(input.priorHookEvents, { workspaceId, sessionId }),
    ...(input.alreadyAskedSlugs ?? [])
  ]);
  const awaitingKeys = awaitingRepairConfirmationKeys(input.skillImprovements, input.scope);
  if (awaitingKeys.size === 0) return [];
  const verdictSkillIdsBySession = (forSession: UUID): Set<UUID> => {
    const inSession = (event: { workspaceId: UUID; sessionId?: UUID }) =>
      event.workspaceId === workspaceId && (event.sessionId ?? undefined) === forSession;
    return new Set([
      ...input.skillOutcomeEvents.filter(inSession).map((event) => event.skillId),
      ...(input.skillAttributionEvents ?? [])
        .filter((event) => inSession(event) && isAgentVerdictAttributionRow(event))
        .map((event) => event.skillId)
    ]);
  };
  const ratedThisSession = verdictSkillIdsBySession(sessionId);
  // An earlier ask was ignored when its session holds no agent verdict for a same-slug skill. A
  // verdict outside the hydrated rows is invisible, so the ask counts as ignored: fewer asks.
  const ignoredAsks = (history: SkillRepairAskHistory, sameSlugIds: ReadonlySet<UUID>): number =>
    history.asks.filter((ask) =>
      ask.sessionId !== sessionId &&
      ![...verdictSkillIdsBySession(ask.sessionId)].some((skillId) => sameSlugIds.has(skillId))
    ).length;
  const asks: SkillRepairConfirmationAsk[] = [];
  for (const fact of input.facts) {
    if (alreadyAsked.has(fact.slug)) continue;
    if (fact.source !== "observed") continue;
    if (fact.workAfterLoadCount === undefined || fact.workAfterLoadCount <= 0) continue;
    if (fact.contradicted) continue;
    const named = input.skills.filter((skill) =>
      skill.status !== "archived" &&
      repairScopeVisible(skill, input.scope) &&
      slugifySkillName(skill.name) === fact.slug);
    if (named.some((skill) => ratedThisSession.has(skill.id))) continue;
    const target = named.find((skill) => awaitingKeys.has(skill.id));
    if (!target) continue;
    if (input.actorId && input.skillUsage) {
      const usage = input.skillUsage.find((record) => record.workspaceId === workspaceId && record.skillId === target.id);
      const history = skillRepairAskHistory(usage, input.actorId);
      if (
        history !== undefined &&
        history.repairKey === awaitingKeys.get(target.id) &&
        ignoredAsks(history, new Set(named.map((skill) => skill.id))) >= SKILL_REPAIR_CONFIRMATION_MAX_IGNORED_ASKS
      ) {
        continue;
      }
    }
    asks.push({ slug: fact.slug, skillId: target.id });
  }
  asks.sort((left, right) => left.slug.localeCompare(right.slug) || left.skillId.localeCompare(right.skillId));
  return asks.slice(0, SKILL_REPAIR_CONFIRMATION_MAX_ASKS_PER_STOP);
}

/**
 * Renderer D — the repair-confirmation ask (FU1), one line per skill
 * {@link resolveSkillRepairConfirmationAsks} picked. The only closeout line that names `helped`: an
 * optional verdict, not a debt, so it says "only if you used it" and never blocks. Renders nothing rather than a
 * truncated, unrunnable command when a pathological slug would push it past the closeout budget.
 */
export function renderSkillRepairConfirmationLines(
  slug: string,
  options: { transport?: "cli" | "mcp" } = {}
): string[] {
  const line = options.transport === "mcp"
    ? `${SKILL_REPAIR_CONFIRMATION_LINE_PREFIX} (only if you used it): hub_skill_rate slug ${slug}, outcome helped|neutral|misled|stale`
    : `${SKILL_REPAIR_CONFIRMATION_LINE_PREFIX} (only if you used it): hub skill rate ${slug} helped|neutral|misled|stale`;
  if (line.length > SKILL_CLOSEOUT_LINE_MAX_CHARS) return [];
  if (new TextEncoder().encode(line).length > SKILL_CLOSEOUT_LINE_MAX_BYTES) return [];
  return [line];
}

/**
 * Renderer B — `hub skill doctor`. Same facts, audit shape (S4's "loaded 12× · governed work
 * followed 11× · contradicted 0×"). Exported from core so the doctor and the Stop line can never
 * answer the same question differently; the CLI renderer wiring belongs to the `skill doctor` verb.
 */
export function renderSkillCloseoutFactsReport(facts: readonly SessionSkillCloseoutFact[]): string[] {
  if (facts.length === 0) return ["skills: none loaded in this session"];
  return facts.map((fact) => {
    const parts = [
      `loaded ${fact.loadedCount}×`,
      fact.workAfterLoadCount === undefined
        ? "governed work unknown"
        : `governed work followed ${fact.workAfterLoadCount}×`,
      `contradicted ${fact.contradicted ? 1 : 0}×`
    ];
    if (fact.contradicted) parts.push(`rated ${fact.contradicted}`);
    if (fact.linkedFailure) {
      parts.push(`${fact.linkedFailure.toolName} failed after the load (${shortReceiptId(fact.linkedFailure.receiptId)})`);
    }
    return `${fact.slug}: ${parts.join(" · ")}`;
  });
}

/** The one condition that still earns a blocking Stop: a named tool failed and nobody rated it. */
export function unratedLinkedFailures(
  facts: readonly SessionSkillCloseoutFact[]
): SessionSkillCloseoutFact[] {
  return facts.filter((fact) => fact.linkedFailure !== undefined && fact.contradicted === undefined);
}

function profileAppliesToCloseoutScope(profile: AgentHarnessProfile, scope: CloseoutEnforcementScope): boolean {
  if (!profile.enabled) return false;
  if (profile.workspaceId !== scope.workspaceId) return false;
  if (profile.projectId !== undefined && profile.projectId !== scope.projectId) return false;
  if (profile.surface !== "all" && profile.surface !== scope.surface) return false;
  return true;
}

function closeoutScopeHasLiveDogfoodMode(dataset: HubDataset, scope: CloseoutEnforcementScope, now = new Date().toISOString()): boolean {
  const profile = dataset.harnessProfiles.find((item) =>
    profileAppliesToCloseoutScope(item, scope) && item.rules.mode === "dogfood"
  );
  if (!profile) return false;
  const profileScope = profile.projectId ? "project" : "workspace";
  const liveDogfoodPresets = dataset.toolTrustPresets.filter((preset) => {
    const metadata = preset.metadata as { seraiMode?: unknown; modeName?: unknown } | undefined;
    return (
      metadata?.seraiMode === true &&
      metadata.modeName === "dogfood" &&
      preset.workspaceId === scope.workspaceId &&
      preset.scope === profileScope &&
      (preset.projectId ?? undefined) === (profile.projectId ?? undefined) &&
      (preset.surface === undefined || preset.surface === scope.surface) &&
      (!preset.expiresAt || Date.parse(preset.expiresAt) > Date.parse(now))
    );
  });
  return liveDogfoodPresets.length > 0;
}

/**
 * The pure block decision for a claude-code Stop. Blocks iff ALL of:
 *   - the workspace mode is "block_once" (payload/settings malformations resolve to "remind"),
 *   - the surface is claude-code (Codex and MCP have no blocking-stop channel),
 *   - the harness is not already re-firing after a block (`stop_hook_active` — guard 1),
 *   - no prior same-session event carries the blocked marker (guard 2),
 *   - the session demonstrably loaded skills (same-session hook-event metadata ∪ payload —
 *     Claude Code's native Stop payload carries no loaded_skill_names, so store evidence is
 *     the primary source),
 *   - and no outcomes were rated (payload skillOutcomes ∪ same-session skill outcome events).
 *
 * Pure over the dataset snapshot: callers stamp the marker + render the block themselves.
 */
export function resolveCloseoutBlockDecision(input: {
  dataset: HubDataset;
  scope: CloseoutEnforcementScope;
  payloadLoadedSkillNames?: readonly string[];
  payloadSkillOutcomes?: readonly unknown[];
  stopHookActive?: boolean;
  mode?: SkillCloseoutEnforcementMode;
  sessionSignals?: SessionCloseoutSignals;
  genuineSessionEnd?: boolean;
  /** Resolved by the caller (it holds the harness profile); omitted → stage off, no ask appended. */
  testingStage?: TestingStageConfig;
}): CloseoutBlockDecision {
  const configuredMode = configuredCloseoutEnforcementMode(input.dataset, input.scope.workspaceId);
  const mode = input.mode ?? configuredMode ?? (closeoutScopeHasLiveDogfoodMode(input.dataset, input.scope) ? "block_once" : "remind");
  if (mode !== "block_once") return { blocked: false };
  if (input.scope.surface !== "claude-code") return { blocked: false };
  if (input.stopHookActive === true) return { blocked: false };
  // Without a session identity there is no bounded "once per session" block budget.
  if (input.scope.sessionId === undefined) return { blocked: false };
  if (
    input.sessionSignals?.authoritative === true &&
    (
      input.sessionSignals.blockedMarkerPresent ||
      input.sessionSignals.satisfiedMarkerPresent ||
      input.sessionSignals.ratedOutcomesPresent
    )
  ) {
    return { blocked: false };
  }

  // Same session-keyed evidence the reminder consults (resolveSessionCloseoutEvidence): the session
  // already spent its block, or already paid the debt. Surface-agnostic on purpose — a marker
  // written under a drifted surface detection still bounds this budget.
  const storedEvidence = resolveSessionCloseoutEvidence(input.dataset, {
    workspaceId: input.scope.workspaceId,
    sessionId: input.scope.sessionId,
    projectId: input.scope.projectId,
    // A13: a mid-run session re-key must not buy a second ceremony, and must not buy a second
    // block either — the budget follows the run, not the id the harness happened to mint.
    ...(input.scope.identity
      ? {
          identityFallback: {
            actorId: input.scope.actorId,
            surface: input.scope.surface,
            ...input.scope.identity
          }
        }
      : {}),
    ...(input.scope.now ? { now: input.scope.now } : {})
  });
  if (storedEvidence.blockedMarkerPresent || sessionCloseoutSatisfied(storedEvidence)) return { blocked: false };

  const ratedByPayload = Array.isArray(input.payloadSkillOutcomes) && input.payloadSkillOutcomes.length > 0;
  if (ratedByPayload) return { blocked: false };

  const eligibility = resolveSessionCloseoutEligibility({
    dataset: input.dataset,
    scope: input.scope,
    payloadLoadedSkillNames: input.payloadLoadedSkillNames,
    genuineSessionEnd: input.genuineSessionEnd
  });
  if (!eligibility.eligible) return { blocked: false };
  const slugs = eligibility.loadedSkills;
  // autoskill-0912 D11/S4: the closeout is no longer a ceremony the agent owes. The hub records
  // what it observed (stampObservedCloseout), so "loaded but unrated" is NOT a reason to block —
  // the old block demanded a ~300-character `--skillOutcomes '[…]'` JSON array for skills the
  // router had loaded on the agent's behalf, and it fired twice in one live session (E10).
  //
  // ONE condition survives: a loaded skill whose own named tool FAILED after the load, with no
  // rating. That is the only signal the hub cannot observe — whether the skill misled the agent —
  // and the only case where interrupting is cheaper than guessing.
  const failures = unratedLinkedFailures(eligibility.facts);
  if (failures.length === 0) return { blocked: false };
  const failureHead = failures
    .map((fact) => `${fact.slug} → ${fact.linkedFailure?.toolName ?? "a named tool"} failed`)
    .join("; ");
  const reason = [
    `Serai closeout owed: a skill you loaded names a tool that then failed (${failureHead}). Say whether the skill was wrong.`,
    ...renderSessionSkillCloseoutLines(eligibility.facts),
    "This re-fires only until a rating or closeout for this session is recorded."
  ].join("\n");
  // Internal-testing stage: piggyback the "log your friction" ask on a Stop that is ALREADY
  // blocking for closeout. It costs no extra interruption, and it lands at the one moment the
  // agent is doing session-end bookkeeping anyway. A missing note never blocks on its own —
  // spending the session's single Stop block on a scratchpad note would cost more than it earns.
  // G105: pass the actor too — without it the helper's sessionless branch returns 0 outright,
  // so a genuinely sessionless hook could never see the notes the agent just wrote.
  const snapshotTestingStageNotes = countTestingStageNotesForSession(input.dataset, {
    workspaceId: input.scope.workspaceId,
    sessionId: input.scope.sessionId,
    actorId: input.scope.actorId
  });
  const testingStageCloseout = renderTestingStageCloseout(input.testingStage ?? TESTING_STAGE_OFF, {
    // Point reads are positive-only: they can safely lift a stale zero to one, but never claim an
    // exact count. That is enough to prevent the false "logged no hub feedback" assertion.
    notesThisSession: Math.max(
      snapshotTestingStageNotes,
      input.sessionSignals?.testingStageNotePresent === true ? 1 : 0
    ),
    transport: testingStageTransportForSurface(input.scope.surface)
  });
  return {
    blocked: true,
    reason: testingStageCloseout ? `${reason}\n\n${testingStageCloseout}` : reason,
    loadedSkills: slugs
  };
}
