import { afterEach, describe, expect, it, vi } from "vitest";
import {
  LIFECYCLE_DEFAULT_SEVEN_DAY_GROWTH_BUDGET_PCT,
  LIFECYCLE_LOGICAL_BYTES_METRIC_KEY,
  buildLifecycleCostSnapshotMetrics,
  lifecycleDurableRegistryIds,
  type LifecycleCostSnapshotPriorSample,
  type LifecycleRelationCostRow
} from "../src/data-lifecycle/cost-snapshot.js";
import {
  lifecycleCostSnapshotPriorSamples,
  lifecycleEntryHealthFromCostSnapshot
} from "../src/data-lifecycle/health.js";
import {
  LIFECYCLE_DROP_REGRESSION_METRIC_KEYS,
  appendMetricSnapshots,
  evaluateMetricSnapshotRegressions
} from "../src/metric-snapshots.js";
import { createDemoDataset } from "../src/fixtures.js";
import { InMemoryHubStore } from "../src/store.js";
import { Q10_RELATIONS_FIXTURE } from "./fixtures/q10-relations.js";

const CAPTURED_AT = "2026-08-24T00:00:00.000Z";
const SCOPE = { workspaceId: "ws_demo", projectId: "proj_serai" };

function valueOf(
  result: { rows: readonly { metricKey: string; dims?: Record<string, unknown>; value: number }[] },
  metricKey: string,
  registryId: string
): number | undefined {
  return result.rows.find((row) => row.metricKey === metricKey && row.dims?.registryId === registryId)?.value;
}

function skipReason(
  result: { skipped: readonly { metricKey: string; dims: Record<string, unknown>; reason: string }[] },
  metricKey: string,
  registryId: string
): string | undefined {
  return result.skipped.find((row) => row.metricKey === metricKey && row.dims.registryId === registryId)?.reason;
}

function baseline(registryId: string, logicalBytes: number, recordedAt: string): LifecycleCostSnapshotPriorSample {
  return { registryId, logicalBytes, recordedAt };
}

afterEach(() => vi.useRealTimers());

describe("buildLifecycleCostSnapshotMetrics", () => {
  it("emits one relation-dimensioned record per key from a governed Q10 page", () => {
    const result = buildLifecycleCostSnapshotMetrics({
      rows: Q10_RELATIONS_FIXTURE,
      capturedAt: CAPTURED_AT
    });

    expect(valueOf(result, "lifecycle.entry.rows", "table:hook_events")).toBe(412_000);
    expect(valueOf(result, LIFECYCLE_LOGICAL_BYTES_METRIC_KEY, "table:hook_events")).toBe(106_225_664);
    expect(valueOf(result, "lifecycle.entry.growth_budget_pct", "table:hook_events"))
      .toBe(LIFECYCLE_DEFAULT_SEVEN_DAY_GROWTH_BUDGET_PCT);
    // Every record is keyed by relation, never by tenant: that is the whole point of the shape.
    for (const row of result.rows) {
      expect(Object.keys(row.dims ?? {})).toEqual(["registryId"]);
      expect(String(row.dims?.registryId)).toMatch(/^table:/);
      expect(row.recordedAt).toBe(CAPTURED_AT);
    }
    // Exactly one record per (relation, key).
    const keys = result.rows.map((row) => `${String(row.dims?.registryId)}|${row.metricKey}`);
    expect(new Set(keys).size).toBe(keys.length);
  });

  it("coerces string-encoded bigints the Management API returns", () => {
    const result = buildLifecycleCostSnapshotMetrics({
      rows: Q10_RELATIONS_FIXTURE,
      capturedAt: CAPTURED_AT
    });
    expect(valueOf(result, "lifecycle.entry.rows", "table:tool_call_receipts")).toBe(88_000);
    expect(valueOf(result, LIFECYCLE_LOGICAL_BYTES_METRIC_KEY, "table:tool_call_receipts")).toBe(25_591_808);
  });

  it("falls back from a zero live-row statistic to a positive estimate", () => {
    const result = buildLifecycleCostSnapshotMetrics({
      rows: [{
        relation_name: "hook_events",
        relation_schema: "public",
        relation_kind: "r",
        n_live_tup: 0,
        estimated_rows: 37,
        total_bytes: 1_000
      }],
      capturedAt: CAPTURED_AT
    });

    expect(valueOf(result, "lifecycle.entry.rows", "table:hook_events")).toBe(37);
    expect(result.relations).toContainEqual(expect.objectContaining({
      registryId: "table:hook_events",
      rows: 37
    }));
  });

  it("keeps a positive live-row statistic authoritative over its estimate", () => {
    const result = buildLifecycleCostSnapshotMetrics({
      rows: [{
        relation_name: "hook_events",
        relation_schema: "public",
        relation_kind: "r",
        n_live_tup: 12,
        estimated_rows: 37,
        total_bytes: 1_000
      }],
      capturedAt: CAPTURED_AT
    });

    expect(valueOf(result, "lifecycle.entry.rows", "table:hook_events")).toBe(12);
    expect(result.relations).toContainEqual(expect.objectContaining({
      registryId: "table:hook_events",
      rows: 12
    }));
  });

  it("keeps an unclassified relation visible but refuses to invent a growth budget for it", () => {
    const result = buildLifecycleCostSnapshotMetrics({
      rows: Q10_RELATIONS_FIXTURE,
      capturedAt: CAPTURED_AT
    });
    expect(lifecycleDurableRegistryIds().has("table:zz_shadow_ledger")).toBe(false);
    expect(valueOf(result, "lifecycle.entry.rows", "table:zz_shadow_ledger")).toBe(9_100);
    expect(valueOf(result, "lifecycle.entry.growth_budget_pct", "table:zz_shadow_ledger")).toBeUndefined();
    expect(skipReason(result, "lifecycle.entry.growth_budget_pct", "table:zz_shadow_ledger"))
      .toMatch(/does not classify this relation/);
    expect(result.relations.find((relation) => relation.registryId === "table:zz_shadow_ledger"))
      .toMatchObject({ registered: false, growthBudgetPct: undefined });
    expect(result.relations.find((relation) => relation.registryId === "table:hook_events"))
      .toMatchObject({ registered: true });
  });

  it("skips an unmeasured value with a reason instead of writing a zero", () => {
    const result = buildLifecycleCostSnapshotMetrics({
      rows: Q10_RELATIONS_FIXTURE,
      capturedAt: CAPTURED_AT
    });
    expect(valueOf(result, "lifecycle.entry.rows", "table:agent_heartbeats")).toBeUndefined();
    expect(valueOf(result, LIFECYCLE_LOGICAL_BYTES_METRIC_KEY, "table:agent_heartbeats")).toBeUndefined();
    expect(skipReason(result, "lifecycle.entry.rows", "table:agent_heartbeats"))
      .toMatch(/neither n_live_tup nor a non-negative reltuples/);
    expect(skipReason(result, LIFECYCLE_LOGICAL_BYTES_METRIC_KEY, "table:agent_heartbeats"))
      .toMatch(/neither total_bytes nor table_bytes/);
    // The only record the unmeasured relation may carry is its policy budget. Every MEASURED key
    // is absent rather than zero-filled — a fabricated zero is how a growth alarm goes quiet.
    expect(result.rows
      .filter((row) => row.dims?.registryId === "table:agent_heartbeats")
      .map((row) => row.metricKey)).toEqual(["lifecycle.entry.growth_budget_pct"]);
    expect(result.relations.find((relation) => relation.registryId === "table:agent_heartbeats"))
      .toMatchObject({ rows: undefined, logicalBytes: undefined, sevenDayGrowthPct: undefined });
  });

  it("classifies sequences and child partitions out with an explicit reason", () => {
    const result = buildLifecycleCostSnapshotMetrics({
      rows: Q10_RELATIONS_FIXTURE,
      capturedAt: CAPTURED_AT
    });
    expect(skipReason(result, "lifecycle.entry.rows", "table:waitlist_signups_seq"))
      .toMatch(/sequences hold no lifecycle rows/);
    expect(skipReason(result, "lifecycle.entry.rows", "table:hook_events_2026_08"))
      .toMatch(/classified through their parent relation/);
    expect(result.relations.map((relation) => relation.registryId)).not.toContain("table:hook_events_2026_08");
  });

  it("computes the seven-day derivative and headroom against an exact baseline", () => {
    const result = buildLifecycleCostSnapshotMetrics({
      rows: [{ relation_name: "hook_events", relation_schema: "public", relation_kind: "r", n_live_tup: 10, total_bytes: 125 }],
      capturedAt: CAPTURED_AT,
      growthBudgetPct: 5,
      priorSamples: [baseline("table:hook_events", 100, "2026-08-17T00:00:00.000Z")]
    });
    expect(valueOf(result, "lifecycle.entry.seven_day_growth_pct", "table:hook_events")).toBe(25);
    expect(valueOf(result, "lifecycle.entry.growth_headroom_pct", "table:hook_events")).toBe(-20);
  });

  it("normalises an off-nominal baseline gap to the nominal period", () => {
    // 3.5 days elapsed, +10%: a seven-day figure of +20%, not a raw +10% compared to a 7d budget.
    const result = buildLifecycleCostSnapshotMetrics({
      rows: [{ relation_name: "hook_events", relation_schema: "public", relation_kind: "r", n_live_tup: 1, total_bytes: 110 }],
      capturedAt: CAPTURED_AT,
      baselineToleranceFraction: 0.5,
      priorSamples: [baseline("table:hook_events", 100, "2026-08-20T12:00:00.000Z")]
    });
    expect(valueOf(result, "lifecycle.entry.seven_day_growth_pct", "table:hook_events")).toBe(20);
  });

  it("reports a shrinking relation as a negative derivative rather than clamping it", () => {
    const result = buildLifecycleCostSnapshotMetrics({
      rows: [{ relation_name: "hook_events", relation_schema: "public", relation_kind: "r", n_live_tup: 1, total_bytes: 60 }],
      capturedAt: CAPTURED_AT,
      growthBudgetPct: 5,
      priorSamples: [baseline("table:hook_events", 100, "2026-08-17T00:00:00.000Z")]
    });
    expect(valueOf(result, "lifecycle.entry.seven_day_growth_pct", "table:hook_events")).toBe(-40);
    expect(valueOf(result, "lifecycle.entry.growth_headroom_pct", "table:hook_events")).toBe(45);
  });

  it("computes the daily derivative independently of the seven-day one", () => {
    const result = buildLifecycleCostSnapshotMetrics({
      rows: [{ relation_name: "hook_events", relation_schema: "public", relation_kind: "r", n_live_tup: 1, total_bytes: 110 }],
      capturedAt: CAPTURED_AT,
      priorSamples: [
        baseline("table:hook_events", 100, "2026-08-23T00:00:00.000Z"),
        baseline("table:hook_events", 50, "2026-08-17T00:00:00.000Z")
      ]
    });
    expect(valueOf(result, "lifecycle.entry.daily_growth_pct", "table:hook_events")).toBe(10);
    expect(valueOf(result, "lifecycle.entry.seven_day_growth_pct", "table:hook_events")).toBe(120);
  });

  it.each([
    {
      label: "no baseline at all",
      samples: [] as LifecycleCostSnapshotPriorSample[],
      reason: /no logical_bytes baseline within/
    },
    {
      label: "a baseline outside tolerance",
      samples: [baseline("table:hook_events", 100, "2026-08-14T00:00:00.000Z")],
      reason: /no logical_bytes baseline within/
    },
    {
      label: "a zero baseline",
      samples: [baseline("table:hook_events", 0, "2026-08-17T00:00:00.000Z")],
      reason: /baseline is zero/
    },
    {
      label: "a baseline recorded after the snapshot",
      samples: [baseline("table:hook_events", 100, "2026-08-31T00:00:00.000Z")],
      reason: /no logical_bytes baseline within/
    }
  ])("refuses a seven-day derivative built on $label", ({ samples, reason }) => {
    const result = buildLifecycleCostSnapshotMetrics({
      rows: [{ relation_name: "hook_events", relation_schema: "public", relation_kind: "r", n_live_tup: 1, total_bytes: 110 }],
      capturedAt: CAPTURED_AT,
      priorSamples: samples
    });
    expect(valueOf(result, "lifecycle.entry.seven_day_growth_pct", "table:hook_events")).toBeUndefined();
    expect(skipReason(result, "lifecycle.entry.seven_day_growth_pct", "table:hook_events")).toMatch(reason);
    // Headroom must go with it: a budget minus an unknown is not the budget.
    expect(valueOf(result, "lifecycle.entry.growth_headroom_pct", "table:hook_events")).toBeUndefined();
  });

  it("prefers the sample closest to the seven-day mark when several are in tolerance", () => {
    const result = buildLifecycleCostSnapshotMetrics({
      rows: [{ relation_name: "hook_events", relation_schema: "public", relation_kind: "r", n_live_tup: 1, total_bytes: 100 }],
      capturedAt: CAPTURED_AT,
      priorSamples: [
        baseline("table:hook_events", 999, "2026-08-16T00:00:00.000Z"),
        baseline("table:hook_events", 100, "2026-08-17T00:00:00.000Z"),
        baseline("table:hook_events", 888, "2026-08-18T00:00:00.000Z")
      ]
    });
    expect(valueOf(result, "lifecycle.entry.seven_day_growth_pct", "table:hook_events")).toBe(0);
  });

  it("does not read another relation's baseline", () => {
    const result = buildLifecycleCostSnapshotMetrics({
      rows: [{ relation_name: "hook_events", relation_schema: "public", relation_kind: "r", n_live_tup: 1, total_bytes: 200 }],
      capturedAt: CAPTURED_AT,
      priorSamples: [baseline("table:tool_call_receipts", 100, "2026-08-17T00:00:00.000Z")]
    });
    expect(valueOf(result, "lifecycle.entry.seven_day_growth_pct", "table:hook_events")).toBeUndefined();
  });

  it.each([
    { growth: 5, budget: 5, headroom: 0, label: "exactly at budget" },
    { growth: 5.0001, budget: 5, headroom: -0.0001, label: "a hair over budget" }
  ])("keeps the $label boundary exact", ({ growth, budget, headroom }) => {
    const result = buildLifecycleCostSnapshotMetrics({
      rows: [{ relation_name: "hook_events", relation_schema: "public", relation_kind: "r", n_live_tup: 1, total_bytes: 100 * (1 + growth / 100) }],
      capturedAt: CAPTURED_AT,
      growthBudgetPct: budget,
      priorSamples: [baseline("table:hook_events", 100, "2026-08-17T00:00:00.000Z")]
    });
    expect(valueOf(result, "lifecycle.entry.seven_day_growth_pct", "table:hook_events")).toBeCloseTo(growth, 4);
    expect(valueOf(result, "lifecycle.entry.growth_headroom_pct", "table:hook_events")).toBeCloseTo(headroom, 4);
  });

  it("honours a per-relation growth budget override", () => {
    const result = buildLifecycleCostSnapshotMetrics({
      rows: Q10_RELATIONS_FIXTURE,
      capturedAt: CAPTURED_AT,
      growthBudgetPct: 5,
      growthBudgetPctByRegistryId: { "table:hook_events": 40 }
    });
    expect(valueOf(result, "lifecycle.entry.growth_budget_pct", "table:hook_events")).toBe(40);
    expect(valueOf(result, "lifecycle.entry.growth_budget_pct", "table:metric_snapshots")).toBe(5);
  });

  it("returns nothing at all for an empty page", () => {
    const result = buildLifecycleCostSnapshotMetrics({ rows: [], capturedAt: CAPTURED_AT });
    expect(result.rows).toEqual([]);
    expect(result.skipped).toEqual([]);
    expect(result.relations).toEqual([]);
    expect(result.coverage).toEqual({
      observedRows: 0,
      observedRelations: 0,
      totalRelations: null,
      complete: false
    });
  });

  it("refuses to claim coverage when the caller under-paged", () => {
    const complete = buildLifecycleCostSnapshotMetrics({ rows: Q10_RELATIONS_FIXTURE, capturedAt: CAPTURED_AT });
    expect(complete.coverage).toMatchObject({ observedRows: 7, totalRelations: 7, complete: true });

    const partial = buildLifecycleCostSnapshotMetrics({
      rows: Q10_RELATIONS_FIXTURE.slice(0, 3),
      capturedAt: CAPTURED_AT
    });
    expect(partial.coverage).toMatchObject({ observedRows: 3, totalRelations: 7, complete: false });
  });

  it("drops a relation repeated across pages instead of double counting it", () => {
    const result = buildLifecycleCostSnapshotMetrics({
      rows: [...Q10_RELATIONS_FIXTURE, Q10_RELATIONS_FIXTURE[0]!],
      capturedAt: CAPTURED_AT
    });
    expect(result.coverage.observedRows).toBe(7);
    expect(result.rows.filter((row) =>
      row.dims?.registryId === "table:hook_events" && row.metricKey === "lifecycle.entry.rows")).toHaveLength(1);
    expect(skipReason(result, "lifecycle.entry.rows", "table:hook_events"))
      .toMatch(/appeared more than once/);
  });

  it("ignores a relation outside the public schema", () => {
    const result = buildLifecycleCostSnapshotMetrics({
      rows: [{ relation_name: "hook_events", relation_schema: "auth", relation_kind: "r", n_live_tup: 5, total_bytes: 10 }],
      capturedAt: CAPTURED_AT
    });
    expect(result.rows).toEqual([]);
    expect(result.skipped[0]?.reason).toMatch(/schema auth/);
  });

  it("names a row that carries no relation_name instead of dropping it silently", () => {
    const result = buildLifecycleCostSnapshotMetrics({
      rows: [{ relation_schema: "public", relation_kind: "r", n_live_tup: 5 } as LifecycleRelationCostRow],
      capturedAt: CAPTURED_AT
    });
    expect(result.skipped).toEqual([{
      metricKey: "lifecycle.entry.rows",
      dims: { rowIndex: 0 },
      reason: "the cost snapshot row carries no relation_name"
    }]);
  });

  it("falls back to table_bytes + indexes_bytes when total_bytes is absent", () => {
    const result = buildLifecycleCostSnapshotMetrics({
      rows: [{
        relation_name: "hook_events",
        relation_schema: "public",
        relation_kind: "r",
        n_live_tup: 1,
        table_bytes: 1_000,
        indexes_bytes: 500
      }],
      capturedAt: CAPTURED_AT
    });
    expect(valueOf(result, LIFECYCLE_LOGICAL_BYTES_METRIC_KEY, "table:hook_events")).toBe(1_500);
  });

  it("orders records deterministically by relation then key", () => {
    const first = buildLifecycleCostSnapshotMetrics({ rows: Q10_RELATIONS_FIXTURE, capturedAt: CAPTURED_AT });
    const shuffled = buildLifecycleCostSnapshotMetrics({
      rows: [...Q10_RELATIONS_FIXTURE].reverse(),
      capturedAt: CAPTURED_AT
    });
    expect(shuffled.rows.map((row) => `${String(row.dims?.registryId)}|${row.metricKey}`))
      .toEqual(first.rows.map((row) => `${String(row.dims?.registryId)}|${row.metricKey}`));
    expect(shuffled.relations.map((relation) => relation.registryId))
      .toEqual(first.relations.map((relation) => relation.registryId));
  });

  it.each([
    { field: "capturedAt", options: { rows: [], capturedAt: "not-a-date" }, message: /capturedAt must be an ISO timestamp/ },
    { field: "growthBudgetPct", options: { rows: [], capturedAt: CAPTURED_AT, growthBudgetPct: Number.NaN }, message: /growthBudgetPct must be finite/ },
    { field: "baselineToleranceFraction", options: { rows: [], capturedAt: CAPTURED_AT, baselineToleranceFraction: -1 }, message: /baselineToleranceFraction must be a non-negative number/ }
  ])("fails loudly on an invalid $field", ({ options, message }) => {
    expect(() => buildLifecycleCostSnapshotMetrics(options)).toThrow(message);
  });

  it("normalises capturedAt to an ISO instant on every record", () => {
    const result = buildLifecycleCostSnapshotMetrics({
      rows: Q10_RELATIONS_FIXTURE,
      capturedAt: "2026-08-24T00:00:00+00:00",
      runRef: "db-cost-snapshot-run"
    });
    expect(result.capturedAt).toBe(CAPTURED_AT);
    expect(result.rows.every((row) => row.recordedAt === CAPTURED_AT && row.runRef === "db-cost-snapshot-run")).toBe(true);
  });
});

describe("cost snapshot round trip through the metric store", () => {
  it("survives append and read-back as the next snapshot's baseline", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-08-17T00:00:00.000Z"));
    const store = new InMemoryHubStore(createDemoDataset());

    const week1 = buildLifecycleCostSnapshotMetrics({
      rows: [{ relation_name: "hook_events", relation_schema: "public", relation_kind: "r", n_live_tup: 100, total_bytes: 1_000_000 }],
      capturedAt: "2026-08-17T00:00:00.000Z"
    });
    appendMetricSnapshots(store, SCOPE, week1.rows);

    const priorSamples = lifecycleCostSnapshotPriorSamples(store.snapshot(), SCOPE);
    expect(priorSamples).toContainEqual({
      registryId: "table:hook_events",
      logicalBytes: 1_000_000,
      recordedAt: "2026-08-17T00:00:00.000Z"
    });

    vi.setSystemTime(new Date(CAPTURED_AT));
    const week2 = buildLifecycleCostSnapshotMetrics({
      rows: [{ relation_name: "hook_events", relation_schema: "public", relation_kind: "r", n_live_tup: 190, total_bytes: 1_300_000 }],
      capturedAt: CAPTURED_AT,
      priorSamples
    });
    expect(valueOf(week2, "lifecycle.entry.seven_day_growth_pct", "table:hook_events")).toBe(30);
    expect(valueOf(week2, "lifecycle.entry.growth_headroom_pct", "table:hook_events"))
      .toBe(LIFECYCLE_DEFAULT_SEVEN_DAY_GROWTH_BUDGET_PCT - 30);

    expect(lifecycleEntryHealthFromCostSnapshot(week2)).toEqual([{
      registryId: "table:hook_events",
      rows: 190,
      logicalBytes: 1_300_000,
      dailyGrowthPct: undefined,
      sevenDayGrowthPct: 30,
      growthBudgetPct: LIFECYCLE_DEFAULT_SEVEN_DAY_GROWTH_BUDGET_PCT,
      recordedAt: CAPTURED_AT,
      costRecordedAt: CAPTURED_AT
    }]);
  });

  it("catches shrinking growth headroom as a metric regression", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const week = (capturedAt: string, totalBytes: number, baselineBytes: number, baselineAt: string) =>
      buildLifecycleCostSnapshotMetrics({
        rows: [{ relation_name: "hook_events", relation_schema: "public", relation_kind: "r", n_live_tup: 1, total_bytes: totalBytes }],
        capturedAt,
        growthBudgetPct: 5,
        priorSamples: [baseline("table:hook_events", baselineBytes, baselineAt)]
      });
    // +2% one week (3pp of headroom left), then +9% the next (-4pp): 7pp of headroom given back.
    appendMetricSnapshots(store, SCOPE, week("2026-08-17T00:00:00.000Z", 102, 100, "2026-08-10T00:00:00.000Z").rows);
    appendMetricSnapshots(store, SCOPE, week("2026-08-24T00:00:00.000Z", 109, 100, "2026-08-17T00:00:00.000Z").rows);

    const regressions = evaluateMetricSnapshotRegressions(store.snapshot().metricSnapshots)
      .filter((regression) => regression.metricKey.startsWith("lifecycle."));
    expect(regressions).toEqual([expect.objectContaining({
      metricKey: "lifecycle.entry.growth_headroom_pct",
      dims: { registryId: "table:hook_events" },
      window: "7d",
      previous: 3,
      current: -4,
      drop: 7,
      threshold: 0
    })]);
    // Storage falling is reclaim working, so no lifecycle byte or row series is guarded for drops.
    expect(LIFECYCLE_DROP_REGRESSION_METRIC_KEYS).toEqual(["lifecycle.entry.growth_headroom_pct"]);
    expect(regressions.map((regression) => regression.metricKey))
      .not.toContain(LIFECYCLE_LOGICAL_BYTES_METRIC_KEY);
  });

  it("does not call reclaimed storage a regression", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const shrink = (capturedAt: string, totalBytes: number, baselineBytes: number, baselineAt: string) =>
      buildLifecycleCostSnapshotMetrics({
        rows: [{ relation_name: "hook_events", relation_schema: "public", relation_kind: "r", n_live_tup: 10, total_bytes: totalBytes }],
        capturedAt,
        growthBudgetPct: 5,
        priorSamples: [baseline("table:hook_events", baselineBytes, baselineAt)]
      });
    // Bytes fall week over week and headroom rises: exactly the shape a purge produces.
    appendMetricSnapshots(store, SCOPE, shrink("2026-08-17T00:00:00.000Z", 104, 100, "2026-08-10T00:00:00.000Z").rows);
    appendMetricSnapshots(store, SCOPE, shrink("2026-08-24T00:00:00.000Z", 52, 104, "2026-08-17T00:00:00.000Z").rows);

    expect(evaluateMetricSnapshotRegressions(store.snapshot().metricSnapshots)
      .filter((regression) => regression.metricKey.startsWith("lifecycle."))).toEqual([]);
  });

  it("lets the caller widen or override the headroom threshold", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const week = (capturedAt: string, totalBytes: number, baselineBytes: number, baselineAt: string) =>
      buildLifecycleCostSnapshotMetrics({
        rows: [{ relation_name: "hook_events", relation_schema: "public", relation_kind: "r", n_live_tup: 1, total_bytes: totalBytes }],
        capturedAt,
        growthBudgetPct: 5,
        priorSamples: [baseline("table:hook_events", baselineBytes, baselineAt)]
      });
    appendMetricSnapshots(store, SCOPE, week("2026-08-17T00:00:00.000Z", 101, 100, "2026-08-10T00:00:00.000Z").rows);
    appendMetricSnapshots(store, SCOPE, week("2026-08-24T00:00:00.000Z", 103, 100, "2026-08-17T00:00:00.000Z").rows);
    const snapshots = store.snapshot().metricSnapshots;
    const lifecycleOnly = (thresholds?: Parameters<typeof evaluateMetricSnapshotRegressions>[1]) =>
      evaluateMetricSnapshotRegressions(snapshots, thresholds)
        .filter((regression) => regression.metricKey.startsWith("lifecycle."));

    expect(lifecycleOnly()).toHaveLength(1);
    expect(lifecycleOnly({ lifecycleGrowthHeadroomDropPp: 5 })).toEqual([]);
    expect(lifecycleOnly({ overrides: { "lifecycle.*": 5 } })).toEqual([]);
    expect(() => evaluateMetricSnapshotRegressions(snapshots, { lifecycleGrowthHeadroomDropPp: -1 }))
      .toThrow(/lifecycle growth headroom drop threshold must be a non-negative number/);
  });

  it("keeps prior-sample extraction inside the exact scope", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const snapshot = buildLifecycleCostSnapshotMetrics({
      rows: [{ relation_name: "hook_events", relation_schema: "public", relation_kind: "r", n_live_tup: 1, total_bytes: 42 }],
      capturedAt: CAPTURED_AT
    });
    appendMetricSnapshots(store, { workspaceId: "ws_demo", projectId: "proj_other" }, snapshot.rows);
    expect(lifecycleCostSnapshotPriorSamples(store.snapshot(), SCOPE)).toEqual([]);
    expect(lifecycleCostSnapshotPriorSamples(store.snapshot(), { workspaceId: "ws_demo", projectId: "proj_other" }))
      .toContainEqual(expect.objectContaining({ registryId: "table:hook_events", logicalBytes: 42 }));
  });
});
