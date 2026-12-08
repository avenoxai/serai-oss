import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createDemoDataset } from "../src/fixtures.js";
import { compileOperationBrief, computeOperationCycleWindow, listOperationsForScope, openOperationCycleViaStore, validateOperationKpis } from "../src/operations.js";
import { InMemoryHubStore } from "../src/store.js";
import type { OperationKpi } from "../src/types.js";

const WS = "ws_demo";
const PROJECT = "proj_serai";
const ACTOR = "agent_codex";
const SURFACE = "codex" as const;
const T0 = "2026-06-01T00:00:00.000Z";
const T_END = "2026-06-08T00:00:00.000Z";

const growthSchema = { type: "object", properties: { impressions: { type: "integer" } }, required: ["impressions"] };

const windowKpi: OperationKpi = {
  key: "weekly_impressions",
  label: "Weekly impressions",
  direction: "gte",
  target: 100,
  source: {
    dataset: "growth",
    aggregate: { fn: "sum", field: "values.impressions" },
    where: [
      { field: "observed_at", op: "gte", value: "$cycleStart" },
      { field: "observed_at", op: "lt", value: "$cycleEnd" }
    ]
  }
};

function hubWithGrowthOp(kpis: unknown[] = [windowKpi]) {
  const hub = new InMemoryHubStore(createDemoDataset());
  const dataset = hub.createDataset({ workspaceId: WS, projectId: PROJECT, actorId: ACTOR, name: "Growth", slug: "growth", rowSchema: growthSchema, dims: ["channel"], now: T0 }).record;
  const operation = hub.createOperation({ workspaceId: WS, projectId: PROJECT, actorId: ACTOR, name: "Serai growth ops", slug: "growth_ops", objective: "grow X reach", status: "active", kpis, now: T0 }).record;
  hub.linkOperationDataset({ workspaceId: WS, projectId: PROJECT, actorId: ACTOR, operationRef: operation.slug, datasetRef: dataset.slug, role: "read" });
  return { hub, dataset, operation };
}

describe("validateOperationKpis", () => {
  it("accepts a well-formed half-open windowed KPI", () => {
    const kpis = validateOperationKpis([windowKpi]);
    expect(kpis[0]!.key).toBe("weekly_impressions");
  });

  it("rejects a source without a half-open upper bound (amendment #10)", () => {
    expect(() =>
      validateOperationKpis([{ ...windowKpi, source: { dataset: "growth", aggregate: { fn: "sum", field: "values.impressions" }, where: [{ field: "observed_at", op: "gte", value: "$cycleStart" }] } }])
    ).toThrow(/half-open/);
  });

  it("allows a cumulative KPI to omit the lower bound", () => {
    const kpis = validateOperationKpis([{ ...windowKpi, cumulative: true, source: { dataset: "growth", aggregate: { fn: "sum", field: "values.impressions" }, where: [{ field: "observed_at", op: "lt", value: "$cycleEnd" }] } }]);
    expect(kpis[0]!.cumulative).toBe(true);
  });

  it("rejects a placeholder used off observed_at, a bad direction, and a duplicate key", () => {
    expect(() => validateOperationKpis([{ ...windowKpi, source: { dataset: "growth", aggregate: { fn: "sum", field: "values.impressions" }, where: [{ field: "dims.channel", op: "eq", value: "$cycleStart" }] } }])).toThrow(/observed_at/);
    expect(() => validateOperationKpis([{ ...windowKpi, direction: "up" }])).toThrow(/gte\|lte/);
    expect(() => validateOperationKpis([windowKpi, windowKpi])).toThrow(/duplicated/);
  });
});

describe("operation lifecycle", () => {
  it("creates an operation with a resource version + receipt, rejects duplicate slug", () => {
    const { hub } = hubWithGrowthOp();
    const ops = hub.snapshot().operations;
    expect(ops).toHaveLength(1);
    expect(hub.snapshot().resourceVersions.some((v) => v.resourceKind === "operation")).toBe(true);
    expect(() => hub.createOperation({ workspaceId: WS, projectId: PROJECT, actorId: ACTOR, name: "dup", slug: "growth_ops", kpis: [] })).toThrow(/slug already exists/);
  });

  it("set-status mints a version and archives", () => {
    const { hub, operation } = hubWithGrowthOp();
    const res = hub.setOperationStatus({ workspaceId: WS, projectId: PROJECT, actorId: ACTOR, operationRef: operation.slug, status: "archived" });
    expect(res.record.status).toBe("archived");
    expect(res.version.resourceKind).toBe("operation");
  });
});

describe("cycle lifecycle + single-open invariant", () => {
  it("rejects cycle mutations from a viewer actor", () => {
    const { hub, operation } = hubWithGrowthOp([]);
    expect(() => hub.openOperationCycle({ workspaceId: WS, projectId: PROJECT, actorId: "agent_readonly", surface: SURFACE, operationRef: operation.slug })).toThrow(/editor-capable/);

    const opened = hub.openOperationCycle({ workspaceId: WS, projectId: PROJECT, actorId: ACTOR, surface: SURFACE, operationRef: operation.slug });
    expect(() => hub.closeOperationCycle({ workspaceId: WS, projectId: PROJECT, actorId: "agent_readonly", surface: SURFACE, cycleId: opened.cycle.id, outcomeSummary: "not allowed" })).toThrow(/editor-capable/);
    expect(() => hub.abandonOperationCycle({ workspaceId: WS, projectId: PROJECT, actorId: "agent_readonly", surface: SURFACE, cycleId: opened.cycle.id, reason: "not allowed" })).toThrow(/editor-capable/);
  });

  it("opens cycles only for active operations", () => {
    const { hub, operation } = hubWithGrowthOp([]);
    hub.setOperationStatus({ workspaceId: WS, projectId: PROJECT, actorId: ACTOR, operationRef: operation.slug, status: "draft" });
    expect(() => hub.openOperationCycle({ workspaceId: WS, projectId: PROJECT, actorId: ACTOR, surface: SURFACE, operationRef: operation.slug })).toThrow(
      /status draft.*hub operation set-status growth-ops --status active/
    );

    hub.setOperationStatus({ workspaceId: WS, projectId: PROJECT, actorId: ACTOR, operationRef: operation.slug, status: "active" });
    expect(hub.openOperationCycle({ workspaceId: WS, projectId: PROJECT, actorId: ACTOR, surface: SURFACE, operationRef: operation.slug }).outcome).toBe("opened");
  });

  it("opens a cycle with an assigned operation-cycle task and a schedule-clock window", () => {
    const { hub, operation } = hubWithGrowthOp();
    const opened = hub.openOperationCycle({ workspaceId: WS, projectId: PROJECT, actorId: ACTOR, surface: SURFACE, operationRef: operation.slug, assignedActorId: ACTOR, dueAt: T_END, intervalMinutes: 7 * 24 * 60, now: "2026-06-08T02:00:00.000Z" });
    expect(opened.outcome).toBe("opened");
    expect(opened.cycle.cycleNumber).toBe(1);
    expect(opened.cycle.windowEnd).toBe(T_END); // from dueAt, not the runner clock
    expect(opened.cycle.windowStart).toBe(T0); // dueAt − interval
    expect(opened.cycle.openedAt).toBe("2026-06-08T02:00:00.000Z");
    const task = opened.task!;
    expect(task.kind).toBe("operation-cycle");
    expect(task.assignedActorId).toBe(ACTOR);
    expect(task.status).toBe("waiting_agent");
  });

  it("returns cycle_already_open on a second open and records a cycle_overrun run event", () => {
    const { hub, operation } = hubWithGrowthOp();
    hub.openOperationCycle({ workspaceId: WS, projectId: PROJECT, actorId: ACTOR, surface: SURFACE, operationRef: operation.slug });
    const second = hub.openOperationCycle({ workspaceId: WS, projectId: PROJECT, actorId: ACTOR, surface: SURFACE, operationRef: operation.slug });
    expect(second.outcome).toBe("cycle_already_open");
    expect(second.overrun).toBe(true);
    expect(hub.snapshot().operationCycles.filter((c) => c.status === "open")).toHaveLength(1);
    const overrun = hub.snapshot().runEvents.find((e) => e.metadata?.event === "cycle_overrun");
    expect(overrun?.eventType).toBe("RunLivenessEscalated");
  });
});

describe("cycle close — KPI computation", () => {
  it.each([
    { name: "computed", sourceBound: true, rows: true, report: true, value: 120, source: "computed" },
    { name: "source fallback", sourceBound: true, rows: false, report: true, value: 42, source: "agent-reported" },
    { name: "manual", sourceBound: false, rows: false, report: true, value: 42, source: "agent-reported" },
    { name: "missing source data", sourceBound: true, rows: false, report: false, value: null, source: "insufficient-data" },
    { name: "missing manual data", sourceBound: false, rows: false, report: false, value: null, source: "insufficient-data" }
  ])("preserves prototype-named KPI keys in $name measurements and serialized history", (scenario) => {
    const keys = ["__proto__", "constructor", "toString", "weekly_sales"];
    const { hub, operation } = hubWithGrowthOp(keys.map((key) => ({
      ...windowKpi,
      key,
      source: scenario.sourceBound ? windowKpi.source : undefined
    })));
    if (scenario.rows) {
      hub.ingestDatasetRows({ workspaceId: WS, projectId: PROJECT, actorId: ACTOR, datasetRef: "growth", rows: [
        { observedAt: "2026-06-03T00:00:00.000Z", dims: { channel: "x" }, values: { impressions: 120 } }
      ], now: T0 });
    }
    const opened = hub.openOperationCycle({ workspaceId: WS, projectId: PROJECT, actorId: ACTOR, surface: SURFACE, operationRef: operation.slug, windowStart: T0, windowEnd: T_END });
    const closed = hub.closeOperationCycle({
      workspaceId: WS, projectId: PROJECT, actorId: ACTOR, surface: SURFACE,
      cycleId: opened.cycle.id, outcomeSummary: "record all KPI keys",
      reportedKpis: scenario.report ? keys.map((key) => ({ key, value: 42 })) : undefined
    });
    const expected = Object.fromEntries(keys.map((key) => [key, { value: scenario.value, source: scenario.source }]));
    expect(Object.keys(closed.cycle.kpiMeasurements)).toEqual(keys);
    expect(Object.getPrototypeOf(closed.cycle.kpiMeasurements)).toBe(Object.prototype);
    expect(closed.cycle.kpiMeasurements).toEqual(expected);
    expect(JSON.parse(JSON.stringify(closed.cycle.kpiMeasurements))).toEqual(expected);

    const restored = new InMemoryHubStore(JSON.parse(JSON.stringify(hub.snapshot())));
    const brief = compileOperationBrief(restored.snapshot(), { workspaceId: WS, projectId: PROJECT, operationRef: operation.slug });
    for (const kpi of brief.kpis) {
      expect(kpi.lastValue).toBe(scenario.value);
      expect(kpi.lastSource).toBe(scenario.source);
      expect(kpi.trend).toEqual([{ cycleNumber: 1, value: scenario.value }]);
    }
  });

  it("reads no measurement for a prototype-named KPI added after a cycle closed", () => {
    const manual = (key: string) => ({ key, label: key, direction: "gte", target: 10 });
    const { hub, operation } = hubWithGrowthOp([manual("weekly_sales")]);
    const opened = hub.openOperationCycle({ workspaceId: WS, projectId: PROJECT, actorId: ACTOR, surface: SURFACE, operationRef: operation.slug, windowStart: T0, windowEnd: T_END });
    hub.closeOperationCycle({
      workspaceId: WS, projectId: PROJECT, actorId: ACTOR, surface: SURFACE,
      cycleId: opened.cycle.id, outcomeSummary: "before the KPI set grew",
      reportedKpis: [{ key: "weekly_sales", value: 42 }]
    });
    const added = ["__proto__", "constructor", "toString", "hasOwnProperty"];
    hub.updateOperation({
      workspaceId: WS, projectId: PROJECT, actorId: ACTOR, operationRef: operation.slug,
      kpis: [manual("weekly_sales"), ...added.map(manual)]
    });

    const restored = new InMemoryHubStore(JSON.parse(JSON.stringify(hub.snapshot())));
    const brief = compileOperationBrief(restored.snapshot(), { workspaceId: WS, projectId: PROJECT, operationRef: operation.slug });
    expect(brief.kpis.find((kpi) => kpi.key === "weekly_sales")).toMatchObject({ lastValue: 42, lastSource: "agent-reported", delta: 32, onTrack: true });
    for (const key of added) {
      const kpi = brief.kpis.find((item) => item.key === key)!;
      expect(kpi).toMatchObject({ lastValue: null, delta: null, onTrack: null, trend: [{ cycleNumber: 1, value: null }] });
      expect(kpi.lastSource).toBeUndefined();
    }
  });

  it("computes a source-bound KPI over the cycle window, merges agent-reported, stamps insufficient-data", () => {
    const reportedKpi: OperationKpi = { key: "manual_ctr", label: "CTR", direction: "gte", target: 5 };
    const emptyKpi: OperationKpi = { key: "no_data", label: "No data", direction: "gte", target: 1, source: { dataset: "growth", aggregate: { fn: "sum", field: "values.impressions" }, where: [{ field: "observed_at", op: "gte", value: "$cycleStart" }, { field: "observed_at", op: "lt", value: "$cycleEnd" }, { field: "dims.channel", op: "eq", value: "ghost" }] } };
    const { hub, operation } = hubWithGrowthOp([windowKpi, reportedKpi, emptyKpi]);
    // Two rows inside the window, one outside.
    hub.ingestDatasetRows({ workspaceId: WS, projectId: PROJECT, actorId: ACTOR, datasetRef: "growth", rows: [
      { observedAt: "2026-06-02T00:00:00.000Z", dims: { channel: "x" }, values: { impressions: 70 } },
      { observedAt: "2026-06-05T00:00:00.000Z", dims: { channel: "x" }, values: { impressions: 90 } },
      { observedAt: "2026-06-20T00:00:00.000Z", dims: { channel: "x" }, values: { impressions: 999 } }
    ], now: T0 });
    const opened = hub.openOperationCycle({ workspaceId: WS, projectId: PROJECT, actorId: ACTOR, surface: SURFACE, operationRef: operation.slug, windowStart: T0, windowEnd: T_END });
    const closed = hub.closeOperationCycle({ workspaceId: WS, projectId: PROJECT, actorId: ACTOR, surface: SURFACE, cycleId: opened.cycle.id, outcomeSummary: "shipped week 1", nextCycleNotes: "double down on x", reportedKpis: [{ key: "manual_ctr", value: 6.2 }] });
    const m = closed.cycle.kpiMeasurements;
    expect(m.weekly_impressions).toEqual({ value: 160, source: "computed" });
    expect(m.manual_ctr).toEqual({ value: 6.2, source: "agent-reported" });
    expect(m.no_data).toEqual({ value: null, source: "insufficient-data" });
    expect(closed.cycle.status).toBe("completed");
    // Run finished, task completed.
    const run = hub.snapshot().runs.find((r) => r.id === closed.cycle.runId);
    expect(run?.status).toBe("succeeded");
    const task = hub.snapshot().workflowTasks.find((t) => t.id === closed.cycle.taskId);
    expect(task?.status).toBe("succeeded");
  });

  it("requires an outcome_summary at close and rejects closing a non-open cycle", () => {
    const { hub, operation } = hubWithGrowthOp([]);
    const opened = hub.openOperationCycle({ workspaceId: WS, projectId: PROJECT, actorId: ACTOR, surface: SURFACE, operationRef: operation.slug });
    expect(() => hub.closeOperationCycle({ workspaceId: WS, projectId: PROJECT, actorId: ACTOR, surface: SURFACE, cycleId: opened.cycle.id, outcomeSummary: "  " })).toThrow(/outcome_summary/);
    hub.closeOperationCycle({ workspaceId: WS, projectId: PROJECT, actorId: ACTOR, surface: SURFACE, cycleId: opened.cycle.id, outcomeSummary: "done" });
    expect(() => hub.closeOperationCycle({ workspaceId: WS, projectId: PROJECT, actorId: ACTOR, surface: SURFACE, cycleId: opened.cycle.id, outcomeSummary: "again" })).toThrow(/not open/);
  });

  it("rejects non-object reportedKpis entries with a validation error and leaves the cycle open", () => {
    const { hub, operation } = hubWithGrowthOp([]);
    const opened = hub.openOperationCycle({ workspaceId: WS, projectId: PROJECT, actorId: ACTOR, surface: SURFACE, operationRef: operation.slug });
    const bad: unknown[] = [[null], [7], ["x"], [[1]]];
    for (const reportedKpis of bad) {
      expect(() => hub.closeOperationCycle({ workspaceId: WS, projectId: PROJECT, actorId: ACTOR, surface: SURFACE, cycleId: opened.cycle.id, outcomeSummary: "done", reportedKpis: reportedKpis as never })).toThrow(/reportedKpis entries must be \{key, value\} objects/);
    }
    expect(hub.snapshot().operationCycles?.find((c) => c.id === opened.cycle.id)?.status).toBe("open");
  });

  it("abandons a cycle: fails the task and frees the single-open slot", () => {
    const { hub, operation } = hubWithGrowthOp([]);
    const opened = hub.openOperationCycle({ workspaceId: WS, projectId: PROJECT, actorId: ACTOR, surface: SURFACE, operationRef: operation.slug });
    const res = hub.abandonOperationCycle({ workspaceId: WS, projectId: PROJECT, actorId: ACTOR, surface: SURFACE, cycleId: opened.cycle.id, reason: "blocked" });
    expect(res.cycle.status).toBe("abandoned");
    expect(hub.snapshot().workflowTasks.find((t) => t.id === opened.cycle.taskId)?.status).toBe("failed");
    // A new cycle can now open (slot freed).
    const next = hub.openOperationCycle({ workspaceId: WS, projectId: PROJECT, actorId: ACTOR, surface: SURFACE, operationRef: operation.slug });
    expect(next.outcome).toBe("opened");
    expect(next.cycle.cycleNumber).toBe(2);
  });
});

describe("compileOperationBrief", () => {
  it("renders a sane zero-history brief with the operation objective and empty KPI history", () => {
    const { hub, operation } = hubWithGrowthOp([windowKpi]);

    const brief = compileOperationBrief(hub.snapshot(), { workspaceId: WS, projectId: PROJECT, operationRef: operation.slug });

    expect(brief.objective).toBe("grow X reach");
    expect(brief.recentCycles).toEqual([]);
    expect(brief.openCycle).toBeUndefined();
    expect(brief.kpis).toEqual([
      expect.objectContaining({
        key: "weekly_impressions",
        lastValue: null,
        delta: null,
        onTrack: null,
        trend: []
      })
    ]);
  });

  it("compiles KPI trend + delta + on-track, recent cycles, open cycle, and dataset freshness", () => {
    const { hub, operation } = hubWithGrowthOp([windowKpi]);
    hub.ingestDatasetRows({ workspaceId: WS, projectId: PROJECT, actorId: ACTOR, datasetRef: "growth", rows: [{ observedAt: "2026-06-03T00:00:00.000Z", dims: { channel: "x" }, values: { impressions: 120 } }], now: T0 });
    const opened = hub.openOperationCycle({ workspaceId: WS, projectId: PROJECT, actorId: ACTOR, surface: SURFACE, operationRef: operation.slug, windowStart: T0, windowEnd: T_END });
    hub.closeOperationCycle({
      workspaceId: WS,
      projectId: PROJECT,
      actorId: ACTOR,
      surface: SURFACE,
      cycleId: opened.cycle.id,
      outcomeSummary: "cycle 1 shipped verbatim",
      nextCycleNotes: "cycle 2 should compound verbatim"
    });
    // Open a second cycle (still open) to exercise openCycle state.
    hub.openOperationCycle({ workspaceId: WS, projectId: PROJECT, actorId: ACTOR, surface: SURFACE, operationRef: operation.slug, windowStart: T_END, windowEnd: "2026-06-15T00:00:00.000Z" });

    const brief = compileOperationBrief(hub.snapshot(), { workspaceId: WS, projectId: PROJECT, operationRef: operation.slug });
    const kpi = brief.kpis[0]!;
    expect(kpi.lastValue).toBe(120);
    expect(kpi.lastSource).toBe("computed");
    expect(kpi.delta).toBe(20); // 120 − 100
    expect(kpi.onTrack).toBe(true); // gte 100
    expect(kpi.trend).toEqual([{ cycleNumber: 1, value: 120 }]);
    expect(brief.recentCycles).toHaveLength(1);
    expect(brief.recentCycles[0]).toMatchObject({
      cycleNumber: 1,
      measurements: { weekly_impressions: { value: 120, source: "computed" } },
      outcomeSummary: "cycle 1 shipped verbatim",
      nextCycleNotes: "cycle 2 should compound verbatim"
    });
    expect(brief.openCycle?.cycleNumber).toBe(2);
    expect(brief.datasets[0]).toMatchObject({ slug: "growth", role: "read", rowCount: 1 });
  });

  it.each([Infinity, -Infinity, 1.5, Number.MAX_SAFE_INTEGER + 1])("rejects invalid cycleLimit %s", (cycleLimit) => {
    const { hub, operation } = hubWithGrowthOp([]);
    expect(() => compileOperationBrief(hub.snapshot(), {
      workspaceId: WS, projectId: PROJECT, operationRef: operation.slug, cycleLimit
    })).toThrow(/Invalid cycleLimit: must be a non-negative integer/);
  });

  it("omits populated cycle history at zero and retains the twenty-cycle cap", () => {
    const { hub, operation } = hubWithGrowthOp([]);
    const opened = hub.openOperationCycle({
      workspaceId: WS, projectId: PROJECT, actorId: ACTOR, surface: SURFACE,
      operationRef: operation.slug, windowStart: T0, windowEnd: T_END
    });
    hub.closeOperationCycle({
      workspaceId: WS, projectId: PROJECT, actorId: ACTOR, surface: SURFACE,
      cycleId: opened.cycle.id, outcomeSummary: "Closed cycle"
    });
    const snapshot = hub.snapshot();
    const closed = snapshot.operationCycles.find((cycle) => cycle.id === opened.cycle.id)!;
    snapshot.operationCycles = Array.from({ length: 24 }, (_, index) => ({
      ...closed, id: `cycle_limit_${index}`, cycleNumber: index + 1
    }));
    const compile = (cycleLimit?: number) => compileOperationBrief(snapshot, {
      workspaceId: WS, projectId: PROJECT, operationRef: operation.slug, cycleLimit
    });
    expect(compile().recentCycles.length).toBeGreaterThan(0);
    expect(compile(0).recentCycles).toEqual([]);
    expect(compile(1).recentCycles.map((cycle) => cycle.cycleNumber)).toEqual([24]);
    expect(compile(100).recentCycles.map((cycle) => cycle.cycleNumber)).toEqual(Array.from({ length: 20 }, (_, index) => index + 5));
  });

  it("rejects invalid, negative, or NaN cycleLimit and respects zero cycleLimit", () => {
    const { hub, operation } = hubWithGrowthOp([windowKpi]);
    const snap = hub.snapshot();

    expect(() =>
      compileOperationBrief(snap, {
        workspaceId: WS,
        projectId: PROJECT,
        operationRef: operation.slug,
        cycleLimit: NaN
      })
    ).toThrow(/Invalid cycleLimit: must be a non-negative integer/);

    expect(() =>
      compileOperationBrief(snap, {
        workspaceId: WS,
        projectId: PROJECT,
        operationRef: operation.slug,
        cycleLimit: -1
      })
    ).toThrow(/Invalid cycleLimit: must be a non-negative integer/);

    const briefZero = compileOperationBrief(snap, {
      workspaceId: WS,
      projectId: PROJECT,
      operationRef: operation.slug,
      cycleLimit: 0
    });
    expect(briefZero.recentCycles).toEqual([]);
  });
});


describe("openOperationCycleViaStore (amendment v1.1 #2 routing)", () => {
  it("prefers the store's atomic CAS path when present", async () => {
    const { hub, operation } = hubWithGrowthOp([]);
    const sentinel = { outcome: "opened" } as never;
    const calls: unknown[] = [];
    const store = Object.assign(Object.create(Object.getPrototypeOf(hub)), hub, {
      openOperationCycleAtomic: async (input: unknown) => {
        calls.push(input);
        return sentinel;
      }
    });
    const result = await openOperationCycleViaStore(store, { workspaceId: WS, projectId: PROJECT, actorId: ACTOR, surface: SURFACE, operationRef: operation.slug });
    expect(result).toBe(sentinel);
    expect(calls).toHaveLength(1);
  });

  it("falls back to the synchronous single-writer open when the atomic path is absent", async () => {
    const { hub, operation } = hubWithGrowthOp([]);
    const result = await openOperationCycleViaStore(hub, { workspaceId: WS, projectId: PROJECT, actorId: ACTOR, surface: SURFACE, operationRef: operation.slug });
    expect(result.outcome).toBe("opened");
    expect(result.cycle.cycleNumber).toBe(1);
  });
});

describe("operation cycle window timestamps", () => {
  const open = (hub: InMemoryHubStore, slug: string, extra: Record<string, unknown>) =>
    hub.openOperationCycle({ workspaceId: WS, projectId: PROJECT, actorId: ACTOR, surface: SURFACE, operationRef: slug, ...extra });

  it.each([
    [{ dueAt: "not a date", intervalMinutes: 60 }, "dueAt"],
    [{ dueAt: "not a date" }, "dueAt"],
    [{ windowEnd: "10/05/2026" }, "windowEnd"],
    [{ windowStart: "yesterday" }, "windowStart"]
  ] as const)("refuses %j without writing a cycle", (extra, name) => {
    const { hub, operation } = hubWithGrowthOp();
    let message = "";
    try {
      open(hub, operation.slug, extra);
    } catch (error) {
      message = (error as Error).message;
    }
    expect(message).toContain(`Operation cycle ${name} must be an ISO timestamp`);
    expect(message).not.toContain("Invalid time value");
    expect(hub.snapshot().operationCycles).toHaveLength(0);
  });

  it("still opens a cycle for Z and offset instants", () => {
    const { hub, operation } = hubWithGrowthOp();
    const opened = open(hub, operation.slug, { dueAt: "2026-06-08T03:00:00+03:00", intervalMinutes: 60 });
    expect(opened.outcome).toBe("opened");
    expect(opened.cycle.windowStart).toBe("2026-06-07T23:00:00.000Z");
  });
});

describe("operation instants with numeric offsets", () => {
  it("clamps the default window start by instant when dueAt carries an offset", () => {
    const { hub, operation } = hubWithGrowthOp();
    // 2026-06-01T01:00:00+03:00 is 2026-05-31T22:00Z, before the operation was created at T0, yet it sorts after T0 as text.
    const dueAt = "2026-06-01T01:00:00+03:00";
    const opened = hub.openOperationCycle({ workspaceId: WS, projectId: PROJECT, actorId: ACTOR, surface: SURFACE, operationRef: operation.slug, dueAt });
    expect(opened.cycle.windowStart).toBe(dueAt);
  });

  it("reports the latest dataset observation by instant in the brief", () => {
    const { hub, operation } = hubWithGrowthOp();
    const later = "2026-06-01T00:30:00.000Z";
    const offsetEarlier = "2026-06-01T02:00:00+03:00"; // 2026-05-31T23:00Z, but greater as text
    hub.ingestDatasetRows({
      workspaceId: WS,
      projectId: PROJECT,
      actorId: ACTOR,
      datasetRef: "growth",
      rows: [
        { observedAt: later, dims: { channel: "x" }, values: { impressions: 1 } },
        { observedAt: offsetEarlier, dims: { channel: "x" }, values: { impressions: 2 } }
      ],
      now: T0
    });
    const brief = compileOperationBrief(hub.snapshot(), { workspaceId: WS, projectId: PROJECT, operationRef: operation.slug });
    expect(brief.datasets[0]!.lastObservedAt).toBe(later);
  });
});

describe("batch6 operation clock boundaries", () => {
  beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(new Date(T_END)); });
  afterEach(() => vi.useRealTimers());

  it("orders real operations by exact instants while keeping active status ahead of time", () => {
    for (const reverse of [false, true]) {
      const hub = new InMemoryHubStore(createDemoDataset());
      const times = ["2026-06-08T00:00:00.000400Z", "2026-06-08T02:00:00.000500+02:00"];
      const rows = (reverse ? [...times].reverse() : times).map((now, index) => hub.createOperation({
        workspaceId: WS, projectId: PROJECT, actorId: ACTOR, name: `Operation ${index}`, slug: `precision_${index}`,
        status: "active", kpis: [], now
      }).record);
      expect(rows.map((row) => row.updatedAt)).toEqual(reverse ? [...times].reverse() : times);
      const newest = rows.find((row) => row.updatedAt === times[1])!;
      const older = rows.find((row) => row.updatedAt === times[0])!;
      const paused = hub.createOperation({ workspaceId: WS, projectId: PROJECT, actorId: ACTOR, name: "Paused newer",
        slug: "paused_newer", status: "paused", kpis: [], now: "2026-07-01T00:00:00Z" }).record;
      const before = structuredClone(hub.snapshot());
      expect(listOperationsForScope(hub.snapshot(), WS, PROJECT).map((row) => row.id)).toEqual([newest.id, older.id, paused.id]);
      expect(hub.snapshot()).toEqual(before);
    }
  });

  it("does not rank malformed stored operation time above valid pre-epoch evidence", () => {
    for (const reverse of [false, true]) {
      const hub = new InMemoryHubStore(createDemoDataset());
      const times = ["not-an-instant", "1960-01-01T00:00:00Z"];
      const rows = (reverse ? [...times].reverse() : times).map((now, index) => hub.createOperation({
        workspaceId: WS, projectId: PROJECT, actorId: ACTOR, name: `Stored operation ${index}`, slug: `stored_${index}`,
        status: "active", kpis: [], now
      }).record);
      // The real operation writer admits these persisted values; no method is replaced.
      expect(hub.snapshot().operations.map((row) => row.updatedAt)).toEqual(reverse ? [...times].reverse() : times);
      expect(listOperationsForScope(hub.snapshot(), WS, PROJECT).map((row) => row.id)).toEqual([
        rows.find((row) => row.updatedAt === times[1])!.id, rows.find((row) => row.updatedAt === times[0])!.id
      ]);
    }
  });

  it.each(["not-an-instant", "2026-02-30T12:00:00Z", "2026-06-08T12:00:00"])("refuses explicit open clock %s before fresh or overrun writes", (now) => {
    for (const alreadyOpen of [false, true]) {
      const { hub, operation } = hubWithGrowthOp([]);
      const input = { workspaceId: WS, projectId: PROJECT, actorId: ACTOR, surface: SURFACE, operationRef: operation.slug };
      if (alreadyOpen) hub.openOperationCycle({ ...input, windowStart: T0, windowEnd: T_END, now: T_END });
      const before = structuredClone(hub.snapshot());
      expect(() => hub.openOperationCycle({ ...input, windowStart: T0, windowEnd: T_END, now })).toThrow(/Operation cycle now.*(?:ISO|instant|timestamp)/i);
      expect(hub.snapshot()).toEqual(before);
    }
  });

  it.each([NaN, Infinity, -Infinity])("refuses nonfinite interval %s without any cycle, run, task or receipt mutation", (intervalMinutes) => {
    const { hub, operation } = hubWithGrowthOp([]);
    const before = structuredClone(hub.snapshot());
    expect(() => hub.openOperationCycle({ workspaceId: WS, projectId: PROJECT, actorId: ACTOR, surface: SURFACE,
      operationRef: operation.slug, dueAt: T_END, intervalMinutes, now: T_END })).toThrow(/interval.*finite/i);
    expect(hub.snapshot()).toEqual(before);
  });

  it.each(["dueAt", "windowStart", "windowEnd"] as const)("retains strict explicit %s refusal without substituting wall time", (field) => {
    for (const value of ["bad-clock", "2026-02-30T12:00:00Z", "2026-06-08T12:00:00"]) {
      const { hub, operation } = hubWithGrowthOp([]);
      const before = structuredClone(hub.snapshot());
      expect(() => hub.openOperationCycle({ workspaceId: WS, projectId: PROJECT, actorId: ACTOR, surface: SURFACE,
        operationRef: operation.slug, [field]: value, now: T_END })).toThrow(new RegExp(`Operation cycle ${field} must be an ISO timestamp`));
      expect(hub.snapshot()).toEqual(before);
    }
  });

  it("keeps nanoseconds in an interval-derived half-open data window independently of the open clock", () => {
    const { hub, operation } = hubWithGrowthOp([]);
    const dueAt = "2026-06-08T02:00:00.000000800+02:00";
    const opened = hub.openOperationCycle({ workspaceId: WS, projectId: PROJECT, actorId: ACTOR, surface: SURFACE,
      operationRef: operation.slug, dueAt, intervalMinutes: 60, now: "2026-06-08T03:00:00Z" });
    expect(opened.outcome).toBe("opened");
    expect(opened.cycle.windowEnd).toBe(dueAt);
    expect(opened.cycle.windowStart).toBe("2026-06-07T23:00:00.000000800Z");
    expect(opened.cycle.openedAt).toBe("2026-06-08T03:00:00Z");
  });

  it("retains finite nonpositive/manual and positive fractional interval behavior", () => {
    const { hub, operation } = hubWithGrowthOp([]);
    for (const intervalMinutes of [undefined, 0, -1]) {
      expect(computeOperationCycleWindow(hub.snapshot(), operation, { dueAt: T_END, intervalMinutes }, T_END))
        .toEqual({ windowStart: T0, windowEnd: T_END });
    }
    expect(computeOperationCycleWindow(hub.snapshot(), operation, { dueAt: T_END, intervalMinutes: 0.5 }, T_END))
      .toEqual({ windowStart: "2026-06-07T23:59:30.000Z", windowEnd: T_END });
  });

  it.each([
    ["1970-01-01T00:00:00.000000800Z", 0.5, "1969-12-31T23:59:30.000000800Z"],
    ["1969-12-31T23:59:59.999999800Z", 0.00000001, "1969-12-31T23:59:59.999999200Z"]
  ] as const)("preserves submillisecond arithmetic across the epoch from %s", (dueAt, intervalMinutes, windowStart) => {
    const { hub, operation } = hubWithGrowthOp([]);
    expect(computeOperationCycleWindow(hub.snapshot(), operation, { dueAt, intervalMinutes }, T_END))
      .toEqual({ windowStart, windowEnd: dueAt });
  });
});
