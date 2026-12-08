// Durable actor/surface completion stamps for retrieval-index maintenance. Context reads use
// the existing index; the bundle and explicit health checks inspect these stamps without repair.
// The bounded process memo avoids repeated stamp SELECTs.
import type { SupabaseStoreContext } from "./context.js";
import { deterministicUuid } from "./row-mappers.js";
import type { UUID } from "../types.js";

/** Durable per-scope maintenance stamps. One row per (workspace, project, job). */
export const RETRIEVAL_MAINTENANCE_TABLE = "retrieval_maintenance_state";

/** Job prefix; identity-aware callers append a UUID hash of actor and surface. */
export const RETRIEVAL_MAINTENANCE_JOB = "retrieval_embeddings";

/**
 * Floor between two durable stamp reads for a scope that is already known to be DUE. A due scope
 * cannot become fresh without the job running, so re-selecting it on every health check would
 * be wasted work. A fresh stamp needs no floor at all: its own expiry is the memo's lifetime.
 */
export const RETRIEVAL_MAINTENANCE_RECHECK_MS = 5_000;

/** Bounded so a long-lived process cannot accumulate scopes without limit. */
export const RETRIEVAL_MAINTENANCE_MAX_TRACKED_SCOPES = 256;

export interface RetrievalMaintenanceScope {
  workspaceId: UUID;
  projectId?: UUID;
  actorId?: UUID;
  surface?: string;
}

export type RetrievalMaintenanceDueReason = "no_stamp" | "stale_stamp" | "stamp_unreadable";

export type RetrievalMaintenanceCheckSource = "memo" | "durable" | "unavailable";

export interface RetrievalMaintenanceCheck {
  /** True when the scope's index maintenance is outside its freshness window. */
  due: boolean;
  source: RetrievalMaintenanceCheckSource;
  /** Round trips this check spent. 0 whenever the memo answered — the warm-stamp contract. */
  roundTrips: number;
  completedAtMs?: number;
  reason?: RetrievalMaintenanceDueReason;
  detail?: string;
}

interface StampMemoEntry {
  completedAtMs?: number;
  checkedAtMs: number;
  detail?: string;
}

// Process-wide, NOT per store instance: apps/web builds a fresh runtime store per request
// (apps/web/lib/runtime-store.ts) and every CLI verb builds its own, so an instance-scoped memo
// is the exact defect this work item removes. Keyed by scope, so the map is bounded by the number
// of scopes a process touches, and hard-capped below regardless.
const stampMemo = new Map<string, StampMemoEntry>();

export function retrievalMaintenanceScopeKey(scope: RetrievalMaintenanceScope): string {
  const binding = `${scope.workspaceId}:${scope.projectId ?? "global"}`;
  return scope.actorId || scope.surface ? `${binding}:${retrievalMaintenanceJob(scope)}` : binding;
}

// The existing job column admits 64 bytes. Hash the identity tuple to keep it bounded and
// collision-safe without a migration; legacy binding-only stamps cannot suppress identity work.
function retrievalMaintenanceJob(scope: RetrievalMaintenanceScope): string {
  return scope.actorId || scope.surface
    ? `${RETRIEVAL_MAINTENANCE_JOB}:${deterministicUuid(JSON.stringify([scope.actorId ?? null, scope.surface ?? null]))}`
    : RETRIEVAL_MAINTENANCE_JOB;
}

function capMap<T>(map: Map<string, T>): void {
  while (map.size > RETRIEVAL_MAINTENANCE_MAX_TRACKED_SCOPES) {
    const oldest = map.keys().next();
    if (oldest.done) return;
    map.delete(oldest.value);
  }
}

/** Seed/refresh the process memo after a job completes so the next check is a memo hit. */
export function rememberRetrievalMaintenanceStamp(
  scope: RetrievalMaintenanceScope,
  completedAtMs: number,
  nowMs: number = completedAtMs
): void {
  const key = retrievalMaintenanceScopeKey(scope);
  stampMemo.delete(key);
  stampMemo.set(key, { completedAtMs, checkedAtMs: nowMs });
  capMap(stampMemo);
}

/** Test/daemon reset. Never called on a read path. */
export function resetRetrievalMaintenanceState(): void {
  stampMemo.clear();
}

/**
 * ONE cheap row read: `completed_at` for this scope's job row. Returns `undefined` when no stamp
 * exists or its timestamp is malformed. Storage failures throw here; the freshness check catches
 * them and returns stamp_unreadable so diagnostics and the job can report a missing migration.
 */
export async function readRetrievalMaintenanceStamp(
  ctx: SupabaseStoreContext,
  scope: RetrievalMaintenanceScope
): Promise<number | undefined> {
  const rows = await ctx.selectRows(RETRIEVAL_MAINTENANCE_TABLE, "completed_at", (query: any) => {
    const scoped = query
      .eq("workspace_id", scope.workspaceId)
      .eq("job", retrievalMaintenanceJob(scope));
    return (scope.projectId ? scoped.eq("project_id", scope.projectId) : scoped.is("project_id", null)).limit(1);
  });
  const completedAt = rows[0]?.completed_at;
  if (typeof completedAt !== "string") return undefined;
  const parsed = Date.parse(completedAt);
  return Number.isFinite(parsed) ? parsed : undefined;
}

/**
 * Upsert the scope's completion stamp. The row id is deterministic so the upsert has a real
 * conflict target (`id`) — PostgREST cannot use the partial unique indexes that split
 * global-vs-project scope as an `on_conflict` target.
 */
export async function writeRetrievalMaintenanceStamp(
  ctx: SupabaseStoreContext,
  scope: RetrievalMaintenanceScope,
  completedAtMs: number
): Promise<void> {
  const refs = await ctx.resolveScope(scope.workspaceId, scope.projectId);
  const completedAt = new Date(completedAtMs).toISOString();
  ctx.recordStoreWrite(RETRIEVAL_MAINTENANCE_TABLE, "upsert");
  const { error } = await ctx.client.from(RETRIEVAL_MAINTENANCE_TABLE).upsert(
    {
      id: deterministicUuid(
        `retrieval-maintenance:${refs.workspaceId}:${refs.projectId ?? "global"}:${retrievalMaintenanceJob(scope)}`
      ),
      workspace_id: refs.workspaceId,
      project_id: refs.projectId ?? null,
      owner_id: refs.ownerId,
      scope: refs.projectId ? "project" : "global",
      job: retrievalMaintenanceJob(scope),
      completed_at: completedAt,
      updated_at: completedAt
    },
    { onConflict: "id" }
  ) as { error: { message?: string } | null };
  if (error) throw new Error(`${RETRIEVAL_MAINTENANCE_TABLE} stamp upsert failed: ${error.message ?? "unknown error"}`);
  rememberRetrievalMaintenanceStamp(scope, completedAtMs);
}

/**
 * Cheap freshness check, never a repair. Fresh memo hits cost no IO; absent/stale/unreadable
 * stamps are rechecked at most once per floor. Errors remain distinct from missing rows even
 * on memo hits. Callers use this for explicit health diagnostics or job scheduling.
 *
 * `signal` cancels the stamp read. A cancelled read is the caller giving up, not evidence about
 * the stamp, so it rejects and is never memoized as `stamp_unreadable`.
 */
export async function checkRetrievalMaintenanceDue(
  ctx: SupabaseStoreContext,
  scope: RetrievalMaintenanceScope,
  options: { intervalMs: number; nowMs: number; recheckMs?: number; signal?: AbortSignal }
): Promise<RetrievalMaintenanceCheck> {
  const key = retrievalMaintenanceScopeKey(scope);
  const intervalMs = Number.isFinite(options.intervalMs) ? Math.max(0, options.intervalMs) : 0;
  const recheckMs = options.recheckMs ?? RETRIEVAL_MAINTENANCE_RECHECK_MS;
  const memo = stampMemo.get(key);

  const fresh = (completedAtMs: number | undefined): boolean => {
    if (completedAtMs === undefined) return false;
    const age = options.nowMs - completedAtMs;
    return intervalMs > 0 && age >= 0 && age < intervalMs;
  };

  if (memo && fresh(memo.completedAtMs)) {
    return { due: false, source: "memo", roundTrips: 0, completedAtMs: memo.completedAtMs };
  }
  if (memo && options.nowMs - memo.checkedAtMs < recheckMs) {
    const reason: RetrievalMaintenanceDueReason = memo.detail !== undefined
      ? "stamp_unreadable" : memo.completedAtMs === undefined ? "no_stamp" : "stale_stamp";
    return { due: true, source: "memo", roundTrips: 0, completedAtMs: memo.completedAtMs, reason, detail: memo.detail };
  }

  let completedAtMs: number | undefined;
  let detail: string | undefined;
  const { signal } = options;
  signal?.throwIfAborted();
  const read = () => readRetrievalMaintenanceStamp(ctx, scope);
  try {
    // The store applies the active signal to the PostgREST builder, so aborting cancels the fetch.
    completedAtMs = await (signal ? ctx.runWithActiveRefreshAbortSignal(signal, read) : read());
  } catch (err) {
    signal?.throwIfAborted();
    detail = err instanceof Error ? err.message : String(err);
  }

  stampMemo.delete(key);
  stampMemo.set(key, { completedAtMs, checkedAtMs: options.nowMs, detail });
  capMap(stampMemo);

  if (detail === undefined && fresh(completedAtMs)) {
    return { due: false, source: "durable", roundTrips: 1, completedAtMs };
  }

  const reason: RetrievalMaintenanceDueReason = detail !== undefined
    ? "stamp_unreadable"
    : completedAtMs === undefined
      ? "no_stamp"
      : "stale_stamp";
  return {
    due: true,
    source: detail !== undefined ? "unavailable" : "durable",
    roundTrips: 1,
    completedAtMs,
    reason,
    detail
  };
}
