import "../src/scheduler-runners.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  BENCH_SPAN_RETENTION_BATCH_ROWS,
  BENCH_SPAN_RETENTION_DEFAULT_MAX_ROWS,
  BENCH_SPAN_RETENTION_EXECUTOR,
  BENCH_SPAN_RETENTION_MAX_ROWS_CEILING,
  BENCH_SPAN_RETENTION_OPERATION,
  BENCH_SPAN_RETENTION_QUERY_ID,
  BENCH_SPAN_RETENTION_REGISTRY_ID,
  countBenchSpanRetention,
  executeBenchSpanRetention,
  type BenchSpanRetentionScope,
  type BenchSpanRetentionSelector,
  type BenchSpanRetentionStore,
  type DurableLifecycleHold
} from "../src/data-lifecycle/bench-span-retention.js";
import { createLifecycleHold, type LifecyclePlan, type LifecyclePlanItem } from "../src/data-lifecycle/plan.js";
import { getLifecycleRelationPolicy } from "../src/data-lifecycle/policy.js";
import {
  assertDataLifecyclePlanRegistryOperation,
  dataLifecycleRegistry
} from "../src/data-lifecycle/registry.js";
import { createDemoDataset } from "../src/fixtures.js";
import {
  applyJanitorPlanOnStore,
  BENCH_SPAN_RETENTION_HOLD_READ_FAILED,
  BENCH_SPAN_RETENTION_OFF,
  BENCH_SPAN_RETENTION_TOO_MANY_HOLDS,
  BENCH_SPAN_RETENTION_UNSUPPORTED,
  planJanitorOnStore
} from "../src/janitor.js";
import { runWorkflowScheduleNowViaStore } from "../src/scheduler.js";
import { HUBREV_P9_BENCH_SPAN_RETENTION_SDK_IMPACT } from "../src/sdk-evolution.js";
import { InMemoryHubStore } from "../src/store.js";

// The production retention scheduler uses node:timers/promises, which Vitest does not fake.
// Adapt only that platform clock: every wait still spends its full time budget, but no test
// occupies a real worker for the request interval. The native timer has separate coverage in
// dbperf-retention-budget.test.ts. Store, janitor and retention implementations stay real.
vi.mock("node:timers/promises", async (importOriginal) => ({
  ...await importOriginal<typeof import("node:timers/promises")>(),
  setTimeout: async (ms: number = 1, value?: unknown) => {
    vi.advanceTimersByTime(ms);
    return value;
  }
}));

// HUBREV-P9 / HUBREV-D3 valve 1. The frozen SQL compactor was the only thing that could remove
// bench_latency_spans rows, and nothing in production could run it (tenant authority, `blocked`
// posture, one unbounded statement). These pin the bounded replacement: batches never exceed the
// URL-safe id bound, a run never exceeds its cap, the cutoff is strict, pinned and held rows
// survive, re-runs are idempotent, the plan is an honest dry-run report, and nothing but
// bench_latency_spans is ever named.

const NOW = "2026-09-24T12:00:00.000Z";
const DAY_MS = 86_400_000;
const SCOPE = { workspaceId: "ws_demo", projectId: "proj_serai", actorId: "agent_codex", surface: "codex" as const };
const CUTOFF_14D = new Date(Date.parse(NOW) - 14 * DAY_MS).toISOString();

interface FakeSpan {
  id: string;
  workspaceId: string;
  projectId?: string;
  at: string;
  createdAt: string;
  metadata: Record<string, unknown>;
}

interface FakeCall {
  kind: "count" | "list" | "delete";
  limit?: number;
  ids?: readonly string[];
  selector: BenchSpanRetentionSelector;
}

/**
 * Canonical-semantics double for the backend capability: same predicate as the SQL planner
 * (strict `at < before`, `created_at <= observedThrough`, JSON-true or "true" pins, release
 * evidence), same scope rule (workspace-level means project_id IS NULL, no workspace means every
 * tenant). It is the interface the janitor consumes, not a PostgREST emulation; the PostgREST
 * request shape is pinned separately in bench-span-retention-supabase.test.ts.
 */
class FakeSpanBackend implements BenchSpanRetentionStore {
  readonly calls: FakeCall[] = [];
  rows: FakeSpan[];
  failDeleteOnCall?: number;
  failDeleteMessage = "canceling statement due to statement timeout";
  deleteReturnsZero = false;
  countThrows?: string;
  listReturnsExtra = false;
  beforeDelete?: (ids: readonly string[]) => void;
  /** What the durable store (not the hydrated receipt window) reports as active holds. */
  durableHolds: DurableLifecycleHold[] = [];
  holdReadThrows?: string;
  readonly holdReadScopes: BenchSpanRetentionScope[] = [];

  constructor(rows: FakeSpan[]) {
    this.rows = rows;
  }

  private matches(row: FakeSpan, selector: BenchSpanRetentionSelector): boolean {
    const pinned = (value: unknown) => value === true || value === "true";
    if (selector.scope.workspaceId) {
      if (row.workspaceId !== selector.scope.workspaceId) return false;
      if ((row.projectId ?? null) !== (selector.scope.projectId ?? null)) return false;
    }
    return Date.parse(row.at) < Date.parse(selector.before) &&
      Date.parse(row.createdAt) <= Date.parse(selector.observedThrough) &&
      !pinned(row.metadata.pinned) &&
      !pinned(row.metadata.releaseEvidence) &&
      row.metadata.retentionClass !== "release-evidence";
  }

  // Deliberately unscoped: it returns every durable hold, so the janitor's own scope rule is
  // what the tests exercise (the Supabase reader also narrows server-side).
  async listActiveLifecycleHolds(scope: BenchSpanRetentionScope): Promise<DurableLifecycleHold[]> {
    this.holdReadScopes.push({ ...scope });
    if (this.holdReadThrows) throw new Error(this.holdReadThrows);
    return this.durableHolds.map((hold) => ({ ...hold }));
  }

  async countExpiredBenchLatencySpans(selector: BenchSpanRetentionSelector): Promise<number> {
    this.calls.push({ kind: "count", selector });
    if (this.countThrows) throw new Error(this.countThrows);
    const excluded = new Set(selector.excludeIds ?? []);
    return this.rows.filter((row) => this.matches(row, selector) && !excluded.has(row.id)).length;
  }

  async listExpiredBenchLatencySpanIds(selector: BenchSpanRetentionSelector & { limit: number }): Promise<string[]> {
    this.calls.push({ kind: "list", limit: selector.limit, selector });
    const excluded = new Set(selector.excludeIds ?? []);
    const ids = this.rows
      .filter((row) => this.matches(row, selector) && !excluded.has(row.id))
      .sort((left, right) => left.at.localeCompare(right.at) || left.id.localeCompare(right.id))
      .slice(0, this.listReturnsExtra ? selector.limit + 1 : selector.limit)
      .map((row) => row.id);
    return ids;
  }

  async deleteExpiredBenchLatencySpans(selector: BenchSpanRetentionSelector & { ids: readonly string[] }): Promise<number> {
    this.calls.push({ kind: "delete", ids: [...selector.ids], selector });
    const deleteCalls = this.calls.filter((call) => call.kind === "delete").length;
    if (this.failDeleteOnCall === deleteCalls) throw new Error(this.failDeleteMessage);
    this.beforeDelete?.(selector.ids);
    if (this.deleteReturnsZero) return 0;
    const ids = new Set(selector.ids);
    const before = this.rows.length;
    this.rows = this.rows.filter((row) => !(ids.has(row.id) && this.matches(row, selector)));
    return before - this.rows.length;
  }
}

function span(index: number, overrides: Partial<FakeSpan> = {}): FakeSpan {
  const at = overrides.at ?? new Date(Date.parse(NOW) - (30 * DAY_MS) + index * 1_000).toISOString();
  return {
    id: `span-${String(index).padStart(6, "0")}`,
    workspaceId: SCOPE.workspaceId,
    projectId: SCOPE.projectId,
    at,
    createdAt: overrides.createdAt ?? at,
    metadata: {},
    ...overrides
  };
}

function spans(count: number, overrides: Partial<FakeSpan> = {}): FakeSpan[] {
  return Array.from({ length: count }, (_, index) => span(index, overrides));
}

const SELECTOR: BenchSpanRetentionSelector = {
  scope: { workspaceId: SCOPE.workspaceId, projectId: SCOPE.projectId },
  before: CUTOFF_14D,
  observedThrough: NOW
};

type RetentionCapableStore = InMemoryHubStore & BenchSpanRetentionStore;

function retentionStore(backend: FakeSpanBackend): RetentionCapableStore {
  const store = new InMemoryHubStore(createDemoDataset()) as RetentionCapableStore;
  store.countExpiredBenchLatencySpans = (selector) => backend.countExpiredBenchLatencySpans(selector);
  store.listExpiredBenchLatencySpanIds = (selector) => backend.listExpiredBenchLatencySpanIds(selector);
  store.deleteExpiredBenchLatencySpans = (selector) => backend.deleteExpiredBenchLatencySpans(selector);
  store.listActiveLifecycleHolds = (scope) => backend.listActiveLifecycleHolds(scope);
  return store;
}

function retentionItem(plan: LifecyclePlan): LifecyclePlanItem {
  const item = plan.items.find((candidate) =>
    candidate.registryId === BENCH_SPAN_RETENTION_REGISTRY_ID &&
    candidate.operation === BENCH_SPAN_RETENTION_OPERATION);
  if (!item) throw new Error("plan has no bench-span retention item");
  return item;
}

function retentionMeta(item: LifecyclePlanItem): Record<string, unknown> {
  return item.metadata?.benchSpanRetention as Record<string, unknown>;
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date(NOW));
});

afterEach(() => {
  vi.useRealTimers();
});

describe("countBenchSpanRetention", () => {
  it("uses a strict cutoff: a span exactly at the boundary stays, one millisecond older goes", async () => {
    const backend = new FakeSpanBackend([
      span(1, { at: CUTOFF_14D }),
      span(2, { at: new Date(Date.parse(CUTOFF_14D) - 1).toISOString() }),
      span(3, { at: new Date(Date.parse(CUTOFF_14D) + 1).toISOString() })
    ]);
    expect(await countBenchSpanRetention(backend, SELECTOR)).toBe(1);
    expect(backend.calls.map((call) => call.kind)).toEqual(["count"]);
  });

  it.each([
    ["pinned: true", { pinned: true }],
    ["pinned: \"true\"", { pinned: "true" }],
    ["releaseEvidence: true", { releaseEvidence: true }],
    ["releaseEvidence: \"true\"", { releaseEvidence: "true" }],
    ["retentionClass: release-evidence", { retentionClass: "release-evidence" }]
  ])("never counts a span marked %s", async (_label, metadata) => {
    const backend = new FakeSpanBackend([span(1), span(2, { metadata })]);
    expect(await countBenchSpanRetention(backend, SELECTOR)).toBe(1);
  });

  it("ignores rows created after the observation boundary, whatever their `at`", async () => {
    const backend = new FakeSpanBackend([
      span(1),
      span(2, { createdAt: new Date(Date.parse(NOW) + 1).toISOString() })
    ]);
    expect(await countBenchSpanRetention(backend, SELECTOR)).toBe(1);
  });

  it.each([
    ["a project without a workspace", { ...SELECTOR, scope: { projectId: SCOPE.projectId } }, /project scope requires a workspaceId/],
    ["a non-ISO cutoff", { ...SELECTOR, before: "yesterday" }, /cutoff must be an ISO timestamp; got yesterday/],
    ["a non-ISO observedThrough", { ...SELECTOR, observedThrough: "" }, /observedThrough must be an ISO timestamp/],
    ["a cutoff later than observedThrough", { ...SELECTOR, before: NOW, observedThrough: CUTOFF_14D }, /cannot be later than its observedThrough/],
    ["a blank excluded id", { ...SELECTOR, excludeIds: [" "] }, /excludeIds must be non-empty identifiers/],
    [
      "more candidate holds than one URL-safe batch",
      { ...SELECTOR, excludeIds: Array.from({ length: BENCH_SPAN_RETENTION_BATCH_ROWS + 1 }, (_, index) => `held-${index}`) },
      /at most 100 candidate holds; hold the whole registry id instead/
    ]
  ] as const)("refuses %s before any backend call", async (_label, selector, message) => {
    const backend = new FakeSpanBackend(spans(3));
    await expect(countBenchSpanRetention(backend, selector as BenchSpanRetentionSelector)).rejects.toThrow(message);
    expect(backend.calls).toEqual([]);
  });

  it("refuses a backend count that is not a non-negative safe integer", async () => {
    const backend = new FakeSpanBackend([]);
    backend.countExpiredBenchLatencySpans = async () => -1;
    await expect(countBenchSpanRetention(backend, SELECTOR)).rejects.toThrow(/count must be a non-negative safe integer; got -1/);
  });
});

describe("executeBenchSpanRetention", () => {
  it.each([
    ["an empty workspaceId", { workspaceId: "", projectId: SCOPE.projectId }, /workspaceId must be a non-empty identifier/],
    ["a blank workspaceId", { workspaceId: " ", projectId: SCOPE.projectId }, /workspaceId must be a non-empty identifier/],
    ["an empty projectId", { workspaceId: SCOPE.workspaceId, projectId: "" }, /projectId must be a non-empty identifier/],
    ["a blank projectId", { workspaceId: SCOPE.workspaceId, projectId: " " }, /projectId must be a non-empty identifier/]
  ] as const)("refuses %s before any backend list or delete", async (_label, scope, message) => {
    const backend = new FakeSpanBackend(spans(3));
    await expect(executeBenchSpanRetention(backend, { ...SELECTOR, scope }, { maxRows: 10 }))
      .rejects.toThrow(message);
    expect(backend.calls).toEqual([]);
    expect(backend.rows).toHaveLength(3);
  });

  // The backends narrow by `if (scope.workspaceId)`, so a falsy id is not "no rows": it drops the
  // filter. An empty workspaceId alone used to read as the global scope and reach every tenant.
  it.each([
    ["an empty workspaceId alone", { workspaceId: "" }, /workspaceId must be a non-empty identifier/],
    ["a blank workspaceId alone", { workspaceId: " \t" }, /workspaceId must be a non-empty identifier/],
    ["a null workspaceId", { workspaceId: null }, /workspaceId must be a non-empty identifier/],
    ["a numeric workspaceId", { workspaceId: 0 }, /workspaceId must be a non-empty identifier/],
    ["a null projectId", { workspaceId: SCOPE.workspaceId, projectId: null }, /projectId must be a non-empty identifier/],
    ["a null workspaceId beside a real projectId", { workspaceId: null, projectId: SCOPE.projectId }, /workspaceId must be a non-empty identifier/],
    ["a projectId without a workspaceId", { projectId: SCOPE.projectId }, /project scope requires a workspaceId/]
  ])("never widens %s to another tenant's rows on count or delete", async (_label, scope, message) => {
    const backend = new FakeSpanBackend([
      ...spans(3),
      ...spans(3, { workspaceId: "ws_other", projectId: "proj_other" }).map((row, index) => ({ ...row, id: `other-${index}` }))
    ]);
    const selector = { ...SELECTOR, scope } as unknown as BenchSpanRetentionSelector;

    await expect(countBenchSpanRetention(backend, selector)).rejects.toThrow(message);
    await expect(executeBenchSpanRetention(backend, selector, { maxRows: 10, wait: async () => undefined }))
      .rejects.toThrow(message);

    expect(backend.calls).toEqual([]);
    expect(backend.rows).toHaveLength(6);
  });

  it("still reaches every tenant only when the workspaceId is omitted", async () => {
    const backend = new FakeSpanBackend([
      ...spans(2),
      ...spans(2, { workspaceId: "ws_other", projectId: "proj_other" }).map((row, index) => ({ ...row, id: `other-${index}` }))
    ]);

    const scoped = await executeBenchSpanRetention(backend, SELECTOR, { maxRows: 10, requestIntervalMs: 125, wait: async () => undefined });
    expect(scoped.deletedRows).toBe(2);
    expect(backend.rows.map((row) => row.workspaceId)).toEqual(["ws_other", "ws_other"]);

    const global = await executeBenchSpanRetention(backend, { ...SELECTOR, scope: {} }, { maxRows: 10, requestIntervalMs: 125, wait: async () => undefined });
    expect(global.deletedRows).toBe(2);
    expect(backend.rows).toEqual([]);
  });

  it("never lists or deletes more than one bounded batch per round trip", async () => {
    const backend = new FakeSpanBackend(spans(450));
    const result = await executeBenchSpanRetention(backend, SELECTOR, { maxRows: 10_000 });

    expect(result).toEqual({ deletedRows: 450, batches: 5, stopReason: "drained" });
    const lists = backend.calls.filter((call) => call.kind === "list");
    const deletes = backend.calls.filter((call) => call.kind === "delete");
    expect(lists.every((call) => (call.limit ?? 0) <= BENCH_SPAN_RETENTION_BATCH_ROWS)).toBe(true);
    expect(deletes.every((call) => (call.ids?.length ?? 0) <= BENCH_SPAN_RETENTION_BATCH_ROWS)).toBe(true);
    expect(deletes.map((call) => call.ids?.length)).toEqual([100, 100, 100, 100, 50]);
    expect(backend.rows).toEqual([]);
  });

  it("stops at the per-run cap, oldest first, and leaves the rest for the next run", async () => {
    const backend = new FakeSpanBackend(spans(400));
    const result = await executeBenchSpanRetention(backend, SELECTOR, { maxRows: 250 });

    expect(result).toEqual({ deletedRows: 250, batches: 3, stopReason: "cap-reached" });
    // The last batch is trimmed to the cap, not rounded up to a full batch.
    expect(backend.calls.filter((call) => call.kind === "list").map((call) => call.limit)).toEqual([100, 100, 50]);
    // Oldest first: the survivors are the 150 newest.
    expect(backend.rows.map((row) => row.id)).toEqual(spans(400).slice(250).map((row) => row.id));
  });

  it("is idempotent: a second run over a drained scope deletes nothing and issues no delete", async () => {
    const backend = new FakeSpanBackend(spans(120));
    await executeBenchSpanRetention(backend, SELECTOR, { maxRows: 1_000 });
    backend.calls.length = 0;

    const again = await executeBenchSpanRetention(backend, SELECTOR, { maxRows: 1_000 });

    expect(again).toEqual({ deletedRows: 0, batches: 0, stopReason: "drained" });
    expect(backend.calls.map((call) => call.kind)).toEqual(["list"]);
  });

  it("keeps pinned, held, too-new, and other-scope rows through a full drain", async () => {
    const survivors = [
      span(900, { metadata: { pinned: true } }),
      span(901, { metadata: { releaseEvidence: "true" } }),
      span(902, { id: "held-span" }),
      span(903, { at: CUTOFF_14D }),
      span(904, { projectId: "proj_other" }),
      span(905, { projectId: undefined }),
      span(906, { workspaceId: "ws_other" })
    ];
    const backend = new FakeSpanBackend([...spans(150), ...survivors]);

    const result = await executeBenchSpanRetention(backend, { ...SELECTOR, excludeIds: ["held-span"] }, { maxRows: 1_000 });

    expect(result).toMatchObject({ deletedRows: 150, stopReason: "drained" });
    expect(backend.rows.map((row) => row.id).sort()).toEqual(survivors.map((row) => row.id).sort());
  });

  it("stops instead of spinning when a batch deletes nothing", async () => {
    const backend = new FakeSpanBackend(spans(300));
    backend.deleteReturnsZero = true;

    const result = await executeBenchSpanRetention(backend, SELECTOR, { maxRows: 50_000 });

    expect(result).toEqual({ deletedRows: 0, batches: 1, stopReason: "no-progress" });
    expect(backend.calls.filter((call) => call.kind === "list")).toHaveLength(1);
  });

  it("survives a row pinned between its list and its delete", async () => {
    const backend = new FakeSpanBackend(spans(3));
    backend.beforeDelete = () => {
      backend.rows[0] = { ...backend.rows[0]!, metadata: { pinned: true } };
    };

    const result = await executeBenchSpanRetention(backend, SELECTOR, { maxRows: 10 });

    expect(result.deletedRows).toBe(2);
    expect(backend.rows.map((row) => row.id)).toEqual(["span-000000"]);
  });

  it("reports a mid-run failure with the rows it already deleted instead of a zero", async () => {
    const backend = new FakeSpanBackend(spans(500));
    backend.failDeleteOnCall = 3;

    const result = await executeBenchSpanRetention(backend, SELECTOR, { maxRows: 50_000 });

    expect(result).toEqual({
      deletedRows: 200,
      batches: 2,
      stopReason: "failed",
      error: "canceling statement due to statement timeout"
    });
    expect(backend.rows).toHaveLength(300);
  });

  it("fails closed when the backend hands back more ids than the batch limit", async () => {
    const backend = new FakeSpanBackend(spans(300));
    backend.listReturnsExtra = true;

    const result = await executeBenchSpanRetention(backend, SELECTOR, { maxRows: 50_000 });

    expect(result).toMatchObject({ deletedRows: 0, batches: 0, stopReason: "failed" });
    expect(result.error).toMatch(/list returned 101 ids for a batch limit of 100/);
    expect(backend.calls.some((call) => call.kind === "delete")).toBe(false);
  });

  it.each([
    [0, /maxRows must be a positive integer; got 0/],
    [-5, /maxRows must be a positive integer; got -5/],
    [1.5, /maxRows must be a positive integer; got 1.5/],
    [BENCH_SPAN_RETENTION_MAX_ROWS_CEILING + 1, /maxRows 200001 exceeds the per-run ceiling 200000/]
  ])("refuses maxRows %s before any backend call", async (maxRows, message) => {
    const backend = new FakeSpanBackend(spans(3));
    await expect(executeBenchSpanRetention(backend, SELECTOR, { maxRows })).rejects.toThrow(message);
    expect(backend.calls).toEqual([]);
  });

  it.each([[0], [BENCH_SPAN_RETENTION_BATCH_ROWS + 1], [2.5]])("refuses batchRows %s", async (batchRows) => {
    const backend = new FakeSpanBackend(spans(3));
    await expect(executeBenchSpanRetention(backend, SELECTOR, { maxRows: 10, batchRows }))
      .rejects.toThrow(/batchRows must be an integer from 1 to 100/);
    expect(backend.calls).toEqual([]);
  });
});

describe("bench-span retention in the frozen janitor plan", () => {
  it("defaults the valve off, still reporting the real backlog as a dry-run plan", async () => {
    const backend = new FakeSpanBackend(spans(70_000));
    const store = retentionStore(backend);

    const { plan } = await planJanitorOnStore(store, { ...SCOPE, now: NOW, idempotencyKey: "retention-off" });
    const item = retentionItem(plan);

    expect(item).toMatchObject({
      queryId: BENCH_SPAN_RETENTION_QUERY_ID,
      cutoff: CUTOFF_14D,
      candidateIds: [],
      eligibleRows: 70_000,
      estimatedBytes: 70_000 * 460,
      applyEnabled: false
    });
    expect(item.metadata?.applyBlock).toBe(BENCH_SPAN_RETENTION_OFF);
    expect(retentionMeta(item)).toMatchObject({
      mode: "off",
      scopeLevel: "project",
      retentionDays: 14,
      observedThrough: NOW,
      maxRows: BENCH_SPAN_RETENTION_DEFAULT_MAX_ROWS,
      batchRows: BENCH_SPAN_RETENTION_BATCH_ROWS,
      plannedRows: 50_000,
      deferredRows: 20_000,
      rollups: false
    });
    expect(plan.totals.refusedItems).toContainEqual(expect.objectContaining({
      itemId: item.id,
      reason: BENCH_SPAN_RETENTION_OFF,
      planOnlyRows: 70_000
    }));
    // The plan is a read: one count, no list, no delete.
    expect(backend.calls.map((call) => call.kind)).toEqual(["count"]);

    const { execution } = await applyJanitorPlanOnStore(store, {
      ...SCOPE,
      planId: plan.id,
      planHash: plan.hash
    });
    expect(execution.items.find((result) => result.planItemId === item.id)).toMatchObject({
      deleted: 0,
      blocked: 70_000
    });
    expect(backend.calls.some((call) => call.kind === "delete")).toBe(false);
    expect(backend.rows).toHaveLength(70_000);
  });

  it("deletes at most the cap per bounded run, then drains on the next run, then idles", async () => {
    const backend = new FakeSpanBackend(spans(260));
    const store = retentionStore(backend);
    const run = async (key: string) => {
      const { plan } = await planJanitorOnStore(store, {
        ...SCOPE,
        now: new Date().toISOString(),
        idempotencyKey: key,
        benchSpanRetention: "bounded",
        benchSpanRetentionMaxRows: 150
      });
      const { execution, receipt } = await applyJanitorPlanOnStore(store, { ...SCOPE, planId: plan.id, planHash: plan.hash });
      return { plan, execution, receipt, item: retentionItem(plan) };
    };

    const first = await run("retention-day-1");
    expect(first.item).toMatchObject({ eligibleRows: 260, applyEnabled: true });
    expect(retentionMeta(first.item)).toMatchObject({ plannedRows: 150, deferredRows: 110 });
    const firstResult = first.execution.items.find((result) => result.planItemId === first.item.id)!;
    expect(firstResult).toMatchObject({ deleted: 150, skipped: 110, blocked: 0, failed: 0 });
    expect(firstResult.estimatedReusableBytes).toBe(Math.round(260 * 460 * (150 / 260)));
    expect(backend.rows).toHaveLength(110);
    // Receipted like every other item, with the exact count.
    const itemReceipt = store.snapshot().receipts.find((receipt) => receipt.id === firstResult.receiptId);
    expect(itemReceipt).toMatchObject({ toolName: "hub_lifecycle_apply_item", status: "executed" });
    expect(itemReceipt?.metadata).toMatchObject({ registryId: BENCH_SPAN_RETENTION_REGISTRY_ID, deleted: 150, skipped: 110 });
    // And measured: one apply metric per run, carrying why it stopped.
    expect(store.snapshot().metricSnapshots.filter((row) =>
      row.metricKey === "lifecycle.bench_span_retention.deleted_rows" && row.runRef === first.plan.id))
      .toEqual([expect.objectContaining({ value: 150, dims: expect.objectContaining({ stopReason: "cap-reached", batches: 2 }) })]);

    vi.setSystemTime(new Date(Date.parse(NOW) + DAY_MS));
    const second = await run("retention-day-2");
    expect(second.execution.items.find((result) => result.planItemId === second.item.id))
      .toMatchObject({ deleted: 110, skipped: 0 });
    expect(backend.rows).toEqual([]);

    vi.setSystemTime(new Date(Date.parse(NOW) + 2 * DAY_MS));
    backend.calls.length = 0;
    const third = await run("retention-day-3");
    expect(third.item.eligibleRows).toBe(0);
    expect(third.execution.items.find((result) => result.planItemId === third.item.id))
      .toMatchObject({ deleted: 0, skipped: 0, blocked: 0, failed: 0 });
    expect(backend.calls.some((call) => call.kind === "delete")).toBe(false);
  });

  it("replays an applied plan without deleting a second time", async () => {
    const backend = new FakeSpanBackend(spans(40));
    const store = retentionStore(backend);
    const { plan } = await planJanitorOnStore(store, {
      ...SCOPE, now: NOW, idempotencyKey: "retention-replay", benchSpanRetention: "bounded"
    });
    await applyJanitorPlanOnStore(store, { ...SCOPE, planId: plan.id, planHash: plan.hash });
    backend.rows.push(...spans(5).map((row) => ({ ...row, id: `late-${row.id}` })));
    const deletesBefore = backend.calls.filter((call) => call.kind === "delete").length;

    const replay = await applyJanitorPlanOnStore(store, { ...SCOPE, planId: plan.id, planHash: plan.hash });

    expect(replay.existing).toBe(true);
    expect(backend.calls.filter((call) => call.kind === "delete")).toHaveLength(deletesBefore);
    expect(backend.rows).toHaveLength(5);
  });

  it("freezes the observation boundary: rows written after planning are never absorbed", async () => {
    const backend = new FakeSpanBackend(spans(10));
    const store = retentionStore(backend);
    const { plan } = await planJanitorOnStore(store, {
      ...SCOPE, now: NOW, idempotencyKey: "retention-freeze", benchSpanRetention: "bounded"
    });
    vi.setSystemTime(new Date(Date.parse(NOW) + 60_000));
    // An old-`at` span flushed late: eligible by age, but created after the plan observed.
    backend.rows.push(span(50, { createdAt: new Date().toISOString() }));

    await applyJanitorPlanOnStore(store, { ...SCOPE, planId: plan.id, planHash: plan.hash });

    expect(backend.rows.map((row) => row.id)).toEqual(["span-000050"]);
  });

  it("reaches only the plan's own scope under tenant authority", async () => {
    const backend = new FakeSpanBackend([
      ...spans(5),
      span(10, { id: "other-project", projectId: "proj_other" }),
      span(11, { id: "workspace-level", projectId: undefined }),
      span(12, { id: "other-workspace", workspaceId: "ws_other" })
    ]);
    const store = retentionStore(backend);
    const { plan } = await planJanitorOnStore(store, {
      ...SCOPE, now: NOW, idempotencyKey: "retention-scope", benchSpanRetention: "bounded"
    });

    await applyJanitorPlanOnStore(store, { ...SCOPE, planId: plan.id, planHash: plan.hash });

    expect(backend.rows.map((row) => row.id).sort()).toEqual(["other-project", "other-workspace", "workspace-level"]);
    expect(backend.calls.every((call) =>
      call.selector.scope.workspaceId === SCOPE.workspaceId && call.selector.scope.projectId === SCOPE.projectId)).toBe(true);
  });

  it("refuses the whole item under a registry-wide hold taken before planning", async () => {
    const backend = new FakeSpanBackend(spans(30));
    const store = retentionStore(backend);
    createLifecycleHold(store, {
      workspaceId: SCOPE.workspaceId,
      projectId: SCOPE.projectId,
      registryId: BENCH_SPAN_RETENTION_REGISTRY_ID,
      reason: "keep the spans for a latency investigation",
      createdBy: SCOPE.actorId,
      createdAt: NOW
    });

    const { plan } = await planJanitorOnStore(store, {
      ...SCOPE, now: NOW, idempotencyKey: "retention-held", benchSpanRetention: "bounded"
    });
    const item = retentionItem(plan);
    expect(item.applyEnabled).toBe(false);
    expect(item.metadata?.applyBlock).toBe("active-lifecycle-hold");
    expect(item.holdIds).toHaveLength(1);

    await applyJanitorPlanOnStore(store, { ...SCOPE, planId: plan.id, planHash: plan.hash });
    expect(backend.rows).toHaveLength(30);
  });

  it("stops at apply time for a registry-wide hold taken after planning", async () => {
    const backend = new FakeSpanBackend(spans(30));
    const store = retentionStore(backend);
    const { plan } = await planJanitorOnStore(store, {
      ...SCOPE, now: NOW, idempotencyKey: "retention-late-hold", benchSpanRetention: "bounded"
    });
    expect(retentionItem(plan).applyEnabled).toBe(true);
    createLifecycleHold(store, {
      workspaceId: SCOPE.workspaceId,
      projectId: SCOPE.projectId,
      registryId: BENCH_SPAN_RETENTION_REGISTRY_ID,
      reason: "operator kill switch",
      createdBy: SCOPE.actorId,
      createdAt: NOW
    });

    const { execution } = await applyJanitorPlanOnStore(store, { ...SCOPE, planId: plan.id, planHash: plan.hash });

    expect(execution.items.find((result) => result.planItemId === retentionItem(plan).id))
      .toMatchObject({ deleted: 0, blocked: 30 });
    expect(backend.calls.some((call) => call.kind === "delete")).toBe(false);
    expect(backend.rows).toHaveLength(30);
  });

  it("excludes candidate-held spans and still deletes the rest", async () => {
    const backend = new FakeSpanBackend(spans(12));
    const store = retentionStore(backend);
    createLifecycleHold(store, {
      workspaceId: SCOPE.workspaceId,
      projectId: SCOPE.projectId,
      registryId: BENCH_SPAN_RETENTION_REGISTRY_ID,
      candidateId: "span-000003",
      reason: "one trace under review",
      createdBy: SCOPE.actorId,
      createdAt: NOW
    });

    const { plan } = await planJanitorOnStore(store, {
      ...SCOPE, now: NOW, idempotencyKey: "retention-candidate-hold", benchSpanRetention: "bounded"
    });
    const item = retentionItem(plan);
    expect(item).toMatchObject({ eligibleRows: 11, applyEnabled: true });
    expect(retentionMeta(item).excludeIds).toEqual(["span-000003"]);

    await applyJanitorPlanOnStore(store, { ...SCOPE, planId: plan.id, planHash: plan.hash });
    expect(backend.rows.map((row) => row.id)).toEqual(["span-000003"]);
  });

  // Review F2: the count is only a report. The executor already bounds itself (cap, batch,
  // no-progress), so a count that times out must not stop the delete; it must only be reported.
  it("still runs the bounded delete when the backlog count fails, and reports the count as unavailable", async () => {
    const backend = new FakeSpanBackend(spans(5));
    backend.countThrows = "canceling statement due to statement timeout";
    const store = retentionStore(backend);

    const { plan } = await planJanitorOnStore(store, {
      ...SCOPE, now: NOW, idempotencyKey: "retention-count-failed", benchSpanRetention: "bounded"
    });
    const item = retentionItem(plan);

    expect(item).toMatchObject({ eligibleRows: 0, applyEnabled: true, estimatedBytes: null, estimateStatus: "unavailable" });
    expect(item.metadata?.applyBlock).toBeUndefined();
    expect(retentionMeta(item)).toMatchObject({
      countUnavailable: true,
      plannedRows: BENCH_SPAN_RETENTION_DEFAULT_MAX_ROWS
    });
    expect(retentionMeta(item).countError).toMatch(/statement timeout/);
    expect(retentionMeta(item).deferredRows).toBeNull();
    expect(plan.totals.refusedItems?.some((refusal) => refusal.itemId === item.id)).toBe(false);
    // An unknown count is never published as a zero backlog.
    const planMetrics = store.snapshot().metricSnapshots.filter((row) => row.runRef === plan.id);
    expect(planMetrics.some((row) => row.metricKey === "lifecycle.bench_span_retention.eligible_rows")).toBe(false);
    expect(planMetrics.filter((row) => row.metricKey === "lifecycle.bench_span_retention.count_unavailable"))
      .toEqual([expect.objectContaining({ value: 1 })]);

    const { execution } = await applyJanitorPlanOnStore(store, { ...SCOPE, planId: plan.id, planHash: plan.hash });
    expect(execution.items.find((result) => result.planItemId === item.id))
      .toMatchObject({ deleted: 5, skipped: 0, blocked: 0, failed: 0, estimatedReusableBytes: null });
    expect(backend.rows).toEqual([]);
  });

  it("still refuses under the off valve when the count fails, with the count reported unavailable", async () => {
    const backend = new FakeSpanBackend(spans(5));
    backend.countThrows = "canceling statement due to statement timeout";
    const store = retentionStore(backend);

    const { plan } = await planJanitorOnStore(store, { ...SCOPE, now: NOW, idempotencyKey: "retention-count-failed-off" });
    const item = retentionItem(plan);

    expect(item).toMatchObject({ applyEnabled: false });
    expect(item.metadata?.applyBlock).toBe(BENCH_SPAN_RETENTION_OFF);
    expect(retentionMeta(item).countUnavailable).toBe(true);
    await applyJanitorPlanOnStore(store, { ...SCOPE, planId: plan.id, planHash: plan.hash });
    expect(backend.rows).toHaveLength(5);
  });

  it("reports a backend without the capability honestly instead of claiming a clean zero", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const { plan } = await planJanitorOnStore(store, {
      ...SCOPE, now: NOW, idempotencyKey: "retention-unsupported", benchSpanRetention: "bounded"
    });
    const item = retentionItem(plan);
    expect(item).toMatchObject({ eligibleRows: 0, applyEnabled: false });
    expect(item.metadata?.applyBlock).toBe(BENCH_SPAN_RETENTION_UNSUPPORTED);

    // Like a backend with no SQL, a backend with no retention capability is skipped, not
    // refused: it adds no blocked unit to the execution.
    const { execution } = await applyJanitorPlanOnStore(store, { ...SCOPE, planId: plan.id, planHash: plan.hash });
    expect(execution.items.find((result) => result.planItemId === item.id)).toMatchObject({ deleted: 0, blocked: 0 });
  });

  it("carries a mid-run failure into the execution as partial, with the rows it deleted", async () => {
    const backend = new FakeSpanBackend(spans(250));
    backend.failDeleteOnCall = 2;
    const store = retentionStore(backend);
    const { plan } = await planJanitorOnStore(store, {
      ...SCOPE, now: NOW, idempotencyKey: "retention-mid-failure", benchSpanRetention: "bounded"
    });

    const { execution } = await applyJanitorPlanOnStore(store, { ...SCOPE, planId: plan.id, planHash: plan.hash });
    const result = execution.items.find((candidate) => candidate.planItemId === retentionItem(plan).id)!;

    expect(result).toMatchObject({ deleted: 100, skipped: 150, failed: 1 });
    expect(result.errors?.[0]).toMatch(/stopped after 100 rows: canceling statement due to statement timeout/);
    expect(execution.status).toBe("partial");
  });

  it.each([
    [{ benchSpanRetention: "always" as never }, /benchSpanRetention must be "bounded" or "off"; got always/],
    [{ benchSpanRetentionMaxRows: 0 }, /maxRows must be a positive integer; got 0/],
    [{ benchSpanRetentionMaxRows: BENCH_SPAN_RETENTION_MAX_ROWS_CEILING + 1 }, /exceeds the per-run ceiling/]
  ])("rejects an invalid valve option %o before any backend call", async (options, message) => {
    const backend = new FakeSpanBackend(spans(3));
    const store = retentionStore(backend);
    await expect(planJanitorOnStore(store, { ...SCOPE, now: NOW, idempotencyKey: "retention-invalid", ...options }))
      .rejects.toThrow(message);
    expect(backend.calls).toEqual([]);
  });

  it("spans every tenant under system maintenance, and any active hold anywhere stops it", async () => {
    const backend = new FakeSpanBackend([
      ...spans(3),
      span(10, { id: "other-workspace", workspaceId: "ws_other", projectId: undefined })
    ]);
    const store = retentionStore(backend);
    const systemOptions = {
      workspaceId: SCOPE.workspaceId,
      actorId: SCOPE.actorId,
      surface: SCOPE.surface,
      authority: { kind: "system-maintenance" as const, authorityId: `system-maintenance:${SCOPE.actorId}` },
      trustedSystemMaintenanceActorId: SCOPE.actorId,
      benchSpanRetention: "bounded" as const
    };

    const { plan } = await planJanitorOnStore(store, { ...systemOptions, now: NOW, idempotencyKey: "retention-system" });
    expect(retentionMeta(retentionItem(plan)).scopeLevel).toBe("global");
    expect(retentionItem(plan).eligibleRows).toBe(4);
    await applyJanitorPlanOnStore(store, {
      workspaceId: SCOPE.workspaceId,
      actorId: SCOPE.actorId,
      trustedSystemMaintenanceActorId: SCOPE.actorId,
      planId: plan.id,
      planHash: plan.hash
    });
    expect(backend.rows).toEqual([]);

    backend.rows.push(span(20, { id: "after-hold", workspaceId: "ws_other", projectId: undefined }));
    // B-LIFECYCLE-HOLD-SEAT: a hold needs a writing seat in its own workspace, so the unrelated
    // tenant's legal hold is taken by that tenant's owner agent.
    const dataset = store.snapshot();
    dataset.workspaces.push({ ...structuredClone(dataset.workspaces[0]!), id: "ws_unrelated", ownerId: "user_unrelated_owner", slug: "unrelated", name: "Unrelated" });
    dataset.actors.push({ ...structuredClone(dataset.actors.find((candidate) => candidate.id === SCOPE.actorId)!), id: "agent_unrelated_owner", ownerId: "user_unrelated_owner", workspaceId: "ws_unrelated", projectId: undefined });
    createLifecycleHold(store, {
      workspaceId: "ws_unrelated",
      registryId: "table:hook_events",
      reason: "legal hold elsewhere",
      createdBy: "agent_unrelated_owner",
      createdAt: NOW
    });
    vi.setSystemTime(new Date(Date.parse(NOW) + 1_000));
    const held = await planJanitorOnStore(store, {
      ...systemOptions,
      now: new Date().toISOString(),
      idempotencyKey: "retention-system-held"
    });
    expect(retentionItem(held.plan)).toMatchObject({ applyEnabled: false });
    expect(retentionItem(held.plan).metadata?.applyBlock).toBe("active-global-lifecycle-hold");
  });
});

// Review F1 (BLOCKER). On Supabase the hydrated dataset holds only the newest 2,000 receipts, and
// the main project writes that many in well under a day, so a hold derived from it goes invisible
// within hours. These pin that the valve reads holds from the durable store before planning AND
// before applying, honours what only that read can see (registry-wide and span-level), and
// refuses the item when the read fails instead of deleting on a partial view.
describe("bench-span retention reads lifecycle holds from the durable store", () => {
  const DURABLE_REGISTRY_HOLD: DurableLifecycleHold = {
    id: "hold-older-than-the-receipt-window",
    workspaceId: SCOPE.workspaceId,
    projectId: SCOPE.projectId,
    registryId: BENCH_SPAN_RETENTION_REGISTRY_ID
  };

  async function boundedPlan(store: RetentionCapableStore, idempotencyKey: string) {
    const { plan } = await planJanitorOnStore(store, {
      ...SCOPE, now: new Date().toISOString(), idempotencyKey, benchSpanRetention: "bounded"
    });
    return plan;
  }

  async function apply(store: RetentionCapableStore, plan: LifecyclePlan) {
    const { execution } = await applyJanitorPlanOnStore(store, { ...SCOPE, planId: plan.id, planHash: plan.hash });
    return { execution, result: execution.items.find((entry) => entry.planItemId === retentionItem(plan).id)! };
  }

  it("refuses the item under a registry-wide hold that only the durable read can see", async () => {
    const backend = new FakeSpanBackend(spans(30));
    backend.durableHolds = [DURABLE_REGISTRY_HOLD];
    const store = retentionStore(backend);
    // The hydrated window has no hold receipt at all: this is the hold that aged out of it.
    expect(store.snapshot().receipts.some((receipt) => receipt.toolName === "hub_lifecycle_hold_create")).toBe(false);

    const plan = await boundedPlan(store, "durable-registry-hold");
    const item = retentionItem(plan);

    expect(item.applyEnabled).toBe(false);
    expect(item.metadata?.applyBlock).toBe("active-lifecycle-hold");
    expect(item.holdIds).toEqual([DURABLE_REGISTRY_HOLD.id]);
    const { result } = await apply(store, plan);
    expect(result).toMatchObject({ deleted: 0, blocked: 30 });
    expect(backend.calls.some((call) => call.kind === "list" || call.kind === "delete")).toBe(false);
    expect(backend.rows).toHaveLength(30);
  });

  it("excludes a span-level hold that only the durable read can see", async () => {
    const backend = new FakeSpanBackend(spans(12));
    backend.durableHolds = [{
      id: "hold-one-trace",
      workspaceId: SCOPE.workspaceId,
      projectId: SCOPE.projectId,
      registryId: BENCH_SPAN_RETENTION_REGISTRY_ID,
      candidateId: "span-000003"
    }];
    const store = retentionStore(backend);

    const plan = await boundedPlan(store, "durable-candidate-hold");
    const item = retentionItem(plan);
    expect(item).toMatchObject({ eligibleRows: 11, applyEnabled: true, holdIds: ["hold-one-trace"] });
    expect(retentionMeta(item).excludeIds).toEqual(["span-000003"]);

    await apply(store, plan);
    expect(backend.rows.map((row) => row.id)).toEqual(["span-000003"]);
    expect(backend.calls.filter((call) => call.kind !== "count")
      .every((call) => call.selector.excludeIds?.includes("span-000003"))).toBe(true);
  });

  it("stops at apply for a registry-wide hold that reaches the durable store after planning", async () => {
    const backend = new FakeSpanBackend(spans(30));
    const store = retentionStore(backend);
    const plan = await boundedPlan(store, "durable-late-registry-hold");
    expect(retentionItem(plan).applyEnabled).toBe(true);

    backend.durableHolds = [DURABLE_REGISTRY_HOLD];
    const { result } = await apply(store, plan);

    expect(result).toMatchObject({ deleted: 0, blocked: 30 });
    expect(backend.calls.some((call) => call.kind === "list" || call.kind === "delete")).toBe(false);
    expect(backend.rows).toHaveLength(30);
  });

  it("joins a span-level hold that reaches the durable store after planning into the apply exclusions", async () => {
    const backend = new FakeSpanBackend(spans(6));
    const store = retentionStore(backend);
    const plan = await boundedPlan(store, "durable-late-candidate-hold");

    backend.durableHolds = [{ id: "late-trace-hold", workspaceId: SCOPE.workspaceId, projectId: SCOPE.projectId, candidateId: "span-000002" }];
    const { result } = await apply(store, plan);

    expect(result).toMatchObject({ deleted: 5 });
    expect(backend.rows.map((row) => row.id)).toEqual(["span-000002"]);
  });

  it("reads the durable holds for the plan's own scope, once to plan and once to apply", async () => {
    const backend = new FakeSpanBackend(spans(3));
    const store = retentionStore(backend);
    const plan = await boundedPlan(store, "durable-read-scope");
    await apply(store, plan);

    expect(backend.holdReadScopes).toEqual([
      { workspaceId: SCOPE.workspaceId, projectId: SCOPE.projectId },
      { workspaceId: SCOPE.workspaceId, projectId: SCOPE.projectId }
    ]);
  });

  it("does not spend the durable read on an off-valve report plan", async () => {
    const backend = new FakeSpanBackend(spans(3));
    const store = retentionStore(backend);
    await planJanitorOnStore(store, { ...SCOPE, now: NOW, idempotencyKey: "durable-read-off" });
    expect(backend.holdReadScopes).toEqual([]);
  });

  it.each<[string, Partial<DurableLifecycleHold>, boolean]>([
    ["a workspace-wide hold in the same workspace", { projectId: undefined }, true],
    ["a hold on the same project", {}, true],
    ["a hold on a sibling project", { projectId: "proj_sibling" }, false],
    ["a hold in another workspace", { workspaceId: "ws_other" }, false],
    ["a hold on another registry", { registryId: "table:hook_events" }, false]
  ])("tenant scope: %s blocks the project valve = %s", async (_label, overrides, blocks) => {
    const backend = new FakeSpanBackend(spans(4));
    backend.durableHolds = [{ ...DURABLE_REGISTRY_HOLD, ...overrides }];
    const store = retentionStore(backend);

    const plan = await boundedPlan(store, `durable-scope-${_label}`);

    expect(retentionItem(plan).applyEnabled).toBe(!blocks);
    await apply(store, plan);
    expect(backend.rows).toHaveLength(blocks ? 4 : 0);
  });

  it("fails closed at plan when the durable hold read fails, and the refusal is never a clean zero", async () => {
    const backend = new FakeSpanBackend(spans(5));
    backend.holdReadThrows = "canceling statement due to statement timeout";
    backend.countThrows = "canceling statement due to statement timeout";
    const store = retentionStore(backend);

    const plan = await boundedPlan(store, "durable-read-failed-plan");
    const item = retentionItem(plan);

    expect(item.applyEnabled).toBe(false);
    expect(item.metadata?.applyBlock).toBe(BENCH_SPAN_RETENTION_HOLD_READ_FAILED);
    expect(retentionMeta(item).holdReadError).toMatch(/statement timeout/);
    expect(plan.totals.refusedItems).toContainEqual(expect.objectContaining({
      itemId: item.id,
      reason: BENCH_SPAN_RETENTION_HOLD_READ_FAILED
    }));
    const planMetrics = store.snapshot().metricSnapshots.filter((row) => row.runRef === plan.id);
    expect(planMetrics.filter((row) => row.metricKey === "lifecycle.bench_span_retention.refused"))
      .toEqual([expect.objectContaining({ value: 1, dims: expect.objectContaining({ reason: BENCH_SPAN_RETENTION_HOLD_READ_FAILED }) })]);

    backend.holdReadThrows = undefined;
    const { execution, result } = await apply(store, plan);
    // Count and hold read both failed, so eligibleRows is 0; the refusal still costs a blocked unit.
    expect(result).toMatchObject({ deleted: 0, blocked: 1 });
    expect(execution.status).toBe("partial");
    expect(backend.calls.some((call) => call.kind === "list" || call.kind === "delete")).toBe(false);
    expect(backend.rows).toHaveLength(5);
  });

  it("fails closed at apply when the durable hold read fails, deleting nothing", async () => {
    const backend = new FakeSpanBackend(spans(5));
    const store = retentionStore(backend);
    const plan = await boundedPlan(store, "durable-read-failed-apply");
    expect(retentionItem(plan).applyEnabled).toBe(true);

    backend.holdReadThrows = "fetch failed";
    const { execution, result } = await apply(store, plan);

    expect(result).toMatchObject({ deleted: 0, blocked: 5, failed: 0 });
    expect(result.errors?.[0]).toMatch(/lifecycle hold read failed; nothing deleted: fetch failed/);
    expect(execution.status).toBe("partial");
    expect(backend.calls.some((call) => call.kind === "list" || call.kind === "delete")).toBe(false);
    expect(backend.rows).toHaveLength(5);
  });

  // A backend failure that quotes a credential: the stored reason is the redaction marker, and the
  // stored execution is still the candidate, so the apply settles and replays.
  describe("a retention failure whose text carries a secret", () => {
    const FAKE_KEY = ["sk", "FAKE_TEST_TOKEN_xxxxxxxxxxxxxxxxxxxxx"].join("-");
    const MESSAGES: Array<[string, string]> = [
      ["near the start", `fetch failed for key ${FAKE_KEY}`],
      // Cutting to 240 characters first would leave a fragment too short to be recognised.
      ["straddling the 240 character bound", `${"x".repeat(225)} ${FAKE_KEY} trailing detail`],
      ["wholly past the 240 character bound", `${"fetch failed. ".repeat(20)}${FAKE_KEY}`]
    ];

    // One post-apply health record is one `lifecycle.health.active_alerts` point.
    function healthRecords(store: RetentionCapableStore): number {
      return store.snapshot().metricSnapshots.filter((row) => row.metricKey === "lifecycle.health.active_alerts").length;
    }

    function expectNoKeyInReceipts(store: RetentionCapableStore) {
      const serialized = JSON.stringify([store.snapshot().receipts, store.snapshot().metricSnapshots]);
      expect(serialized).not.toContain(FAKE_KEY);
      expect(serialized).not.toContain("FAKE_TEST_TOKEN");
    }

    async function expectSettledAndReplayable(
      store: RetentionCapableStore, plan: LifecyclePlan, executionId: string, healthBefore: number
    ) {
      const receipts = store.snapshot().receipts;
      expect(receipts.find((receipt) => receipt.id === executionId)?.toolName).toBe("hub_lifecycle_apply");
      expect(healthRecords(store)).toBe(healthBefore + 1);
      const replay = await applyJanitorPlanOnStore(store, { ...SCOPE, planId: plan.id, planHash: plan.hash });
      expect(replay.existing).toBe(true);
      expect(replay.execution.id).toBe(executionId);
      expect(store.snapshot().receipts).toHaveLength(receipts.length);
    }

    it.each(MESSAGES)("refuses on a failed hold read with the key %s, without storing it", async (_label, message) => {
      const backend = new FakeSpanBackend(spans(5));
      const store = retentionStore(backend);
      const plan = await boundedPlan(store, `secret-hold-read-${MESSAGES.findIndex(([, text]) => text === message)}`);
      const healthBefore = healthRecords(store);

      backend.holdReadThrows = message;
      const { execution, result } = await apply(store, plan);

      expect(result).toMatchObject({ deleted: 0, blocked: 5, failed: 0 });
      expect(result.errors).toEqual(["lifecycle hold read failed; nothing deleted: [redacted]"]);
      expect(execution.status).toBe("partial");
      expect(backend.rows).toHaveLength(5);
      expectNoKeyInReceipts(store);
      await expectSettledAndReplayable(store, plan, execution.id, healthBefore);
    });

    it.each(MESSAGES)("reports a failed delete with the key %s as partial, without storing it", async (_label, message) => {
      const backend = new FakeSpanBackend(spans(250));
      backend.failDeleteOnCall = 2;
      backend.failDeleteMessage = message;
      const store = retentionStore(backend);
      const plan = await boundedPlan(store, `secret-delete-${MESSAGES.findIndex(([, text]) => text === message)}`);
      const healthBefore = healthRecords(store);

      const { execution, result } = await apply(store, plan);

      expect(result).toMatchObject({ deleted: 100, skipped: 150, failed: 1 });
      expect(result.errors).toEqual(["bench span retention stopped after 100 rows: [redacted]"]);
      expect(execution.status).toBe("partial");
      expectNoKeyInReceipts(store);
      await expectSettledAndReplayable(store, plan, execution.id, healthBefore);
    });

    it.each(MESSAGES)("plans through a failed count with the key %s, without storing it", async (_label, message) => {
      const backend = new FakeSpanBackend(spans(5));
      backend.countThrows = message;
      const store = retentionStore(backend);
      const plan = await boundedPlan(store, `secret-count-${MESSAGES.findIndex(([, text]) => text === message)}`);

      expect(retentionMeta(retentionItem(plan))).toMatchObject({ countUnavailable: true, countError: "[redacted]" });
      expectNoKeyInReceipts(store);
    });

    it("keeps an ordinary hold-read reason readable and bounded to 240 characters", async () => {
      const backend = new FakeSpanBackend(spans(5));
      const store = retentionStore(backend);
      const plan = await boundedPlan(store, "ordinary-hold-read-bound");
      const message = `fetch failed ${"y".repeat(400)}`;

      backend.holdReadThrows = message;
      const { result } = await apply(store, plan);

      expect(result.errors).toEqual([`lifecycle hold read failed; nothing deleted: ${message.slice(0, 240)}`]);
    });
  });

  it("the executor alone still cuts a failure message to 240 characters by default", async () => {
    const backend = new FakeSpanBackend(spans(5));
    backend.failDeleteOnCall = 1;
    backend.failDeleteMessage = `statement timeout ${"z".repeat(400)}`;

    const result = await executeBenchSpanRetention(backend, SELECTOR, { maxRows: 100, wait: async () => undefined });

    expect(result).toMatchObject({ deletedRows: 0, stopReason: "failed" });
    expect(result.error).toBe(backend.failDeleteMessage.slice(0, 240));
  });

  it("refuses rather than silently dropping span-level holds beyond the exclusion bound", async () => {
    const backend = new FakeSpanBackend(spans(3));
    backend.durableHolds = Array.from({ length: BENCH_SPAN_RETENTION_BATCH_ROWS + 1 }, (_, index) => ({
      id: `trace-hold-${index}`,
      workspaceId: SCOPE.workspaceId,
      projectId: SCOPE.projectId,
      candidateId: `held-span-${String(index).padStart(4, "0")}`
    }));
    const store = retentionStore(backend);

    const plan = await boundedPlan(store, "durable-too-many-holds");

    expect(retentionItem(plan).applyEnabled).toBe(false);
    expect(retentionItem(plan).metadata?.applyBlock).toBe(BENCH_SPAN_RETENTION_TOO_MANY_HOLDS);
    await apply(store, plan);
    expect(backend.rows).toHaveLength(3);
  });

  it("treats a backend with the delete capability but no durable hold reader as unsupported", async () => {
    const backend = new FakeSpanBackend(spans(3));
    const store = retentionStore(backend);
    Reflect.deleteProperty(store, "listActiveLifecycleHolds");

    const plan = await boundedPlan(store, "durable-reader-missing");

    expect(retentionItem(plan).metadata?.applyBlock).toBe(BENCH_SPAN_RETENTION_UNSUPPORTED);
    await applyJanitorPlanOnStore(store, { ...SCOPE, planId: plan.id, planHash: plan.hash });
    expect(backend.rows).toHaveLength(3);
  });

  it("asks for every tenant's holds under system maintenance, where any durable hold stops it", async () => {
    const backend = new FakeSpanBackend(spans(3));
    backend.durableHolds = [{ id: "legal-hold-elsewhere", workspaceId: "ws_unrelated", registryId: "table:hook_events" }];
    const store = retentionStore(backend);

    const { plan } = await planJanitorOnStore(store, {
      workspaceId: SCOPE.workspaceId,
      actorId: SCOPE.actorId,
      surface: SCOPE.surface,
      authority: { kind: "system-maintenance", authorityId: `system-maintenance:${SCOPE.actorId}` },
      trustedSystemMaintenanceActorId: SCOPE.actorId,
      benchSpanRetention: "bounded",
      now: NOW,
      idempotencyKey: "durable-system-hold"
    });

    expect(backend.holdReadScopes).toEqual([{}]);
    expect(retentionItem(plan).applyEnabled).toBe(false);
    expect(retentionItem(plan).metadata?.applyBlock).toBe("active-global-lifecycle-hold");
    expect(retentionItem(plan).metadata?.activeGlobalHoldIds).toEqual(["legal-hold-elsewhere"]);
  });
});

describe("scheduled janitor states the retention valve", () => {
  function janitorSchedule(store: InMemoryHubStore, toolInput?: Record<string, unknown>) {
    return store.createWorkflowSchedule({
      workspaceId: SCOPE.workspaceId,
      projectId: undefined,
      actorId: SCOPE.actorId,
      surface: SCOPE.surface,
      name: "Hub janitor",
      targetKind: "janitor",
      intervalMinutes: 1440,
      nextRunAt: NOW,
      toolInput
    }).schedule;
  }

  it("opens the bounded valve on the tenant lane and deletes that scope's expired spans", async () => {
    const backend = new FakeSpanBackend([
      ...spans(30, { projectId: undefined }),
      span(99, { id: "project-row" })
    ]);
    const store = retentionStore(backend);
    const schedule = janitorSchedule(store);

    const result = await runWorkflowScheduleNowViaStore(store, {
      workspaceId: SCOPE.workspaceId,
      projectId: undefined,
      actorId: SCOPE.actorId,
      surface: SCOPE.surface,
      scheduleId: schedule.id,
      now: NOW
    });

    expect(result.lifecyclePlan?.authority).toEqual({ kind: "tenant-lifecycle" });
    const item = retentionItem(result.lifecyclePlan!);
    expect(item).toMatchObject({ applyEnabled: true, eligibleRows: 30 });
    expect(retentionMeta(item)).toMatchObject({ mode: "bounded", scopeLevel: "workspace", maxRows: BENCH_SPAN_RETENTION_DEFAULT_MAX_ROWS });
    // The SQL compactor stays refused: the new valve does not drag it along.
    expect(result.lifecyclePlan?.items.find((candidate) => candidate.metadata?.databaseStep === "bench")?.metadata)
      .toMatchObject({ benchPurgeMode: "blocked" });
    expect(result.lifecycleExecution?.items.find((candidate) => candidate.planItemId === item.id))
      .toMatchObject({ deleted: 30 });
    // Workspace-level lane: the project row is another scope and survives.
    expect(backend.rows.map((row) => row.id)).toEqual(["project-row"]);
  });

  it("reaches the legacy project-scoped janitor row's own project", async () => {
    const backend = new FakeSpanBackend([...spans(8), span(99, { id: "workspace-row", projectId: undefined })]);
    const store = retentionStore(backend);
    const global = janitorSchedule(store);
    // Production's schedule predates the project-scope guard (created 2026-07-11); this is how
    // such a row exists.
    store.appendWorkflowSchedule({ ...global, projectId: SCOPE.projectId, scope: "project", version: (global.version ?? 1) + 1 });

    const result = await runWorkflowScheduleNowViaStore(store, {
      workspaceId: SCOPE.workspaceId,
      projectId: SCOPE.projectId,
      actorId: SCOPE.actorId,
      surface: SCOPE.surface,
      scheduleId: global.id,
      now: NOW
    });

    expect(retentionMeta(retentionItem(result.lifecyclePlan!)).scopeLevel).toBe("project");
    expect(backend.rows.map((row) => row.id)).toEqual(["workspace-row"]);
  });

  // Review F4: the schedule row's retention window is tenant-writable, and before HUBREV-P9 it was
  // inert (the compactor is blocked). Now it drives a live delete, so it may widen the window but
  // never shrink it below the raw-telemetry hot window.
  it.each([
    [{ benchRetentionDays: 1 }, 14],
    [{ benchRetentionDays: 13 }, 14],
    [{ benchRetentionDays: 14 }, 14],
    [{ benchRetentionDays: 30 }, 30],
    [{}, 14]
  ])("floors the live-delete window from tenant toolInput %o at %i days", async (toolInput, expectedDays) => {
    const fiveDaysOld = span(1, { id: "five-days-old", projectId: undefined, at: new Date(Date.parse(NOW) - 5 * DAY_MS).toISOString() });
    const twentyDaysOld = span(2, { id: "twenty-days-old", projectId: undefined, at: new Date(Date.parse(NOW) - 20 * DAY_MS).toISOString() });
    const backend = new FakeSpanBackend([fiveDaysOld, twentyDaysOld]);
    const store = retentionStore(backend);
    const schedule = janitorSchedule(store, toolInput);

    const result = await runWorkflowScheduleNowViaStore(store, {
      workspaceId: SCOPE.workspaceId,
      projectId: undefined,
      actorId: SCOPE.actorId,
      surface: SCOPE.surface,
      scheduleId: schedule.id,
      now: NOW
    });

    const item = retentionItem(result.lifecyclePlan!);
    expect(retentionMeta(item).retentionDays).toBe(expectedDays);
    expect(item.cutoff).toBe(new Date(Date.parse(NOW) - expectedDays * DAY_MS).toISOString());
    // The five-day-old span always survives; the twenty-day-old one goes only inside a <=20-day window.
    expect(backend.rows.map((row) => row.id)).toEqual(expectedDays <= 20 ? ["five-days-old"] : ["five-days-old", "twenty-days-old"]);
  });

  it("floors a direct plan caller too, while the refused SQL compactor keeps the requested window", async () => {
    const backend = new FakeSpanBackend(spans(3));
    const store = retentionStore(backend);

    const { plan } = await planJanitorOnStore(store, {
      ...SCOPE, now: NOW, idempotencyKey: "retention-floor", benchSpanRetention: "bounded", benchRetentionDays: 3
    });

    expect(retentionItem(plan).cutoff).toBe(CUTOFF_14D);
    expect(retentionMeta(retentionItem(plan))).toMatchObject({ retentionDays: 14, requestedRetentionDays: 3 });
    expect(plan.items.find((item) => item.metadata?.databaseStep === "bench")?.cutoff)
      .toBe(new Date(Date.parse(NOW) - 3 * DAY_MS).toISOString());
  });

  it.each([
    [{ benchSpanRetentionMaxRows: 10 }, 10],
    [{ benchSpanRetentionMaxRows: 10_000_000 }, BENCH_SPAN_RETENTION_MAX_ROWS_CEILING],
    [{ benchSpanRetentionMaxRows: "lots" }, BENCH_SPAN_RETENTION_DEFAULT_MAX_ROWS],
    [{ benchSpanRetentionMaxRows: -3 }, BENCH_SPAN_RETENTION_DEFAULT_MAX_ROWS]
  ])("takes the per-run cap from tenant toolInput %o, clamped, never failing the nightly plan", async (toolInput, expected) => {
    const backend = new FakeSpanBackend(spans(3, { projectId: undefined }));
    const store = retentionStore(backend);
    const schedule = janitorSchedule(store, toolInput);

    const result = await runWorkflowScheduleNowViaStore(store, {
      workspaceId: SCOPE.workspaceId,
      projectId: undefined,
      actorId: SCOPE.actorId,
      surface: SCOPE.surface,
      scheduleId: schedule.id,
      now: NOW
    });

    expect(retentionMeta(retentionItem(result.lifecyclePlan!)).maxRows).toBe(expected);
  });
});

describe("bench-span retention stays inside the lifecycle policy", () => {
  it("classifies the valve runtime-only in the SDK evolution ledger", () => {
    expect(HUBREV_P9_BENCH_SPAN_RETENTION_SDK_IMPACT.ownerCapabilities).toEqual(["dataLifecycle"]);
    expect(HUBREV_P9_BENCH_SPAN_RETENTION_SDK_IMPACT.benchSpanRetention.disposition).toBe("runtime-only");
  });

  it("registers the in-process executor and selector on the raw-telemetry relation only", () => {
    const entry = dataLifecycleRegistry.find((candidate) => candidate.id === BENCH_SPAN_RETENTION_REGISTRY_ID)!;
    expect(entry).toMatchObject({ lifecycleClass: "raw-telemetry", terminalAction: "compact-delete" });
    expect(entry.terminalPath).toMatchObject({
      kind: "executable",
      driver: "janitor-store-sweep",
      contractIds: ["frozen-bench-compaction:bench_latency_spans"]
    });
    const path = entry.terminalPath as Extract<typeof entry.terminalPath, { kind: "executable" }>;
    expect(path.selectors).toContain(BENCH_SPAN_RETENTION_QUERY_ID);
    expect(path.executors).toEqual([
      BENCH_SPAN_RETENTION_EXECUTOR,
      "public.apply_frozen_bench_telemetry_compaction(timestamptz,timestamptz,text)"
    ]);
    expect(getLifecycleRelationPolicy("bench_latency_spans")).toMatchObject({ genericDeletion: "allowed" });

    // No other relation, and above all no WORM ledger, names this executor.
    const others = dataLifecycleRegistry.filter((candidate) =>
      candidate.id !== BENCH_SPAN_RETENTION_REGISTRY_ID &&
      candidate.terminalPath.kind === "executable" &&
      candidate.terminalPath.executors.includes(BENCH_SPAN_RETENTION_EXECUTOR));
    expect(others).toEqual([]);
  });

  it.each([
    "table:tool_call_receipts",
    "table:metric_snapshots",
    "table:skill_outcome_events",
    "table:bench_traces",
    "table:bench_experiment_events"
  ])("refuses the retention operation on %s", (registryId) => {
    expect(() => assertDataLifecyclePlanRegistryOperation({
      registryId,
      operation: BENCH_SPAN_RETENTION_OPERATION,
      applyEnabled: true
    })).toThrow(/requires (tier|delete-after-source), not expire-raw-bench-window|cannot enable apply: compact-delete has no executable lifecycle/);
  });

  it("leaves every WORM ledger row in place across a full plan and apply", async () => {
    const backend = new FakeSpanBackend(spans(120));
    const store = retentionStore(backend);
    const before = store.snapshot();
    const receiptIds = before.receipts.map((receipt) => receipt.id);
    const metricIds = before.metricSnapshots.map((row) => row.id);
    const outcomeIds = (before.skillOutcomeEvents ?? []).map((row) => row.id);

    const { plan } = await planJanitorOnStore(store, {
      ...SCOPE, now: NOW, idempotencyKey: "retention-worm", benchSpanRetention: "bounded"
    });
    await applyJanitorPlanOnStore(store, { ...SCOPE, planId: plan.id, planHash: plan.hash });

    const after = store.snapshot();
    expect(backend.rows).toEqual([]);
    expect(after.receipts.map((receipt) => receipt.id)).toEqual(expect.arrayContaining(receiptIds));
    expect(after.metricSnapshots.map((row) => row.id)).toEqual(expect.arrayContaining(metricIds));
    expect((after.skillOutcomeEvents ?? []).map((row) => row.id)).toEqual(outcomeIds);
  });
});
