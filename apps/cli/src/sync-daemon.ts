import { createHash } from "node:crypto";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  statSync,
  unlinkSync,
  watch,
  writeFileSync
} from "node:fs";
import { homedir } from "node:os";
import nativePath, { dirname, join } from "node:path";
import {
  acquireDaemonLock,
  assertDaemonOwnership,
  audienceIsBroader,
  createEmptyDataset,
  createRetrievalEmbeddingProvider,
  buildMem0MemorySearchRequest,
  DEFAULT_SYNC_SCOPE_REFRESH_TTL_MS,
  drainFailureSearchOutbox,
  drainOutbox,
  findResourceMarking,
  getRuntimeSupabaseClient,
  groupScopesByWorkspace,
  hasSupabaseRuntimeEnv,
  isDemoFixtureSyncScope,
  mergeMem0SearchHits,
  mirrorSnapshotContractHash,
  MIRROR_PROJECTION_VERSION,
  MIRROR_SYNC_REFRESH_SECTIONS,
  isDaemonLive,
  isAgentSurface,
  isMirrorCarryForwardFacet,
  isUnknownAudienceMarking,
  loadMirrorSnapshot,
  MIRROR_CARRY_FORWARD_FACET_COLLECTIONS,
  mirrorCarryForwardFacetsNotRefreshed,
  mirrorRefreshRequiredSections,
  NON_HYDRATED_WRITE_TABLES,
  outboxPendingDepth,
  persistMirrorSnapshot,
  pruneStaleSyncScopes,
  readFailureSearchOutboxRecords,
  readMirrorSnapshotStaleFacets,
  readMirrorSnapshotSyncedAt,
  readSyncState,
  readSyncScopeRegistry,
  recordSyncCycleResult,
  recordSyncCycleStart,
  refreshDaemonHeartbeat,
  refreshSectionsForSupabaseTable,
  releaseDaemonLock,
  removeSyncScopes,
  resolveMem0Connection,
  resolveMem0CredentialOnStore,
  resolveResourceMarking,
  resolveWorkspaceTuning,
  RetrievalEmbeddingTextMemo,
  SearchableRecordRedactionMemo,
  SupabaseHubStore,
  withSupabaseRequestPriority,
  SUPABASE_REFRESH_SECTIONS_BY_TABLE,
  syncLockPath,
  tryWithPathLockAsync,
  expandSemanticInvalidationSections,
  upsertSyncScope,
  writeSyncState,
  type AgentSurface,
  type ContextSource,
  type DaemonLockHandle,
  type DocumentRecord,
  type DrainOutboxResult,
  type EmbeddingProvider,
  type EmbeddingRequest,
  type FailureSearchOutboxRecord,
  type HubDataset,
  type HubTuning,
  type HubStore,
  type MirrorScope,
  type MirrorSnapshotFile,
  type MirrorStaleFacet,
  type ResourceMarking,
  type RetrievalMaintenanceRunResult,
  type ShareableResourceKind,
  type SupabaseRefreshSectionName,
  type SyncScope,
  type SyncScopeRegistryEntry,
  type WriteDaemonHeartbeatResult
} from "@serai/core";
import { agentConfigDir, daemonLogPath, daemonPidfilePath, listAgentConfigs, readAgentConfig, syncScopeRegistryPath } from "./agent-config.js";
import { resolveCommandSurface } from "./surface-resolution.js";
import { computeSyncDaemonBuildStamp } from "./sync-daemon-build.js";
import {
  describeSyncDaemonSuccessorRefusal,
  respawnSyncDaemonAfterBuildChange,
  syncDaemonSuccessorSpawnRefusal,
  type SyncDaemonSuccessorRefusal
} from "./sync-daemon-ensure.js";
import { codexUserSkillRoot } from "./onboard.js";
import {
  embeddingCacheHeaderForProvider,
  embeddingSyncIntervalMsFromEnv,
  embeddingSyncDiagnosticSummary,
  makeEmbeddingRowFetcher,
  syncScopeEmbeddings,
  type EmbeddingQueryClient,
  type EmbeddingSyncOutcome
} from "./embedding-sync.js";
import { fetchMem0SearchHits } from "./mem0-host.js";

// Persistent local-first sync daemon (ADR adr-local-first-hook-sync-v1 §8, phase
// P2). One long-lived process per box, spawned detached + single-flighted by the
// hooks, that multiplexes every enrolled scope: it drains each scope's outbox
// (local→cloud) and pulls a fresh project-scoped snapshot (cloud→local) on a
// Realtime nudge or a TTL safety net. It supersedes P1's per-hook one-shot
// `sync-tick` — the hook now only registers its scope and ensures the daemon is up.
// The passive supervision primitives (registry, pidfile, drain) live in @serai/core;
// the loop, Realtime socket, timers, and process signals live here (host owns cadence).

// Realtime sync-bus wire contract. MUST match the broadcaster
// (supabase/migrations/*hub_sync_bus* → realtime.broadcast_changes into this topic)
// and the other subscriber (apps/web/lib/sync/sync-map.ts: hubSyncChannelName +
// HUB_SYNC_EVENT). The daemon maps each payload table to the smallest refresh
// section set, failing open to a full refresh only when the table is genuinely
// unknown; ambiguous own echoes are deferred to the next TTL reconciliation.
const HUB_SYNC_CHANNEL_PREFIX = "hub:workspace:";
const HUB_SYNC_EVENT = "hub_change";

function hubSyncChannelName(workspaceId: string): string {
  return `${HUB_SYNC_CHANNEL_PREFIX}${workspaceId}`;
}

// Push and unbroadcast-facet poll cadence; degraded Realtime also reconciles on this tick.
// This is the work cadence, separate from liveness: a cycle can take
// minutes under Supabase degradation, so it must never be the thing that proves the
// daemon alive (that was the 2026-07-04 pile-up: liveness was bound to this interval,
// leaving a ≥30s dead-reading window every cycle that any hook fire respawned into).
export const DEFAULT_SYNC_DAEMON_CYCLE_INTERVAL_MS = 120_000;
export const DEFAULT_SYNC_DAEMON_RECONCILE_INTERVAL_MS = 30 * 60_000;

export const MIN_SYNC_DAEMON_CADENCE_MS = 30_000;
export const MAX_SYNC_DAEMON_CADENCE_MS = 2 ** 31 - 1;

/** Reject unsafe timer values: Node turns an overflowing interval into a 1ms loop. */
export function syncDaemonCadences(env: NodeJS.ProcessEnv = process.env,
  warn: (message: string) => void = console.warn): { ttlMs: number; reconcileIntervalMs: number } {
  const cadence = (name: string, fallback: number): number => {
    const raw = env[name];
    if (raw === undefined || raw.trim() === "") return fallback;
    const value = Number(raw);
    if (Number.isInteger(value) && value >= MIN_SYNC_DAEMON_CADENCE_MS && value <= MAX_SYNC_DAEMON_CADENCE_MS) return value;
    warn(`[serai] ${name} must be an integer in [${MIN_SYNC_DAEMON_CADENCE_MS}, ${MAX_SYNC_DAEMON_CADENCE_MS}]; using ${fallback}ms`);
    return fallback;
  };
  return {
    ttlMs: cadence("SERAI_SYNC_DAEMON_PUSH_INTERVAL_MS", DEFAULT_SYNC_DAEMON_CYCLE_INTERVAL_MS),
    reconcileIntervalMs: cadence("SERAI_SYNC_DAEMON_RECONCILE_INTERVAL_MS", DEFAULT_SYNC_DAEMON_RECONCILE_INTERVAL_MS)
  };
}

// Effective trigger inventory: 20260724120000_statement_level_sync_broadcast.sql.
// A facet with even ONE uncovered table needs polling; another table's broadcast cannot prove
// that uncovered table changed. The recovery test checks this inventory against the migration.
export const SYNC_DAEMON_BROADCAST_TABLES: ReadonlySet<string> = new Set([
  "tool_call_receipts", "tool_invocation_attempts", "approval_requests", "approval_consumptions",
  "workflow_tasks", "workflow_live_items", "workflow_schedules", "runs",
  "run_events", "delegation_messages", "sessions", "documents",
  "document_revisions", "memories", "facts", "context_sources",
  "goal_profiles", "goal_resource_links", "skill_candidates", "skill_packages",
  "skill_forge_reviews", "skill_improvements", "health_score_snapshots", "resource_versions",
  "checkpoints", "agent_identities", "agent_registrations", "soul_profiles",
  "soul_events", "seat_profiles", "seat_profile_events", "seat_templates",
  "workspaces", "workspace_setup_progress", "projects", "workspace_members",
  "owner_elevation_grants", "integration_connections", "mcp_connections", "extension_catalog_entries",
  "workspace_extension_installs", "tool_catalog_entries", "tool_trust_presets", "capability_recipes",
  "capability_recipe_versions", "recipe_run_plans", "trigger_registrations", "inbound_events",
]);
export const SYNC_DAEMON_POLL_SECTIONS: readonly SupabaseRefreshSectionName[] = boundedMirrorRefreshSections(
  ["approvals", ...Object.entries(SUPABASE_REFRESH_SECTIONS_BY_TABLE)
    .filter(([table]) => !SYNC_DAEMON_BROADCAST_TABLES.has(table))
    .flatMap(([, sections]) => [...sections])]
);

// Liveness cadence: the daemon refreshes its pidfile heartbeat on THIS independent
// interval, decoupled from the work cycle above, so a healthy-but-idle or mid-slow-
// cycle daemon never reads stale. INVARIANT (coherent with core's
// DEFAULT_HEARTBEAT_TTL_MS): this interval must sit comfortably below the TTL so
// several beats fit inside the liveness window (30s beat ≪ 90s TTL ⇒ ~3 beats,
// tolerating a couple of missed beats before a still-running daemon is declared
// dead). Pinned by the constants-coherence test in the sync-daemon suites.
export const DEFAULT_HEARTBEAT_INTERVAL_MS = 30_000;

// On SIGTERM/SIGINT the daemon stops timers + releases the pidfile immediately, but an
// in-flight cycle wedged on a Supabase socket can keep the event loop alive for minutes.
// After graceful stop we arm an unref'd fallback timer: if the loop hasn't drained by
// then, force-exit. Unref'd so a clean shutdown never waits on it (it fires only while
// something else — the wedged socket — is still holding the loop open).
const DEFAULT_FORCE_EXIT_GRACE_MS = 2_000;
/** Review F4: a changed build must hold this long before the daemon hands over to a successor. */
export const DEFAULT_SYNC_DAEMON_BUILD_CHANGE_SETTLE_MS = 60_000;

/**
 * A cycle still in flight after this long is hung, not slow: a healthy cycle takes about a minute,
 * and the push phase is bounded by its drain budget. The heartbeat keeps beating through a hung
 * cycle, so without this the daemon looks alive while it drains nothing. On 2026-09-24 a cycle
 * hung after its drain and refresh at 14:44Z and nothing drained for 95 minutes. The watchdog stops
 * the daemon the way SIGTERM does (release the pidfile, then force-exit after the grace) and then
 * spawns its successor itself through the contained spawn the build handover uses, so the shared
 * spawn-window cap bounds a successor that hangs again. Sessions with `SERAI_SYNC_DAEMON=0` never
 * supervise, so waiting for a supervisor left the daemon down for 84 min on 2026-09-25. When that
 * spawn is refused, a hook or session-start with daemon supervision enabled, or the keepalive
 * wrapper, is the fallback. It stays well under the 30 min push-wedge threshold that makes hooks
 * replace the daemon.
 *
 * Cycle age is measured on the monotonic clock (`performance.now()`), which, like libuv's timers,
 * stops while the machine sleeps. A wall-clock age would make every lid-close during a cycle look
 * like a hang on wake and stop a healthy daemon.
 *
 * The watchdog counts total cycle age, not progress. A first cycle on a fresh host that pulls a
 * large embedding backlog over a slow link can legitimately run past it; its pages are durable, so
 * the next daemon resumes where it stopped.
 */
export const DEFAULT_SYNC_CYCLE_WATCHDOG_MS = 20 * 60_000;
const DEFAULT_SYNC_LOG_MAX_BYTES = 5 * 1024 * 1024;

/**
 * SYNCDAEMON-0924-WEDGE. Retrieval maintenance and embedding sync are best-effort work that awaits
 * the network once per binding (maintenance) or scope (embeddings). Each await races this budget:
 * a run still pending when it expires is abandoned (it cannot be cancelled, so it keeps running in
 * the background), the cycle records `timed out` and moves on, and later cycles skip that binding
 * or scope until the abandoned run settles, so the work never runs twice at once. Both defaults sit
 * well under the {@link DEFAULT_SYNC_CYCLE_WATCHDOG_MS} watchdog, so one stuck run ends that
 * phase instead of the whole daemon.
 */
export const DEFAULT_SYNC_MAINTENANCE_TIMEOUT_MS = 5 * 60_000;
export const DEFAULT_SYNC_EMBEDDING_TIMEOUT_MS = 5 * 60_000;
export const MIN_SYNC_PHASE_TIMEOUT_MS = 1_000;
/** Half the watchdog: a phase budget at or past the watchdog could never fire first. */
export const MAX_SYNC_PHASE_TIMEOUT_MS = DEFAULT_SYNC_CYCLE_WATCHDOG_MS / 2;

export interface SyncPhaseTimeouts {
  maintenanceMs: number;
  embeddingMs: number;
}

/** `SERAI_SYNC_MAINTENANCE_TIMEOUT_MS` / `SERAI_SYNC_EMBEDDING_TIMEOUT_MS`, validated like the cadences. */
export function syncDaemonPhaseTimeouts(env: NodeJS.ProcessEnv = process.env,
  warn: (message: string) => void = console.warn): SyncPhaseTimeouts {
  const budget = (name: string, fallback: number): number => {
    const raw = env[name];
    if (raw === undefined || raw.trim() === "") return fallback;
    const value = Number(raw);
    if (Number.isInteger(value) && value >= MIN_SYNC_PHASE_TIMEOUT_MS && value <= MAX_SYNC_PHASE_TIMEOUT_MS) return value;
    warn(`[serai] ${name} must be an integer in [${MIN_SYNC_PHASE_TIMEOUT_MS}, ${MAX_SYNC_PHASE_TIMEOUT_MS}]; using ${fallback}ms`);
    return fallback;
  };
  return {
    maintenanceMs: budget("SERAI_SYNC_MAINTENANCE_TIMEOUT_MS", DEFAULT_SYNC_MAINTENANCE_TIMEOUT_MS),
    embeddingMs: budget("SERAI_SYNC_EMBEDDING_TIMEOUT_MS", DEFAULT_SYNC_EMBEDDING_TIMEOUT_MS)
  };
}

/**
 * Deadline for each Gemini embed request the daemon's retrieval maintenance issues. The shared
 * provider leaves document batches unbounded (a caller budget owns them), so without this a hung
 * request would keep an abandoned maintenance run, and with it the binding's single-flight slot,
 * pending forever. Well under {@link DEFAULT_SYNC_MAINTENANCE_TIMEOUT_MS}.
 */
export const SYNC_DAEMON_EMBED_REQUEST_TIMEOUT_MS = 60_000;

/** The retrieval embedding provider the daemon's store embeds with: the shared one, each request bounded. */
export function syncDaemonRetrievalEmbeddingProvider(env: NodeJS.ProcessEnv = process.env): EmbeddingProvider {
  return withEmbedRequestDeadline(createRetrievalEmbeddingProvider(env), SYNC_DAEMON_EMBED_REQUEST_TIMEOUT_MS);
}

/**
 * Give every `embed` / `embedBatch` call its own `timeoutMs` deadline, combined with any caller
 * signal. The Gemini provider aborts its fetch on a request signal, so this bounds the request
 * without a provider option (which would grow the shared core bundle for one host). A plain wrapper
 * keeps `name` and `defaultModel`, the way the query-cache wrapper does. Embed batches reach a
 * provider already chunked to one HTTP request each, so a call's deadline is the request's.
 */
export function withEmbedRequestDeadline(provider: EmbeddingProvider, timeoutMs: number): EmbeddingProvider {
  const bounded = async <T>(run: (deadline: AbortSignal) => Promise<T>): Promise<T> => {
    const controller = new AbortController();
    const timer = setTimeout(
      () => controller.abort(new Error(`retrieval embed request exceeded ${timeoutMs}ms deadline`)),
      timeoutMs
    );
    try {
      return await run(controller.signal);
    } finally {
      clearTimeout(timer);
    }
  };
  const withDeadline = (input: EmbeddingRequest, deadline: AbortSignal): EmbeddingRequest =>
    ({ ...input, signal: input.signal ? AbortSignal.any([input.signal, deadline]) : deadline });
  const wrapped: EmbeddingProvider = {
    name: provider.name,
    defaultModel: provider.defaultModel,
    embed: (input) => bounded((deadline) => provider.embed(withDeadline(input, deadline)))
  };
  if (provider.embedBatch) {
    const embedBatch = provider.embedBatch.bind(provider);
    wrapped.embedBatch = (inputs) => bounded((deadline) => embedBatch(inputs.map((input) => withDeadline(input, deadline))));
  }
  return wrapped;
}

/**
 * SYNCDAEMON-0924-WEDGE. What a cycle is awaiting right now, and how long each phase took. The
 * 09-24 hang (95 min, 5,767 pending) left only `cycle request` and the absent `cycle scopes=` line,
 * so nothing said where it stopped. The cycle enters a named phase at each await boundary; the
 * watchdog names the open phase, and the cycle summary lists every phase's milliseconds.
 */
export interface SyncCyclePhaseTracker {
  /** Close the open phase and open `name`. Re-entering a phase adds to its total. */
  enter(name: string): void;
  /** Close the open phase without opening another. */
  end(): void;
  /** Forget every phase: a new cycle begins. */
  reset(): void;
  /** The open phase and how long it has been open. */
  current(): { name: string; elapsedMs: number } | undefined;
  /** Milliseconds per phase in first-entered order, the open phase counted up to now. */
  durations(): Array<[name: string, ms: number]>;
}

export function createSyncCyclePhaseTracker(nowMs: () => number = () => performance.now()): SyncCyclePhaseTracker {
  const totals = new Map<string, number>();
  let open: { name: string; startedAtMs: number } | undefined;
  const close = (): void => {
    if (!open) return;
    totals.set(open.name, (totals.get(open.name) ?? 0) + Math.max(0, nowMs() - open.startedAtMs));
    open = undefined;
  };
  return {
    enter(name: string): void {
      close();
      if (!totals.has(name)) totals.set(name, 0);
      open = { name, startedAtMs: nowMs() };
    },
    end: close,
    reset(): void {
      totals.clear();
      open = undefined;
    },
    current() {
      return open ? { name: open.name, elapsedMs: Math.max(0, nowMs() - open.startedAtMs) } : undefined;
    },
    durations() {
      const elapsed = open ? Math.max(0, nowMs() - open.startedAtMs) : 0;
      return [...totals].map(([name, ms]): [string, number] => [name, ms + (open?.name === name ? elapsed : 0)]);
    }
  };
}

/** `phasesMs=drain:12,refresh:ws/proj:340,…` for the cycle summary line (log text only). */
export function formatSyncCyclePhaseDurations(phases: SyncCyclePhaseTracker): string {
  const entries = phases.durations();
  return entries.length ? ` phasesMs=${entries.map(([name, ms]) => `${name}:${Math.round(ms)}`).join(",")}` : "";
}

// Abandoned-but-still-running best-effort work, keyed by the runner that started it (one runner
// per daemon) and then by binding or scope. A run leaves the map only when it settles.
const pendingBestEffortRuns = new WeakMap<object, Map<string, Promise<void>>>();

type BestEffortRun<T> =
  | { status: "settled"; value: T }
  | { status: "timed-out" }
  | { status: "still-running" };

/**
 * Await `start()` for at most `timeoutMs`, single-flighted on (`owner`, `key`). A rejection inside
 * the budget propagates. A run past the budget is abandoned, never awaited again, and keeps its
 * slot until it settles, so the next cycle reports `still-running` instead of starting a second one.
 */
async function runBestEffortWithTimeout<T>(
  owner: object,
  key: string,
  timeoutMs: number,
  start: () => Promise<T>
): Promise<BestEffortRun<T>> {
  let pending = pendingBestEffortRuns.get(owner);
  if (!pending) {
    pending = new Map();
    pendingBestEffortRuns.set(owner, pending);
  }
  if (pending.has(key)) return { status: "still-running" };
  const slots = pending;
  const run = (async () => start())();
  const settled: Promise<void> = run.then(() => undefined, () => undefined).then(() => {
    if (slots.get(key) === settled) slots.delete(key);
  });
  slots.set(key, settled);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timedOut = new Promise<"timed-out">((resolve) => {
    timer = setTimeout(() => resolve("timed-out"), timeoutMs);
  });
  try {
    const winner = await Promise.race([run.then((value): BestEffortRun<T> => ({ status: "settled", value })), timedOut]);
    return winner === "timed-out" ? { status: "timed-out" } : winner;
  } finally {
    clearTimeout(timer);
  }
}

const DEFAULT_SCOPE_MAX_AGE_MS = 3_600_000;
const DEFAULT_IDLE_EXIT_CYCLES = 3;
const REALTIME_DEBOUNCE_MS = 600;
const SELF_ECHO_SUPPRESSION_WINDOW_MS = 2_000;
const STALE_SCOPE_TTL_MULTIPLIER = 3;

function errMsg(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function errorClass(error: unknown): string {
  if (error instanceof Error && error.name.trim()) return error.name;
  return typeof error;
}

/**
 * The network-store shape the daemon drives: a HubStore that can also pull
 * (`refresh`, workspace-wide) and durably push (`flush`). `SupabaseHubStore`
 * satisfies it; tests pass a real in-memory store extended with these two methods.
 */
export type SyncDaemonStore = HubStore & {
  refresh(
    input: { workspaceId?: string; projectId?: string },
    options?: {
      sections?: SupabaseRefreshSectionName[];
      degradeOnError?: boolean;
      requiredSections?: SupabaseRefreshSectionName[];
    }
  ): Promise<unknown>;
  flush(options?: { signal?: AbortSignal }): Promise<unknown>;
  /** Facets the most recent refresh degraded instead of failing (`SupabaseHubStore` sets it). */
  readonly lastHydrationDegrade?: { readonly facets: readonly SupabaseRefreshSectionName[] } | undefined;
};

/**
 * Retrieval-index maintenance for one refresh binding (gptpro-0916 W-36-17). This is the repair/GC
 * pass the context read used to await inline; the daemon hosts it because the daemon is the only
 * process that already holds a freshly hydrated dataset for the binding and can afford the cost.
 * Keyed by binding, not by cacheDir: two mirrors of the same workspace/project share one pass.
 */
export type RetrievalMaintenanceRunner = (
  binding: { workspaceId: string; projectId?: string; tuning?: HubTuning }
) => Promise<RetrievalMaintenanceRunResult>;

export interface SyncCycleScopeResult {
  scope: SyncScope;
  drained?: DrainOutboxResult;
  pushedTables?: string[];
  persisted: boolean;
  /** Another binding owns the store; defer this binding to the next TTL without reporting failure. */
  refreshSkipped?: boolean;
  /**
   * LOADREG-D7: another process (`hub sync-tick`, an outbox triage or DLQ re-drive) held this
   * scope's sync lock, so the cycle neither drained nor persisted it. Retried next cycle; not a failure.
   */
  syncLockBusy?: boolean;
  /** Facets this scope's snapshot carried forward from its previous snapshot instead of refreshing. */
  staleFacets?: MirrorStaleFacet[];
  error?: string;
  embeddings?: EmbeddingSyncOutcome;
  failureSearch?: FailureSearchSyncOutcome;
  retrievalMaintenance?: RetrievalMaintenanceRunResult;
}

export interface SyncCycleResult {
  scopes: number;
  workspaces: number;
  pushed: number;
  persisted: number;
  /** Distinct facets some persisted snapshot carried forward this cycle, sorted. */
  degradedFacets?: string[];
  embeddingsPulled: number;
  failureSearches: number;
  failureSearchMerged: number;
  pushedTables?: string[];
  /** Actual written tables grouped by the workspace whose outbox produced them. */
  pushedTablesByWorkspace?: Record<string, string[]>;
  results: SyncCycleScopeResult[];
  errors: string[];
}

export interface FailureSearchSyncOutcome {
  searched: number;
  merged: number;
  skipped: number;
  deferred: boolean;
  errors: Array<{ seq: number; toolName: string; error: string }>;
}

/**
 * Fair replay slice. Every scope with queued work gets one slice per round, and no scope gets a
 * second slice before every other backlogged scope has had its first.
 */
export const DAEMON_MAX_RECORDS_PER_SCOPE_DRAIN = 100;

/**
 * Wall-clock budget for the push phase of one cycle, measured from its start. The first round (one
 * slice per scope) and later rounds share this deadline. Every slice fits the remaining record
 * ceiling. The deadline gates new slices and cancels one in flight (deferred, not failed), except
 * the progress-floor slice, which keeps core's normal per-batch flush timeout.
 *
 * A single slice cap made the drain lose to the inflow: on 2026-09-24 one 100-record slice took
 * about 19 s against the live backend, so one scope drained about 100 records per ~55 s cycle while
 * ~18 hooking sessions kept appending, and the backlog grew from 1,454 to about 1,990.
 */
export const DAEMON_DRAIN_TIME_BUDGET_MS = 30_000;

/** Ceiling on records replayed per cycle across all scopes, whatever the clock says. */
export const DAEMON_MAX_RECORDS_PER_CYCLE_DRAIN = 2_000;

export interface SyncDrainBudget {
  /** Records per scope per slice. Default {@link DAEMON_MAX_RECORDS_PER_SCOPE_DRAIN}. */
  sliceRecords?: number;
  /** Push-phase deadline, including the first round. Default {@link DAEMON_DRAIN_TIME_BUDGET_MS}. */
  timeBudgetMs?: number;
  /** Per-cycle record ceiling, including the first round. Default {@link DAEMON_MAX_RECORDS_PER_CYCLE_DRAIN}. */
  maxRecordsPerCycle?: number;
}

function resolvedDrainBudget(budget: SyncDrainBudget = {}): Required<SyncDrainBudget> {
  const whole = (value: number | undefined, fallback: number, min: number): number =>
    value === undefined || !Number.isFinite(value) ? fallback : Math.max(min, Math.floor(value));
  return {
    sliceRecords: whole(budget.sliceRecords, DAEMON_MAX_RECORDS_PER_SCOPE_DRAIN, 1),
    timeBudgetMs: whole(budget.timeBudgetMs, DAEMON_DRAIN_TIME_BUDGET_MS, 0),
    maxRecordsPerCycle: whole(budget.maxRecordsPerCycle, DAEMON_MAX_RECORDS_PER_CYCLE_DRAIN, 0)
  };
}

function mergeDrainResults(previous: DrainOutboxResult | undefined, next: DrainOutboxResult): DrainOutboxResult {
  if (!previous) return next;
  const skippedByReason = { ...(previous.skippedByReason ?? {}) };
  for (const [reason, count] of Object.entries(next.skippedByReason ?? {})) {
    const key = reason as keyof typeof skippedByReason;
    skippedByReason[key] = (skippedByReason[key] ?? 0) + (count ?? 0);
  }
  return {
    pushed: previous.pushed + next.pushed,
    skipped: previous.skipped + next.skipped,
    ...(Object.keys(skippedByReason).length > 0 ? { skippedByReason } : {}),
    lastSeq: next.lastSeq,
    deferred: previous.deferred || next.deferred,
    errors: [...previous.errors, ...next.errors]
  };
}

/**
 * Daemon pulls must never hydrate the complete Forge observation corpus. Realtime
 * invalidation may name both logical observation facets, so normalize the
 * historical tag back to the bounded window at this host boundary.
 */
export function boundedMirrorRefreshSections(
  sections?: readonly SupabaseRefreshSectionName[]
): SupabaseRefreshSectionName[] {
  const selected = sections && sections.length > 0 ? sections : MIRROR_SYNC_REFRESH_SECTIONS;
  return [...new Set(selected.map((section) =>
    section === "skillForgeObservations" ? "skillForgeObservationWindow" : section
  ))];
}

export type MirrorFacetCarryForward =
  | {
      ok: true;
      dataset: HubDataset;
      staleFacets: MirrorStaleFacet[];
      /**
       * The previous snapshot this carry parsed, when it parsed one. The publish hands it to
       * persistMirrorSnapshot as `currentParse`, which reuses it under the publication lock only
       * while it is still the generation on disk (C-OPT-publish-parse-reuse).
       */
      previous?: MirrorSnapshotFile;
    }
  | { ok: false; reason: string };

/**
 * REFRESH-TIMEOUT-0925. A mirror refresh may degrade a carry-forward facet on a transient read
 * failure. The daemon's store is shared across bindings and starts empty, so its in-memory rows for
 * that facet may belong to another binding or to nothing yet. The last-known-good rows for THIS scope
 * are the ones its current snapshot already publishes, so those are what the new snapshot carries,
 * marked stale since the time they were last read. Nothing is published that this scope's snapshot
 * does not already publish. With no usable previous snapshot, or a degraded facet outside the
 * carry-forward set, this refuses and the caller fails the cycle as before.
 *
 * A facet stays carried until a refresh actually reads it (review F1): `unrefreshedStaleFacets` are
 * the facets the previous snapshot already marks stale that this refresh did not read (a
 * Realtime-targeted cycle). Publishing the store's rows for them would replace the last-known-good
 * rows with nothing on a freshly restarted daemon, and silently drop the marker.
 */
export function carryForwardDegradedMirrorFacets(input: {
  cacheDir: string;
  scope: MirrorScope;
  dataset: HubDataset;
  degradedFacets: readonly string[];
  unrefreshedStaleFacets?: readonly string[];
}): MirrorFacetCarryForward {
  const degraded = [...new Set(input.degradedFacets)].sort();
  const facets = [...new Set([
    ...degraded,
    ...(input.unrefreshedStaleFacets ?? []).filter(isMirrorCarryForwardFacet)
  ])].sort();
  if (facets.length === 0) return { ok: true, dataset: input.dataset, staleFacets: [] };
  const unsupported = degraded.filter((facet) => !isMirrorCarryForwardFacet(facet));
  if (unsupported.length > 0) {
    return { ok: false, reason: `refresh degraded ${unsupported.join(",")}, which the mirror cannot carry forward` };
  }
  // Scope and projection are checked; tuning is not, because no carried collection's projection
  // depends on tuning today. A tuning-dependent content projection would have to re-check it here.
  const previous = loadMirrorSnapshot(input.cacheDir, { expectedScope: input.scope, allowLegacyHeader: false });
  if (!previous) {
    return {
      ok: false,
      reason: degraded.length > 0
        ? `refresh degraded ${degraded.join(",")} and this scope has no current snapshot to carry it forward from`
        : `${facets.join(",")} stayed stale and this scope's snapshot that carried it is gone`
    };
  }
  const carried: Record<string, unknown> = {};
  for (const facet of facets) {
    for (const collection of MIRROR_CARRY_FORWARD_FACET_COLLECTIONS[facet as keyof typeof MIRROR_CARRY_FORWARD_FACET_COLLECTIONS]) {
      const rows = previous.dataset[collection];
      if (!Array.isArray(rows)) {
        return { ok: false, reason: `${facet} is carried forward and the current snapshot has no ${collection} to carry` };
      }
      carried[collection] = rows;
    }
  }
  const staleFacets = facets.map((facet) => ({
    facet,
    since: previous.staleFacets?.find((entry) => entry.facet === facet)?.since ?? previous.syncedAt
  }));
  const dataset = { ...input.dataset, ...carried } as HubDataset;
  if (facets.includes("documents")) {
    const kept = previousCarriedDocumentMarkings(previous.dataset, input.dataset);
    if (kept.length > 0) dataset.resourceMarkings = [...input.dataset.resourceMarkings, ...kept];
  }
  return { ok: true, dataset, staleFacets, previous };
}

/**
 * REFRESH-TIMEOUT-0925 F8. Carried documents and context sources are the previous snapshot's rows,
 * but their audience markings come from the fresh read. A marking row that vanished from that read
 * (the resource was deleted, or its marking removed, while `documents` could not be read) would let
 * the carried row resolve to its absence audience: the wider scope audience, or owner-only when the
 * read cannot prove the absence. So a carried resource with no fresh marking keeps its previous
 * marking, restrictively: only when that marking is no wider than what the absence resolves to, and
 * never over the owner-only stand-in. A fresh marking always wins. The store's own rows are untouched.
 */
function previousCarriedDocumentMarkings(previous: HubDataset, fresh: HubDataset): ResourceMarking[] {
  const previousMarkings = Array.isArray(previous.resourceMarkings) ? previous.resourceMarkings : [];
  if (previousMarkings.length === 0) return [];
  const resources: Array<{ kind: ShareableResourceKind; row: DocumentRecord | ContextSource }> = [
    ...(Array.isArray(previous.documents) ? previous.documents : []).map((row) => ({ kind: "document" as const, row })),
    ...(Array.isArray(previous.contextSources) ? previous.contextSources : []).map((row) => ({ kind: "context-source" as const, row }))
  ];
  const kept: ResourceMarking[] = [];
  for (const { kind, row } of resources) {
    const where = { workspaceId: row.workspaceId, projectId: row.projectId };
    if (findResourceMarking(fresh.resourceMarkings, kind, row.id, where)) continue;
    const marking = findResourceMarking(previousMarkings, kind, row.id, where);
    if (!marking) continue;
    const absence = resolveResourceMarking(fresh, row, kind, row.id);
    if (isUnknownAudienceMarking(absence) || audienceIsBroader(marking.audience, absence.audience)) continue;
    kept.push(marking);
  }
  return kept;
}

// Metadata only: the store owns the sole live dataset. No dataset is retained per binding.
const currentStoreState = new WeakMap<SyncDaemonStore, {
  binding: string;
  carryRequired: Set<string>;
  facetAges: Map<string, string>;
  /** Facets some successful refresh of this binding read in this process (REFRESH-TIMEOUT-0925 F7). */
  hydratedFacets: Set<string>;
  /** `syncedAt` of the snapshot this process last published per cache dir, for this binding. */
  ownPublications: Map<string, string>;
}>();

export interface RunSyncCycleOptions {
  /** Drain local writes and preserve host maintenance without pulling a cloud snapshot. */
  skipRefresh?: boolean;
  /** TTL work may switch bindings with full reads; nudges only read the current binding. */
  scheduledPoll?: boolean;
  now?: () => Date;
  /** Retrieval-index repair/GC, run once per refreshed binding. Best-effort; never blocks a cycle. */
  retrievalMaintenance?: RetrievalMaintenanceRunner;
  /** Slice size, time budget and record ceiling for the push phase (see {@link SyncDrainBudget}). */
  drainBudget?: SyncDrainBudget;
  /**
   * Checked before every slice after round one. The daemon passes "still own the pidfile", so a
   * stopping or taken-over daemon stops draining at the next slice boundary instead of spending
   * the rest of the budget beside the new owner.
   */
  shouldContinueDraining?: () => boolean;
  /** Named await phases for the watchdog and the cycle summary (SYNCDAEMON-0924-WEDGE). */
  phases?: SyncCyclePhaseTracker;
  /** Budgets for the best-effort phases. Default {@link DEFAULT_SYNC_MAINTENANCE_TIMEOUT_MS} / {@link DEFAULT_SYNC_EMBEDDING_TIMEOUT_MS}. */
  phaseTimeouts?: Partial<SyncPhaseTimeouts>;
  /** Daemon log for skipped single-flight work. Default: silent. */
  log?: (line: string) => void;
  /**
   * LOADREG-D7: hold each scope's sync lock (the one `hub sync-tick`, outbox triage and DLQ re-drive
   * take) from its drain through its persist. Default true.
   */
  holdSyncLocks?: boolean;
}

/**
 * Take `target`'s path lock and keep it until the returned release is called, or `undefined` when
 * a live holder has it. `tryWithPathLockAsync` scopes a hold to one callback; the cycle needs one
 * that spans its drain, refresh and persist phases.
 */
const SYNC_LOCK_REFRESH_INTERVAL_MS = 10_000;

/**
 * One synchronous release per scope sync lock this process holds right now. A forced exit ends the
 * process without unwinding the cycle's `finally`, so the lockfile would stay behind: its mtime is
 * kept fresh by the refresh above, and a fresh lockfile is not reclaimed until it is `staleMs` old
 * whether or not its holder is alive, so the successor would skip the scope until then.
 */
const heldSyncLockForcedReleases = new Set<() => void>();

/** Give back every scope sync lock this process still owns. For the force-exit path only. */
function releaseHeldSyncLocksBeforeForcedExit(log: (line: string) => void): void {
  for (const release of [...heldSyncLockForcedReleases]) {
    try {
      release();
    } catch (error) {
      log(`sync lock release before force-exit failed: ${errMsg(error)}`);
    }
  }
}

/**
 * The force-exit timers are not the only way this process can end with a cycle in flight: an
 * uncaught error, or a `process.exit` from anywhere else in the CLI, also skips the cycle's
 * `finally`. Node still emits `exit` for those, and an `exit` listener may do synchronous work, so
 * the same ownership-checked release runs there. Installed once, on the first lock this process
 * holds; a process killed outright (SIGKILL) runs nothing and still waits out the stale window.
 */
let syncLockExitListenerInstalled = false;

function releaseHeldSyncLocksOnProcessExit(): void {
  releaseHeldSyncLocksBeforeForcedExit(() => undefined);
}

function ensureSyncLockExitListener(): void {
  if (syncLockExitListenerInstalled) return;
  syncLockExitListenerInstalled = true;
  process.on("exit", releaseHeldSyncLocksOnProcessExit);
}

function holdPathLock(target: string): Promise<(() => Promise<void>) | undefined> {
  return new Promise((resolveHold, rejectHold) => {
    let releaseHeld!: () => void;
    let refreshTimer: ReturnType<typeof setInterval> | undefined;
    const held = new Promise<void>((resolve) => {
      releaseHeld = resolve;
    });
    let acquired = false;
    let forcedRelease: (() => void) | undefined;
    const stopRefreshing = () => {
      if (refreshTimer !== undefined) {
        clearInterval(refreshTimer);
        refreshTimer = undefined;
      }
      if (forcedRelease) {
        heldSyncLockForcedReleases.delete(forcedRelease);
        forcedRelease = undefined;
      }
    };
    const done: Promise<unknown> = tryWithPathLockAsync(target, async (lease) => {
      acquired = true;
      refreshTimer = setInterval(() => {
        if (!lease.refresh()) stopRefreshing();
      }, SYNC_LOCK_REFRESH_INTERVAL_MS);
      refreshTimer.unref?.();
      forcedRelease = () => {
        stopRefreshing();
        // `refresh` is the lease's ownership check: it is true only while the lockfile still
        // carries this holder's token, so a lock another holder took over is left in place.
        if (!lease.refresh()) return;
        try { unlinkSync(`${target}.lock`); } catch { /* Already removed. */ }
      };
      heldSyncLockForcedReleases.add(forcedRelease);
      ensureSyncLockExitListener();
      resolveHold(async () => {
        stopRefreshing();
        releaseHeld();
        await done;
      });
      await held;
    }).finally(stopRefreshing);
    done.then(() => {
      if (!acquired) resolveHold(undefined);
    }, (error: unknown) => {
      if (!acquired) rejectHold(error);
    });
  });
}

interface ScopeSyncLocks {
  /** True when this cycle may drain and persist `cacheDir`: it holds the lock, or runs unlocked. */
  acquire(cacheDir: string): Promise<boolean>;
  release(cacheDir: string): Promise<void>;
  releaseAll(): Promise<void>;
}

function createScopeSyncLocks(enabled: boolean, log: ((line: string) => void) | undefined): ScopeSyncLocks {
  const held = new Map<string, () => Promise<void>>();
  const release = async (cacheDir: string): Promise<void> => {
    const releaseHeld = held.get(cacheDir);
    if (!releaseHeld) return;
    held.delete(cacheDir);
    try {
      await releaseHeld();
    } catch (error) {
      log?.(`sync lock release for ${cacheDir} failed: ${errMsg(error)}`);
    }
  };
  return {
    async acquire(cacheDir: string): Promise<boolean> {
      if (!enabled) return true;
      try {
        const releaseHeld = await holdPathLock(syncLockPath(cacheDir));
        if (!releaseHeld) return false;
        held.set(cacheDir, releaseHeld);
      } catch (error) {
        // Advisory: a lock that cannot be taken at all (a filesystem error) leaves the cycle as it
        // was before the lock existed, rather than stranding the scope's outbox.
        log?.(`sync lock for ${cacheDir} unavailable (${errMsg(error)}); cycling the scope unlocked`);
      }
      return true;
    },
    release,
    async releaseAll(): Promise<void> {
      for (const cacheDir of [...held.keys()]) await release(cacheDir);
    }
  };
}

function writtenTablesFromFlushOutcome(outcome: unknown): string[] {
  if (!outcome || typeof outcome !== "object" || Array.isArray(outcome)) return [];
  const writtenTables = (outcome as { writtenTables?: unknown }).writtenTables;
  if (!Array.isArray(writtenTables)) return [];
  return writtenTables.filter((table): table is string => typeof table === "string" && table.trim().length > 0);
}

function recordPushOnlyCycleResult(cacheDir: string, error: string | undefined, now: Date): void {
  const state = readSyncState(cacheDir);
  const timestamp = now.toISOString();
  writeSyncState(cacheDir, {
    ...state,
    lastCycleCompletedAt: timestamp,
    heartbeatAt: timestamp,
    ...(error
      ? {
          lastError: error,
          consecutiveErrors: (state.consecutiveErrors ?? 0) + 1
        }
      : {
          lastError: undefined,
          consecutiveErrors: 0
        })
  });
}

/**
 * One full sync cycle over `scopes`. PUSH first: drain every scope's outbox to the
 * cloud (one bad scope never blocks the others) in fair round-robin slices under the
 * cycle's drain budget. Then PULL: one refresh per distinct workspace/project binding,
 * then persist that binding's projected snapshot. A refresh failure leaves that
 * binding's scopes warm from the prior snapshot and is retried next cycle.
 */
export async function runSyncCycleForScopes(
  store: SyncDaemonStore,
  scopes: readonly SyncScope[],
  embeddingSync?: (scope: SyncScope) => Promise<EmbeddingSyncOutcome>,
  failureSearchSync: (scope: SyncScope, store: SyncDaemonStore) => Promise<FailureSearchSyncOutcome> = syncScopeFailureSearch,
  refreshSections?: readonly SupabaseRefreshSectionName[],
  options: RunSyncCycleOptions = {}
): Promise<SyncCycleResult> {
  // LOADREG-D7: a manual `hub sync-tick` drains and persists under the scope's sync lock and
  // publishes `coversOutboxThroughSeq` for what it drained. The daemon took no lock, so the two could
  // drain one scope at once and a publication could prune session rows the other had not covered.
  // The cycle now holds each scope's lock from its drain through its persist and skips a held scope.
  const syncLocks = createScopeSyncLocks(options.holdSyncLocks !== false, options.log);
  try {
    return await runSyncCycleForScopesHoldingLocks(store, scopes, embeddingSync, failureSearchSync, refreshSections, options, syncLocks);
  } finally {
    await syncLocks.releaseAll();
  }
}

async function runSyncCycleForScopesHoldingLocks(
  store: SyncDaemonStore,
  scopes: readonly SyncScope[],
  embeddingSync: ((scope: SyncScope) => Promise<EmbeddingSyncOutcome>) | undefined,
  failureSearchSync: (scope: SyncScope, store: SyncDaemonStore) => Promise<FailureSearchSyncOutcome>,
  refreshSections: readonly SupabaseRefreshSectionName[] | undefined,
  options: RunSyncCycleOptions,
  syncLocks: ScopeSyncLocks
): Promise<SyncCycleResult> {
  const results: SyncCycleScopeResult[] = [];
  const byCacheDir = new Map<string, SyncCycleScopeResult>();
  const errors: string[] = [];
  const budget = resolvedDrainBudget(options.drainBudget);
  const clockMs = (): number => (options.now?.() ?? new Date()).getTime();
  const pushedTablesByScope = new Map<SyncCycleScopeResult, Set<string>>();
  let replayedThisCycle = 0;
  const phase = (name: string): void => options.phases?.enter(name);
  const maintenanceTimeoutMs = options.phaseTimeouts?.maintenanceMs ?? DEFAULT_SYNC_MAINTENANCE_TIMEOUT_MS;
  const embeddingTimeoutMs = options.phaseTimeouts?.embeddingMs ?? DEFAULT_SYNC_EMBEDDING_TIMEOUT_MS;
  // The push-phase deadline also cancels a slice already in flight (DBPERF L-A), except the one
  // slice that spends the progress floor: a backend slower than the whole budget must still move
  // one slice per cycle instead of being canceled every cycle. That slice keeps core's own
  // per-batch flush deadline. Expiry is host scheduling, so core classifies it budget-deferred.
  const pushDeadline = new AbortController();
  let pushDeadlineExpired = false;
  let pushDeadlineTimer: ReturnType<typeof setTimeout> | undefined;

  /**
   * Drain one slice for `result`'s scope and fold it into the scope's running result. True when
   * the slice came back full and clean, so the scope may still hold a backlog worth another slice.
   */
  const drainSlice = async (result: SyncCycleScopeResult, sliceRecords: number, bounded: boolean): Promise<boolean> => {
    const pushedTables = pushedTablesByScope.get(result) ?? new Set<string>();
    pushedTablesByScope.set(result, pushedTables);
    try {
      const slice = await drainOutbox(
        result.scope.cacheDir,
        store,
        async (signal) => {
          const flushOutcome = await withSupabaseRequestPriority("background", () => store.flush({ signal }));
          for (const table of writtenTablesFromFlushOutcome(flushOutcome)) pushedTables.add(table);
          return flushOutcome;
        },
        bounded
          ? { maxRecordsPerDrain: sliceRecords, signal: pushDeadline.signal, isFlushCancellation: () => pushDeadlineExpired }
          : { maxRecordsPerDrain: sliceRecords }
      );
      result.drained = mergeDrainResults(result.drained, slice);
      const processed = slice.pushed + slice.skipped;
      replayedThisCycle += processed;
      return !slice.deferred && processed > 0 && processed >= sliceRecords;
    } catch (error) {
      result.error = `drain: ${errMsg(error)}`;
      errors.push(`${result.scope.cacheDir} ${result.error}`);
      return false;
    }
  };

  // Round one is bounded too. The controller rotates the starting scope between cycles.
  // The budget clock starts here, so round one's time counts against it.
  const pushStartedMs = clockMs();
  if (budget.timeBudgetMs > 0) {
    pushDeadlineTimer = setTimeout(() => {
      pushDeadlineExpired = true;
      pushDeadline.abort(new Error("sync cycle push deadline reached"));
    }, budget.timeBudgetMs);
  }
  phase("drain");
  let progressFloorSpent = false;
  let backlogged: SyncCycleScopeResult[] = [];
  try {
    for (const scope of scopes) {
      const result: SyncCycleScopeResult = { scope, persisted: false };
      results.push(result);
      byCacheDir.set(scope.cacheDir, result);
      if (!await syncLocks.acquire(scope.cacheDir)) {
        result.syncLockBusy = true;
        options.log?.(`sync lock for ${scope.cacheDir} is held by another sync; skipped this scope's drain and persist this cycle`);
        continue;
      }
      try {
        recordSyncCycleStart(scope.cacheDir, options.now?.());
      } catch (error) {
        result.error = `state-start: ${errMsg(error)}`;
        errors.push(`${scope.cacheDir} ${result.error}`);
      }
      // Zero budgets retain the historical one-slice progress floor. Positive ceilings still
      // cap round one, and only the first attempted scope may begin after the time budget.
      const remainingRecords = (budget.maxRecordsPerCycle || budget.sliceRecords) - replayedThisCycle;
      if (remainingRecords <= 0 || (progressFloorSpent && clockMs() - pushStartedMs >= budget.timeBudgetMs)) continue;
      if (await drainSlice(result, Math.min(budget.sliceRecords, remainingRecords), progressFloorSpent)) backlogged.push(result);
      // An empty scope must not spend the liveness floor while a later scope has queued work.
      // A deferred/failed attempt does spend it, so an outage cannot multiply deadline waits.
      progressFloorSpent ||= Boolean(result.error || result.drained?.deferred
        || (result.drained && result.drained.pushed + result.drained.skipped > 0));
    }

    // Later rounds: keep draining backlogged scopes round-robin while the time budget and the record
    // ceiling allow. A scope whose slice deferred, failed or came back short drops out, so a failing
    // backend is never hammered and no scope takes a second slice before the others had theirs.
    drain: while (backlogged.length > 0) {
      const stillBacklogged: SyncCycleScopeResult[] = [];
      for (const result of backlogged) {
        const remainingRecords = budget.maxRecordsPerCycle - replayedThisCycle;
        if (remainingRecords <= 0 || clockMs() - pushStartedMs >= budget.timeBudgetMs) break drain;
        if (options.shouldContinueDraining && !options.shouldContinueDraining()) break drain;
        if (await drainSlice(result, Math.min(budget.sliceRecords, remainingRecords), true)) stillBacklogged.push(result);
      }
      backlogged = stillBacklogged;
    }
  } finally {
    if (pushDeadlineTimer !== undefined) clearTimeout(pushDeadlineTimer);
  }

  for (const result of results) {
    const pushedTables = pushedTablesByScope.get(result);
    if (result.drained && result.drained.pushed > 0 && pushedTables && pushedTables.size > 0) {
      result.pushedTables = [...pushedTables];
    }
    if (result.drained?.deferred) errors.push(`${result.scope.cacheDir} drain deferred (push retry next cycle)`);
  }
  if (options.skipRefresh) await syncLocks.releaseAll();

  const grouped = groupScopesByRefreshScope(scopes);
  // With multiple bindings, retain main's full TTL reads instead of caching N datasets.
  const mirrorSections = boundedMirrorRefreshSections(options.scheduledPoll && grouped.size > 1 ? undefined : refreshSections);
  // REFRESH-TIMEOUT-0925: a transient or missing-schema failure on a carry-forward facet
  // (Forge observation window, retrieval, documents) degrades it instead of throwing away fresh rows.
  // Every other facet stays required, so its failure still fails the binding exactly as before.
  const refreshOptions = {
    sections: mirrorSections,
    degradeOnError: true,
    requiredSections: mirrorRefreshRequiredSections(mirrorSections)
  };
  const refreshGroups = options.skipRefresh ? [] : grouped.values();
  for (const { workspaceId, projectId, scopes: groupScopes } of refreshGroups) {
    const boundScopes = groupScopes.filter((scope) => !byCacheDir.get(scope.cacheDir)!.syncLockBusy);
    if (boundScopes.length === 0) continue;
    const binding = JSON.stringify([workspaceId, projectId ?? null]);
    const previousState = currentStoreState.get(store);
    const previousBinding = previousState?.binding;
    // A targeted nudge cannot fill omitted rows for another binding without retaining another
    // dataset. Leave that binding's own mirror intact until its scheduled full read.
    if (refreshSections !== undefined && !options.scheduledPoll && previousBinding !== undefined && previousBinding !== binding) {
      for (const scope of boundScopes) {
        byCacheDir.get(scope.cacheDir)!.refreshSkipped = true;
        await syncLocks.release(scope.cacheDir);
      }
      continue;
    }
    const bindingSections = options.scheduledPoll && previousBinding !== binding
      ? boundedMirrorRefreshSections(undefined) : [...mirrorSections];
    // A failed TTL must not let unrelated successful nudges keep old approvals apparently fresh.
    const approvalsSince = readMirrorSnapshotStaleFacets(boundScopes[0]!.cacheDir).find(({ facet }) => facet === "approvals")?.since
      ?? readMirrorSnapshotSyncedAt(boundScopes[0]!.cacheDir);
    if (approvalsSince && clockMs() - Date.parse(approvalsSince) >= DEFAULT_SYNC_DAEMON_CYCLE_INTERVAL_MS
      && !bindingSections.includes("approvals")) bindingSections.push("approvals");
    const bindingOptions = { ...refreshOptions, sections: bindingSections,
      requiredSections: mirrorRefreshRequiredSections(bindingSections) };
    const unrefreshedCarryFacets = new Set<string>(mirrorCarryForwardFacetsNotRefreshed(bindingSections));
    const bindingLabel = `${workspaceId}${projectId ? `/${projectId}` : ""}`;
    let degradedFacets: string[];
    try {
      phase(`refresh:${bindingLabel}`);
      await withSupabaseRequestPriority("background", () =>
        store.refresh({ workspaceId, projectId }, bindingOptions));
      degradedFacets = [...(store.lastHydrationDegrade?.facets ?? [])];
    } catch (error) {
      const message = `refresh ${bindingLabel}: ${errMsg(error)}`;
      errors.push(message);
      for (const scope of boundScopes) {
        const result = byCacheDir.get(scope.cacheDir);
        if (result && !result.error) result.error = message;
        await syncLocks.release(scope.cacheDir);
      }
      continue;
    }
    const projectionVersion = MIRROR_PROJECTION_VERSION;
    phase("tuning");
    const tuning = await resolveWorkspaceTuning(store, workspaceId);
    const tuningVersion = tuning.tuningVersion;
    const contractHash = mirrorSnapshotContractHash({ projectionVersion, tuningVersion });
    // Every facet some scope of this binding publishes from its previous snapshot this cycle.
    const carriedInBinding = new Set<string>(degradedFacets);
    const priorCarryRequired = previousBinding === binding ? previousState?.carryRequired : undefined;
    // Only metadata survives publication: an external writer's newer mirror timestamp cannot
    // renew the age of omitted rows still held in this store.
    const facetAges = previousBinding === binding ? previousState!.facetAges : new Map<string, string>();
    const refreshed = new Set(expandSemanticInvalidationSections(bindingSections));
    refreshed.add("kernel");
    if (["documents", "memory", "skills"].some((facet) => refreshed.has(facet as SupabaseRefreshSectionName))) {
      refreshed.add("resourceAudience");
    }
    // REFRESH-TIMEOUT-0925 F7. The store starts empty, so a facet no refresh of this binding has read
    // in this process holds nothing a refresh produced. That happens on a fresh daemon whose first full
    // refresh failed: the Realtime-targeted cycles after it read a few facets, and publishing would
    // replace every other facet of the scope's snapshot with nothing (a staleFacets stamp does not make
    // empty rows true). Tracked here, per binding, rather than forcing a full refresh after a failed
    // first one: the guard then sits where rows are published, whatever schedules the cycle, and a
    // failing backend is not handed a full read on every Realtime nudge while the reconciliation
    // retry backs off.
    const hydratedFacets = previousBinding === binding ? previousState!.hydratedFacets : new Set<string>();
    for (const facet of refreshed) if (!degradedFacets.includes(facet)) hydratedFacets.add(facet);
    const ownPublications = previousBinding === binding ? previousState!.ownPublications : new Map<string, string>();
    currentStoreState.set(store, { binding, carryRequired: carriedInBinding, facetAges, hydratedFacets, ownPublications });
    for (const scope of boundScopes) {
      const result = byCacheDir.get(scope.cacheDir)!;
      try {
        phase("failure-search");
        result.failureSearch = await failureSearchSync(scope, store);
        if (result.failureSearch.deferred) {
          errors.push(`${scope.cacheDir} failure-search deferred (retry next cycle)`);
        }
      } catch (error) {
        const message = `failure-search: ${errMsg(error)}`;
        if (!result.error) result.error = message;
          errors.push(`${scope.cacheDir} ${message}`);
      }
      try {
        phase("persist");
        const mirrorScope = { workspaceId, projectId: scope.projectId };
        // Header probe only: the snapshot itself is parsed just when something must be carried.
        const unrefreshedStaleFacets = readMirrorSnapshotStaleFacets(scope.cacheDir)
          .map(({ facet }) => facet)
          .filter((facet) => unrefreshedCarryFacets.has(facet)
            && (previousBinding !== binding || priorCarryRequired?.has(facet)));
        for (const facet of unrefreshedStaleFacets) carriedInBinding.add(facet);
        const carried = carryForwardDegradedMirrorFacets({
          cacheDir: scope.cacheDir,
          scope: mirrorScope,
          dataset: store.snapshot(),
          degradedFacets,
          unrefreshedStaleFacets
        });
        if (!carried.ok) throw new Error(carried.reason);
        const previousHeaderSyncedAt = readMirrorSnapshotSyncedAt(scope.cacheDir);
        // F7: never replace a snapshot another publisher read with rows nobody read. A facet this
        // process never hydrated is publishable only from the carry above, or over this process's own
        // last publication of the scope (whose rows for it are these same in-memory rows), or when
        // the scope has no snapshot yet. Otherwise the old snapshot stays until a full read.
        const carriedFacets = new Set(carried.staleFacets.map(({ facet }) => facet));
        const neverHydrated = MIRROR_SYNC_REFRESH_SECTIONS.filter((facet) => !hydratedFacets.has(facet) && !carriedFacets.has(facet));
        if (
          neverHydrated.length > 0
          && previousHeaderSyncedAt !== undefined
          && ownPublications.get(scope.cacheDir) !== previousHeaderSyncedAt
        ) {
          const message = `skip publish: ${neverHydrated.join(",")} never hydrated in this process`;
          if (!result.error) result.error = message;
          errors.push(`${scope.cacheDir} ${message}`);
          continue;
        }
        const previousStamps = readMirrorSnapshotStaleFacets(scope.cacheDir);
        const previousSyncedAt = previousHeaderSyncedAt ?? new Date(0).toISOString();
        const staleFacets = [...carried.staleFacets];
        for (const facet of MIRROR_SYNC_REFRESH_SECTIONS) {
          if (!refreshed.has(facet) && !staleFacets.some((entry) => entry.facet === facet)) {
            staleFacets.push({ facet, since: facetAges.get(facet) ?? previousStamps.find((entry) => entry.facet === facet)?.since ?? previousSyncedAt });
          }
        }
        const header = persistMirrorSnapshot(scope.cacheDir, carried.dataset, mirrorScope, {
          projectionVersion,
          tuningVersion,
          contractHash,
          // LOAD-REGRESSION-0925 review F2: this cycle drained (and flushed) through this seq before
          // the refresh the dataset comes from, so the session-row sidecar may drop what it carried.
          ...(result.drained && ["host", "receipts", "skillUsage", "skillForgeObservationWindow"].every(
            (facet) => refreshed.has(facet as SupabaseRefreshSectionName) && !degradedFacets.includes(facet)
          ) ? { coversOutboxThroughSeq: result.drained.lastSeq } : {}),
          ...(staleFacets.length > 0 ? { staleFacets } : {}),
          // The carry already parsed this scope's snapshot; publish reuses it while still current.
          ...(carried.previous ? { currentParse: carried.previous } : {})
        });
        for (const facet of refreshed) if (!degradedFacets.includes(facet)) facetAges.set(facet, header.syncedAt);
        for (const { facet, since } of carried.staleFacets) facetAges.set(facet, since);
        ownPublications.set(scope.cacheDir, header.syncedAt);
        result.persisted = true;
        if (carried.staleFacets.length > 0) result.staleFacets = carried.staleFacets;
      } catch (error) {
        const message = `persist: ${errMsg(error)}`;
        if (!result.error) result.error = message;
        errors.push(`${scope.cacheDir} ${message}`);
      }
      await syncLocks.release(scope.cacheDir);
    }
    // Retrieval-index maintenance (W-36-17): once per binding, immediately after its refresh, while
    // the store's dataset still holds THIS binding's rows — the pass enumerates searchable records
    // from that dataset, so running it after the next group's refresh would repair the wrong scope.
    // Best-effort and self-throttled on the durable stamp: a failure never blocks the snapshot
    // mirror, the outbox drain, or the remaining bindings. It is skipped while `documents` is
    // carried forward: the pass repairs and garbage-collects document embeddings against the store's
    // document rows (retrieval/records.ts buildSearchableRecords), and a carried facet's rows in the
    // store are not this binding's current rows. The other carry-forward facets (the Forge window,
    // retrieval receipts and exposures) are not maintenance inputs, so carrying them does not stop it.
    //
    // Bounded and single-flight per binding (SYNCDAEMON-0924-WEDGE): a pass past its budget is
    // abandoned and the cycle moves on. It cannot be cancelled, so it keeps running; the daemon's
    // provider bounds each embed request, so it settles. Each identity's pass enumerates the store's
    // dataset when it starts, filtered to this binding's scope, so one that starts after a later
    // binding's refresh can only see a subset and repair less (GC stays per enumerated document).
    // Until it settles, later cycles skip this binding rather than run two passes over one index.
    const maintenance = options.retrievalMaintenance;
    if (maintenance && !carriedInBinding.has("documents")) {
      try {
        phase("retrieval-maintenance");
        const run = await runBestEffortWithTimeout(maintenance, binding, maintenanceTimeoutMs,
          () => maintenance({ workspaceId, projectId, tuning }));
        if (run.status === "settled") {
          for (const scope of boundScopes) {
            const result = byCacheDir.get(scope.cacheDir);
            if (result) result.retrievalMaintenance = run.value;
          }
        } else if (run.status === "timed-out") {
          errors.push(`${bindingLabel} retrieval-maintenance timed out after ${maintenanceTimeoutMs}ms`);
        } else {
          options.log?.(`retrieval-maintenance ${bindingLabel}: skipped, the previous timed-out run is still pending`);
        }
      } catch (error) {
        errors.push(`${bindingLabel} retrieval-maintenance: ${errMsg(error)}`);
      }
    }
  }

  // PULL embeddings (cloud→local) last: off the Realtime bus, so syncScopeEmbeddings
  // self-throttles on its own TTL and no-ops cheaply when the cache is fresh. Best-effort —
  // a vector-sync failure never blocks the snapshot mirror or the outbox drain.
  // Bounded and single-flight per scope cache, like retrieval maintenance above: its pages are
  // durable, so an abandoned pull that finishes later loses nothing and the next one resumes.
  if (embeddingSync) {
    phase("embedding-sync");
    for (const scope of scopes) {
      if (byCacheDir.get(scope.cacheDir)?.syncLockBusy) continue;
      try {
        const run = await runBestEffortWithTimeout(embeddingSync, scope.cacheDir, embeddingTimeoutMs,
          () => embeddingSync(scope));
        if (run.status === "settled") {
          const result = byCacheDir.get(scope.cacheDir);
          if (result) result.embeddings = run.value;
        } else if (run.status === "timed-out") {
          errors.push(`${scope.cacheDir} embeddings timed out after ${embeddingTimeoutMs}ms`);
        } else {
          options.log?.(`embeddings ${scope.cacheDir}: skipped, the previous timed-out sync is still pending`);
        }
      } catch (error) {
        errors.push(`${scope.cacheDir} embeddings: ${errMsg(error)}`);
      }
    }
  }

  phase("state");
  for (const result of results) {
    if (result.syncLockBusy) continue;
    try {
      if (options.skipRefresh || result.refreshSkipped) {
        recordPushOnlyCycleResult(result.scope.cacheDir, result.error, options.now?.() ?? new Date());
        continue;
      }
      recordSyncCycleResult(result.scope.cacheDir, {
        ok: result.persisted,
        error: result.error ?? "cycle did not persist snapshot"
      }, options.now?.());
    } catch (error) {
      errors.push(`${result.scope.cacheDir} state-result: ${errMsg(error)}`);
    }
  }

  const pushed = results.reduce((sum, result) => sum + (result.drained?.pushed ?? 0), 0);
  const persisted = results.filter((result) => result.persisted).length;
  const embeddingsPulled = results.reduce((sum, result) => sum + (result.embeddings?.pulled ?? 0), 0);
  const failureSearches = results.reduce((sum, result) => sum + (result.failureSearch?.searched ?? 0), 0);
  const failureSearchMerged = results.reduce((sum, result) => sum + (result.failureSearch?.merged ?? 0), 0);
  const pushedTables = [...new Set(results.flatMap((result) => result.pushedTables ?? []))];
  const degradedFacets = [...new Set(results.flatMap((result) => (result.staleFacets ?? []).map(({ facet }) => facet)))].sort();
  const pushedTablesByWorkspace: Record<string, string[]> = {};
  for (const result of results) {
    if (!result.pushedTables?.length) continue;
    pushedTablesByWorkspace[result.scope.workspaceId] = [
      ...new Set([
        ...(pushedTablesByWorkspace[result.scope.workspaceId] ?? []),
        ...result.pushedTables
      ])
    ];
  }
  return {
    scopes: scopes.length,
    workspaces: groupScopesByWorkspace(scopes).size,
    pushed,
    persisted,
    ...(degradedFacets.length > 0 ? { degradedFacets } : {}),
    embeddingsPulled,
    failureSearches,
    failureSearchMerged,
    pushedTables,
    pushedTablesByWorkspace,
    results,
    errors
  };
}

export async function syncScopeFailureSearch(scope: SyncScope, store: SyncDaemonStore): Promise<FailureSearchSyncOutcome> {
  let skipped = 0;
  const drained = await drainFailureSearchOutbox(scope.cacheDir, async (record: FailureSearchOutboxRecord) => {
    // Honor the documented external-memory kill switch INSIDE the drain callback (not
    // bail-before-drain) so the outbox still drains/acks/compacts and records don't
    // accumulate unbounded — we just suppress the remote mem0 search per record.
    if (process.env.SERAI_NO_EXTERNAL_MEMORY?.trim() === "1") {
      skipped += 1;
      return { merged: 0 };
    }
    const dataset = store.snapshot();
    const connection = resolveMem0Connection(dataset, record.workspaceId, record.projectId, record.actorId);
    const credential = await resolveMem0CredentialOnStore(store, {
      workspaceId: scope.workspaceId,
      projectId: scope.projectId,
      credentialRef: connection?.credentialRef
    });
    if (!connection || !credential) {
      skipped += 1;
      return { merged: 0 };
    }
    const request = buildMem0MemorySearchRequest({
      connection,
      workspaceId: record.workspaceId,
      projectId: record.projectId,
      actorId: record.actorId,
      query: [record.toolName, record.task, "failure anti-pattern lesson"].filter(Boolean).join(" ")
    });
    const hits = await fetchMem0SearchHits({
      url: request.url,
      body: request.body,
      credential,
      timeoutMs: 1500
    });
    // Live provider recall is an ephemeral, seat-private projection. It is not an accepted hub
    // assertion and must not bypass atomic governed reconciliation by calling appendMemory/flush.
    const added = mergeMem0SearchHits(dataset, {
      workspaceId: record.workspaceId,
      projectId: record.projectId,
      actorId: record.actorId,
      hits,
      now: new Date().toISOString()
    });
    return { merged: added.length };
  });
  return { ...drained, skipped };
}

/**
 * Did this cycle make real push PROGRESS? True when it pushed at least one operation,
 * or when no scope's drain deferred AND every scope's outbox is now empty (queue-empty
 * verified = up to date). A cycle that pushed nothing while a nonempty outbox remains —
 * or that deferred a drain — is NOT progress, so the daemon's lastSuccessfulPushAt goes
 * stale and the honest-heartbeat wedge signal fires. This is the check the plain
 * heartbeat lacked when the Jul 14 zombie beat for 4 days while draining nothing.
 */
export function cycleMadePushProgress(result: SyncCycleResult, scopes: readonly SyncScope[]): boolean {
  if (result.pushed > 0) return true;
  if (result.results.some((scopeResult) => scopeResult.drained?.deferred)) return false;
  return scopes.every((scope) => {
    try {
      return outboxPendingDepth(scope.cacheDir) === 0;
    } catch {
      // Unreadable depth ⇒ cannot claim the queue is empty ⇒ not progress.
      return false;
    }
  });
}

function groupScopesByRefreshScope(scopes: readonly SyncScope[]): Map<string, { workspaceId: string; projectId?: string; scopes: SyncScope[] }> {
  const grouped = new Map<string, { workspaceId: string; projectId?: string; scopes: SyncScope[] }>();
  for (const scope of scopes) {
    const key = `${scope.workspaceId}\0${scope.projectId ?? ""}`;
    const existing = grouped.get(key);
    if (existing) {
      existing.scopes.push(scope);
      continue;
    }
    grouped.set(key, { workspaceId: scope.workspaceId, projectId: scope.projectId, scopes: [scope] });
  }
  return grouped;
}

// --- daemon controller (host-driven; no internal timers) -------------------

export interface SyncDaemonControllerDeps {
  pidPath: string;
  registryPath: string;
  store?: SyncDaemonStore;
  /** Lazy runtime binding lets the host acquire the pidfile before constructing backend clients. */
  runtime?: () => {
    store: SyncDaemonStore;
    embeddingSync?: (scope: SyncScope) => Promise<EmbeddingSyncOutcome>;
    retrievalMaintenance?: RetrievalMaintenanceRunner;
  };
  now: () => Date;
  log: (line: string) => void;
  scopeMaxAgeMs: number;
  idleExitCycles: number;
  embeddingSync?: (scope: SyncScope) => Promise<EmbeddingSyncOutcome>;
  retrievalMaintenance?: RetrievalMaintenanceRunner;
  /**
   * Drop demo-fixture scopes (`ws_demo`, `proj_serai`, ...) from the registry instead of cycling
   * them. `runSyncDaemon` sets it unless the daemon itself runs in demo mode: a real backend can
   * never refresh a fixture scope, and one that slipped into the host registry hijacked the live
   * daemon for an hour on 2026-09-23 (A77). Off by default so injected-store harnesses keep
   * exercising fixture scopes.
   */
  refuseDemoScopes?: boolean;
  /** Stalled-queue bound for stale registrations. Default {@link DEFAULT_QUEUED_WORK_RETENTION_MS}. */
  queuedWorkRetentionMs?: number;
  /** Build stamp stamped into the pidfile at acquisition (review F4; diagnostic only). */
  build?: string;
  /**
   * Shared with the host so its watchdog can name the open phase. The host then owns the cycle
   * boundary (it resets the tracker); without one the controller keeps and resets its own.
   */
  phases?: SyncCyclePhaseTracker;
  /** Budgets for retrieval maintenance and embedding sync. Default {@link syncDaemonPhaseTimeouts} defaults. */
  phaseTimeouts?: SyncPhaseTimeouts;
}

export interface SyncCycleOutcome {
  refreshFailed?: boolean;
  scopes: number;
  idleExit: boolean;
  /** The end-of-cycle heartbeat observed a live newcomer holding the pidfile — yield. */
  takenOver: boolean;
  /** Actual Supabase tables confirmed written by successful outbox flushes. */
  pushedTables?: string[];
  /** Written tables keyed by workspace so self-echo suppression cannot cross scopes. */
  pushedTablesByWorkspace?: Record<string, string[]>;
}

export interface SyncDaemonCycleOptions {
  skipRefresh?: boolean;
  scheduledPoll?: boolean;
}

/**
 * The daemon's state machine, decoupled from timers/sockets so it is unit-testable:
 * `acquire()` single-flights the pidfile, `cycle()` runs one prune + drain + pull +
 * heartbeat and reports an idle-exit when the registry has been empty for
 * `idleExitCycles` consecutive cycles (the prune never drops a scope with queued or
 * recent outbox work, and a scope it pruned comes back when records are queued there
 * again), `heartbeat()` refreshes liveness on the host's
 * independent beat (and flags a stale-takeover so the host yields), and `release()`
 * drops the pidfile (only if we still own it). The host wraps it with a Realtime
 * subscription, a TTL work interval, and an independent heartbeat interval.
 */
export interface SyncDaemonController {
  acquire(): boolean;
  cycle(
    refreshSections?: readonly SupabaseRefreshSectionName[],
    options?: SyncDaemonCycleOptions
  ): Promise<SyncCycleOutcome>;
  /** Refresh the pidfile heartbeat; reports takeover so the host can yield (single-flight). */
  heartbeat(): WriteDaemonHeartbeatResult;
  /** Fail-safe live outbox check used before suppressing a recent self echo. */
  outboxEmpty?(): boolean;
  workspaceIds(): string[];
  release(): void;
}

/**
 * How long queued work keeps a stale registration alive after it last moved (a drain made progress
 * or a new record was written). Queued records that neither drain nor grow for this long are stuck:
 * a torn or corrupt pending line, or seq state ahead of its records, defers every drain forever.
 */
export const DEFAULT_QUEUED_WORK_RETENTION_MS = 24 * 60 * 60_000;

export type SyncScopeOutboxWork =
  /** Nothing queued and no recent drain progress. */
  | { kind: "none" }
  /** The drain made progress within the registration TTL: somebody wrote here recently. */
  | { kind: "recent-drain" }
  /** Records are queued (or the depth is unreadable) and moved within the retention window. */
  | { kind: "queued"; queued?: number }
  /** Records are queued but nothing drained or was written for the whole retention window. */
  | { kind: "stalled"; queued?: number; lastMovedAt?: string };

function isoAgeMs(value: string | undefined, now: Date): number | undefined {
  const parsed = value ? Date.parse(value) : Number.NaN;
  return Number.isFinite(parsed) ? now.getTime() - parsed : undefined;
}

function readOutboxCommittedSeq(cacheDir: string): number | undefined {
  try {
    const parsed = JSON.parse(readFileSync(join(cacheDir, "outbox.seq.json"), "utf8")) as { committedSeq?: unknown };
    return typeof parsed.committedSeq === "number" && Number.isSafeInteger(parsed.committedSeq)
      ? parsed.committedSeq
      : undefined;
  } catch {
    return undefined;
  }
}

/**
 * What outbox work this scope has that its registration timestamp cannot show. A session started
 * with `SERAI_SYNC_DAEMON=0` appends without ever refreshing the registration, so queued or recently
 * drained work, not only a hook touch, keeps a scope alive. That only holds while the work moves:
 * queued records untouched for `retentionMs` are `stalled`, so one undrainable line cannot pin a
 * scope and the daemon forever. An unreadable depth counts as queued (fail-safe) under the same bound.
 *
 * `lastNewRecordAt` is when the caller last saw the outbox's committed high-water advance; `null`
 * means it has seen none. A drain's compaction rewrites `outbox.seq.json` without adding a record, so
 * that sidecar's mtime is only the fallback for a caller that tracks no high-water (`undefined`).
 */
export function describeSyncScopeOutboxWork(
  scope: Pick<SyncScope, "cacheDir">,
  now: Date,
  maxAgeMs: number,
  retentionMs: number = DEFAULT_QUEUED_WORK_RETENTION_MS,
  lastNewRecordAt?: string | null
): SyncScopeOutboxWork {
  if (!existsSync(scope.cacheDir)) return { kind: "none" };
  let lastDrainProgressAt: string | undefined;
  try {
    lastDrainProgressAt = readSyncState(scope.cacheDir).lastDrainProgressAt;
  } catch {
    lastDrainProgressAt = undefined;
  }
  const progressAgeMs = isoAgeMs(lastDrainProgressAt, now);
  if (progressAgeMs !== undefined && progressAgeMs <= maxAgeMs) return { kind: "recent-drain" };
  let queued: number | undefined;
  try {
    queued = outboxPendingDepth(scope.cacheDir);
  } catch {
    queued = undefined;
  }
  if (queued === 0) return { kind: "none" };
  let observedWriteAt = lastNewRecordAt ?? undefined;
  if (lastNewRecordAt === undefined) {
    try {
      observedWriteAt = new Date(statSync(join(scope.cacheDir, "outbox.seq.json")).mtimeMs).toISOString();
    } catch {
      observedWriteAt = undefined;
    }
  }
  const movedAges = [progressAgeMs, isoAgeMs(observedWriteAt, now)].filter((age): age is number => age !== undefined);
  const lastMovedAt = [lastDrainProgressAt, observedWriteAt]
    .filter((value): value is string => value !== undefined)
    .sort((left, right) => Date.parse(right) - Date.parse(left))[0];
  // A negative age (a timestamp ahead of this clock) is treated as "just moved".
  const moved = movedAges.some((age) => age <= retentionMs);
  return moved
    ? { kind: "queued", ...(queued !== undefined ? { queued } : {}) }
    : { kind: "stalled", ...(queued !== undefined ? { queued } : {}), ...(lastMovedAt ? { lastMovedAt } : {}) };
}

/** True when {@link describeSyncScopeOutboxWork} says the scope's outbox work should keep it registered. */
export function syncScopeHasOutboxWork(
  scope: Pick<SyncScope, "cacheDir">,
  now: Date,
  maxAgeMs: number,
  retentionMs: number = DEFAULT_QUEUED_WORK_RETENTION_MS
): boolean {
  const work = describeSyncScopeOutboxWork(scope, now, maxAgeMs, retentionMs);
  return work.kind === "recent-drain" || work.kind === "queued";
}

function registrationKey(entry: SyncScope & { lastSeenAt: string }): string {
  return JSON.stringify([entry.cacheDir, entry.workspaceId, entry.projectId ?? null, entry.lastSeenAt]);
}

function syncScopesOutboxEmpty(scopes: readonly SyncScope[]): boolean {
  return scopes.every((scope) => {
    try {
      return outboxPendingDepth(scope.cacheDir) === 0;
    } catch {
      return false;
    }
  });
}

export function createSyncDaemonController(deps: SyncDaemonControllerDeps): SyncDaemonController {
  let handle: DaemonLockHandle | undefined;
  let idleCount = 0;
  let drainStartIndex = 0;
  let released = false;
  // Scopes this daemon pruned as idle, remembered for its lifetime with the queue depth they had
  // then. A writer that never refreshes the registration can queue records after the prune, and
  // the daemon must serve them instead of idling out on an empty registry (2026-09-24: 1,454
  // writes stranded for 4.7 h). Only NEW records restore a scope, so a stalled one cannot flap.
  const prunedIdleScopes = new Map<string, { scope: SyncScope; queuedAtPrune: number }>();
  // Stale registrations currently reported as kept for queued work, so the log says it once per
  // stretch; cleared when the registration is fresh again or the scope is pruned.
  const keptForWork = new Set<string>();
  // Scopes this daemon has tried to drain at least once. A stalled scope gets one attempt before
  // it is pruned, since a daemon that was down cannot have moved its queue.
  const drainAttempted = new Set<string>();
  // Track the monotonic committed high-water rather than the seq sidecar's mtime. Compaction
  // rewrites that sidecar after every drain attempt, but an unchanged committedSeq is not new work.
  const observedOutboxSeq = new Map<string, { committedSeq: number; lastNewRecordAt?: string }>();
  const queuedWorkRetentionMs = deps.queuedWorkRetentionMs ?? DEFAULT_QUEUED_WORK_RETENTION_MS;
  // Failure-search work sits in its own outbox file, which the mirror-outbox description above
  // never reads. What each stale scope's queue looked like at the previous cycle, so a queue the
  // drain is not reaching (its binding's refresh keeps failing, so the search never runs) stops
  // vouching for the registration after one attempt instead of pinning it for good.
  const failureSearchQueueSeen = new Map<string, string>();
  const failureSearchWorkIsMoving = (cacheDir: string): boolean => {
    let queue: string;
    try {
      queue = readFailureSearchOutboxRecords(cacheDir).map((record) => `${record.seq}:${record.attempts ?? 0}`).join(",");
    } catch {
      // An unreadable queue file must not throw out of the prune pass and take the cycle with it.
      return false;
    }
    const previous = failureSearchQueueSeen.get(cacheDir);
    if (!queue) {
      failureSearchQueueSeen.delete(cacheDir);
      return false;
    }
    failureSearchQueueSeen.set(cacheDir, queue);
    // Pending and either not yet tried by this daemon, or changed since the last look: a new
    // record, a drained prefix, or an attempt spent from the bounded retry budget.
    return !drainAttempted.has(cacheDir) || queue !== previous;
  };
  const phases = deps.phases ?? createSyncCyclePhaseTracker();

  const restorePrunedScopesWithQueuedWork = (now: Date): void => {
    if (prunedIdleScopes.size === 0) return;
    const registered = new Set(readSyncScopeRegistry(deps.registryPath).scopes.map((scope) => scope.cacheDir));
    for (const [cacheDir, { scope, queuedAtPrune }] of prunedIdleScopes) {
      if (registered.has(cacheDir) || !existsSync(cacheDir)) {
        prunedIdleScopes.delete(cacheDir);
        continue;
      }
      let queued: number;
      try {
        queued = outboxPendingDepth(cacheDir);
      } catch {
        continue; // unreadable now; the next cycle retries, and a supervising hook re-registers anyway
      }
      if (queued <= queuedAtPrune) continue;
      try {
        upsertSyncScope(deps.registryPath, scope, now);
        prunedIdleScopes.delete(cacheDir);
        deps.log(`restored scope ${cacheDir}: ${queued - queuedAtPrune} outbox record(s) were queued after it was pruned`);
      } catch (error) {
        deps.log(`restore scope ${cacheDir} failed: ${errMsg(error)}`);
      }
    }
  };

  // Single writer for every heartbeat (end-of-cycle AND the host's independent beat):
  // writes only while we own the pidfile and surfaces a live-newcomer takeover. Pass
  // markPushProgress ONLY at the end of a cycle that actually drained (pushed ops or
  // verified every outbox empty) — the plain liveness beat must never stamp progress,
  // so a beating-but-draining-nothing daemon lets its push age go stale (honest heartbeat).
  const beat = (markPushProgress = false): WriteDaemonHeartbeatResult => {
    if (released || !handle) return "absent";
    return refreshDaemonHeartbeat(deps.pidPath, handle.startedAt, deps.now(), { markPushProgress });
  };

  return {
    acquire(): boolean {
      handle = acquireDaemonLock(deps.pidPath, deps.now(), deps.build ? { build: deps.build } : {});
      return Boolean(handle);
    },
    heartbeat(): WriteDaemonHeartbeatResult {
      return beat();
    },
    async cycle(
      refreshSections?: readonly SupabaseRefreshSectionName[],
      options: SyncDaemonCycleOptions = {}
    ): Promise<SyncCycleOutcome> {
      const now = deps.now();
      restorePrunedScopesWithQueuedWork(now);
      let registry = readSyncScopeRegistry(deps.registryPath);
      const missing: SyncScopeRegistryEntry[] = [];
      const existingOrFreshScopes = registry.scopes.filter((scope) => {
        if (existsSync(scope.cacheDir)) return true;
        const seenAt = Date.parse(scope.lastSeenAt);
        if (Number.isFinite(seenAt) && now.getTime() - seenAt <= DEFAULT_SYNC_SCOPE_REFRESH_TTL_MS) return true;
        missing.push(scope);
        return false;
      });
      const withoutMissing = missing.length === 0 ? registry : { ...registry, scopes: existingOrFreshScopes };
      // An old registration alone never drops a scope whose outbox work is still moving.
      const workByDir = new Map<string, SyncScopeOutboxWork>();
      const failureSearchMovingByDir = new Map<string, boolean>();
      const liveRegistry = pruneStaleSyncScopes(withoutMissing, now, deps.scopeMaxAgeMs, {
        isActive: (entry) => {
          // A refused demo scope is dropped below whatever its outbox holds; never vouch for it.
          if (deps.refuseDemoScopes && isDemoFixtureSyncScope(entry)) return false;
          const committedSeq = readOutboxCommittedSeq(entry.cacheDir);
          const previous = observedOutboxSeq.get(entry.cacheDir);
          let lastNewRecordAt = previous?.lastNewRecordAt;
          if (committedSeq !== undefined && (!previous || committedSeq > previous.committedSeq)) {
            if (previous) lastNewRecordAt = now.toISOString();
            else {
              try {
                lastNewRecordAt = new Date(statSync(join(entry.cacheDir, "outbox.seq.json")).mtimeMs).toISOString();
              } catch {
                lastNewRecordAt = undefined;
              }
            }
          }
          if (committedSeq !== undefined) observedOutboxSeq.set(entry.cacheDir, { committedSeq, lastNewRecordAt });
          const work = describeSyncScopeOutboxWork(
            entry,
            now,
            deps.scopeMaxAgeMs,
            queuedWorkRetentionMs,
            lastNewRecordAt ?? null
          );
          workByDir.set(entry.cacheDir, work);
          // Once per cycle per directory: the answer compares against the previous cycle.
          let failureSearchMoving = failureSearchMovingByDir.get(entry.cacheDir);
          if (failureSearchMoving === undefined) {
            failureSearchMoving = failureSearchWorkIsMoving(entry.cacheDir);
            failureSearchMovingByDir.set(entry.cacheDir, failureSearchMoving);
          }
          const active = failureSearchMoving
            || work.kind === "recent-drain" || work.kind === "queued"
            || (work.kind === "stalled" && !drainAttempted.has(entry.cacheDir));
          if (active && !keptForWork.has(entry.cacheDir)) {
            keptForWork.add(entry.cacheDir);
            deps.log(
              `kept scope ${entry.cacheDir}: registration older than ${deps.scopeMaxAgeMs}ms, ` +
                "but its outbox has queued or recent work"
            );
          }
          return active;
        }
      });
      const freshCutoffMs = now.getTime() - deps.scopeMaxAgeMs;
      for (const entry of liveRegistry.scopes) {
        const seenAt = Date.parse(entry.lastSeenAt);
        if (Number.isFinite(seenAt) && seenAt >= freshCutoffMs) keptForWork.delete(entry.cacheDir);
      }
      const idle = withoutMissing.scopes.filter((scope) => !liveRegistry.scopes.includes(scope));
      if (missing.length > 0 || idle.length > 0) {
        // Locked read-modify-write that drops only the exact registrations judged above: a hook
        // that re-registered one of them meanwhile carries a newer lastSeenAt and survives.
        const dropped = new Set([...missing, ...idle].map(registrationKey));
        removeSyncScopes(deps.registryPath, (entry) => dropped.has(registrationKey(entry)));
      }
      for (const scope of missing) deps.log(`gc missing scope ${scope.cacheDir}; skipped cycle and removed registry entry`);
      for (const scope of idle) {
        keptForWork.delete(scope.cacheDir);
        failureSearchQueueSeen.delete(scope.cacheDir);
        const work = workByDir.get(scope.cacheDir);
        const queuedAtPrune = work?.kind === "stalled" ? work.queued ?? 0 : 0;
        if (!(deps.refuseDemoScopes && isDemoFixtureSyncScope(scope))) {
          prunedIdleScopes.set(scope.cacheDir, {
            scope: { cacheDir: scope.cacheDir, workspaceId: scope.workspaceId, projectId: scope.projectId },
            queuedAtPrune
          });
        }
        deps.log(
          work?.kind === "stalled"
            ? `pruned scope ${scope.cacheDir} with ${work.queued ?? "an unknown number of"} undrainable queued record(s): ` +
                `no drain progress or new writes for ${queuedWorkRetentionMs}ms` +
                (work.lastMovedAt ? ` (last moved ${work.lastMovedAt})` : "") +
                `; inspect it (dry-run) with \`hub cache triage-outbox --cacheDir ${scope.cacheDir} --json\``
            : `pruned idle scope ${scope.cacheDir}: registration older than ${deps.scopeMaxAgeMs}ms ` +
                "and no queued or recent outbox work"
        );
      }
      registry = liveRegistry;
      if (deps.refuseDemoScopes) {
        const refused = registry.scopes.filter(isDemoFixtureSyncScope);
        if (refused.length > 0) {
          removeSyncScopes(deps.registryPath, isDemoFixtureSyncScope);
          registry = { ...registry, scopes: registry.scopes.filter((scope) => !isDemoFixtureSyncScope(scope)) };
          for (const scope of refused) {
            deps.log(
              `refused demo scope ${scope.workspaceId}${scope.projectId ? `/${scope.projectId}` : ""} for ${scope.cacheDir}: ` +
                "this daemon is not in demo mode (SERAI_RUNTIME_MODE=demo); removed registry entry"
            );
          }
        }
      }
      if (registry.scopes.length === 0) {
        idleCount += 1;
        // No scopes = nothing pending anywhere = up to date: mark progress so an idle
        // daemon is never mistaken for push-wedged before it idle-exits.
        return {
          scopes: 0,
          idleExit: idleCount >= deps.idleExitCycles,
          takenOver: beat(true) === "taken-over",
          pushedTables: [],
          pushedTablesByWorkspace: {}
        };
      }
      idleCount = 0;
      const runtime = deps.runtime?.() ?? (deps.store
        ? { store: deps.store, embeddingSync: deps.embeddingSync, retrievalMaintenance: deps.retrievalMaintenance }
        : undefined);
      if (!runtime) throw new Error("sync daemon runtime is not initialized");
      const orderedScopes = registry.scopes.slice(drainStartIndex).concat(registry.scopes.slice(0, drainStartIndex));
      if (!deps.phases) phases.reset();
      const result = await runSyncCycleForScopes(
        runtime.store,
        orderedScopes,
        runtime.embeddingSync,
        syncScopeFailureSearch,
        refreshSections,
        {
          skipRefresh: options.skipRefresh,
          scheduledPoll: options.scheduledPoll,
          now: deps.now,
          // Still the pidfile owner: a newcomer that reclaimed a stale heartbeat (a laptop wake)
          // must not share the outbox with this daemon for the rest of the drain budget.
          shouldContinueDraining: () =>
            !released && handle !== undefined && assertDaemonOwnership(deps.pidPath, handle.startedAt) === "held",
          ...(runtime.retrievalMaintenance ? { retrievalMaintenance: runtime.retrievalMaintenance } : {}),
          phases,
          ...(deps.phaseTimeouts ? { phaseTimeouts: deps.phaseTimeouts } : {}),
          log: deps.log
        }
      );
      const attempted = result.results.filter((entry) => entry.drained !== undefined || entry.error !== undefined);
      drainStartIndex = (drainStartIndex + Math.max(1, attempted.length)) % registry.scopes.length;
      for (const entry of attempted) drainAttempted.add(entry.scope.cacheDir);
      const takenOver = beat(cycleMadePushProgress(result, registry.scopes)) === "taken-over";
      const embeddingDiagnostics = result.results.flatMap(({ scope, embeddings }) => {
        const summary = embeddingSyncDiagnosticSummary(embeddings);
        return summary ? [`embeddings${JSON.stringify([scope.workspaceId, scope.projectId ?? null])}: ${summary}`] : [];
      });
      deps.log(
        `cycle scopes=${result.scopes} workspaces=${result.workspaces} pushed=${result.pushed} persisted=${result.persisted} embeddings=${result.embeddingsPulled} failureSearches=${result.failureSearches} failureSearchMerged=${result.failureSearchMerged}` +
          formatSyncCyclePhaseDurations(phases) +
          (result.degradedFacets?.length ? ` carriedForward=${result.degradedFacets.join(",")}` : "") +
          (result.errors.length ? ` errors=${result.errors.length}: ${result.errors.slice(0, 3).join("; ")}` : "") +
          (embeddingDiagnostics.length ? ` ${embeddingDiagnostics.join("; ")}` : "")
      );
      return {
        scopes: registry.scopes.length,
        idleExit: false,
        takenOver,
        refreshFailed: !options.skipRefresh
          && result.results.some((entry) => !entry.persisted && !entry.refreshSkipped && !entry.syncLockBusy),
        pushedTables: result.pushedTables,
        pushedTablesByWorkspace: result.pushedTablesByWorkspace
      };
    },
    outboxEmpty(): boolean {
      return syncScopesOutboxEmpty(readSyncScopeRegistry(deps.registryPath).scopes);
    },
    workspaceIds(): string[] {
      return [...new Set(readSyncScopeRegistry(deps.registryPath).scopes.map((scope) => scope.workspaceId))];
    },
    release(): void {
      if (released) return;
      released = true;
      if (handle) releaseDaemonLock(deps.pidPath, handle.startedAt);
    }
  };
}

// --- hook-side ensure (register scope + spawn the daemon if it is down) -----
// One implementation lives in ./sync-daemon-ensure.ts (the hot path harness-hook-core
// imports it directly). Re-export it here so index.ts / session.ts share the exact same
// logic — including the honest-heartbeat wedge recovery — instead of a second copy.
export { ensureSyncDaemon } from "./sync-daemon-ensure.js";
export type { EnsureSyncDaemonInput, EnsureSyncDaemonResult } from "./sync-daemon-ensure.js";

function syncLogMaxBytes(): number {
  const parsed = Number(process.env.SERAI_SYNC_LOG_MAX_BYTES?.trim());
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : DEFAULT_SYNC_LOG_MAX_BYTES;
}

function rotateDaemonLog(logPath: string, incomingBytes: number): void {
  let size = 0;
  try {
    size = statSync(logPath).size;
  } catch {
    return;
  }
  if (size === 0 || size + incomingBytes <= syncLogMaxBytes()) return;
  const first = `${logPath}.1`;
  const second = `${logPath}.2`;
  if (existsSync(second)) unlinkSync(second);
  if (existsSync(first)) renameSync(first, second);
  renameSync(logPath, first);
}

export function createDaemonLogger(logPath: string): (line: string) => void {
  return (line: string) => {
    try {
      const rendered = `${new Date().toISOString()} [pid ${process.pid}] ${line}\n`;
      mkdirSync(dirname(logPath), { recursive: true });
      rotateDaemonLog(logPath, Buffer.byteLength(rendered));
      appendFileSync(logPath, rendered);
    } catch {
      // logging is best-effort; never let it sink the daemon
    }
  };
}

// --- personal-tree skill watcher (DESIGN §12 N7; W1 seam map §5, S1/S3/S8) -------
//
// The daemon owned no filesystem watcher at all, so an edit to a personal skill sat on
// disk until the NEXT SessionStart probed it. This adds exactly one watcher, on exactly
// one tree — the personal root `~/.agents/skills` (S1: never a repo tree, never a
// worktree; a lane worktree's `.agents/skills` is a checkout artifact, not the operator's
// authored estate). It has no scheduler of its own: it coalesces a burst into one wake and
// hands that wake to the daemon's existing `scheduleCycle`, and it is torn down in `stop()`
// with the timers and the Realtime channels.

/** Coalescing window for a burst of editor writes. One wake per burst, not one per write. */
export const DEFAULT_SKILL_WATCH_DEBOUNCE_MS = 5_000;
/** Fallback cadence when the platform cannot do a recursive watch. */
export const DEFAULT_SKILL_WATCH_POLL_INTERVAL_MS = 30_000;
/** Machine-global watcher status file, beside the pidfile and the scope registry. */
export const SKILL_WATCH_STATE_FILE = "serai-sync.skill-watch.json";

export type SkillWatchStatus = "watching" | "polling" | "off";

/** A SKILL.md path plus the sha256 of its bytes (the shape `computeSkillSyncDrift` returns). */
export interface SkillWatchFingerprint {
  path: string;
  hash: string;
}

/** The minimum of `fs.FSWatcher` this module uses; a test seam can satisfy it directly. */
export interface SkillWatchHandle {
  close(): void;
  /**
   * The runtime error channel. `fs.watch` returns an `FSWatcher` EventEmitter, and a later `'error'`
   * (inotify `ENOSPC`/`EPERM`, a recursive-subtree failure, the watched root removed) with NO
   * listener throws an UNCAUGHT exception — which on the daemon path takes the outbox drain, the
   * heartbeat and the Realtime socket down with it (review MAJOR-3). Optional so a test seam or a
   * future non-EventEmitter handle stays assignable.
   */
  on?(event: "error", listener: (error: unknown) => void): unknown;
}

export interface SkillTreeWatcherDeps {
  /** HOME whose `~/.agents/skills` personal tree is watched. */
  homeDir: string;
  /** Fires once per coalesced burst (watch) or once per observed change (poll). */
  onChange: (reason: "watch" | "poll") => void;
  /**
   * Current fingerprints of the watched tree. Always `computeSkillSyncDrift(...).next` in
   * production: it is the NON-committing half of the drift pair, so the watcher can never
   * consume the SessionStart hook's "one change, reported once" manifest (GAP 11).
   */
  fingerprint: () => Promise<readonly SkillWatchFingerprint[]>;
  debounceMs?: number;
  pollIntervalMs?: number;
  selfEchoWindowMs?: number;
  now?: () => number;
  log?: (line: string) => void;
  /** Test seam for `fs.watch(root, { recursive: true })`. */
  watchFactory?: (root: string, listener: (event: string, filename: string | null) => void) => SkillWatchHandle;
}

export interface SkillTreeWatcher {
  readonly status: SkillWatchStatus;
  readonly root: string;
  /** Why the watcher is not `watching`, for the daemon status line. */
  readonly detail?: string;
  /**
   * Record what the daemon itself just left on disk so its own writes cannot re-trigger a push.
   * Feeds the realpath+sha self-echo set; entries expire after `selfEchoWindowMs`. ONLY paths a
   * cycle reports having written belong here — never "whatever is on disk now" (review MINOR-1).
   */
  noteSelfWrite(paths: readonly string[]): void;
  /** Re-baseline the poll comparison after a cycle. */
  rebaseline(): Promise<void>;
  /**
   * Re-stat the personal root: arm when it has appeared, disarm (and report `off`) when it is gone.
   * Driven by the daemon's existing heartbeat interval — no timer of its own.
   */
  recheckRoot(): SkillWatchStatus;
  close(): void;
}

/**
 * Names a watcher wake must never be spent on: backup copies the reconciler writes beside a
 * replaced body, editor/atomic-rename scratch files, and Serai's own `.serai-*` scratch.
 * Checked per path SEGMENT, because the event filename is a relative path under the root.
 */
const IGNORED_SKILL_WATCH_SEGMENT = /(^\.serai-)|(^\.#)|(^~)|(\.bak$)|(\.tmp$)|(\.swp$)|(\.swx$)|(~$)|(^\.DS_Store$)/;

export function isIgnoredSkillWatchPath(relPath: string): boolean {
  const segments = relPath.split(/[\\/]+/).filter(Boolean);
  if (segments.length === 0) return true;
  return segments.some((segment) => IGNORED_SKILL_WATCH_SEGMENT.test(segment));
}

function safeRealpath(path: string): string | undefined {
  try {
    return realpathSync(path);
  } catch {
    return undefined;
  }
}

function rootFileIdentity(path: string): { dev: bigint; ino: bigint } | undefined {
  try {
    const stat = statSync(path, { bigint: true });
    return { dev: stat.dev, ino: stat.ino };
  } catch {
    return undefined;
  }
}

/**
 * Realpath of `path`, or of its nearest existing ancestor when the event was a deletion.
 * Bounded by the walk to `root`'s parent so a pathological path cannot loop.
 */
function realpathOrNearestAncestor(path: string, root: string): string | undefined {
  let current = path;
  for (let depth = 0; depth < 64; depth += 1) {
    const resolved = safeRealpath(current);
    if (resolved) return resolved;
    const parent = dirname(current);
    if (parent === current || parent.length < root.length) return undefined;
    current = parent;
  }
  return undefined;
}

/**
 * Is `candidate` the canonical root or something below it? Both are realpaths.
 *
 * Under the Windows grammar `relative()` answers with an ABSOLUTE path when the two sit on
 * different drives or shares. A drive-letter answer (`D:\\elsewhere`) starts with neither `..`
 * nor a separator, so it is recognised through `isAbsolute`: a path on another drive is outside.
 * Under the POSIX grammar an absolute answer always starts with the separator, so nothing changes.
 * `pathApi` is a test seam for the path grammar; every production caller omits it.
 */
export function isInsideRoot(
  candidate: string,
  canonicalRoot: string,
  pathApi: Pick<typeof nativePath, "relative" | "isAbsolute" | "sep"> = nativePath
): boolean {
  if (candidate === canonicalRoot) return true;
  const rel = pathApi.relative(canonicalRoot, candidate);
  return rel.length > 0 && !rel.startsWith("..") && !rel.startsWith(pathApi.sep) && !pathApi.isAbsolute(rel);
}

function fileSha(path: string): string | undefined {
  try {
    return createHash("sha256").update(readFileSync(path)).digest("hex");
  } catch {
    return undefined;
  }
}

function sameFingerprints(left: readonly SkillWatchFingerprint[], right: readonly SkillWatchFingerprint[]): boolean {
  if (left.length !== right.length) return false;
  const byPath = new Map(left.map((entry) => [entry.path, entry.hash]));
  return right.every((entry) => byPath.get(entry.path) === entry.hash);
}

/**
 * One watcher on the personal skill tree. Returns a handle whose `status` is honest about
 * what this platform actually gave us:
 *
 * - `watching` — a recursive `fs.watch` is live on the root.
 * - `polling` — recursive watching is unsupported here, so the tree is re-fingerprinted on
 *   `pollIntervalMs` and compared against an IN-PROCESS baseline (never the on-disk sync
 *   manifest, which belongs to the SessionStart hook's one-shot).
 * - `off` — the personal root does not exist, so there is nothing to watch. Not terminal: the
 *   daemon calls {@link SkillTreeWatcher.recheckRoot} on its heartbeat, so a fresh host that creates
 *   `~/.agents/skills` later arms without a restart, and a root that disappears flips back to `off`.
 */
export function createSkillTreeWatcher(deps: SkillTreeWatcherDeps): SkillTreeWatcher {
  const root = codexUserSkillRoot(deps.homeDir);
  const now = deps.now ?? (() => Date.now());
  const log = deps.log ?? ((): void => {});
  const debounceMs = deps.debounceMs ?? DEFAULT_SKILL_WATCH_DEBOUNCE_MS;
  const pollIntervalMs = deps.pollIntervalMs ?? DEFAULT_SKILL_WATCH_POLL_INTERVAL_MS;
  const selfEchoWindowMs = deps.selfEchoWindowMs ?? SELF_ECHO_SUPPRESSION_WINDOW_MS;
  const selfWritten = new Map<string, { hash: string; atMs: number }>();

  let status: SkillWatchStatus = "off";
  let detail: string | undefined;
  let closed = false;
  let handle: SkillWatchHandle | undefined;
  let debounceTimer: ReturnType<typeof setTimeout> | undefined;
  let pollTimer: ReturnType<typeof setInterval> | undefined;
  let pollBaseline: readonly SkillWatchFingerprint[] | undefined;
  // Resolved at every (re)arm rather than once at construction: the personal root can be created
  // after the daemon starts (a fresh host installing its first skill) or deleted under us.
  let canonicalRoot: string | undefined;
  let rootIdentity: { dev: bigint; ino: bigint } | undefined;
  // Where the watch last attached. A first arm keeps following whatever the personal root is
  // (a host may deliberately link it elsewhere); a RE-arm may land on that same place or inside
  // the home directory, but never follow a root that was swapped for a link leading out of it.
  let lastArmedRoot: string | undefined;
  let refusedRoot: string | undefined;

  /** True when a re-arm would move the watch to a new place outside the home directory. */
  const leavesHome = (resolvedRoot: string): boolean => {
    if (lastArmedRoot === undefined || resolvedRoot === lastArmedRoot) return false;
    const canonicalHome = safeRealpath(deps.homeDir);
    return !canonicalHome || !isInsideRoot(resolvedRoot, canonicalHome);
  };

  const wake = (reason: "watch" | "poll"): void => {
    if (closed) return;
    deps.onChange(reason);
  };

  const scheduleWake = (): void => {
    if (closed || debounceTimer) return; // leading event owns the window; the burst folds into it
    debounceTimer = setTimeout(() => {
      debounceTimer = undefined;
      wake("watch");
    }, debounceMs);
    debounceTimer.unref?.();
  };

  const isSelfEcho = (canonicalPath: string): boolean => {
    const recorded = selfWritten.get(canonicalPath);
    if (!recorded) return false;
    if (now() - recorded.atMs >= selfEchoWindowMs) {
      selfWritten.delete(canonicalPath);
      return false;
    }
    // Content-equality is what makes this sound: a file whose bytes still hash to what the
    // daemon left there has nothing to push, so suppressing it can never drop a real edit.
    return fileSha(canonicalPath) === recorded.hash;
  };

  const onEvent = (_event: string, filename: string | null): void => {
    if (closed || !filename || !canonicalRoot) return;
    if (isIgnoredSkillWatchPath(filename)) return;
    const canonicalPath = realpathOrNearestAncestor(join(root, filename), root);
    if (!canonicalPath || !isInsideRoot(canonicalPath, canonicalRoot)) return; // escaping symlink / foreign tree
    if (isSelfEcho(canonicalPath)) return;
    scheduleWake();
  };

  const startPolling = (reason: string): void => {
    status = "polling";
    detail = reason;
    if (pollTimer) return; // already polling; keep the one interval
    pollTimer = setInterval(() => {
      if (closed) return;
      void (async () => {
        try {
          const next = await deps.fingerprint();
          if (pollBaseline && !sameFingerprints(pollBaseline, next)) {
            pollBaseline = next;
            wake("poll");
            return;
          }
          pollBaseline = next;
        } catch (error) {
          log(`skill watch poll failed: ${errMsg(error)}`);
        }
      })();
    }, pollIntervalMs);
    pollTimer.unref?.();
    void deps.fingerprint().then((entries) => {
      pollBaseline ??= entries;
    }).catch(() => {});
  };

  const closeHandle = (): void => {
    try {
      handle?.close();
    } catch {
      // a watcher already closed by the platform is not an error
    }
    handle = undefined;
  };

  /** Attach a watch to the root if it exists. Idempotent; reports the resulting status. */
  const arm = (): void => {
    if (closed || handle) return;
    const resolvedRoot = safeRealpath(root);
    if (resolvedRoot && leavesHome(resolvedRoot)) {
      canonicalRoot = undefined;
      rootIdentity = undefined;
      status = pollTimer ? "polling" : "off";
      detail = `personal skill root ${root} now resolves outside the home directory; not watching it`;
      if (refusedRoot !== resolvedRoot) {
        refusedRoot = resolvedRoot;
        log(`skill watch root ${root} was replaced by a link leading outside the home directory; not rearming`);
      }
      return;
    }
    refusedRoot = undefined;
    canonicalRoot = resolvedRoot;
    if (!canonicalRoot) {
      status = pollTimer ? "polling" : "off";
      detail = `personal skill root ${root} does not exist`;
      return;
    }
    lastArmedRoot = canonicalRoot;
    rootIdentity = rootFileIdentity(canonicalRoot);
    try {
      handle = deps.watchFactory
        ? deps.watchFactory(root, onEvent)
        : watch(root, { recursive: true }, onEvent);
      status = "watching";
      detail = undefined;
      // MAJOR-3: the runtime error channel. Without this listener an `'error'` on the FSWatcher is
      // an uncaught exception that kills the whole daemon, not just the watcher. Degrade to the
      // poll fallback and record why, exactly as an unsupported-recursive attach does.
      handle.on?.("error", (error) => {
        if (closed) return;
        log(`skill watch error: ${errMsg(error)}; degrading to poll`);
        closeHandle();
        startPolling(`watch failed (${errMsg(error)}); polling every ${pollIntervalMs}ms`);
      });
    } catch (error) {
      // ERR_FEATURE_UNAVAILABLE_ON_PLATFORM (recursive watching) and EMFILE both land here.
      startPolling(`recursive watch unavailable (${errMsg(error)}); polling every ${pollIntervalMs}ms`);
    }
  };

  arm();

  return {
    get status() {
      return status;
    },
    root,
    get detail() {
      return detail;
    },
    noteSelfWrite(paths: readonly string[]): void {
      const atMs = now();
      for (const path of paths) {
        const canonicalPath = safeRealpath(path);
        if (!canonicalPath || !canonicalRoot || !isInsideRoot(canonicalPath, canonicalRoot)) continue;
        const hash = fileSha(canonicalPath);
        if (hash) selfWritten.set(canonicalPath, { hash, atMs });
      }
      for (const [path, entry] of selfWritten) {
        if (atMs - entry.atMs >= selfEchoWindowMs) selfWritten.delete(path);
      }
    },
    async rebaseline(): Promise<void> {
      // Revise round 1 (review MINOR-1): refresh ONLY the poll baseline. The first cut also fed
      // every post-cycle SKILL.md into `noteSelfWrite`, so a human edit landing WHILE the cycle ran
      // was recorded as the daemon's own bytes and suppressed for the echo window — the daemon never
      // wrote those bytes, so "suppression can never drop a real edit" was not the implemented
      // invariant. Self-echo is now driven exclusively by paths the cycle REPORTS having written.
      pollBaseline = await deps.fingerprint();
    },
    recheckRoot(): SkillWatchStatus {
      // Revise round 1 (review MAJOR-5). Two dishonest states existed: a root missing at daemon
      // start produced a permanently inert `off` handle (so a fresh host never armed until the
      // daemon restarted), and a root deleted afterwards left `status` reading `"watching"` forever
      // while nothing was watched. The daemon re-checks on its existing heartbeat interval.
      if (closed) return status;
      const resolved = safeRealpath(root);
      if (!resolved) {
        if (handle) {
          log(`skill watch root ${root} disappeared; disarming`);
          closeHandle();
          clearTimeout(debounceTimer);
          debounceTimer = undefined;
        }
        canonicalRoot = undefined;
        rootIdentity = undefined;
        status = pollTimer ? "polling" : "off";
        detail = `personal skill root ${root} does not exist`;
        return status;
      }
      const nextIdentity = rootFileIdentity(resolved);
      if (!nextIdentity) return status;
      if (handle && rootIdentity && (nextIdentity.dev !== rootIdentity.dev || nextIdentity.ino !== rootIdentity.ino)) {
        log(`skill watch root ${root} was replaced; re-checking it`);
        closeHandle();
        clearTimeout(debounceTimer);
        debounceTimer = undefined;
        canonicalRoot = undefined;
        rootIdentity = undefined;
        arm();
      }
      if (!handle && status !== "polling") arm();
      return status;
    },
    close(): void {
      if (closed) return;
      closed = true;
      clearTimeout(debounceTimer);
      debounceTimer = undefined;
      clearInterval(pollTimer);
      pollTimer = undefined;
      closeHandle();
    }
  };
}

export interface SkillWatchState {
  status: SkillWatchStatus;
  root: string;
  updatedAt: string;
  pid?: number;
  detail?: string;
  lastCycle?: {
    at: string;
    reason: "watch" | "poll";
    ok: boolean;
    pushed?: number;
    pulled?: number;
    conflicts?: number;
    error?: string;
  };
}

export function skillWatchStatePath(homeDir: string): string {
  return join(agentConfigDir(homeDir), SKILL_WATCH_STATE_FILE);
}

export function writeSkillWatchState(homeDir: string, state: SkillWatchState): void {
  try {
    const path = skillWatchStatePath(homeDir);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, `${JSON.stringify(state, null, 2)}\n`, "utf8");
  } catch {
    // status reporting is best-effort; it must never sink the daemon
  }
}

export function readSkillWatchState(homeDir: string): SkillWatchState | undefined {
  try {
    const parsed = JSON.parse(readFileSync(skillWatchStatePath(homeDir), "utf8")) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return undefined;
    const record = parsed as SkillWatchState;
    return record.status === "watching" || record.status === "polling" || record.status === "off" ? record : undefined;
  } catch {
    return undefined;
  }
}

/**
 * What a READER (doctor, sync-status) may honestly claim about the watcher.
 *
 * The state file is written by a live daemon and never cleaned up by a crash, so a stale
 * `watching` record must not be reported as live. Cross it with daemon liveness: no live
 * daemon ⇒ nothing is watching, whatever the file says.
 */
export function resolveSkillWatchStatus(homeDir: string, now: Date = new Date()): SkillWatchStatus {
  if (!isDaemonLive(daemonPidfilePath(homeDir), now)) return "off";
  return readSkillWatchState(homeDir)?.status ?? "off";
}

export interface SkillSyncCycleOutcome {
  ok: boolean;
  /** Absolute paths this cycle wrote, so their own fs events cannot re-trigger a push. */
  writtenPaths?: readonly string[];
  pushed?: number;
  pulled?: number;
  conflicts?: number;
  error?: string;
}

export interface SkillSyncCycleInput {
  homeDir: string;
  scopes: readonly SyncScope[];
  reason: "watch" | "poll";
}

export type SkillSyncCycleRunner = (input: SkillSyncCycleInput) => Promise<SkillSyncCycleOutcome>;

/**
 * The default wake action: reconcile the personal root in PUSH mode for the scope the
 * daemon is already maintaining.
 *
 * Executes `runSyncSkillsCommand` in apply mode (`acceptLocalContributions: "self-originated"`),
 * returning `writtenPaths` so the skill watcher can record them as self-writes to suppress
 * self-echoes during file watching.
 */
export async function runDefaultSkillSyncCycle(input: SkillSyncCycleInput): Promise<SkillSyncCycleOutcome> {
  const scope = input.scopes[0];
  if (!scope) return { ok: false, error: "no registered sync scope" };
  const actorId = readAgentConfig(input.homeDir, "codex")?.agentId ?? readAgentConfig(input.homeDir)?.agentId;
  if (!actorId) return { ok: false, error: "no agent identity on this host" };
  const skillSyncModuleName = "./" + "sync-skills.js";
  const { runSyncSkillsCommand } = await import(skillSyncModuleName) as typeof import("./sync-skills.js");
  const push = await runSyncSkillsCommand({
    workspaceId: scope.workspaceId,
    projectId: scope.projectId,
    actorId,
    homeDir: input.homeDir,
    surface: "codex",
    apply: true,
    acceptLocalContributions: "self-originated"
  });
  const applied = push.mode === "apply" && !("direction" in push) ? push.applied : undefined;
  return {
    ok: true,
    writtenPaths: push.mode === "apply" ? push.writtenPaths : undefined,
    pushed: (applied?.imports.length ?? 0) + (applied?.acceptedContributions.length ?? 0),
    conflicts: push.plan.items.filter((item) => item.action === "conflict").length
  };
}

/** Non-committing fingerprints of the personal tree (GAP 11: never `probeSkillSyncDrift`). */
export async function personalSkillTreeFingerprints(homeDir: string): Promise<readonly SkillWatchFingerprint[]> {
  const skillSyncModuleName = "./" + "sync-skills.js";
  const { computeSkillSyncDrift } = await import(skillSyncModuleName) as typeof import("./sync-skills.js");
  return computeSkillSyncDrift({ homeDir, surface: "codex" }).next;
}

// --- realtime client (structural; avoids a direct @supabase/supabase-js type dep) -

export interface RealtimeChannelLike {
  on(type: "broadcast", filter: { event: string }, callback: (message: { payload?: unknown }) => void): RealtimeChannelLike;
  subscribe(callback?: (status: string) => void): RealtimeChannelLike;
}

export interface RealtimeClientLike {
  channel(name: string, options?: { config?: { private?: boolean } }): RealtimeChannelLike;
  removeChannel(channel: RealtimeChannelLike): unknown;
}

function normalizeRealtimeTableName(table: string): string {
  const trimmed = table.trim().toLowerCase().replaceAll('"', "");
  return trimmed.split(".").filter(Boolean).at(-1) ?? trimmed;
}

function realtimeTablesFromPayload(payload: unknown): string[] {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) return [];
  const { table, tables } = payload as { table?: unknown; tables?: unknown };
  const values = [
    ...(typeof table === "string" ? [table] : []),
    ...(Array.isArray(tables) ? tables.filter((value): value is string => typeof value === "string") : [])
  ];
  return [...new Set(values.map(normalizeRealtimeTableName).filter(Boolean))];
}

export function refreshSectionsForRealtimePayload(payload: unknown): SupabaseRefreshSectionName[] | undefined {
  const tables = realtimeTablesFromPayload(payload);
  if (tables.length === 0) return undefined;
  const sections = new Set<SupabaseRefreshSectionName>();
  for (const table of tables) {
    const mapped = refreshSectionsForSupabaseTable(table);
    if (mapped.length === 0) {
      if (NON_HYDRATED_WRITE_TABLES.has(table)) continue;
      return undefined;
    }
    for (const section of boundedMirrorRefreshSections(mapped)) sections.add(section);
  }
  return [...sections];
}

export interface RunSyncDaemonOptions {
  homeDir?: string;
  surface?: AgentSurface;
  ttlMs?: number;
  /** Full safety reconciliation, independent of push/poll ticks. Default 30 minutes. */
  reconcileIntervalMs?: number;
  /** Independent liveness beat, decoupled from `ttlMs`. Default DEFAULT_HEARTBEAT_INTERVAL_MS. */
  heartbeatIntervalMs?: number;
  /** Grace after a signal before the force-exit fallback fires. Default DEFAULT_FORCE_EXIT_GRACE_MS. */
  forceExitGraceMs?: number;
  /** Force-exit action; injected in tests so the SIGTERM/SIGINT fallback never kills the runner. */
  onForceExit?: () => void;
  /** Stop the daemon when one cycle stays in flight this long. Default {@link DEFAULT_SYNC_CYCLE_WATCHDOG_MS}. */
  cycleWatchdogMs?: number;
  /** Monotonic milliseconds for the cycle watchdog. Default `performance.now()`; a test seam. */
  monotonicNowMs?: () => number;
  /** Retrieval-maintenance and embedding-sync budgets. Default {@link syncDaemonPhaseTimeouts} (env). */
  phaseTimeouts?: SyncPhaseTimeouts;
  scopeMaxAgeMs?: number;
  idleExitCycles?: number;
  /** Wall clock used for self-echo age checks and controller state timestamps. */
  now?: () => Date;
  store?: SyncDaemonStore;
  /** Construct the backend store after the pidfile is held; primarily a startup-order test seam. */
  createStore?: () => SyncDaemonStore;
  /**
   * LOAD-REGRESSION-0925 review F4: the installed CLI/core build stamp, compared after every cycle
   * against the one this daemon booted with. Default {@link computeSyncDaemonBuildStamp}.
   */
  buildStamp?: () => string | undefined;
  /** How long a changed build must stay stable before the daemon hands over. Default 60s. */
  buildChangeSettleMs?: number;
  /** Spawn the successor after a build-change handover. Default: the contained detached spawn. `false` = refused. */
  respawnAfterBuildChange?: () => boolean | void;
  /**
   * LOADREG-D3/D4: the refusal a successor spawn would hit now, asked before a build-change handover
   * and used to name a refused one. Default {@link syncDaemonSuccessorSpawnRefusal} for this HOME.
   */
  successorSpawnRefusal?: () => SyncDaemonSuccessorRefusal | undefined;
  /** Spawn the successor after a cycle-watchdog stop. Default: the contained detached spawn. */
  respawnAfterWatchdog?: () => boolean | void;
  realtimeClient?: RealtimeClientLike;
  createController?: (deps: SyncDaemonControllerDeps) => SyncDaemonController;
  /** Observe a completed cycle; failures are logged and never alter sync behavior. */
  onCycle?: (input: { store: SyncDaemonStore; outcome: SyncCycleOutcome }) => void | Promise<void>;
  /** Attach the personal-tree skill watcher (`~/.agents/skills`). Default true. */
  skillWatch?: boolean;
  /** Coalescing window for the skill watcher. Default DEFAULT_SKILL_WATCH_DEBOUNCE_MS. */
  skillWatchDebounceMs?: number;
  /** Poll cadence used when recursive watching is unsupported. Default DEFAULT_SKILL_WATCH_POLL_INTERVAL_MS. */
  skillWatchPollIntervalMs?: number;
  /** Test seam for `fs.watch(root, { recursive: true })`. */
  skillWatchFactory?: (root: string, listener: (event: string, filename: string | null) => void) => SkillWatchHandle;
  /** Test seam for the non-committing personal-tree fingerprints. */
  skillFingerprint?: (homeDir: string) => Promise<readonly SkillWatchFingerprint[]>;
  /** The wake action. Defaults to {@link runDefaultSkillSyncCycle}. */
  runSkillSyncCycle?: SkillSyncCycleRunner;
  /**
   * Whether this daemon serves demo-fixture scopes. Defaults to `SERAI_RUNTIME_MODE=demo`; any
   * other daemon refuses them (see {@link SyncDaemonControllerDeps.refuseDemoScopes}).
   */
  demoMode?: boolean;
}

export interface RunSyncDaemonResult {
  started: boolean;
  reason?: string;
}

export interface StaleSyncScopeReport {
  cacheDir: string;
  reason: "cycle-overdue" | "snapshot-stale";
  ageMs: number;
  thresholdMs: number;
}

function parseTime(value: string | undefined): number | undefined {
  if (!value) return undefined;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : undefined;
}

export function reportStaleRegisteredScopes(
  registryPath: string,
  ttlMs: number,
  log: (line: string) => void,
  now: Date = new Date()
): StaleSyncScopeReport[] {
  const thresholdMs = ttlMs * STALE_SCOPE_TTL_MULTIPLIER;
  const nowMs = now.getTime();
  const reports: StaleSyncScopeReport[] = [];
  for (const scope of readSyncScopeRegistry(registryPath).scopes) {
    const state = readSyncState(scope.cacheDir);
    const started = parseTime(state.lastCycleStartedAt);
    const completed = parseTime(state.lastCycleCompletedAt);
    if (started !== undefined && started > (completed ?? 0)) {
      const ageMs = nowMs - started;
      if (ageMs > thresholdMs) {
        const error = `cycle exceeded ${thresholdMs}ms without completing`;
        if (state.lastError !== error) {
          log(`stale scope ${scope.cacheDir}: ${error}`);
          try {
            writeScopeHealthError(scope.cacheDir, state, error);
          } catch (writeError) {
            log(`stale scope ${scope.cacheDir}: failed to write sync health: ${errMsg(writeError)}`);
          }
        }
        reports.push({ cacheDir: scope.cacheDir, reason: "cycle-overdue", ageMs, thresholdMs });
        continue;
      }
    }
    // Header probe only: this runs on every 30 s heartbeat, and parsing the whole snapshot for one
    // timestamp allocated 1.3-1.5 GB per 200-240 s against a 54.7 MB snapshot (syncbloat-0923).
    const snapshotTime = parseTime(readMirrorSnapshotSyncedAt(scope.cacheDir) ?? state.lastSuccessAt ?? state.lastSyncedAt);
    if (snapshotTime !== undefined) {
      const ageMs = nowMs - snapshotTime;
      if (ageMs > thresholdMs) {
        const error = `snapshot stale beyond ${thresholdMs}ms`;
        if (state.lastError !== error) {
          log(`stale scope ${scope.cacheDir}: ${error} ageMs=${ageMs}`);
          try {
            writeScopeHealthError(scope.cacheDir, state, error);
          } catch (writeError) {
            log(`stale scope ${scope.cacheDir}: failed to write sync health: ${errMsg(writeError)}`);
          }
        }
        reports.push({ cacheDir: scope.cacheDir, reason: "snapshot-stale", ageMs, thresholdMs });
      }
    }
  }
  return reports;
}

function writeScopeHealthError(cacheDir: string, state: ReturnType<typeof readSyncState>, error: string): void {
  writeSyncState(cacheDir, {
    ...state,
    heartbeatAt: new Date().toISOString(),
    lastError: error,
    consecutiveErrors: (state.consecutiveErrors ?? 0) + 1
  });
}

/**
 * Entry point for the `sync-daemon` command. Acquires the single-flight pidfile,
 * builds a network store + Realtime client, runs an immediate cycle (drain + seed),
 * then blocks — refreshing on a debounced Realtime nudge and on a TTL safety net —
 * until a signal or an idle-exit. Resolves only when the daemon stops, so the
 * command keeps the process alive. No-ops cleanly when Supabase env is absent or a
 * live daemon already holds the pidfile.
 */
export async function runSyncDaemon(options: RunSyncDaemonOptions = {}): Promise<RunSyncDaemonResult> {
  if (process.env.SERAI_STORE_MODE === "sqlite") return { started: false, reason: "local-store-authority" };
  const homeDir = options.homeDir ?? homedir();
  const cadences = syncDaemonCadences();
  const ttlMs = options.ttlMs ?? cadences.ttlMs;
  const reconcileIntervalMs = options.reconcileIntervalMs ?? cadences.reconcileIntervalMs;
  const heartbeatIntervalMs = options.heartbeatIntervalMs ?? DEFAULT_HEARTBEAT_INTERVAL_MS;
  const forceExitGraceMs = options.forceExitGraceMs ?? DEFAULT_FORCE_EXIT_GRACE_MS;
  const cycleWatchdogMs = options.cycleWatchdogMs ?? DEFAULT_SYNC_CYCLE_WATCHDOG_MS;
  const monotonicNowMs = options.monotonicNowMs ?? ((): number => performance.now());
  const phaseTimeouts = options.phaseTimeouts ?? syncDaemonPhaseTimeouts();
  // Same monotonic clock as the watchdog, so a phase's age and the cycle's age agree across sleeps.
  const phases = createSyncCyclePhaseTracker(monotonicNowMs);
  const onForceExit = options.onForceExit ?? ((): void => {
    process.exit(0);
  });
  const scopeMaxAgeMs = options.scopeMaxAgeMs ?? DEFAULT_SCOPE_MAX_AGE_MS;
  const idleExitCycles = options.idleExitCycles ?? DEFAULT_IDLE_EXIT_CYCLES;
  const now = options.now ?? (() => new Date());
  const log = createDaemonLogger(daemonLogPath(homeDir));
  const hasInjectedRuntime = Boolean((options.store || options.createStore) && options.realtimeClient);
  const readBuildStamp = (): string | undefined => {
    try {
      return (options.buildStamp ?? computeSyncDaemonBuildStamp)();
    } catch {
      return undefined;
    }
  };
  const bootBuild = readBuildStamp();
  const buildChangeSettleMs = options.buildChangeSettleMs ?? DEFAULT_SYNC_DAEMON_BUILD_CHANGE_SETTLE_MS;

  if (!hasInjectedRuntime && !hasSupabaseRuntimeEnv()) {
    log("no Supabase runtime env; sync daemon cannot run (hooks still serve the warm mirror locally)");
    return { started: false, reason: "no-supabase-env" };
  }

  // Cheap pre-check BEFORE building the store and Realtime client. `controller.acquire()`
  // below stays the authoritative race-safe single-flight; this only avoids constructing
  // network handles we are about to throw away when a live daemon already owns the pidfile.
  // Those handles were being created before the acquire and never torn down on the `locked`
  // return, which is a latent way for a losing spawn to linger holding an event-loop ref.
  if (!hasInjectedRuntime && isDaemonLive(daemonPidfilePath(homeDir), now())) {
    log("another daemon holds the pidfile; exiting before opening a backend connection");
    return { started: false, reason: "locked" };
  }

  let store = options.store;
  let client = options.realtimeClient;
  let embeddingSync: ((scope: SyncScope) => Promise<EmbeddingSyncOutcome>) | undefined;
  let retrievalMaintenance: RetrievalMaintenanceRunner | undefined;
  const controller = (options.createController ?? createSyncDaemonController)({
    pidPath: daemonPidfilePath(homeDir),
    registryPath: syncScopeRegistryPath(homeDir),
    ...(store ? { store } : {}),
    runtime: () => {
      if (!store) throw new Error("sync daemon runtime is not initialized");
      return { store, embeddingSync, retrievalMaintenance };
    },
    now,
    log,
    scopeMaxAgeMs,
    idleExitCycles,
    refuseDemoScopes: !(options.demoMode ?? process.env.SERAI_RUNTIME_MODE === "demo"),
    ...(bootBuild ? { build: bootBuild } : {}),
    phases,
    phaseTimeouts
  });

  if (!controller.acquire()) {
    log("another daemon holds the pidfile; exiting");
    return { started: false, reason: "locked" };
  }

  let startupReady = false;
  try {
    store = store
      ?? options.createStore?.()
      ?? new SupabaseHubStore(createEmptyDataset(), {
        clone: false,
        client: getRuntimeSupabaseClient(),
        retrievalEmbeddingProvider: syncDaemonRetrievalEmbeddingProvider()
      }) as unknown as SyncDaemonStore;
    client = client ?? getRuntimeSupabaseClient() as unknown as RealtimeClientLike;
    embeddingSync = buildEmbeddingScopeSync(client, log, { legacyOwner: true });
    retrievalMaintenance = buildRetrievalMaintenanceRunner(store, homeDir, log, options.surface ?? resolveCommandSurface({}).surface);
    startupReady = true;
  } catch (error) {
    log(`startup failed before first cycle: ${errorClass(error)}`);
    throw error;
  } finally {
    if (!startupReady) controller.release();
  }

  const activeStore = store;
  const activeClient = client;
  log(`up pid=${process.pid} home=${homeDir} ttlMs=${ttlMs} reconcileIntervalMs=${reconcileIntervalMs}` +
    ` maintenanceTimeoutMs=${phaseTimeouts.maintenanceMs} embeddingTimeoutMs=${phaseTimeouts.embeddingMs}` +
    ` pollSections=${SYNC_DAEMON_POLL_SECTIONS.join(",")}`);

  const channels = new Map<string, RealtimeChannelLike>();
  let cycleRunning = false;
  let cycleStartedAtMs: number | undefined;
  let rerunRequested = false;
  let stopped = false;
  let stopRequested = false;
  let ttlTimer: ReturnType<typeof setInterval> | undefined;
  let heartbeatTimer: ReturnType<typeof setInterval> | undefined;
  let debounceTimer: ReturnType<typeof setTimeout> | undefined;
  let forceExitTimer: ReturnType<typeof setTimeout> | undefined;
  let resolveDone: () => void = () => {};
  let pendingFullRefresh = false;
  let firstCyclePending = true;
  const pendingRefreshSections = new Set<SupabaseRefreshSectionName>();
  const subscribedWorkspaces = new Set<string>();
  const everSubscribedWorkspaces = new Set<string>();
  const deferredRefreshSections = new Set<SupabaseRefreshSectionName>();
  const recentOwnPushByWorkspace = new Map<string, { tables: Set<string>; pushedAtMs: number }>();
  let reconciliationRetryAt: number | undefined;
  let reconciliationFailures = 0;
  let lastSuccessfulFullAt: number | undefined;
  let scheduledPollPending = false;
  let reconnectGapPending = false;
  const channelRetries = new Map<string, { attempts: number; retryAt: number }>();
  const deferChannelRetry = (workspaceId: string): void => {
    const attempts = (channelRetries.get(workspaceId)?.attempts ?? 0) + 1;
    channelRetries.set(workspaceId, { attempts,
      retryAt: now().getTime() + Math.min(120_000, 1_000 * 2 ** Math.min(attempts - 1, 7)) });
  };
  const requestReconciliationRetry = (): void => {
    if (reconciliationRetryAt !== undefined) return;
    const delay = Math.min(reconcileIntervalMs, Math.max(ttlMs, 120_000) * 2 ** Math.min(reconciliationFailures++, 10));
    reconciliationRetryAt = now().getTime() + delay;
  };
  let skillWatcher: SkillTreeWatcher | undefined;
  let pendingSkillSyncReason: "watch" | "poll" | undefined;
  let lastSkillCycle: SkillWatchState["lastCycle"];
  let exitReason: string | undefined;
  // Review F4: a changed build is first noted, then acted on once it has stayed the same for the
  // settle window, so a checkout or build still in progress never triggers a handover mid-way.
  let pendingBuild: { stamp: string; sinceMs: number } | undefined;
  const buildChangedAndSettled = (): string | undefined => {
    if (bootBuild === undefined) return undefined;
    const current = readBuildStamp();
    if (current === undefined || current === bootBuild) {
      pendingBuild = undefined;
      return undefined;
    }
    const nowMs = monotonicNowMs();
    if (!pendingBuild || pendingBuild.stamp !== current) {
      pendingBuild = { stamp: current, sinceMs: nowMs };
      return undefined;
    }
    return nowMs - pendingBuild.sinceMs >= buildChangeSettleMs ? current : undefined;
  };
  const done = new Promise<void>((resolve) => {
    resolveDone = resolve;
  });
  const successorSpawnRefusal = (): SyncDaemonSuccessorRefusal | undefined => {
    try {
      return (options.successorSpawnRefusal ?? (() => syncDaemonSuccessorSpawnRefusal({ homeDir, now: now() })))();
    } catch {
      return undefined;
    }
  };
  /** Why a spawn just came back refused; the window/lock wording when the dry check cannot say. */
  const successorRefusalText = (): string => {
    const refusal = successorSpawnRefusal();
    return refusal ? describeSyncDaemonSuccessorRefusal(refusal) : "spawn window/lock";
  };

  const stop = (): void => {
    if (stopped) return;
    stopped = true;
    clearInterval(ttlTimer);
    clearInterval(heartbeatTimer);
    clearTimeout(debounceTimer);
    // Same lifecycle as the timers and the Realtime channels: a daemon that stopped must not
    // leave an fs watch handle holding the event loop open (or an inotify slot on Linux).
    skillWatcher?.close();
    if (skillWatcher) {
      writeSkillWatchState(homeDir, {
        status: "off",
        root: skillWatcher.root,
        updatedAt: now().toISOString(),
        pid: process.pid,
        detail: "daemon stopped",
        ...(lastSkillCycle ? { lastCycle: lastSkillCycle } : {})
      });
    }
    skillWatcher = undefined;
    for (const channel of channels.values()) {
      try {
        activeClient.removeChannel(channel);
      } catch {
        // socket may already be closed
      }
    }
    channels.clear();
    controller.release(); // releaseDaemonLock only unlinks a pidfile we still own
    log(`down pid=${process.pid}`);
    resolveDone();
  };

  const reconcileChannels = (): void => {
    if (stopped) return;
    const workspaceIds = new Set(controller.workspaceIds());
    for (const workspaceId of channelRetries.keys()) if (!workspaceIds.has(workspaceId)) channelRetries.delete(workspaceId);
    for (const workspaceId of workspaceIds) {
      if (channels.has(workspaceId) || now().getTime() < (channelRetries.get(workspaceId)?.retryAt ?? 0)) continue;
      try {
        const channel = activeClient.channel(hubSyncChannelName(workspaceId), { config: { private: true } });
        // Install before subscribe: callbacks may be synchronous, including failure callbacks.
        channels.set(workspaceId, channel);
        channel.on("broadcast", { event: HUB_SYNC_EVENT }, (message) => {
          if (channels.get(workspaceId) !== channel) return;
          const sections = refreshSectionsForRealtimePayload(message.payload);
          const tables = realtimeTablesFromPayload(message.payload);
          const own = recentOwnPushByWorkspace.get(workspaceId);
          const age = own ? now().getTime() - own.pushedAtMs : Infinity;
          if (tables.length && own && age >= 0 && age < SELF_ECHO_SUPPRESSION_WINDOW_MS
            && tables.every((table) => own.tables.has(table)) && controller.outboxEmpty?.() === true) {
            // The envelope has no origin token. Preserve main's immediate echo suppression,
            // but never discard a coincident foreign invalidation: merge it into the next TTL.
            for (const section of sections ?? MIRROR_SYNC_REFRESH_SECTIONS) deferredRefreshSections.add(section);
            return;
          }
          if (sections) for (const section of sections) pendingRefreshSections.add(section);
          else pendingFullRefresh = true;
          scheduleCycle(REALTIME_DEBOUNCE_MS);
        }).subscribe((status) => {
          if (stopped || channels.get(workspaceId) !== channel) return;
          if (status === "SUBSCRIBED") {
            if (!subscribedWorkspaces.has(workspaceId) && everSubscribedWorkspaces.has(workspaceId)) {
              // Coalesce gap recovery with the next scheduled poll: no additional startup or
              // reconnect read burst. The initial seed covers the first asynchronous subscribe.
              reconnectGapPending = true;
            }
            channelRetries.delete(workspaceId);
            subscribedWorkspaces.add(workspaceId);
            everSubscribedWorkspaces.add(workspaceId);
          } else {
            subscribedWorkspaces.delete(workspaceId);
            channels.delete(workspaceId);
            deferChannelRetry(workspaceId);
            // Remove first so a synchronous CLOSED from unsubscribe cannot re-enter this callback.
            try { void Promise.resolve(activeClient.removeChannel(channel)).catch(() => {}); } catch { /* retry subscription on TTL */ }
            log(`realtime ${workspaceId} ${status} (resubscribe on TTL; full fallback until subscribed)`);
          }
        });
      } catch (error) {
        channels.delete(workspaceId);
        subscribedWorkspaces.delete(workspaceId);
        deferChannelRetry(workspaceId);
        log(`realtime subscribe ${workspaceId} failed: ${errMsg(error)}`);
      }
    }
  };

  /**
   * Reconcile the personal skill tree, then re-baseline the watcher so the writes this very
   * cycle performed cannot bounce back as a fresh wake. Best-effort: a skill-sync failure is
   * recorded in the watcher status and never fails the scope cycle around it.
   */
  const runSkillSyncCycle = async (reason: "watch" | "poll"): Promise<void> => {
    const runner = options.runSkillSyncCycle ?? runDefaultSkillSyncCycle;
    const scopes = readSyncScopeRegistry(syncScopeRegistryPath(homeDir)).scopes;
    let outcome: SkillSyncCycleOutcome;
    try {
      outcome = await runner({ homeDir, scopes, reason });
    } catch (error) {
      outcome = { ok: false, error: errMsg(error) };
    }
    lastSkillCycle = {
      at: now().toISOString(),
      reason,
      ok: outcome.ok,
      ...(outcome.pushed !== undefined ? { pushed: outcome.pushed } : {}),
      ...(outcome.pulled !== undefined ? { pulled: outcome.pulled } : {}),
      ...(outcome.conflicts !== undefined ? { conflicts: outcome.conflicts } : {}),
      ...(outcome.error ? { error: outcome.error } : {})
    };
    log(`skill cycle reason=${reason} ok=${outcome.ok}`
      + ` pushed=${outcome.pushed ?? 0} pulled=${outcome.pulled ?? 0} conflicts=${outcome.conflicts ?? 0}`
      + (outcome.error ? ` error=${outcome.error}` : ""));
    if (skillWatcher) {
      if (outcome.writtenPaths?.length) skillWatcher.noteSelfWrite(outcome.writtenPaths);
      try {
        await skillWatcher.rebaseline();
      } catch (error) {
        log(`skill watch rebaseline failed: ${errMsg(error)}`);
      }
      writeSkillWatchState(homeDir, {
        status: skillWatcher.status,
        root: skillWatcher.root,
        updatedAt: now().toISOString(),
        pid: process.pid,
        ...(skillWatcher.detail ? { detail: skillWatcher.detail } : {}),
        lastCycle: lastSkillCycle
      });
    }
  };

  const runCycle = async (): Promise<void> => {
    if (stopped) return;
    if (cycleRunning) {
      rerunRequested = true;
      return;
    }
    const skillSyncReason = pendingSkillSyncReason;
    pendingSkillSyncReason = undefined;
    const scheduledPoll = scheduledPollPending;
    scheduledPollPending = false;
    const nowMs = now().getTime();
    const retryDue = reconciliationRetryAt !== undefined && nowMs >= reconciliationRetryAt;
    const reconciliationDue = reconciliationRetryAt === undefined
      && (lastSuccessfulFullAt === undefined || nowMs - lastSuccessfulFullAt >= reconcileIntervalMs);
    const fullRefresh = firstCyclePending || pendingFullRefresh || (scheduledPoll && (
      retryDue || reconciliationDue || reconnectGapPending
      || controller.workspaceIds().some((workspaceId) => !subscribedWorkspaces.has(workspaceId))
    ));
    if (fullRefresh) {
      reconnectGapPending = false;
      if (retryDue) reconciliationRetryAt = undefined;
    }
    const refreshSections = fullRefresh ? undefined : [...pendingRefreshSections];
    const skipRefresh = !fullRefresh && pendingRefreshSections.size === 0;
    firstCyclePending = false;
    pendingFullRefresh = false;
    pendingRefreshSections.clear();
    cycleRunning = true;
    cycleStartedAtMs = monotonicNowMs();
    phases.reset();
    try {
      // Skills first: the reconciler's writes enqueue on the same outbox the scope cycle below
      // is about to drain, so one wake pushes both the skill rows and the local edits.
      if (skillSyncReason) {
        phases.enter("skill-sync");
        await runSkillSyncCycle(skillSyncReason);
      }
      log(`cycle request refresh=${fullRefresh ? "full" : skipRefresh ? "none" : refreshSections!.join(",")}`);
      // The controller names its own phases; one that does not stays under this generic name.
      phases.enter("cycle");
      const outcome = await controller.cycle(refreshSections, { skipRefresh, scheduledPoll });
      if (outcome.refreshFailed) requestReconciliationRetry();
      else if (fullRefresh) { reconciliationRetryAt = undefined; reconciliationFailures = 0; lastSuccessfulFullAt = now().getTime(); }
      const workspaceIds = controller.workspaceIds();
      const pushedTablesByWorkspace = outcome.pushedTablesByWorkspace
        ?? (outcome.pushedTables?.length && workspaceIds.length === 1 ? { [workspaceIds[0]!]: outcome.pushedTables } : {});
      for (const [workspaceId, tables] of Object.entries(pushedTablesByWorkspace)) {
        // Even a missing broadcast cannot strand closeout evidence until the 30-minute sweep.
        for (const table of tables) for (const section of refreshSectionsForRealtimePayload({ table }) ?? []) {
          deferredRefreshSections.add(section);
        }
        if (tables.length) recentOwnPushByWorkspace.set(workspaceId, {
          tables: new Set(tables.map(normalizeRealtimeTableName)), pushedAtMs: now().getTime()
        });
      }
      if (outcome.takenOver) {
        log("pidfile reclaimed by a live newcomer mid-cycle; yielding (single-flight)");
        stop();
        return;
      }
      if (options.onCycle) {
        try {
          phases.enter("observer");
          await options.onCycle({ store: activeStore, outcome });
        } catch (error) {
          log(`cycle observer failed: ${errMsg(error)}`);
        }
      }
      reconcileChannels();
      if (outcome.idleExit) {
        // Only a process with daemon supervision enabled respawns it: a hook or session-start that
        // runs ensureSyncDaemon. A session started with SERAI_SYNC_DAEMON=0 never does.
        log(
          `registry idle: no registered scope for ${idleExitCycles} cycle(s) and no queued work in scopes this ` +
            "daemon pruned; shutting down (the next hook or session-start with daemon supervision enabled respawns it)"
        );
        stop();
        return;
      }
      const newBuild = buildChangedAndSettled();
      if (newBuild !== undefined) {
        // LOADREG-D3/D4: ask before stopping. A successor the spawn window would refuse left no daemon
        // for up to a minute, so stay on the old build and ask again after the next cycle (the
        // settled build keeps answering). A daemon whose own process refuses supervision (a bench
        // HOME, SERAI_SYNC_DAEMON=0, a store path) stops without spawning into that HOME.
        const refusal = successorSpawnRefusal();
        if (refusal && refusal.kind !== "unsupervised") {
          log(`installed build changed (${bootBuild} -> ${newBuild}); successor spawn would be refused ` +
            `(${describeSyncDaemonSuccessorRefusal(refusal)}); staying on the old build until the next cycle`);
          return;
        }
        // Review F4: hand over between cycles, never mid-drain. Release the pidfile first, then spawn
        // the successor through the contained path; a supervising hook's ensure is the fallback.
        if (refusal) {
          log(`installed build changed (${bootBuild} -> ${newBuild}); stopping without a successor ` +
            `(${describeSyncDaemonSuccessorRefusal(refusal)})`);
          exitReason = "build-changed-unsupervised";
          stop();
        } else {
          log(`installed build changed (${bootBuild} -> ${newBuild}); handing over to a successor on the new code`);
          exitReason = "build-changed";
          stop();
          try {
            const spawned = (options.respawnAfterBuildChange ?? (() => respawnSyncDaemonAfterBuildChange({
              surface: options.surface ?? resolveCommandSurface({}).surface,
              homeDir,
              now: now()
            })))();
            if (spawned === false) {
              log(`successor spawn refused (${successorRefusalText()}); a supervising hook respawns the daemon`);
              exitReason = "build-changed-no-successor";
            }
          } catch (error) {
            log(`successor spawn failed: ${errMsg(error)} (a supervising hook respawns the daemon)`);
          }
        }
        forceExitTimer = setTimeout(() => {
          log(`force-exit after ${forceExitGraceMs}ms grace; the handover left the event loop busy`);
          releaseHeldSyncLocksBeforeForcedExit(log);
          onForceExit();
        }, forceExitGraceMs);
        forceExitTimer.unref?.();
        return;
      }
    } catch (error) {
      requestReconciliationRetry();
      log(`cycle error: ${errMsg(error)}`);
    } finally {
      cycleRunning = false;
      cycleStartedAtMs = undefined;
      phases.end();
      if (rerunRequested && !stopped) {
        rerunRequested = false;
        scheduleCycle(0);
      }
    }
  };

  function scheduleCycle(delayMs: number): void {
    if (stopped) return;
    clearTimeout(debounceTimer);
    debounceTimer = setTimeout(() => {
      debounceTimer = undefined;
      void runCycle();
    }, delayMs);
    debounceTimer.unref?.();
  }

  const requestStop = (signal: string): void => {
    if (stopRequested) return;
    stopRequested = true;
    log(`signal ${signal}; stopping (release pidfile if ours; ${forceExitGraceMs}ms force-exit grace)`);
    stop(); // resolves `done`, so runSyncDaemon returns at once and releases the lock
    // stop() cannot cancel an in-flight cycle already wedged on a Supabase socket — that
    // socket can hold the event loop open for minutes. Arm an unref'd fallback: it fires
    // ONLY if something (that socket) is still keeping the loop alive past the grace, and
    // hard-exits so SIGTERM/SIGINT is prompt even mid-slow-cycle. A clean shutdown drains
    // first and the process exits before this ever runs.
    forceExitTimer = setTimeout(() => {
      log(`force-exit after ${forceExitGraceMs}ms grace; in-flight cycle did not drain`);
      releaseHeldSyncLocksBeforeForcedExit(log);
      onForceExit();
    }, forceExitGraceMs);
    forceExitTimer.unref?.();
  };
  process.on("SIGINT", () => requestStop("SIGINT"));
  process.on("SIGTERM", () => requestStop("SIGTERM"));

  // Independent liveness beat — decoupled from the work cycle so a healthy-but-idle or
  // mid-slow-cycle daemon never reads stale (the 2026-07-04 pile-up), and so a live
  // newcomer's stale-takeover is noticed within one interval instead of never. Like the
  // TTL timer it is deliberately NOT unref'd (co-keeper of the event loop).
  heartbeatTimer = setInterval(() => {
    if (stopped) return;
    // Our own home is gone => nothing we could push, pull, or beat to is reachable, and no
    // pidfile-shaped reaper can find us any more. Exit instead of idling forever: a bench
    // harness deleting its throwaway HOME left daemons alive for three days this way
    // (2026-07-30 → 2026-08-03). Bounded by one heartbeat interval (30s default).
    if (!existsSync(homeDir)) {
      log(`home ${homeDir} no longer exists; exiting pid=${process.pid}`);
      stop();
      return;
    }
    const cycleAgeMs = cycleStartedAtMs === undefined ? undefined : monotonicNowMs() - cycleStartedAtMs;
    if (cycleAgeMs !== undefined && cycleAgeMs > cycleWatchdogMs) {
      const stuck = phases.current();
      log(
        `cycle in flight for ${Math.round(cycleAgeMs)}ms, past the ${cycleWatchdogMs}ms watchdog; ` +
          "stopping before spawning a fresh daemon; " +
          (stuck ? `stuck in phase ${stuck.name} for ${Math.round(stuck.elapsedMs)}ms` : "stuck in phase unknown") +
          formatSyncCyclePhaseDurations(phases)
      );
      requestStop("cycle-watchdog");
      exitReason = "cycle-watchdog";
      try {
        const respawned = (options.respawnAfterWatchdog ?? (() => respawnSyncDaemonAfterBuildChange({
          surface: options.surface ?? resolveCommandSurface({}).surface,
          homeDir,
          now: now()
        })))();
        log(respawned === false
          ? `successor spawn refused (${successorRefusalText()})`
          : "respawned successor after watchdog");
      } catch (error) {
        log(`successor spawn failed: ${errMsg(error)} (a supervising hook respawns the daemon)`);
      }
      return;
    }
    if (controller.heartbeat() === "taken-over") {
      log(`pidfile taken over by a live newcomer; yielding (single-flight) pid=${process.pid}`);
      stop();
      return;
    }
    // Keep the watcher status honest on the beat we already pay for (review MAJOR-5): arm when the
    // personal root has appeared on a fresh host, disarm when it has been deleted or renamed. Only
    // a CHANGE rewrites the status file, so an idle daemon does not churn it every 30s.
    if (skillWatcher) {
      const before = skillWatcher.status;
      const after = skillWatcher.recheckRoot();
      if (after !== before) {
        log(`skill watch ${before} -> ${after} root=${skillWatcher.root}`);
        writeSkillWatchState(homeDir, {
          status: after,
          root: skillWatcher.root,
          updatedAt: now().toISOString(),
          pid: process.pid,
          ...(skillWatcher.detail ? { detail: skillWatcher.detail } : {}),
          ...(lastSkillCycle ? { lastCycle: lastSkillCycle } : {})
        });
      }
    }
    reportStaleRegisteredScopes(syncScopeRegistryPath(homeDir), ttlMs, log);
  }, heartbeatIntervalMs);

  // Default ON in production, but NOT for a caller that injects a store + Realtime client and omits
  // `homeDir` — that is a test, and it would otherwise attach a real watcher to the operator's
  // `~/.agents/skills` and write `~/.serai/serai-sync.skill-watch.json` (review MINOR-6). Production
  // never injects a runtime, so the guard cannot switch the watcher off on a real host.
  const skillWatchEnabled = options.skillWatch ?? (options.homeDir !== undefined || !hasInjectedRuntime);
  if (skillWatchEnabled) {
    const fingerprint = options.skillFingerprint ?? personalSkillTreeFingerprints;
    skillWatcher = createSkillTreeWatcher({
      homeDir,
      now: () => now().getTime(),
      log,
      fingerprint: () => fingerprint(homeDir),
      ...(options.skillWatchDebounceMs !== undefined ? { debounceMs: options.skillWatchDebounceMs } : {}),
      ...(options.skillWatchPollIntervalMs !== undefined ? { pollIntervalMs: options.skillWatchPollIntervalMs } : {}),
      ...(options.skillWatchFactory ? { watchFactory: options.skillWatchFactory } : {}),
      // No second scheduler: a coalesced burst hands the work to the daemon's own
      // debounce/cycle pair, exactly like a Realtime nudge.
      onChange: (reason) => {
        pendingSkillSyncReason ??= reason;
        scheduleCycle(0);
      }
    });
    log(`skill watch ${skillWatcher.status} root=${skillWatcher.root}${skillWatcher.detail ? ` (${skillWatcher.detail})` : ""}`);
    writeSkillWatchState(homeDir, {
      status: skillWatcher.status,
      root: skillWatcher.root,
      updatedAt: now().toISOString(),
      pid: process.pid,
      ...(skillWatcher.detail ? { detail: skillWatcher.detail } : {})
    });
  }

  reconcileChannels(); // Subscribe before the seed so its read has no initial invalidation gap.
  await runCycle(); // immediate drain + seed before blocking
  if (!stopped) {
    // The TTL interval is the freshness safety net AND (with the heartbeat timer) what
    // keeps the process alive when Realtime is degraded — deliberately NOT unref'd.
    ttlTimer = setInterval(() => {
      reconcileChannels();
      for (const section of deferredRefreshSections) pendingRefreshSections.add(section);
      deferredRefreshSections.clear();
      scheduledPollPending = true;
      for (const section of SYNC_DAEMON_POLL_SECTIONS) pendingRefreshSections.add(section);
      scheduleCycle(0);
    }, ttlMs);

  }
  await done;
  return exitReason ? { started: true, reason: exitReason } : { started: true };
}

/**
 * Run each host enrollment's audience/surface against the refreshed binding. Each identity has
 * its own durable stamp; one actor's completion cannot suppress another actor's private records.
 * Re-enumerate per cycle so newly enrolled surfaces join without restarting the daemon.
 */
export function buildRetrievalMaintenanceRunner(
  store: SyncDaemonStore,
  homeDir: string,
  log: (line: string) => void,
  daemonSurface: AgentSurface = resolveCommandSurface({}).surface
): RetrievalMaintenanceRunner | undefined {
  const hostStore = store as SyncDaemonStore & {
    runRetrievalMaintenance?: (input: {
      workspaceId: string;
      projectId?: string;
      actorId: string;
      surface?: AgentSurface;
      tuning?: HubTuning;
      textMemo?: RetrievalEmbeddingTextMemo;
      redactionMemo?: SearchableRecordRedactionMemo;
    }) => Promise<RetrievalMaintenanceRunResult>;
  };
  if (typeof hostStore.runRetrievalMaintenance !== "function") {
    log("retrieval index maintenance disabled: store does not host the job (snapshot mirror unaffected)");
    return undefined;
  }
  const identities = () => {
    const seen = new Set<string>();
    return listAgentConfigs(homeDir).flatMap(({ surface: fileSurface, config }) => {
      const surface = config.surface ?? fileSurface ?? daemonSurface;
      if (!config.agentId || !isAgentSurface(surface)) return [];
      const key = JSON.stringify([config.agentId, surface]);
      if (seen.has(key)) return [];
      seen.add(key);
      return [{ actorId: config.agentId, surface }];
    }).sort((a, b) => Number(b.surface === daemonSurface) - Number(a.surface === daemonSurface));
  };
  if (!identities().length) {
    log("retrieval index maintenance disabled: no agent identity on this host (snapshot mirror unaffected)");
    return undefined;
  }
  let reportedIdentityLimit = false;
  return async (binding) => {
    const all = identities();
    const maxIdentities = 16;
    if (all.length > maxIdentities && !reportedIdentityLimit) {
      reportedIdentityLimit = true;
      log(`retrieval index maintenance skipped ${all.length - maxIdentities} identities (limit ${maxIdentities})`);
    }
    const result: RetrievalMaintenanceRunResult = {
      ran: false, tables: 0, embedded: 0, tokensEmbedded: 0, deferred: 0, degraded: [], stamped: all.length > 0
    };
    if (!all.length) return result;
    // Reuse the snapshot's tuning, or resolve once for standalone runner callers.
    const tuning = binding.tuning ?? await resolveWorkspaceTuning(store, binding.workspaceId);
    // Every identity enumerates largely the same records; share the pure redaction/cap/token work
    // across them for this pass only (the memo holds the strings it saw, so it dies with the pass).
    const textMemo = new RetrievalEmbeddingTextMemo();
    const redactionMemo = new SearchableRecordRedactionMemo();
    const heldFamilies = new Set<string>();
    for (const identity of all.slice(0, maxIdentities)) {
      try {
        const outcome = await hostStore.runRetrievalMaintenance!({ ...binding, ...identity, tuning, textMemo, redactionMemo });
        result.ran ||= outcome.ran;
        result.tables += outcome.tables;
        result.embedded += outcome.embedded;
        result.tokensEmbedded += outcome.tokensEmbedded;
        result.deferred += outcome.deferred;
        result.degraded.push(...outcome.degraded);
        result.stamped &&= outcome.stamped;
        result.completedAtMs = outcome.completedAtMs;
        // HUBREV-P9 embedding hold: which families this identity's pass held back.
        for (const family of outcome.held ?? []) heldFamilies.add(family);
      } catch (error) {
        log(`retrieval index maintenance ${identity.surface}: ${errMsg(error)}`);
        result.degraded.push(`identity:${identity.surface}`);
        result.stamped = false;
      }
    }
    if (heldFamilies.size) result.held = [...heldFamilies].sort();
    return result;
  };
}

// One Supabase-backed embedding-cache fetcher per daemon, reused across scopes. Missing
// provider configuration leaves the snapshot mirror unaffected. `legacyOwner` is set ONLY by the
// daemon (the singleton pidfile holder): it alone may remove a converted legacy vectors.json, since
// a pre-shard daemon would re-download every vector once that file disappears.
export function buildEmbeddingScopeSync(
  client: RealtimeClientLike,
  log: (line: string) => void,
  options: { legacyOwner?: boolean } = {}
): ((scope: SyncScope) => Promise<EmbeddingSyncOutcome>) | undefined {
  try {
    const header = embeddingCacheHeaderForProvider(createRetrievalEmbeddingProvider());
    const fetchRows = makeEmbeddingRowFetcher(client as unknown as EmbeddingQueryClient);
    const intervalMs = embeddingSyncIntervalMsFromEnv();
    return (scope: SyncScope) => syncScopeEmbeddings({
      cacheDir: scope.cacheDir,
      scope,
      header,
      fetchRows,
      now: new Date(),
      intervalMs,
      ...(options.legacyOwner ? { legacyOwner: true } : {})
    });
  } catch (error) {
    log(`embedding cache sync disabled: ${errMsg(error)} (snapshot mirror unaffected)`);
    return undefined;
  }
}
