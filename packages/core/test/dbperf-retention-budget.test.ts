import "../src/scheduler-runners.js";
import { createClient } from "@supabase/supabase-js";
import { SupabaseHubStore } from "../src/supabase-store.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  BENCH_SPAN_RETENTION_BATCH_ROWS,
  BENCH_SPAN_RETENTION_DEFAULT_MAX_ROWS,
  BENCH_SPAN_RETENTION_MAX_REQUEST_INTERVAL_MS,
  BENCH_SPAN_RETENTION_MIN_REQUEST_INTERVAL_MS,
  BENCH_SPAN_RETENTION_REQUEST_INTERVAL_MS,
  BENCH_SPAN_RETENTION_TIME_BUDGET_CEILING_MS,
  BENCH_SPAN_RETENTION_TIME_BUDGET_MS,
  benchSpanRetentionPacedRowCapacity,
  executeBenchSpanRetention,
  type BenchSpanRetentionSelector,
  type BenchSpanRetentionStore,
  type DurableLifecycleHold
} from "../src/data-lifecycle/bench-span-retention.js";
import type { LifecyclePlan } from "../src/data-lifecycle/plan.js";
import { createDemoDataset } from "../src/fixtures.js";
import { applyJanitorPlanOnStore, createLeaseAdmissionClock, planJanitorOnStore } from "../src/janitor.js";
import {
  applyProductionLatencyCaptureDecision,
  LATENCY_USAGE_CACHE_TTL_MS,
  LATENCY_USAGE_COUNT_TIMEOUT_MS,
  resolveAuthoritativeProductionLatencyCaptureDecision,
  type LatencyBudgetEnv,
  type LatencySpanRecord
} from "../src/latency/index.js";
import {
  materializeClaimedWorkflowScheduleRunViaStore,
  runDueWorkflowSchedulesViaStore,
  runWorkflowScheduleNowViaStore
} from "../src/scheduler.js";
import { InMemoryHubStore } from "../src/store.js";

const scope = { workspaceId: "ws_demo", projectId: "proj_serai", actorId: "agent_codex", surface: "codex" as const };
const now = "2026-09-28T12:00:00.000Z";
const selector = { scope, before: "2026-09-01T00:00:00.000Z", observedThrough: now };
const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

class RetentionStore extends InMemoryHubStore implements BenchSpanRetentionStore {
  rows = Array.from({ length: 500 }, (_, i) => `expired-${i}`);
  holds: DurableLifecycleHold[] = [];
  holdReads = 0;
  requests: Array<{ at: number; kind: string }> = [];
  noProgress = false;
  listDelay = 0;
  constructor() { super(createDemoDataset()); }
  async listActiveLifecycleHolds() { this.holdReads++; return this.holds; }
  async countExpiredBenchLatencySpans() { return this.rows.length; }
  async listExpiredBenchLatencySpanIds(input: BenchSpanRetentionSelector & { limit: number }) {
    this.requests.push({ at: performance.now(), kind: "list" });
    if (this.listDelay) await wait(this.listDelay);
    return this.rows.filter((id) => !input.excludeIds?.includes(id)).slice(0, input.limit);
  }
  async deleteExpiredBenchLatencySpans(input: BenchSpanRetentionSelector & { ids: readonly string[] }) {
    this.requests.push({ at: performance.now(), kind: "delete" });
    if (this.noProgress) return 0;
    const before = this.rows.length;
    this.rows = this.rows.filter((id) => !input.ids.includes(id));
    return before - this.rows.length;
  }
}

/**
 * Constant-time double for drains of hundreds of thousands of rows: the eligible rows are
 * `row-<n>` for n from `head` up, oldest first, and a delete removes exactly the listed ids that
 * are still at the head.
 */
class DrainStore extends InMemoryHubStore implements BenchSpanRetentionStore {
  head = 0;
  countCalls = 0;
  requests: Array<{ at: number; kind: "list" | "delete" }> = [];
  constructor(readonly eligible: number) { super(createDemoDataset()); }
  get deleted() { return this.head; }
  async listActiveLifecycleHolds() { return []; }
  async countExpiredBenchLatencySpans() { this.countCalls++; return this.eligible - this.head; }
  async listExpiredBenchLatencySpanIds(input: BenchSpanRetentionSelector & { limit: number }) {
    this.requests.push({ at: performance.now(), kind: "list" });
    const end = Math.min(this.eligible, this.head + input.limit);
    return Array.from({ length: end - this.head }, (_, i) => `row-${this.head + i}`);
  }
  async deleteExpiredBenchLatencySpans(input: BenchSpanRetentionSelector & { ids: readonly string[] }) {
    this.requests.push({ at: performance.now(), kind: "delete" });
    let removed = 0;
    for (const id of input.ids) {
      if (id !== `row-${this.head}`) break;
      this.head++;
      removed++;
    }
    return removed;
  }
}

/** Smallest spacing between consecutive request starts. */
function minGap(requests: ReadonlyArray<{ at: number }>): number {
  let gap = Number.POSITIVE_INFINITY;
  for (let i = 1; i < requests.length; i++) gap = Math.min(gap, requests[i]!.at - requests[i - 1]!.at);
  return gap;
}

function retentionMeta(plan: LifecyclePlan): Record<string, unknown> {
  const item = plan.items.find((candidate) => candidate.operation === "expire-raw-bench-window");
  if (!item) throw new Error("plan has no bench-span retention item");
  return item.metadata?.benchSpanRetention as Record<string, unknown>;
}

beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(now); });
afterEach(() => { vi.useRealTimers(); });

describe("DB-I retention request admission", () => {
  it("spaces every list and delete, including across batches, to at most four requests per second", async () => {
    const store = new RetentionStore();
    const pending = executeBenchSpanRetention(store, selector, { maxRows: 400, wait });
    await vi.runAllTimersAsync();
    expect(await pending).toEqual({ deletedRows: 400, batches: 4, stopReason: "cap-reached" });
    expect(store.requests).toHaveLength(8);
    for (const request of store.requests) {
      expect(store.requests.filter((other) => other.at >= request.at && other.at < request.at + 1000).length).toBeLessThanOrEqual(4);
    }
    // Hold authority belongs to the janitor's plan/apply boundary, never the per-batch loop.
    expect(store.holdReads).toBe(0);
  });

  it("stops before the next request at the elapsed-time boundary and reports only actual deleted rows", async () => {
    const store = new RetentionStore();
    const pending = executeBenchSpanRetention(store, selector, { maxRows: 500, timeBudgetMs: 1000, wait });
    await vi.runAllTimersAsync();
    expect(await pending).toEqual({ deletedRows: 200, batches: 2, stopReason: "time-budget" });
    expect(store.rows).toHaveLength(300);
    expect(store.requests.every((request) => request.at < 1000)).toBe(true);
  });

  it("spends only the lease remaining after planning, not a fresh ten-minute budget", async () => {
    const store = new RetentionStore();
    const pending = executeBenchSpanRetention(store, selector, {
      maxRows: 500, deadlineAt: Date.now() + 1000, wait
    });
    await vi.runAllTimersAsync();
    expect(await pending).toEqual({ deletedRows: 200, batches: 2, stopReason: "lease-deadline" });
    expect(store.rows).toHaveLength(300);
    expect(store.requests.every((request) => request.at < 1000)).toBe(true);
  });

  it("does not start a delete after a list spends the lease", async () => {
    const store = new RetentionStore();
    store.listDelay = 1000;
    const pending = executeBenchSpanRetention(store, selector, {
      maxRows: 500, deadlineAt: Date.now() + 1000, wait
    });
    await vi.runAllTimersAsync();
    expect(await pending).toEqual({ deletedRows: 0, batches: 0, stopReason: "lease-deadline" });
    expect(store.rows).toHaveLength(500);
    expect(store.requests.map((request) => request.kind)).toEqual(["list"]);
  });

  it("settles an in-flight delete truthfully after expiry and admits no following batch", async () => {
    class SlowDeleteStore extends RetentionStore {
      override async deleteExpiredBenchLatencySpans(input: BenchSpanRetentionSelector & { ids: readonly string[] }) {
        const deleted = await super.deleteExpiredBenchLatencySpans(input);
        await wait(1000);
        return deleted;
      }
    }
    const store = new SlowDeleteStore();
    const pending = executeBenchSpanRetention(store, selector, {
      maxRows: 500, deadlineAt: Date.now() + 500, wait
    });
    await vi.runAllTimersAsync();
    expect(await pending).toEqual({ deletedRows: 100, batches: 1, stopReason: "lease-deadline" });
    expect(store.rows).toHaveLength(400);
    expect(store.requests.map((request) => request.kind)).toEqual(["list", "delete"]);
  });

  it("does not extend the lease when the wall clock steps backwards", async () => {
    const store = new RetentionStore();
    const pending = executeBenchSpanRetention(store, selector, {
      maxRows: 500, deadlineAt: Date.now() + 1000,
      wait: async (ms) => {
        vi.setSystemTime(Date.now() - 60_000);
        await wait(ms);
      }
    });
    await vi.runAllTimersAsync();
    expect(await pending).toEqual({ deletedRows: 200, batches: 2, stopReason: "lease-deadline" });
    expect(store.rows).toHaveLength(300);
    expect(store.requests.every((request) => request.at < 1000)).toBe(true);
  });

  it.each([Number.NaN, Number.POSITIVE_INFINITY])("rejects a non-finite lease deadline (%s) before making a request", async (deadlineAt) => {
    const store = new RetentionStore();
    await expect(executeBenchSpanRetention(store, selector, { maxRows: 500, deadlineAt, wait }))
      .rejects.toThrow(/^Bench span retention deadline must be a finite epoch timestamp\.$/);
    expect(store.requests).toEqual([]);
    expect(store.rows).toHaveLength(500);
  });

  it("admits nothing when the lease deadline has already passed", async () => {
    const store = new RetentionStore();
    expect(await executeBenchSpanRetention(store, selector, { maxRows: 500, deadlineAt: Date.now(), wait }))
      .toEqual({ deletedRows: 0, batches: 0, stopReason: "lease-deadline" });
    expect(store.requests).toEqual([]);
  });

  // Review of #156: a ten-second budget capped every daily run at 2,000 rows. The pace is there
  // to flatten the burst, not to cut the daily drain.
  it("drains the default 50,000-row cap inside the default budget, never faster than the default pace", async () => {
    const store = new DrainStore(60_000);
    const pending = executeBenchSpanRetention(store, selector, { maxRows: BENCH_SPAN_RETENTION_DEFAULT_MAX_ROWS, wait });
    await vi.runAllTimersAsync();
    expect(await pending).toEqual({ deletedRows: 50_000, batches: 500, stopReason: "cap-reached" });
    expect(store.deleted).toBe(50_000);
    expect(store.requests).toHaveLength(1_000);
    expect(minGap(store.requests)).toBeGreaterThanOrEqual(BENCH_SPAN_RETENTION_REQUEST_INTERVAL_MS);
    const elapsed = store.requests.at(-1)!.at - store.requests[0]!.at;
    // 999 gaps of 250 ms: about four minutes, well inside the ten-minute budget.
    expect(elapsed).toBe(999 * BENCH_SPAN_RETENTION_REQUEST_INTERVAL_MS);
    expect(elapsed).toBeLessThan(BENCH_SPAN_RETENTION_TIME_BUDGET_MS);
  });

  it.each([
    [100_000, BENCH_SPAN_RETENTION_REQUEST_INTERVAL_MS, 100_000, "cap-reached"],
    [200_000, BENCH_SPAN_RETENTION_REQUEST_INTERVAL_MS, 120_000, "time-budget"],
    [200_000, BENCH_SPAN_RETENTION_MIN_REQUEST_INTERVAL_MS, 200_000, "cap-reached"]
  ] as const)("a %i-row cap at a %i ms pace deletes %i rows (%s) within the default budget", async (
    maxRows,
    requestIntervalMs,
    expectedRows,
    stopReason
  ) => {
    const store = new DrainStore(250_000);
    const pending = executeBenchSpanRetention(store, selector, { maxRows, requestIntervalMs, wait });
    await vi.runAllTimersAsync();
    expect(await pending).toMatchObject({ deletedRows: expectedRows, stopReason });
    expect(store.deleted).toBe(expectedRows);
    expect(minGap(store.requests)).toBeGreaterThanOrEqual(requestIntervalMs);
    expect(store.requests.at(-1)!.at - store.requests[0]!.at).toBeLessThan(BENCH_SPAN_RETENTION_TIME_BUDGET_MS);
    // What the plan reports as the pace capacity is exactly what a budget-bound run deletes.
    const capacity = benchSpanRetentionPacedRowCapacity({
      timeBudgetMs: BENCH_SPAN_RETENTION_TIME_BUDGET_MS,
      requestIntervalMs,
      batchRows: BENCH_SPAN_RETENTION_BATCH_ROWS
    });
    expect(expectedRows).toBe(Math.min(maxRows, capacity));
  });

  it("does not delete if a list consumes the remaining budget", async () => {
    const store = new RetentionStore();
    store.listDelay = 1000;
    const pending = executeBenchSpanRetention(store, selector, { maxRows: 500, timeBudgetMs: 1000, wait });
    await vi.runAllTimersAsync();
    expect(await pending).toEqual({ deletedRows: 0, batches: 0, stopReason: "time-budget" });
    expect(store.requests.map((request) => request.kind)).toEqual(["list"]);
  });

  it("preserves the no-progress stop without spending the rest of the time budget", async () => {
    const store = new RetentionStore();
    store.noProgress = true;
    const pending = executeBenchSpanRetention(store, selector, { maxRows: 500, wait });
    await vi.runAllTimersAsync();
    expect(await pending).toEqual({ deletedRows: 0, batches: 1, stopReason: "no-progress" });
    expect(store.requests).toHaveLength(2);
  });

  it.each([
    ["timeBudgetMs", -1, /timeBudgetMs must be an integer from 1 to 600000; got -1/],
    ["timeBudgetMs", 0, /timeBudgetMs must be an integer from 1 to 600000; got 0/],
    ["timeBudgetMs", 1.5, /timeBudgetMs must be an integer from 1 to 600000; got 1.5/],
    ["timeBudgetMs", BENCH_SPAN_RETENTION_TIME_BUDGET_CEILING_MS + 1, /timeBudgetMs must be an integer from 1 to 600000; got 600001/],
    ["requestIntervalMs", -1, /requestIntervalMs must be an integer from 125 to 60000; got -1/],
    ["requestIntervalMs", 0, /requestIntervalMs must be an integer from 125 to 60000; got 0/],
    ["requestIntervalMs", BENCH_SPAN_RETENTION_MIN_REQUEST_INTERVAL_MS - 1, /requestIntervalMs must be an integer from 125 to 60000; got 124/],
    ["requestIntervalMs", BENCH_SPAN_RETENTION_MAX_REQUEST_INTERVAL_MS + 1, /requestIntervalMs must be an integer from 125 to 60000; got 60001/]
  ])("rejects %s %s before accessing the store", async (name, value, message) => {
    const store = new RetentionStore();
    await expect(executeBenchSpanRetention(store, selector, { maxRows: 500, [name]: value }))
      .rejects.toThrow(message);
    expect(store.requests).toEqual([]);
  });

  // Review of #156 (e): vitest's fake timers do not replace `node:timers/promises`, so every other
  // pacing test injects `wait`. This one runs the production timer on the real clock.
  it("paces on the production timer when no wait is injected", async () => {
    vi.useRealTimers();
    const store = new RetentionStore();
    store.rows = store.rows.slice(0, 150);
    const result = await executeBenchSpanRetention(store, selector, {
      maxRows: 1_000,
      requestIntervalMs: BENCH_SPAN_RETENTION_MIN_REQUEST_INTERVAL_MS
    });
    expect(result).toEqual({ deletedRows: 150, batches: 2, stopReason: "drained" });
    expect(store.requests.map((request) => request.kind)).toEqual(["list", "delete", "list", "delete"]);
    // A couple of milliseconds of slack for timer granularity against the high-resolution clock.
    expect(minGap(store.requests)).toBeGreaterThanOrEqual(BENCH_SPAN_RETENTION_MIN_REQUEST_INTERVAL_MS - 2);
  });

  it("a durable hold created after planning prevents apply from issuing any delete", async () => {
    const store = new RetentionStore();
    const { plan } = await planJanitorOnStore(store, {
      ...scope, now, idempotencyKey: "db-i-late-hold", benchSpanRetention: "bounded"
    });
    store.holds.push({ id: "hold-after-plan", workspaceId: scope.workspaceId, projectId: scope.projectId,
      registryId: "table:bench_latency_spans", createdAt: now });
    const { execution } = await applyJanitorPlanOnStore(store, { ...scope, planId: plan.id, planHash: plan.hash });
    const item = plan.items.find((item) => item.operation === "expire-raw-bench-window")!;
    expect(execution.items.find((result) => result.planItemId === item.id)).toMatchObject({ deleted: 0, blocked: 500 });
    expect(store.rows).toHaveLength(500);
    expect(store.requests).toEqual([]);
    expect(store.holdReads).toBe(2);
  });
});

describe("lease admission clock", () => {
  const deadline = () => Date.parse(now) + 1000;

  it("stays open inside the lease and closes at the deadline on either clock", async () => {
    const clock = createLeaseAdmissionClock(deadline());
    await vi.advanceTimersByTimeAsync(999);
    expect(clock.expired()).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(clock.expired()).toBe(true);
  });

  it("closes at once when the wall clock jumps past the deadline", () => {
    const clock = createLeaseAdmissionClock(deadline());
    vi.setSystemTime(deadline());
    expect(clock.expired()).toBe(true);
  });

  it("does not reopen when the wall clock steps backwards after the span was spent", async () => {
    const clock = createLeaseAdmissionClock(deadline());
    await vi.advanceTimersByTimeAsync(1000);
    vi.setSystemTime(Date.parse(now) - 60_000);
    expect(Date.now()).toBeLessThan(deadline());
    expect(clock.expired()).toBe(true);
  });

  it("caps the span at the lease length when the wall clock was already behind at creation", async () => {
    vi.setSystemTime(Date.parse(now) - 60_000);
    const clock = createLeaseAdmissionClock(deadline(), 1000);
    await vi.advanceTimersByTimeAsync(999);
    expect(clock.expired()).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(clock.expired()).toBe(true);
  });

  it("hands on the remaining span as a deadline on the current wall clock", async () => {
    const clock = createLeaseAdmissionClock(deadline());
    expect(clock.deadlineAt()).toBe(deadline());
    await vi.advanceTimersByTimeAsync(400);
    vi.setSystemTime(Date.parse(now) - 60_000);
    // 600 ms of lease are left, whatever the wall clock now says.
    expect(clock.deadlineAt()).toBe(Date.now() + 600);
  });

  it.each([Number.NaN, Number.POSITIVE_INFINITY])("refuses a non-finite deadline (%s)", (value) => {
    expect(() => createLeaseAdmissionClock(value)).toThrow(/^Lease deadline must be a finite epoch timestamp\.$/);
  });
});

describe("DB-I pacing in the frozen janitor plan", () => {
  it("plans the full default cap at the default pace and freezes the pacing", async () => {
    const store = new DrainStore(70_000);
    const { plan } = await planJanitorOnStore(store, {
      ...scope, now, idempotencyKey: "db-i-default-pace", benchSpanRetention: "bounded"
    });
    expect(retentionMeta(plan)).toMatchObject({
      maxRows: BENCH_SPAN_RETENTION_DEFAULT_MAX_ROWS,
      timeBudgetMs: BENCH_SPAN_RETENTION_TIME_BUDGET_MS,
      requestIntervalMs: BENCH_SPAN_RETENTION_REQUEST_INTERVAL_MS,
      paceCapacityRows: 120_000,
      plannedRows: 50_000,
      deferredRows: 20_000
    });
  });

  it.each([
    [{ benchSpanRetentionMaxRows: 100_000 }, 100_000],
    [{ benchSpanRetentionMaxRows: 200_000 }, 120_000],
    [{ benchSpanRetentionMaxRows: 200_000, benchSpanRetentionRequestIntervalMs: 125 }, 200_000],
    [{ benchSpanRetentionTimeBudgetMs: 60_000 }, 12_000]
  ])("a larger cap raises plannedRows up to what the budget admits: %o plans %i rows", async (options, plannedRows) => {
    const store = new DrainStore(300_000);
    const { plan } = await planJanitorOnStore(store, {
      ...scope, now, idempotencyKey: `db-i-cap-${JSON.stringify(options)}`, benchSpanRetention: "bounded", ...options
    });
    expect(retentionMeta(plan)).toMatchObject({ plannedRows, deferredRows: 300_000 - plannedRows });
  });

  it.each([
    [{ benchSpanRetentionTimeBudgetMs: 0 }, /timeBudgetMs must be an integer from 1 to 600000; got 0/],
    [{ benchSpanRetentionTimeBudgetMs: BENCH_SPAN_RETENTION_TIME_BUDGET_CEILING_MS + 1 }, /timeBudgetMs must be an integer from 1 to 600000/],
    [{ benchSpanRetentionRequestIntervalMs: 124 }, /requestIntervalMs must be an integer from 125 to 60000; got 124/]
  ])("rejects an invalid pacing option %o before any backend call", async (options, message) => {
    const store = new DrainStore(10);
    await expect(planJanitorOnStore(store, {
      ...scope, now, idempotencyKey: "db-i-invalid-pace", benchSpanRetention: "bounded", ...options
    })).rejects.toThrow(message);
    expect(store.countCalls).toBe(0);
  });
});

describe("DB-I pacing from the janitor schedule row", () => {
  function janitorSchedule(store: InMemoryHubStore, toolInput?: Record<string, unknown>, name = "Hub janitor") {
    return store.createWorkflowSchedule({
      workspaceId: scope.workspaceId,
      projectId: undefined,
      actorId: scope.actorId,
      surface: scope.surface,
      name,
      targetKind: "janitor",
      intervalMinutes: 1440,
      nextRunAt: now,
      toolInput
    }).schedule;
  }
  const runSchedule = (store: InMemoryHubStore, scheduleId: string) => runWorkflowScheduleNowViaStore(store, {
    workspaceId: scope.workspaceId,
    projectId: undefined,
    actorId: scope.actorId,
    surface: scope.surface,
    scheduleId,
    now
  });

  it.each([
    [{}, BENCH_SPAN_RETENTION_TIME_BUDGET_MS, BENCH_SPAN_RETENTION_REQUEST_INTERVAL_MS],
    [{ benchSpanRetentionTimeBudgetMs: 60_000, benchSpanRetentionRequestIntervalMs: 500 }, 60_000, 500],
    [{ benchSpanRetentionTimeBudgetMs: 10_000_000 }, BENCH_SPAN_RETENTION_TIME_BUDGET_CEILING_MS, BENCH_SPAN_RETENTION_REQUEST_INTERVAL_MS],
    [{ benchSpanRetentionRequestIntervalMs: 1 }, BENCH_SPAN_RETENTION_TIME_BUDGET_MS, BENCH_SPAN_RETENTION_MIN_REQUEST_INTERVAL_MS],
    [{ benchSpanRetentionRequestIntervalMs: 10_000_000 }, BENCH_SPAN_RETENTION_TIME_BUDGET_MS, BENCH_SPAN_RETENTION_MAX_REQUEST_INTERVAL_MS],
    [
      { benchSpanRetentionTimeBudgetMs: "lots", benchSpanRetentionRequestIntervalMs: -3 },
      BENCH_SPAN_RETENTION_TIME_BUDGET_MS,
      BENCH_SPAN_RETENTION_REQUEST_INTERVAL_MS
    ]
  ])("takes pacing from tenant toolInput %o, clamped, never failing the nightly plan", async (toolInput, timeBudgetMs, requestIntervalMs) => {
    const store = new DrainStore(0);
    const result = await runSchedule(store, janitorSchedule(store, toolInput).id);
    expect(retentionMeta(result.lifecyclePlan!)).toMatchObject({ timeBudgetMs, requestIntervalMs });
  });

  it("reports a lease stop after slow planning without renewing successful-maintenance health", async () => {
    class SlowPlanningStore extends DrainStore {
      override async countExpiredBenchLatencySpans() {
        vi.setSystemTime(Date.parse(now) + 15 * 60_000 - 100);
        return super.countExpiredBenchLatencySpans();
      }
    }
    const store = new SlowPlanningStore(500);
    const schedule = janitorSchedule(store);
    const result = await runSchedule(store, schedule.id);
    const retentionItem = result.lifecyclePlan!.items.find((item) => item.operation === "expire-raw-bench-window")!;
    const retention = result.lifecycleExecution!.items.find((item) => item.planItemId === retentionItem.id)!;
    expect(retention).toMatchObject({ deleted: 0, skipped: 0, blocked: 500, errors: ["schedule-lease-deadline"] });
    expect(store.deleted).toBe(0);
    expect(store.requests.map((request) => request.kind)).toEqual(["list"]);
    expect(store.snapshot().metricSnapshots.filter((row) => row.metricKey === "lifecycle.bench_span_retention.deleted_rows"))
      .toEqual([expect.objectContaining({ value: 0, dims: expect.objectContaining({ stopReason: "lease-deadline" }) })]);
    expect(result.schedule.nextRunAt).toBe(new Date(Date.parse(schedule.nextRunAt) + 1440 * 60_000).toISOString());
    expect(result.schedule.metadata?.schedulerLastSuccessAt).toBeUndefined();
    expect(result.schedule.metadata).toMatchObject({ lastJanitorStopReason: "lease-deadline", lastJanitorExecutionStatus: "partial" });
  });

  it("keeps the lease bound when the wall clock steps backwards during planning", async () => {
    class SteppedBackPlanningStore extends DrainStore {
      override async countExpiredBenchLatencySpans() {
        if (this.countCalls === 0) {
          // Planning spends all but 100 ms of the lease, and the wall clock is corrected ten minutes
          // backwards meanwhile (still after the plan's creation, so apply accepts the plan). Read
          // off the wall clock alone, the whole ten-minute budget is open again.
          await vi.advanceTimersByTimeAsync(15 * 60_000 - 100);
          vi.setSystemTime(Date.now() - 10 * 60_000);
        }
        return super.countExpiredBenchLatencySpans();
      }
    }
    const store = new SteppedBackPlanningStore(500);
    const schedule = janitorSchedule(store);
    const result = await runSchedule(store, schedule.id);
    const retentionItem = result.lifecyclePlan!.items.find((item) => item.operation === "expire-raw-bench-window")!;
    const retention = result.lifecycleExecution!.items.find((item) => item.planItemId === retentionItem.id)!;
    expect(retention).toMatchObject({ deleted: 0, skipped: 0, blocked: 500, errors: ["schedule-lease-deadline"] });
    expect(store.deleted).toBe(0);
    expect(store.requests.map((request) => request.kind)).toEqual(["list"]);
    expect(result.schedule.metadata).toMatchObject({ lastJanitorStopReason: "lease-deadline", lastJanitorExecutionStatus: "partial" });
  });

  it("clears a stale lease-stop marker and renews the success stamp on the next complete run", async () => {
    class SlowFirstPlanningStore extends DrainStore {
      override async countExpiredBenchLatencySpans() {
        if (this.countCalls === 0) vi.setSystemTime(Date.parse(now) + 15 * 60_000 - 100);
        return super.countExpiredBenchLatencySpans();
      }
    }
    const store = new SlowFirstPlanningStore(500);
    const schedule = janitorSchedule(store);
    const stopped = await runSchedule(store, schedule.id);
    expect(stopped.schedule.metadata).toMatchObject({ lastJanitorStopReason: "lease-deadline", lastJanitorExecutionStatus: "partial" });

    // The next day's slot finds nothing left to delete and completes inside its lease.
    store.head = store.eligible;
    const nextDay = new Date(Date.parse(now) + 1440 * 60_000).toISOString();
    vi.setSystemTime(nextDay);
    const completed = await runWorkflowScheduleNowViaStore(store, {
      workspaceId: scope.workspaceId, projectId: undefined, actorId: scope.actorId, surface: scope.surface,
      scheduleId: schedule.id, now: nextDay
    });
    expect(completed.skipped).toBeUndefined();
    expect(completed.lifecycleExecution!.items.flatMap((item) => item.errors ?? [])).not.toContain("schedule-lease-deadline");
    expect(completed.schedule.metadata?.lastJanitorStopReason).toBeUndefined();
    expect(completed.schedule.metadata).toMatchObject({
      lastJanitorExecutionStatus: completed.lifecycleExecution!.status,
      schedulerLastSuccessAt: nextDay
    });
  });

  it("starts no plan or apply for a claim whose lease is already spent, and leaves the slot due", async () => {
    const store = new DrainStore(500);
    const schedule = janitorSchedule(store);
    const receiptsBefore = store.snapshot().receipts.length;
    // The claim is taken at `now`, but the runtime only reaches it a full lease later.
    vi.setSystemTime(Date.parse(now) + 15 * 60_000);
    const late = await runSchedule(store, schedule.id);
    expect(late.skipped).toBe(true);
    expect(late.lifecyclePlan).toBeUndefined();
    expect(late.lifecycleExecution).toBeUndefined();
    expect(store.countCalls).toBe(0);
    expect(store.requests).toEqual([]);
    expect(store.snapshot().receipts).toHaveLength(receiptsBefore);
    expect(late.schedule.nextRunAt).toBe(schedule.nextRunAt);
    expect(late.schedule.lastRunAt).toBeUndefined();

    // The spent claim does not strand the slot: a run on the current clock takes it over.
    store.head = store.eligible;
    const current = new Date().toISOString();
    const retried = await runWorkflowScheduleNowViaStore(store, {
      workspaceId: scope.workspaceId, projectId: undefined, actorId: scope.actorId, surface: scope.surface,
      scheduleId: schedule.id, now: current
    });
    expect(retried.skipped).toBeUndefined();
    expect(retried.lifecycleExecution).toBeDefined();
    expect(retried.schedule.lastRunAt).toBe(current);
  });

  it.each([
    ["missing", undefined],
    ["malformed", "not-a-timestamp"]
  ])("refuses a janitor claim with a %s lease deadline instead of running unbounded", async (_label, claimLeaseExpiresAt) => {
    const store = new DrainStore(500);
    const schedule = janitorSchedule(store);
    // Admission reads the committed claim (WORKFLOW_LEASE_RECOVERY.md): a claim without a valid
    // deadline is unresolved, so it is refused before any backend call and left for inspection.
    const claimed = store.appendWorkflowSchedule({ ...schedule, claimToken: "claim-token", claimedByActorId: scope.actorId, claimLeaseExpiresAt });
    const before = structuredClone(store.snapshot().workflowSchedules);
    await expect(materializeClaimedWorkflowScheduleRunViaStore(store, {
      workspaceId: scope.workspaceId, projectId: undefined, actorId: scope.actorId, surface: scope.surface,
      scheduleId: schedule.id, now
    }, claimed, "lease-contract", now))
      .resolves.toMatchObject({ skipped: true, recovery: { state: "lease-invalid", materialized: false } });
    expect(store.countCalls).toBe(0);
    expect(store.requests).toEqual([]);
    expect(store.snapshot().workflowSchedules).toEqual(before);
  });

  it("still refuses an uncommitted janitor claim before any backend call", async () => {
    const store = new DrainStore(500);
    const schedule = janitorSchedule(store);
    await expect(materializeClaimedWorkflowScheduleRunViaStore(store, {
      workspaceId: scope.workspaceId, projectId: undefined, actorId: scope.actorId, surface: scope.surface,
      scheduleId: schedule.id, now
    }, { ...schedule, claimToken: "claim-token", claimedByActorId: scope.actorId }, "lease-contract", now))
      .resolves.toMatchObject({ skipped: true, recovery: { state: "claim-lost", materialized: false } });
    expect(store.countCalls).toBe(0);
    expect(store.requests).toEqual([]);
  });

  it("gives a later due schedule a full lease instead of reusing the tick's start clock", async () => {
    class SlowFirstPlanStore extends DrainStore {
      override async countExpiredBenchLatencySpans() {
        if (this.countCalls === 0) await vi.advanceTimersByTimeAsync(5 * 60_000);
        return super.countExpiredBenchLatencySpans();
      }
    }
    const store = new SlowFirstPlanStore(0);
    janitorSchedule(store, undefined, "First janitor");
    janitorSchedule(store, undefined, "Second janitor");
    const result = await runDueWorkflowSchedulesViaStore(store, { ...scope, projectId: undefined, now });
    expect(result.skipped).toEqual([]);
    expect(result.ran).toHaveLength(2);
    expect(result.ran.map((run) => run.lifecyclePlan!.createdAt))
      .toEqual([now, new Date(Date.parse(now) + 5 * 60_000).toISOString()]);
    expect(result.ran[1]!.lifecyclePlan!.expiresAt).toBe(new Date(Date.parse(now) + 20 * 60_000).toISOString());
  });

  it("a run that spends its budget stops cleanly and reports only the rows it deleted", async () => {
    // Real timers and a real monotonic clock for the pacing; only the wall clock stays pinned so the
    // plan is not already expired.
    vi.useRealTimers();
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(now);
    const store = new DrainStore(10_000);
    const schedule = janitorSchedule(store, {
      benchSpanRetentionTimeBudgetMs: 1_000,
      benchSpanRetentionRequestIntervalMs: BENCH_SPAN_RETENTION_MIN_REQUEST_INTERVAL_MS
    });

    const result = await runSchedule(store, schedule.id);

    const plan = result.lifecyclePlan!;
    const item = plan.items.find((candidate) => candidate.operation === "expire-raw-bench-window")!;
    // ceil(1000 / 125) = 8 request starts = 4 list-and-delete pairs.
    expect(retentionMeta(plan)).toMatchObject({ paceCapacityRows: 400, plannedRows: 400, deferredRows: 9_600 });
    const applied = result.lifecycleExecution!.items.find((candidate) => candidate.planItemId === item.id)!;
    expect(applied.deleted).toBe(store.deleted);
    expect(applied.deleted).toBeLessThanOrEqual(400);
    expect(applied.deleted % BENCH_SPAN_RETENTION_BATCH_ROWS).toBe(0);
    expect(applied).toMatchObject({ skipped: 10_000 - store.deleted, blocked: 0, failed: 0 });
    expect(applied.errors ?? []).toEqual([]);
    expect(store.snapshot().metricSnapshots.filter((row) =>
      row.metricKey === "lifecycle.bench_span_retention.deleted_rows" && row.runRef === plan.id))
      .toEqual([expect.objectContaining({ value: store.deleted, dims: expect.objectContaining({ stopReason: "time-budget" }) })]);
    expect(store.requests.at(-1)!.at - store.requests[0]!.at).toBeLessThan(1_000);
  });
});

function usageStore(count: () => Promise<number>) {
  return { snapshot: () => ({ metricSnapshots: [], benchLatencySpans: [] }), countBenchLatencySpans: count };
}
function decide(
  store: ReturnType<typeof usageStore>,
  projectId: string | undefined = scope.projectId,
  budget = "1334",
  env: LatencyBudgetEnv = {}
) {
  return resolveAuthoritativeProductionLatencyCaptureDecision({
    store, workspaceId: scope.workspaceId, projectId, durableRuntime: true,
    env: { SERAI_LATENCY_BUDGET_ROWS: budget, ...env }
  });
}
function trace(traceId: string, spans: number, sampleRate: number): LatencySpanRecord[] {
  return Array.from({ length: spans }, (_, index) => ({
    id: `${traceId}-span-${index}`,
    traceId,
    ...(index ? { parentSpanId: `${traceId}-span-0` } : {}),
    at: now,
    workspaceId: scope.workspaceId,
    projectId: scope.projectId,
    unitKind: "request" as const,
    unitName: "dbperf-test",
    startOffsetMs: index,
    durationMs: 1,
    status: "ok" as const,
    codeVersion: "test",
    sampleRate
  }));
}
/** The usage a decision was taken against, recovered from its ratio. */
const usedRowsOf = (decision: { usedRatio: number; telemetryBudgetRows: number } | undefined) =>
  Math.round(decision!.usedRatio * decision!.telemetryBudgetRows);

describe("DB-I conservative telemetry accounting", () => {
  it("coalesces concurrent decisions and reserves remaining capacity before admitting the next caller", async () => {
    let reads = 0;
    const store = usageStore(async () => { reads++; return 999; });
    const decisions = await Promise.all(Array.from({ length: 8 }, () => decide(store)));
    expect(reads).toBe(1);
    expect(decisions.reduce((sum, decision) => sum + (decision?.writeRawSpans ? decision.maxSpans : 0), 0)).toBe(1);
    expect(decisions.slice(1).every((decision) => decision?.tier === "stopped")).toBe(true);
    await decide(store);
    expect(reads).toBe(1);
  });

  // Review of #156 (c)/(d): reservations used to be permanent and the count a high-water mark.
  it("keeps reservations younger than a cache window across a refresh, and lets a fresh count replace older ones", async () => {
    let durableRows = 990;
    let reads = 0;
    const store = usageStore(async () => { reads++; return durableRows; });
    // Budget 1334 leaves a 1,000-row telemetry share; at 990 used every admission reserves 1 row.
    const used: number[] = [];
    const step = async (advanceMs: number) => {
      await vi.advanceTimersByTimeAsync(advanceMs);
      const decision = await decide(store);
      expect(decision?.writeRawSpans).toBe(true);
      used.push(usedRowsOf(decision));
    };
    await step(0); // count #1 at t=0; reserves r0
    await step(15_000); // cached; reserves r15
    await step(15_000); // count #2 at t=30s: r0 is a full window old, r15 is not; reserves r30
    await step(15_000); // cached; reserves r45
    await step(15_000); // count #3 at t=60s: r15 and r30 expire, r45 stays; reserves r60
    expect(used).toEqual([990, 991, 991, 992, 991]);
    // Retention deleted rows: the next count frees that budget instead of pinning the old peak.
    durableRows = 500;
    await vi.advanceTimersByTimeAsync(LATENCY_USAGE_CACHE_TTL_MS);
    const afterRetention = await decide(store);
    expect(usedRowsOf(afterRetention)).toBe(500);
    expect(afterRetention?.tier).toBe("full");
    expect(reads).toBe(4);
  });

  it("settles each reservation to the rows actually handed back for writing", async () => {
    const store = usageStore(async () => 0);
    const first = await decide(store);
    expect(first).toMatchObject({ tier: "full", writeRawSpans: true, maxSpans: 200 });
    expect(usedRowsOf(first)).toBe(0);
    expect(applyProductionLatencyCaptureDecision(trace("trace-a", 3, first!.sampleRate), first!)).toHaveLength(3);

    const second = await decide(store);
    expect(usedRowsOf(second)).toBe(3);
    // Nothing to write releases the whole reservation.
    expect(applyProductionLatencyCaptureDecision([], second!)).toEqual([]);

    const third = await decide(store);
    expect(usedRowsOf(third)).toBe(3);
    // An unsettled decision (the caller never applied it) still holds its full ceiling.
    const fourth = await decide(store);
    expect(usedRowsOf(fourth)).toBe(3 + third!.maxSpans);
  });

  it("a long-running process keeps admitting full traces after 200 decisions, never under-counting and never over budget", async () => {
    let durableRows = 300_000;
    let reads = 0;
    const store = usageStore(async () => { reads++; return durableRows; });
    for (let index = 0; index < 200; index++) {
      await vi.advanceTimersByTimeAsync(1_000);
      const decision = await decide(store, scope.projectId, "600000", { SERAI_BENCH_TRACE: "1" });
      expect(decision).toMatchObject({ tier: "full", writeRawSpans: true, retention: "full-trace" });
      // Conservative: the accounting never sees fewer rows than have actually been written.
      expect(usedRowsOf(decision)).toBeGreaterThanOrEqual(durableRows);
      // And admission never grants past the telemetry share.
      expect(usedRowsOf(decision) + decision!.maxSpans).toBeLessThanOrEqual(decision!.telemetryBudgetRows);
      const records = applyProductionLatencyCaptureDecision(trace(`trace-${index}`, 5, 1), decision!);
      expect(records).toHaveLength(5);
      durableRows += records.length; // the write lands
    }
    expect(durableRows).toBe(301_000);
    // One count per 30 s window, not one per decision.
    expect(reads).toBeLessThanOrEqual(Math.ceil(200_000 / LATENCY_USAGE_CACHE_TTL_MS) + 1);
  });

  it.each(["throw", "malformed", "timeout"])("fails closed and cools down on %s, even if the configured budget grows", async (mode) => {
    let reads = 0;
    const store = usageStore(async () => {
      reads++;
      if (mode === "throw") throw new Error("count unavailable");
      if (mode === "malformed") return Number.NaN;
      return new Promise<number>((resolve) => setTimeout(() => resolve(0), LATENCY_USAGE_COUNT_TIMEOUT_MS * 2));
    });
    const pending = decide(store);
    await vi.advanceTimersByTimeAsync(LATENCY_USAGE_COUNT_TIMEOUT_MS);
    expect(await pending).toMatchObject({ tier: "stopped", writeRawSpans: false });
    await vi.advanceTimersByTimeAsync(LATENCY_USAGE_COUNT_TIMEOUT_MS);
    expect(await decide(store, scope.projectId, "600000")).toMatchObject({ tier: "stopped", writeRawSpans: false });
    expect(reads).toBe(1);
  });

  it("does not reuse a healthy stale count when refreshing fails", async () => {
    let reads = 0;
    const store = usageStore(async () => { if (++reads > 1) throw new Error("count failed"); return 0; });
    expect((await decide(store))?.writeRawSpans).toBe(true);
    await vi.advanceTimersByTimeAsync(LATENCY_USAGE_CACHE_TTL_MS);
    expect(await decide(store)).toMatchObject({ tier: "stopped", writeRawSpans: false });
  });

  it("isolates projects, workspace-level usage and store instances", async () => {
    let reads = 0;
    const store = usageStore(async () => { reads++; return 1000; });
    await decide(store);
    await decide(store, "other-project");
    await resolveAuthoritativeProductionLatencyCaptureDecision({ store, workspaceId: scope.workspaceId, durableRuntime: true });
    expect(reads).toBe(3);
    const other = usageStore(async () => 0);
    expect((await decide(other))?.writeRawSpans).toBe(true);
  });
});


describe("DB-I count request timeout", () => {
  it("aborts the actual PostgREST transport and fails capture closed", async () => {
    let aborted = false;
    const client = createClient("http://127.0.0.1:1", "test-only-service-role-value", {
      global: {
        fetch: async (_url, init) => new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => {
            aborted = true;
            reject(new Error("count request aborted"));
          }, { once: true });
        })
      }
    });
    const store = new SupabaseHubStore(createDemoDataset(), {
      url: "http://127.0.0.1:1", serviceRoleKey: "test-only-service-role-value", client
    });
    const pending = resolveAuthoritativeProductionLatencyCaptureDecision({ store, ...scope, durableRuntime: true, env: {} });
    await vi.advanceTimersByTimeAsync(LATENCY_USAGE_COUNT_TIMEOUT_MS);
    expect(await pending).toMatchObject({ tier: "stopped", writeRawSpans: false });
    expect(aborted).toBe(true);
  });
});
