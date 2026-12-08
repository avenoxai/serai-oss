import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  BENCH_PURGE_OPERATOR_BLOCKED,
  BENCH_ROLLUP_COVERAGE_UNPROVEN,
  applyJanitorPlanOnStore,
  planJanitorOnStore,
  runJanitorOnStore,
  type BenchPurgeMode,
  type JanitorDatabaseStep
} from "../src/janitor.js";
import type { LifecyclePlanItem } from "../src/data-lifecycle/plan.js";
import { createDemoDataset } from "../src/fixtures.js";
import { InMemoryHubStore } from "../src/store.js";
import type { LatencySpanRecord } from "../src/latency/types.js";

const NOW = "2026-07-26T12:00:00.000Z";
const SCOPE = { workspaceId: "ws_demo", actorId: "agent_codex", surface: "codex" as const };
const SYSTEM = {
  kind: "system-maintenance" as const,
  authorityId: `system-maintenance:${SCOPE.actorId}`
};
const SYSTEM_INPUT = {
  authority: SYSTEM,
  trustedSystemMaintenanceActorId: SCOPE.actorId
};
const HASHES: Record<JanitorDatabaseStep, string> = {
  policy: "c".repeat(64),
  bench: "a".repeat(64),
  events: "b".repeat(64),
  enrollments: "d".repeat(64)
};

function latencySpan(id: string, overrides: Partial<LatencySpanRecord> = {}): LatencySpanRecord {
  return {
    id,
    traceId: `trace_${id}`,
    at: "2026-07-01T10:15:00.000Z",
    workspaceId: SCOPE.workspaceId,
    surface: SCOPE.surface,
    unitKind: "tool",
    unitName: "hub.get_context",
    startOffsetMs: 0,
    durationMs: 100,
    status: "ok",
    sampleRate: 1,
    codeVersion: "bench-lifecycle-test",
    ...overrides
  };
}

/**
 * Smallest cohort the canonical planner will summarise.
 *
 * A cohort (workspace, project, UTC day, surface, spanKind) owns one daily rollup plus one
 * hourly rollup per hour it touched, and every rollup group costs eight append-only
 * `metric_snapshots` rows. A single-hour cohort therefore costs 16 rows, so it must retire at
 * least 17 raw rows before summarising it is compaction rather than growth. These fixtures are
 * about the VALVE, so they are sized to clear that bar — a one-span fixture would only ever be
 * asserting the cost guard. The 1 KiB payload below also makes this a byte-reducing cohort;
 * tiny 17-row cohorts now correctly fail the bounded economics preview despite saving one row.
 */
const PAYING_COHORT_SIZE = 17;

function payingCohortIds(prefix: string): string[] {
  return Array.from({ length: PAYING_COHORT_SIZE }, (_, index) => `${prefix}_${String(index).padStart(2, "0")}`)
    .sort();
}

function payingCohort(prefix: string, overrides: Partial<LatencySpanRecord> = {}): LatencySpanRecord[] {
  return payingCohortIds(prefix).map((id) => latencySpan(id, {
    projectId: "proj_serai", metadata: { detail: "x".repeat(1_024) }, ...overrides
  }));
}

type RpcCall = { step: JanitorDatabaseStep; dryRun: boolean; cutoff?: string; coverageHash?: string };

interface SqlStore extends InMemoryHubStore {
  runJanitorRpc(input: {
    step: JanitorDatabaseStep;
    dryRun: boolean;
    cutoff?: string;
    observedThrough?: string;
    selectorHash?: string;
    coverageHash?: string;
  }): Promise<number | Record<string, number | string | boolean>>;
}

/**
 * Mirrors the shape the live Supabase backend returns from
 * `plan_bench_telemetry_compaction` / `apply_frozen_bench_telemetry_compaction`.
 * `rollupGroups` is the knob under test: zero means the backend materialised no
 * hourly/daily rollup for the spans it proposes to delete.
 */
function sqlStore(options: { rollupGroups?: number; benchEligibleRows?: number } = {}): {
  store: SqlStore;
  calls: RpcCall[];
} {
  const store = new InMemoryHubStore(createDemoDataset()) as SqlStore;
  Object.defineProperty(store, "capabilities", {
    value: {
      backendKind: "supabase",
      approvalReservationAtomicity: "durable-global-linearizable",
      workflowClaimAtomicity: "durable-global-linearizable",
      triggerDispatchAtomicity: "durable-global-linearizable"
    }
  });
  const calls: RpcCall[] = [];
  store.runJanitorRpc = async (input): Promise<number | Record<string, number | string | boolean>> => {
    calls.push({ step: input.step, dryRun: input.dryRun, cutoff: input.cutoff, coverageHash: input.coverageHash });
    if (!input.dryRun) return input.step === "bench" ? { bench_latency_spans: 4 } : 1;
    if (input.step === "bench") {
      return {
        eligible_rows: options.benchEligibleRows ?? 4,
        pinned_rows: 1,
        blocked_rows: 0,
        rollup_groups: options.rollupGroups ?? 8,
        coverage_hash: HASHES.bench
      };
    }
    return { eligible_rows: 1, coverage_hash: HASHES[input.step] };
  };
  return { store, calls };
}

function benchItem(items: readonly LifecyclePlanItem[]): LifecyclePlanItem {
  return items.find((item) => item.metadata?.databaseStep === "bench")!;
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date(NOW));
});

afterEach(() => vi.useRealTimers());

describe("bench purge valve — runJanitorOnStore", () => {
  // The default is `blocked` (operator decision 2026-07-26): the SQL compaction layer is wired
  // but writes ~8 metric_snapshots rows per rollup group at the current grain, so an unopted
  // caller must never reach it. A caller that says nothing gets bench refused — and only bench.
  it("defaults to blocked: an unopted caller loses bench and keeps the other three steps", async () => {
    const { store, calls } = sqlStore();

    const result = await runJanitorOnStore(store, { ...SCOPE, ...SYSTEM_INPUT, now: NOW });

    expect(calls.map((call) => call.step)).toEqual(["policy", "events", "enrollments"]);
    expect(result.steps.find((step) => step.step === "bench")?.result)
      .toEqual({ blocked: BENCH_PURGE_OPERATOR_BLOCKED });
    for (const step of ["policy", "events", "enrollments"] as const) {
      expect(result.steps.find((report) => report.step === step)?.result)
        .toMatchObject({ eligible_rows: 1, coverage_hash: HASHES[step] });
    }
  });

  it("runs all four steps only when the caller explicitly opts into coverage-gated", async () => {
    const { store, calls } = sqlStore();

    const result = await runJanitorOnStore(store, {
      ...SCOPE,
      ...SYSTEM_INPUT,
      benchPurge: "coverage-gated",
      now: NOW
    });

    expect(calls.map((call) => call.step)).toEqual(["policy", "bench", "events", "enrollments"]);
    expect(result.steps.find((step) => step.step === "bench")?.result)
      .toMatchObject({ rollup_groups: 8, coverage_hash: HASHES.bench });
  });

  it("refuses only bench when the operator sets benchPurge: blocked, leaving the other three alive", async () => {
    const { store, calls } = sqlStore();

    const result = await runJanitorOnStore(store, {
      ...SCOPE,
      ...SYSTEM_INPUT,
      benchPurge: "blocked",
      now: NOW
    });

    expect(calls.map((call) => call.step)).toEqual(["policy", "events", "enrollments"]);
    expect(result.steps.find((step) => step.step === "bench")?.result)
      .toEqual({ blocked: BENCH_PURGE_OPERATOR_BLOCKED });
    for (const step of ["policy", "events", "enrollments"] as const) {
      expect(result.steps.find((report) => report.step === step)?.result)
        .toMatchObject({ eligible_rows: 1, coverage_hash: HASHES[step] });
    }
  });

  it("keeps the authority boundary ahead of the bench valve so a block never masks it", async () => {
    const { store, calls } = sqlStore();

    const result = await runJanitorOnStore(store, {
      ...SCOPE,
      authority: { kind: "tenant-lifecycle" },
      benchPurge: "blocked",
      now: NOW
    });

    expect(calls).toEqual([]);
    expect(result.steps.slice(0, 4).map((step) => step.result)).toEqual(
      Array.from({ length: 4 }, () => ({ blocked: "system-maintenance-authority-required" }))
    );
  });

  it("reports backend-has-no-sql rather than a bench block when there is no SQL to refuse", async () => {
    const store = new InMemoryHubStore(createDemoDataset());

    const result = await runJanitorOnStore(store, {
      ...SCOPE,
      ...SYSTEM_INPUT,
      benchPurge: "blocked",
      now: NOW
    });

    expect(result.steps.find((step) => step.step === "bench")?.result)
      .toEqual({ skipped: "backend-has-no-sql" });
  });

  it("receipts the refused bench step like any other step", async () => {
    const { store } = sqlStore();

    const result = await runJanitorOnStore(store, {
      ...SCOPE,
      ...SYSTEM_INPUT,
      benchPurge: "blocked",
      now: NOW
    });

    const bench = result.steps.find((step) => step.step === "bench")!;
    expect(bench.receipt.toolName).toBe("hub_janitor_bench");
    expect(bench.receipt.metadata).toMatchObject({
      lifecycleAuthority: "system-maintenance",
      lifecycleAuthorityId: SYSTEM.authorityId
    });
  });

  it("rejects an unknown benchPurge mode before minting any receipt", async () => {
    const { store } = sqlStore();
    const before = store.snapshot().receipts.length;

    await expect(runJanitorOnStore(store, {
      ...SCOPE,
      ...SYSTEM_INPUT,
      benchPurge: "yolo" as BenchPurgeMode,
      now: NOW
    })).rejects.toThrow(/benchPurge must be "coverage-gated" or "blocked"/);
    expect(store.snapshot().receipts).toHaveLength(before);
  });
});

describe("bench purge valve — planJanitorOnStore", () => {
  it("defaults to blocked on the plan/freeze path too, with the other three items still applyable", async () => {
    const { store, calls } = sqlStore();

    const { plan } = await planJanitorOnStore(store, {
      ...SCOPE,
      ...SYSTEM_INPUT,
      now: NOW,
      idempotencyKey: "bench-valve-plan-default"
    });

    expect(calls.map((call) => call.step)).toEqual(["policy", "events", "enrollments"]);
    expect(benchItem(plan.items)).toMatchObject({
      applyEnabled: false,
      metadata: {
        benchPurgeMode: "blocked",
        benchPurgeRefused: BENCH_PURGE_OPERATOR_BLOCKED,
        applyBlock: BENCH_PURGE_OPERATOR_BLOCKED
      }
    });
    for (const step of ["policy", "events", "enrollments"] as const) {
      expect(plan.items.find((item) => item.metadata?.databaseStep === step))
        .toMatchObject({ applyEnabled: true });
    }
  });

  it("mirrors the apply loop: the plan/freeze path refuses bench under the same option", async () => {
    const { store, calls } = sqlStore();

    const { plan } = await planJanitorOnStore(store, {
      ...SCOPE,
      ...SYSTEM_INPUT,
      benchPurge: "blocked",
      now: NOW,
      idempotencyKey: "bench-valve-plan-blocked"
    });

    expect(calls.map((call) => call.step)).toEqual(["policy", "events", "enrollments"]);
    const bench = benchItem(plan.items);
    expect(bench).toMatchObject({
      applyEnabled: false,
      metadata: {
        benchPurgeMode: "blocked",
        benchPurgeRefused: BENCH_PURGE_OPERATOR_BLOCKED,
        applyBlock: BENCH_PURGE_OPERATOR_BLOCKED,
        result: { blocked: BENCH_PURGE_OPERATOR_BLOCKED }
      }
    });
    for (const step of ["policy", "events", "enrollments"] as const) {
      expect(plan.items.find((item) => item.metadata?.databaseStep === step))
        .toMatchObject({ applyEnabled: true });
    }
  });

  it("shows canonical bench candidates as blocked while the default purge valve is closed", async () => {
    const { store, calls } = sqlStore();
    store.snapshot().benchLatencySpans.push(
      ...payingCohort("span_old"),
      latencySpan("span_pinned", {
        projectId: "proj_serai",
        metadata: { releaseEvidence: true }
      }),
      latencySpan("span_recent", {
        projectId: "proj_serai",
        at: "2026-07-20T10:15:00.000Z"
      })
    );

    const { plan } = await planJanitorOnStore(store, {
      ...SCOPE,
      ...SYSTEM_INPUT,
      now: NOW,
      idempotencyKey: "bench-valve-visible-blocked-candidates"
    });

    expect(calls.some((call) => call.step === "bench")).toBe(false);
    expect(benchItem(plan.items)).toMatchObject({
      candidateIds: payingCohortIds("span_old"),
      blockedCandidateIds: payingCohortIds("span_old"),
      eligibleRows: PAYING_COHORT_SIZE,
      applyEnabled: false,
      metadata: {
        benchPurgeMode: "blocked",
        benchPurgeRefused: BENCH_PURGE_OPERATOR_BLOCKED,
        pinnedCandidateIds: ["span_pinned"],
        // One hourly + one daily rollup for the single cohort: the coarse grain collapses the
        // whole cohort into two groups instead of one pair per (unitName, tool, experiment).
        compactionRollupIds: [
          expect.stringMatching(/^bench-rollup:/),
          expect.stringMatching(/^bench-rollup:/)
        ]
      }
    });
    expect(benchItem(plan.items).metadata?.compactionRollupIds).toHaveLength(2);
  });

  it("never materialises a rollup for a cohort too small to pay for its own metric rows", async () => {
    // One span below the bar. Summarising it would write 16 permanent metric_snapshots rows to
    // retire 16 raw rows — a "compaction" that never shrinks anything. The planner must emit no
    // rollup at all and leave the rows visible as blocked rather than pretend they are covered.
    const { store } = sqlStore();
    store.snapshot().benchLatencySpans.push(
      ...payingCohort("span_small").slice(0, PAYING_COHORT_SIZE - 1)
    );

    const { plan } = await planJanitorOnStore(store, {
      ...SCOPE,
      ...SYSTEM_INPUT,
      benchPurge: "coverage-gated",
      now: NOW,
      idempotencyKey: "bench-valve-sub-cost-cohort"
    });

    const item = benchItem(plan.items);
    expect(item.metadata?.compactionRollupIds).toEqual([]);
    expect(item.blockedCandidateIds).toEqual(payingCohortIds("span_small").slice(0, PAYING_COHORT_SIZE - 1));
    expect(item.applyEnabled).toBe(false);
  });

  it("makes canonical bench candidates actionable only after explicit coverage-gated opt-in", async () => {
    const { store, calls } = sqlStore({ benchEligibleRows: PAYING_COHORT_SIZE, rollupGroups: 2 });
    store.snapshot().benchLatencySpans.push(...payingCohort("span_old"));

    const { plan } = await planJanitorOnStore(store, {
      ...SCOPE,
      ...SYSTEM_INPUT,
      benchPurge: "coverage-gated",
      now: NOW,
      idempotencyKey: "bench-valve-visible-actionable-candidates"
    });

    expect(calls.some((call) => call.step === "bench" && call.dryRun)).toBe(true);
    expect(benchItem(plan.items)).toMatchObject({
      candidateIds: payingCohortIds("span_old"),
      blockedCandidateIds: [],
      eligibleRows: PAYING_COHORT_SIZE,
      applyEnabled: true,
      metadata: {
        benchPurgeMode: "coverage-gated",
        coverageHash: HASHES.bench,
        pinnedCandidateIds: []
      }
    });
  });

  // The three tests below are about the coverage-gated grade of proof, so they have to ask for
  // that mode by name now that `blocked` is the default — otherwise they would only ever assert
  // the kill-switch and the coverage logic would go untested.
  it("blocks bench when the backend claims a coverage hash but materialised no rollup group", async () => {
    const { store } = sqlStore({ rollupGroups: 0 });

    const { plan } = await planJanitorOnStore(store, {
      ...SCOPE,
      ...SYSTEM_INPUT,
      benchPurge: "coverage-gated",
      now: NOW,
      idempotencyKey: "bench-valve-unproven"
    });

    expect(benchItem(plan.items)).toMatchObject({
      applyEnabled: false,
      metadata: {
        rollupGroups: 0,
        benchPurgeRefused: BENCH_ROLLUP_COVERAGE_UNPROVEN,
        applyBlock: BENCH_ROLLUP_COVERAGE_UNPROVEN
      }
    });
  });

  it("does not demand a rollup group when there are no eligible rows to lose", async () => {
    const { store } = sqlStore({ rollupGroups: 0, benchEligibleRows: 0 });

    const { plan } = await planJanitorOnStore(store, {
      ...SCOPE,
      ...SYSTEM_INPUT,
      benchPurge: "coverage-gated",
      now: NOW,
      idempotencyKey: "bench-valve-empty-window"
    });

    const bench = benchItem(plan.items);
    expect(bench.applyEnabled).toBe(true);
    expect(bench.metadata?.benchPurgeRefused).toBeUndefined();
  });

  it("lets a proven rollup layer through with a frozen selector", async () => {
    const { store } = sqlStore();

    const { plan } = await planJanitorOnStore(store, {
      ...SCOPE,
      ...SYSTEM_INPUT,
      benchPurge: "coverage-gated",
      now: NOW,
      idempotencyKey: "bench-valve-proven"
    });

    const bench = benchItem(plan.items);
    expect(bench).toMatchObject({
      applyEnabled: true,
      metadata: { coverageHash: HASHES.bench, rollupGroups: 8, benchPurgeMode: "coverage-gated" }
    });
    expect(bench.metadata?.applyBlock).toBeUndefined();
  });
});

describe("bench purge valve — reporting path", () => {
  it("settles a refused bench entry as blocked, never as a succeeded zero-row purge", async () => {
    const { store, calls } = sqlStore();
    const { plan } = await planJanitorOnStore(store, {
      ...SCOPE,
      ...SYSTEM_INPUT,
      benchPurge: "blocked",
      now: NOW,
      idempotencyKey: "bench-valve-execution"
    });

    const { execution } = await applyJanitorPlanOnStore(store, {
      ...SCOPE,
      trustedSystemMaintenanceActorId: SCOPE.actorId,
      planId: plan.id,
      planHash: plan.hash,
      now: NOW
    });

    const benchResult = execution.items.find((item) => item.registryId === "table:bench_latency_spans")!;
    expect(benchResult).toMatchObject({ deleted: 0, compacted: 0, failed: 0 });
    expect(benchResult.blocked).toBeGreaterThanOrEqual(1);
    expect(execution.totals.blocked).toBeGreaterThanOrEqual(1);
    expect(execution.status).toBe("partial");
    expect(calls.filter((call) => call.step === "bench")).toEqual([]);
    expect(calls.filter((call) => !call.dryRun).map((call) => call.step))
      .toEqual(["policy", "events", "enrollments"]);
  });

  it("records a refused bench plan as blocked in metric_snapshots, not as a clean zero", async () => {
    const { store } = sqlStore();

    const { plan } = await planJanitorOnStore(store, {
      ...SCOPE,
      ...SYSTEM_INPUT,
      benchPurge: "blocked",
      now: NOW,
      idempotencyKey: "bench-valve-plan-metrics"
    });

    const forBench = (metricKey: string) => (store.snapshot().metricSnapshots ?? []).filter((snapshot) =>
      snapshot.runRef === plan.id &&
      snapshot.metricKey === metricKey &&
      snapshot.dims.registryId === "table:bench_latency_spans"
    );

    // The refusal never learned a row count, so eligible_rows stays 0 — which is exactly
    // why blocked_rows has to be non-zero, or the pair reads as "nothing to purge".
    expect(forBench("lifecycle.entry.eligible_rows").map((snapshot) => snapshot.value)).toEqual([0]);
    expect(forBench("lifecycle.entry.blocked_rows").map((snapshot) => snapshot.value)).toEqual([1]);
    expect(forBench("lifecycle.entry.refused")).toHaveLength(1);
    expect(forBench("lifecycle.entry.refused")[0]?.dims)
      .toMatchObject({ reason: BENCH_PURGE_OPERATOR_BLOCKED });
  });

  it("leaves an unrefused entry's plan metrics untouched by the refusal accounting", async () => {
    const { store } = sqlStore();

    // "Unrefused" only exists under coverage-gated with a proven rollup; the default posture
    // refuses bench, which is the sibling case asserted directly above.
    const { plan } = await planJanitorOnStore(store, {
      ...SCOPE,
      ...SYSTEM_INPUT,
      benchPurge: "coverage-gated",
      now: NOW,
      idempotencyKey: "bench-valve-plan-metrics-clean"
    });

    const snapshots = (store.snapshot().metricSnapshots ?? []).filter((snapshot) => snapshot.runRef === plan.id);
    expect(snapshots.filter((snapshot) => snapshot.metricKey === "lifecycle.entry.refused")).toEqual([]);
    for (const registryId of ["table:bench_latency_spans", "table:policy_decision_events"]) {
      expect(
        snapshots
          .filter((snapshot) =>
            snapshot.metricKey === "lifecycle.entry.blocked_rows" && snapshot.dims.registryId === registryId
          )
          .map((snapshot) => snapshot.value)
      ).toEqual([0]);
    }
  });

  it("does not inflate blocked counts for steps that were merely skipped for lack of SQL", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const { plan } = await planJanitorOnStore(store, {
      ...SCOPE,
      authority: { kind: "tenant-lifecycle" },
      now: NOW,
      idempotencyKey: "bench-valve-no-sql"
    });

    const { execution } = await applyJanitorPlanOnStore(store, {
      ...SCOPE,
      planId: plan.id,
      planHash: plan.hash,
      now: NOW
    });

    expect(execution.items.find((item) => item.registryId === "table:bench_latency_spans"))
      .toMatchObject({ deleted: 0, blocked: 0, failed: 0 });
  });
});
