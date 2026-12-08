/**
 * Bounded retention for raw `bench_latency_spans` (HUBREV-P9, HUBREV-D3 valve 1).
 *
 * Why a second bench executor exists. The frozen compaction RPC
 * (`apply_frozen_bench_telemetry_compaction`) is the only other path that removes these rows, and it
 * cannot run in production as it stands:
 * - It needs system-maintenance authority. The live daily janitor schedule runs under
 *   tenant-lifecycle authority, which refuses every SQL-global step.
 * - Its default operator posture is `blocked`. The scheduler states `blocked` on purpose, because
 *   the compactor writes append-only rollup rows into `metric_snapshots`.
 * - It is one statement over the whole candidate set. It locks the table in SHARE ROW EXCLUSIVE
 *   mode, fingerprints every candidate and deletes them all in one transaction. Over the ~450k-row
 *   backlog that is one giant DELETE on a Micro instance, and it runs behind PostgREST's 8 s
 *   statement timeout.
 *
 * This executor is the lossy, rollup-free valve. It is sanctioned by two operator rulings:
 * - 2026-08-24: latency telemetry MAY be lossy, governance evidence may not.
 * - HUBREV-D3 (2026-09-24): turn the retention valve on.
 *
 * The executor lists at most `batchRows` expired span ids, deletes exactly those ids, and repeats
 * until the scope is drained, the per-run cap is reached or the run's time budget is spent. Request
 * starts are paced (see BENCH_SPAN_RETENTION_REQUEST_INTERVAL_MS). Each delete re-asserts the
 * scope, the cutoff, the observation boundary and the pin predicate, so a row pinned between the
 * list and the delete survives. A batch that deletes nothing stops the run instead of spinning.
 *
 * What it never touches:
 * - pinned or release-evidence spans. The predicate matches the SQL planner exactly: `pinned` or
 *   `releaseEvidence` equal to JSON `true` or the string "true", or `retentionClass` equal to
 *   "release-evidence".
 * - any row created after the plan's `observedThrough` boundary.
 * - any relation other than `bench_latency_spans`. `bench_traces` and `bench_experiment_events`
 *   stay retained. The WORM ledgers (receipts, metric snapshots, attribution events and so on) are
 *   outside this module's reach by construction.
 *
 * Postgres does not return the freed pages to the operating system. The deleted tuples become
 * reusable space inside this table after (auto)vacuum. Only `VACUUM FULL` or `pg_repack` shrinks
 * `pg_database_size`; that is an operator action.
 */
import { setTimeout as delay } from "node:timers/promises";
import type { UUID } from "../types.js";

/** Registry id of the only relation this executor may delete from. */
export const BENCH_SPAN_RETENTION_REGISTRY_ID = "table:bench_latency_spans";

/** Narrow janitor operation name. It resolves to the raw-telemetry `compact-delete` terminal action. */
export const BENCH_SPAN_RETENTION_OPERATION = "expire-raw-bench-window";

/** Bound selector carried by the plan item and mirrored in the lifecycle registry binding. */
export const BENCH_SPAN_RETENTION_QUERY_ID = "janitor-bench-span-retention-v1";

/** In-process executor named by the lifecycle registry binding. */
export const BENCH_SPAN_RETENTION_EXECUTOR = "executeBenchSpanRetention";

/**
 * Ids per list-and-delete batch, which is both the default and the hard maximum. The delete is an
 * `id IN (...)` filter carried in the request URL, and URL encoding turns each separator into
 * `%2C`. 100 UUIDs are ~3.9 kB, which leaves the selector filters well inside the 8 kB request
 * line that postgrest-js warns about.
 */
export const BENCH_SPAN_RETENTION_BATCH_ROWS = 100;

/**
 * Default per-run row cap: 500 list-and-delete pairs, about four minutes at the default pace, so the
 * default time budget does not bind first. At the measured ~460 bytes per row it retires ~23 MB of
 * logical rows per run; deleted rows are not a measurement of physical bytes reclaimed.
 */
export const BENCH_SPAN_RETENTION_DEFAULT_MAX_ROWS = 50_000;

/** Hard ceiling on a caller-supplied per-run cap. */
export const BENCH_SPAN_RETENTION_MAX_ROWS_CEILING = 200_000;

/**
 * Floor on the live-delete window: the raw-telemetry hot window (`lifecycleClassPolicies`,
 * 14 days). The window comes from the schedule row's tenant-writable input, which may widen it
 * but never shrink it below this.
 */
export const BENCH_SPAN_RETENTION_MIN_DAYS = 14;

/**
 * Measured live on 2026-09-24: `pg_total_relation_size('bench_latency_spans')` 208,199,680 bytes
 * over 452,322 rows, including heap, TOAST and both indexes.
 */
export const BENCH_SPAN_ESTIMATED_BYTES_PER_ROW = 460;

/**
 * Valve posture. `off` still counts the backlog (a read) so every plan reports it, but it never
 * deletes. Core defaults to `off`; the scheduled janitor states `bounded` at its call site.
 */
export type BenchSpanRetentionMode = "bounded" | "off";

export interface BenchSpanRetentionScope {
  /** Omitted only for system-maintenance authority, which spans every tenant. */
  workspaceId?: UUID;
  /** With a workspaceId, undefined selects the workspace-level (`project_id IS NULL`) rows. */
  projectId?: UUID;
}

export interface BenchSpanRetentionSelector {
  scope: BenchSpanRetentionScope;
  /** Strict upper bound on the span's own `at` timestamp. */
  before: string;
  /** Rows created after this boundary are never eligible, so a frozen plan cannot absorb them. */
  observedThrough: string;
  /** Candidate-level lifecycle holds. These ids are never listed and never deleted. */
  excludeIds?: readonly UUID[];
}

/**
 * An active lifecycle hold as the durable store reports it: the subset of `LifecycleHold` that
 * decides what a hold covers. Reason and author stay on the hold receipt.
 */
export interface DurableLifecycleHold {
  id: string;
  workspaceId: UUID;
  projectId?: UUID;
  registryId?: string;
  candidateId?: UUID;
  artifactPattern?: string;
  createdAt?: string;
  expiresAt?: string;
}

/**
 * Row bound on one durable hold read. The Supabase reader narrows to the plan's scope on the
 * server, and PostgREST silently clips any response at the project's `db-max-rows`, so a read that
 * fills this bound is treated as possibly truncated and refused, never trusted.
 */
export const BENCH_SPAN_HOLD_READ_LIMIT = 200;

/** The backend capability the executor needs. Only the Supabase store implements it today. */
export interface BenchSpanRetentionStore {
  /**
   * Every active lifecycle hold that could cover `scope`, read from the durable store rather than
   * a hydrated receipt window (review F1: on Supabase that window is the newest 2,000 receipts,
   * which the main project writes in well under a day). Must throw when the read fails or may be
   * truncated: the janitor refuses the valve rather than delete on a partial view. An empty scope
   * means system maintenance and asks for every tenant's holds.
   */
  listActiveLifecycleHolds(scope: BenchSpanRetentionScope): Promise<DurableLifecycleHold[]>;
  /**
   * Backlog size for the report. Backends may return an estimate (Supabase: exact below the server
   * row cap, the planner estimate above it); nothing gates on it.
   */
  countExpiredBenchLatencySpans(selector: BenchSpanRetentionSelector): Promise<number>;
  /** Oldest-first page of eligible ids, never more than `limit`. */
  listExpiredBenchLatencySpanIds(selector: BenchSpanRetentionSelector & { limit: number }): Promise<UUID[]>;
  /**
   * Deletes only listed ids that still match the scope, cutoff, observation boundary and pin
   * predicate, and returns the number actually deleted. Held ids never reach it: the list excluded them.
   */
  deleteExpiredBenchLatencySpans(selector: BenchSpanRetentionSelector & { ids: readonly UUID[] }): Promise<number>;
}

export function hasBenchSpanRetentionStore(store: object): store is BenchSpanRetentionStore {
  const candidate = store as Partial<BenchSpanRetentionStore>;
  return typeof candidate.listActiveLifecycleHolds === "function" &&
    typeof candidate.countExpiredBenchLatencySpans === "function" &&
    typeof candidate.listExpiredBenchLatencySpanIds === "function" &&
    typeof candidate.deleteExpiredBenchLatencySpans === "function";
}

/**
 * Pacing (DBPERF-0928 DB-I). The valve used to issue its list-and-delete pairs back to back: about
 * 16 requests a second, 500 lists plus 500 deletes inside one minute on a 1 GB instance. It now
 * spaces every request start, including the delete that follows its own list, and stops issuing
 * requests when the run's elapsed-time budget is spent. The pace flattens the burst; the budget is
 * sized so the pace does not cut total throughput: the default 50,000-row cap is 1,000 requests,
 * about four minutes at 250 ms, well inside the ten-minute budget.
 */
/** Default spacing between request starts: at most four requests a second. */
export const BENCH_SPAN_RETENTION_REQUEST_INTERVAL_MS = 250;
/** Fastest pace a caller may ask for: eight requests a second, half the unpaced burst. */
export const BENCH_SPAN_RETENTION_MIN_REQUEST_INTERVAL_MS = 125;
/** Slowest pace a caller may ask for. */
export const BENCH_SPAN_RETENTION_MAX_REQUEST_INTERVAL_MS = 60_000;
/** Default elapsed-time budget. A request already running when it ends may finish later. */
export const BENCH_SPAN_RETENTION_TIME_BUDGET_MS = 600_000;
/**
 * Ceiling on a caller-supplied budget. The scheduled janitor runs inside a 15-minute schedule
 * claim lease (`planWorkflowScheduleRun` in scheduler.ts); a longer run would let the next tick
 * re-claim the same due slot while this one still deletes. Callers that need more rows per run
 * shorten the pace instead: at the fastest pace the budget admits more than the row ceiling.
 * Refresh and planning spend part of that lease first, so scheduled runs also pass the claim's
 * absolute deadline (`deadlineAt`). It bounds new request admission, not completion of a
 * dispatched database write.
 */
export const BENCH_SPAN_RETENTION_TIME_BUDGET_CEILING_MS = 600_000;

export type BenchSpanRetentionStopReason = "drained" | "cap-reached" | "time-budget" | "lease-deadline" | "no-progress" | "failed";

export interface BenchSpanRetentionExecution {
  deletedRows: number;
  batches: number;
  stopReason: BenchSpanRetentionStopReason;
  /** Present only when `stopReason` is `failed`. Rows deleted before the failure stay counted. */
  error?: string;
}

export function benchSpanRetentionScopeLevel(scope: BenchSpanRetentionScope): "project" | "workspace" | "global" {
  if (!scope.workspaceId) return "global";
  return scope.projectId ? "project" : "workspace";
}

function assertIsoTimestamp(value: string, label: string): void {
  if (typeof value !== "string" || !Number.isFinite(Date.parse(value))) {
    throw new Error(`Bench span retention ${label} must be an ISO timestamp; got ${String(value)}.`);
  }
}

/** Validates a selector before any backend call. The same checks guard count and execute. */
export function assertBenchSpanRetentionSelector(selector: BenchSpanRetentionSelector): void {
  if (
    selector.scope.workspaceId !== undefined &&
    (typeof selector.scope.workspaceId !== "string" || !selector.scope.workspaceId.trim())
  ) {
    throw new Error("Bench span retention workspaceId must be a non-empty identifier when provided.");
  }
  if (
    selector.scope.projectId !== undefined &&
    (typeof selector.scope.projectId !== "string" || !selector.scope.projectId.trim())
  ) {
    throw new Error("Bench span retention projectId must be a non-empty identifier when provided.");
  }
  if (selector.scope.workspaceId === undefined && selector.scope.projectId !== undefined) {
    throw new Error("Bench span retention project scope requires a workspaceId.");
  }
  assertIsoTimestamp(selector.before, "cutoff");
  assertIsoTimestamp(selector.observedThrough, "observedThrough");
  if (Date.parse(selector.before) > Date.parse(selector.observedThrough)) {
    throw new Error("Bench span retention cutoff cannot be later than its observedThrough boundary.");
  }
  if (selector.excludeIds?.some((id) => typeof id !== "string" || !id.trim())) {
    throw new Error("Bench span retention excludeIds must be non-empty identifiers.");
  }
  // The exclusions travel in the request URL next to the batch ids, so they share its bound.
  if ((selector.excludeIds?.length ?? 0) > BENCH_SPAN_RETENTION_BATCH_ROWS) {
    throw new Error(
      `Bench span retention supports at most ${BENCH_SPAN_RETENTION_BATCH_ROWS} candidate holds; ` +
      "hold the whole registry id instead."
    );
  }
}

/** Resolves a caller-supplied per-run cap: default when omitted, and bounded by the hard ceiling. */
export function resolveBenchSpanRetentionMaxRows(value: number | undefined): number {
  if (value === undefined) return BENCH_SPAN_RETENTION_DEFAULT_MAX_ROWS;
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new Error(`Bench span retention maxRows must be a positive integer; got ${String(value)}.`);
  }
  if (value > BENCH_SPAN_RETENTION_MAX_ROWS_CEILING) {
    throw new Error(
      `Bench span retention maxRows ${value} exceeds the per-run ceiling ${BENCH_SPAN_RETENTION_MAX_ROWS_CEILING}.`
    );
  }
  return value;
}

function assertBatchRows(value: number): number {
  if (!Number.isSafeInteger(value) || value <= 0 || value > BENCH_SPAN_RETENTION_BATCH_ROWS) {
    throw new Error(
      `Bench span retention batchRows must be an integer from 1 to ${BENCH_SPAN_RETENTION_BATCH_ROWS}; got ${String(value)}.`
    );
  }
  return value;
}

/** Resolves a caller-supplied time budget: default when omitted, bounded by the lease-safe ceiling. */
export function resolveBenchSpanRetentionTimeBudgetMs(value: number | undefined): number {
  if (value === undefined) return BENCH_SPAN_RETENTION_TIME_BUDGET_MS;
  if (!Number.isSafeInteger(value) || value <= 0 || value > BENCH_SPAN_RETENTION_TIME_BUDGET_CEILING_MS) {
    throw new Error(
      `Bench span retention timeBudgetMs must be an integer from 1 to ${BENCH_SPAN_RETENTION_TIME_BUDGET_CEILING_MS}; ` +
      `got ${String(value)}.`
    );
  }
  return value;
}

/** Resolves a caller-supplied pace: default when omitted, never faster than the floor. */
export function resolveBenchSpanRetentionRequestIntervalMs(value: number | undefined): number {
  if (value === undefined) return BENCH_SPAN_RETENTION_REQUEST_INTERVAL_MS;
  if (
    !Number.isSafeInteger(value) ||
    value < BENCH_SPAN_RETENTION_MIN_REQUEST_INTERVAL_MS ||
    value > BENCH_SPAN_RETENTION_MAX_REQUEST_INTERVAL_MS
  ) {
    throw new Error(
      `Bench span retention requestIntervalMs must be an integer from ${BENCH_SPAN_RETENTION_MIN_REQUEST_INTERVAL_MS} ` +
      `to ${BENCH_SPAN_RETENTION_MAX_REQUEST_INTERVAL_MS}; got ${String(value)}.`
    );
  }
  return value;
}

/**
 * The most rows one run can delete under its pacing: every request start the budget admits, two
 * per list-and-delete pair, each pair at most `batchRows`. It assumes instant requests, so it is an
 * upper bound; slower requests stretch the effective spacing and delete fewer.
 */
export function benchSpanRetentionPacedRowCapacity(input: {
  timeBudgetMs: number;
  requestIntervalMs: number;
  batchRows: number;
}): number {
  const timeBudgetMs = resolveBenchSpanRetentionTimeBudgetMs(input.timeBudgetMs);
  const requestIntervalMs = resolveBenchSpanRetentionRequestIntervalMs(input.requestIntervalMs);
  const batchRows = assertBatchRows(input.batchRows);
  // Starts land at 0, interval, 2 x interval, ... strictly before the budget ends.
  const requestStarts = Math.ceil(timeBudgetMs / requestIntervalMs);
  return Math.floor(requestStarts / 2) * batchRows;
}

/**
 * Read-only backlog count for a selector. Every plan uses it as its report, including dry runs
 * and an `off` valve. It never gates the delete: the executor bounds itself.
 */
export async function countBenchSpanRetention(
  store: BenchSpanRetentionStore,
  selector: BenchSpanRetentionSelector
): Promise<number> {
  assertBenchSpanRetentionSelector(selector);
  const count = await store.countExpiredBenchLatencySpans(selector);
  if (!Number.isSafeInteger(count) || count < 0) {
    throw new Error(`Bench span retention count must be a non-negative safe integer; got ${String(count)}.`);
  }
  return count;
}

/**
 * The bounded delete loop. It never throws once the inputs are valid. A backend failure mid-run
 * returns `failed` together with the rows already deleted, so the receipt reports exactly what
 * happened instead of a zero.
 */
export async function executeBenchSpanRetention(
  store: BenchSpanRetentionStore,
  selector: BenchSpanRetentionSelector,
  options: {
    maxRows: number;
    batchRows?: number;
    /** Elapsed-time budget; see {@link resolveBenchSpanRetentionTimeBudgetMs}. */
    timeBudgetMs?: number;
    /** Absolute host lease deadline; never renewed by starting this loop. In-flight writes settle. */
    deadlineAt?: number;
    /** Minimum spacing between request starts; see {@link resolveBenchSpanRetentionRequestIntervalMs}. */
    requestIntervalMs?: number;
    /**
     * Injectable scheduler for deterministic clocks. Production uses `node:timers/promises`, which
     * vitest's fake timers do not replace.
     */
    wait?: (ms: number) => Promise<unknown>;
    /**
     * Turns the whole failure message into the stored `error`. The default cuts it to 240
     * characters. A caller whose result is persisted behind redaction passes its own, so the
     * message is screened before it is cut rather than after.
     */
    failureText?: (message: string) => string;
  }
): Promise<BenchSpanRetentionExecution> {
  assertBenchSpanRetentionSelector(selector);
  const maxRows = resolveBenchSpanRetentionMaxRows(options.maxRows);
  const batchRows = assertBatchRows(options.batchRows ?? BENCH_SPAN_RETENTION_BATCH_ROWS);
  const timeBudgetMs = resolveBenchSpanRetentionTimeBudgetMs(options.timeBudgetMs);
  const requestIntervalMs = resolveBenchSpanRetentionRequestIntervalMs(options.requestIntervalMs);
  if (options.deadlineAt !== undefined && !Number.isFinite(options.deadlineAt)) {
    throw new Error("Bench span retention deadline must be a finite epoch timestamp.");
  }
  const wait = options.wait ?? delay;
  const startedAt = performance.now();
  // Freeze the remaining wall-clock lease into the monotonic budget too, so a backwards
  // clock adjustment cannot extend admission. A forward adjustment still stops immediately.
  const admissionBudgetMs = Math.min(timeBudgetMs,
    options.deadlineAt === undefined ? Infinity : Math.max(0, options.deadlineAt - Date.now()));
  let lastRequestAt: number | undefined;
  const admitRequest = async (): Promise<BenchSpanRetentionStopReason | undefined> => {
    const elapsed = performance.now() - startedAt;
    if (options.deadlineAt !== undefined && Date.now() >= options.deadlineAt) return "lease-deadline";
    if (elapsed >= admissionBudgetMs) return admissionBudgetMs < timeBudgetMs ? "lease-deadline" : "time-budget";
    if (lastRequestAt !== undefined) {
      const remaining = Math.max(0, requestIntervalMs - (performance.now() - lastRequestAt));
      if (elapsed + remaining >= admissionBudgetMs) return admissionBudgetMs < timeBudgetMs ? "lease-deadline" : "time-budget";
      // A request slower than the interval already spaced itself; this still yields between requests.
      await wait(Math.ceil(remaining));
    }
    if (options.deadlineAt !== undefined && Date.now() >= options.deadlineAt) return "lease-deadline";
    if (performance.now() - startedAt >= admissionBudgetMs) return admissionBudgetMs < timeBudgetMs ? "lease-deadline" : "time-budget";
    lastRequestAt = performance.now();
    return undefined;
  };
  let deletedRows = 0;
  let batches = 0;
  try {
    while (deletedRows < maxRows) {
      const listStop = await admitRequest();
      if (listStop) return { deletedRows, batches, stopReason: listStop };
      const limit = Math.min(batchRows, maxRows - deletedRows);
      const ids = await store.listExpiredBenchLatencySpanIds({ ...selector, limit });
      if (ids.length === 0) return { deletedRows, batches, stopReason: "drained" };
      if (ids.length > limit) {
        throw new Error(`Bench span retention list returned ${ids.length} ids for a batch limit of ${limit}.`);
      }
      const deleteStop = await admitRequest();
      if (deleteStop) return { deletedRows, batches, stopReason: deleteStop };
      const removed = await store.deleteExpiredBenchLatencySpans({ ...selector, ids });
      batches += 1;
      if (!Number.isSafeInteger(removed) || removed < 0 || removed > ids.length) {
        throw new Error(`Bench span retention delete reported ${String(removed)} rows for a batch of ${ids.length}.`);
      }
      deletedRows += removed;
      // A batch that deletes nothing means every listed row stopped matching between the list and
      // the delete: a concurrent run took it, or it was pinned. Listing again would return the
      // same rows forever, so stop instead.
      if (removed === 0) return { deletedRows, batches, stopReason: "no-progress" };
      // A short page means the scope held fewer eligible rows than one batch: it is now drained.
      if (ids.length < limit) return { deletedRows, batches, stopReason: "drained" };
    }
    return { deletedRows, batches, stopReason: "cap-reached" };
  } catch (error) {
    return {
      deletedRows,
      batches,
      stopReason: "failed",
      error: (options.failureText ?? ((message: string) => message.slice(0, 240)))(
        error instanceof Error ? error.message : String(error)
      )
    };
  }
}
