import {
  getRuntimeSupabaseClient,
  parseIsoInstant,
  isTransientHydrationError,
  retryTransientRead,
  type StoreBackendCapabilities
} from "@serai/core";
import type { SupabaseClient } from "@supabase/supabase-js";
import type { ScheduleTickTarget } from "./schedule-tick";

export interface DueScheduleHeader {
  id: string;
  workspace_id: string;
  project_id: string | null;
  next_run_at: string;
}

export const SCHEDULE_DUE_PAGE_SIZE = 100;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// The transient policy SupabaseHubStore applies to its own hydrate reads (core runtime-config
// HYDRATE_READ_RETRIES / HYDRATE_RETRY_BASE_MS): one jittered retry absorbs a lone pool blip.
// Without it a single blip sends the tick to the heavier phase-1 hydration exactly when the
// database is under stress. supabase-js already retries GETs on 503/520 and network errors by
// itself; this layer covers what it does not (504 pool-acquisition timeouts, 500/502, 429),
// with the same one-retry bound the store uses.
const DUE_QUERY_RETRY = { retries: 1, baseMs: 100 } as const;

/**
 * Header discovery reads Supabase's `workflow_schedules`, so it is sound ONLY when the runtime
 * store the tick would otherwise hydrate IS the Supabase store. The decision comes from the store
 * core actually selected (`createRuntimeStore` precedence), never from env presence: with
 * `SERAI_STORE_MODE=sqlite` + `SERAI_STORE_PATH` core picks SQLite even when Supabase env is also
 * set, and asking Supabase there would answer for the wrong database — an empty answer would
 * silently skip every due SQLite schedule and add service-role traffic that mode never makes.
 */
export function usesScheduleDueHeaders(store: { readonly capabilities: Pick<StoreBackendCapabilities, "backendKind"> }): boolean {
  return store.capabilities.backendKind === "supabase";
}

export type ScheduleDueQueryFailureReason =
  | "alias-scope"
  | "invalid-clock"
  | "query-failed"
  | "malformed-response"
  | "invalid-header"
  | "no-progress";

const SAFE_TOKEN = /^[A-Za-z0-9_]{1,32}$/;

/** A due-query failure with a loggable reason class. The cause stays attached, never printed. */
export class ScheduleDueQueryError extends Error {
  readonly reason: ScheduleDueQueryFailureReason;
  /** HTTP status of the failed PostgREST response, when there was one. Feeds the transient verdict. */
  readonly status?: number;
  /** PostgREST/Postgres error code, kept only when it has the shape of a code. */
  readonly code?: string;

  constructor(
    reason: ScheduleDueQueryFailureReason,
    message: string,
    options: { cause?: unknown; status?: number; code?: unknown } = {}
  ) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause });
    this.name = "ScheduleDueQueryError";
    this.reason = reason;
    if (typeof options.status === "number" && Number.isInteger(options.status) && options.status > 0) {
      this.status = options.status;
    }
    if (typeof options.code === "string" && SAFE_TOKEN.test(options.code)) this.code = options.code;
  }
}

/** Candidate discovery only. Authorization and the versioned claim still belong to core. */
export async function readDueScheduleHeaders(
  target: ScheduleTickTarget,
  now: string,
  // The process-shared service-role client: the same instance createRuntimeStore hands the
  // SupabaseHubStore, so the tick opens no extra client (or connection pool) per target per tick.
  client?: Pick<SupabaseClient, "from">
): Promise<DueScheduleHeader[]> {
  if (parseIsoInstant(now) === null) {
    throw new ScheduleDueQueryError("invalid-clock", "Schedule due query clock must be a strict ISO-8601 instant.");
  }
  // Hydration also accepts aliases. Never mistake an unresolved alias for an empty scope:
  // let the caller fall back to the existing scope resolver in that case.
  if (!UUID.test(target.workspaceId) || (target.projectId !== undefined && !UUID.test(target.projectId))) {
    throw new ScheduleDueQueryError("alias-scope", "Schedule due query requires durable scope IDs; use hydration for aliases.");
  }
  // Postgres compares instants itself; serializing through Date would erase sub-millisecond
  // precision and can turn a genuinely due candidate into a false idle result.
  const cutoff = now;
  const queryClient = client ?? getRuntimeSupabaseClient();
  const headers: DueScheduleHeader[] = [];
  let cursor: DueScheduleHeader | undefined;
  for (;;) {
    const pageCursor = cursor;
    const data = await retryTransientRead(async () => {
      let query = queryClient.from("workflow_schedules")
        .select("id,workspace_id,project_id,next_run_at")
        .eq("workspace_id", target.workspaceId)
        .eq("status", "active")
        .lte("next_run_at", cutoff);
      query = target.projectId
        ? query.or(`project_id.is.null,project_id.eq.${target.projectId}`)
        : query.is("project_id", null);
      if (pageCursor) {
        query = query.or(
          `next_run_at.gt.${pageCursor.next_run_at},and(next_run_at.eq.${pageCursor.next_run_at},id.gt.${pageCursor.id})`
        );
      }
      const { data: rows, error, status } = await query
        .order("next_run_at", { ascending: true })
        .order("id", { ascending: true })
        .limit(SCHEDULE_DUE_PAGE_SIZE);
      if (error) {
        throw new ScheduleDueQueryError("query-failed", "Schedule due query failed.", {
          cause: error,
          status,
          code: (error as { code?: unknown }).code
        });
      }
      return rows as unknown;
    }, DUE_QUERY_RETRY);
    if (!Array.isArray(data)) {
      throw new ScheduleDueQueryError("malformed-response", "Schedule due query returned no row array.");
    }
    if (data.length === 0) return headers;
    for (const row of data as DueScheduleHeader[]) {
      if (!UUID.test(row.id) || row.workspace_id !== target.workspaceId ||
          (row.project_id !== null && row.project_id !== target.projectId) ||
          typeof row.next_run_at !== "string" || parseIsoInstant(row.next_run_at) === null) {
        throw new ScheduleDueQueryError("invalid-header", "Schedule due query returned an invalid header.");
      }
      headers.push(row);
    }
    const last = headers[headers.length - 1]!;
    if (cursor && last.id === cursor.id && last.next_run_at === cursor.next_run_at) {
      throw new ScheduleDueQueryError("no-progress", "Schedule due query did not advance.");
    }
    cursor = last;
    // Continue even after a short page: PostgREST can impose a lower server-side cap.
    // No OFFSET: claims advancing earlier rows cannot make us skip later candidates.
  }
}

/**
 * A sanitized reason class for the fallback log: the failure kind, HTTP status, a code-shaped
 * PostgREST/Postgres code, and the transient verdict. Never the message or the cause itself,
 * which can echo request details.
 */
export function describeScheduleDueFailure(error: unknown): string {
  const transient = `transient=${isTransientHydrationError(error)}`;
  if (error instanceof ScheduleDueQueryError) {
    return [
      `reason=${error.reason}`,
      error.status !== undefined ? `status=${error.status}` : "",
      error.code !== undefined ? `code=${error.code}` : "",
      transient
    ].filter(Boolean).join(" ");
  }
  const name = error instanceof Error && SAFE_TOKEN.test(error.name) ? error.name : typeof error;
  return `reason=unexpected error=${name} ${transient}`;
}

/** A persistent failure logs once per target per window, not once per tick. */
export const SCHEDULE_DUE_FALLBACK_WARN_INTERVAL_MS = 15 * 60 * 1000;

const fallbackWarnings = new Map<string, { warnedAtMs: number; suppressed: number }>();

/** Log the header-discovery fallback, rate-limited per target. Returns whether it logged. */
export function warnScheduleDueFallback(
  target: ScheduleTickTarget,
  error: unknown,
  options: { nowMs?: number; warn?: (message: string) => void } = {}
): boolean {
  const nowMs = options.nowMs ?? Date.now();
  const label = target.projectId ? `${target.workspaceId}:${target.projectId}` : target.workspaceId;
  const previous = fallbackWarnings.get(label);
  // A clock that moved backwards re-arms the warning rather than muting it indefinitely.
  if (previous && nowMs >= previous.warnedAtMs && nowMs - previous.warnedAtMs < SCHEDULE_DUE_FALLBACK_WARN_INTERVAL_MS) {
    previous.suppressed++;
    return false;
  }
  fallbackWarnings.set(label, { warnedAtMs: nowMs, suppressed: 0 });
  const repeats = previous && previous.suppressed > 0 ? ` (${previous.suppressed} repeat(s) suppressed)` : "";
  (options.warn ?? console.warn)(
    `[serai] schedule due query failed for target ${label} (${describeScheduleDueFailure(error)}); falling back to hydration${repeats}`
  );
  return true;
}

/** Test isolation for the intentionally process-local fallback-warning limiter. */
export function resetScheduleDueFallbackWarningsForTests(): void {
  fallbackWarnings.clear();
}
