import type { SupabaseClient } from "@supabase/supabase-js";
import { beforeEach, describe, expect, it } from "vitest";
import { createDemoDataset } from "../src/fixtures.js";
import {
  DEFAULT_DURABLE_LATENCY_SAMPLE_RATE,
  DEFAULT_GOVERNANCE_RESERVED_FRACTION,
  DEFAULT_MAX_LATENCY_SPANS,
  LATENCY_BUDGET_COARSEN_AT,
  LATENCY_BUDGET_SAMPLE_CUT_AT,
  LATENCY_BUDGET_SAMPLE_CUT_FACTOR,
  LATENCY_BUDGET_STOP_AT,
  LATENCY_DROPPED_SIGNAL_METRIC_KEY,
  LATENCY_SIGNAL_LOSS_REASONS,
  applyLatencyBudgetLadder,
  createBufferingLatencyTracer,
  drainAllDroppedLatencySignals,
  drainDroppedLatencySignals,
  droppedLatencySignalSnapshot,
  persistDroppedLatencySignalMetrics,
  recordDroppedLatencySignal,
  resolveAuthoritativeProductionLatencyCaptureDecision,
  resolveLatencyCaptureDecision,
  resolveLatencyCaptureSampleRate,
  resolveProductionLatencyCaptureDecision,
  type DroppedLatencySignalMetricRow,
  type LatencyBudgetInput,
  type LatencySpanRecord
} from "../src/latency/index.js";
import { SupabaseHubStore } from "../src/supabase-store.js";
import type { HubDataset } from "../src/types/context.js";

// The counter is process-wide by design (loss must be visible even when nobody threaded a
// handle through), so every case starts from a drained counter.
beforeEach(() => {
  drainAllDroppedLatencySignals();
});

/**
 * `budgetRows` chosen so the telemetry share is a round 1000 under the default 25% governance
 * reserve: 1000 telemetry rows + 334 reserved rows.
 */
const BUDGET_ROWS = 1334;
const TELEMETRY_ROWS = 1000;
const NOW = "2026-08-30T00:00:00.000Z";
type TestSignalScope = {
  workspaceId: string;
  projectId?: string;
  surface?: "mcp" | "cli";
};
const SCOPE_A: TestSignalScope = {
  workspaceId: "ws_latency_a",
  projectId: "proj_latency_a",
  surface: "mcp"
};
const SCOPE_A_CLI: TestSignalScope = { ...SCOPE_A, surface: "cli" };
const SCOPE_B: TestSignalScope = {
  workspaceId: "ws_latency_b",
  projectId: "proj_latency_b",
  surface: "mcp"
};

function ladderAt(usedRows: number, requestedSampleRate = 1) {
  return applyLatencyBudgetLadder({ usedRows, budgetRows: BUDGET_ROWS, requestedSampleRate });
}

function latencySpan(index: number, scope = SCOPE_A): LatencySpanRecord {
  return {
    id: `latency_span_${scope.workspaceId}_${index}`,
    traceId: `latency_trace_${scope.workspaceId}_${index}`,
    at: NOW,
    workspaceId: scope.workspaceId,
    projectId: scope.projectId,
    surface: scope.surface,
    unitKind: "request",
    unitName: "latency.authority",
    startOffsetMs: 0,
    durationMs: 1,
    status: "ok",
    codeVersion: "test",
    sampleRate: 0.25
  };
}

function productionDataset(
  benchLatencySpans: LatencySpanRecord[] = []
): Pick<HubDataset, "metricSnapshots" | "benchLatencySpans"> {
  return { metricSnapshots: [], benchLatencySpans };
}

function productionCountStore(count: unknown): SupabaseHubStore {
  const seed = createDemoDataset();
  seed.metricSnapshots = [];
  seed.benchLatencySpans = [];
  const client = {
    from: () => {
      const base: Record<PropertyKey, unknown> = {
        then: (onFulfilled: (value: unknown) => unknown, onRejected?: (reason: unknown) => unknown) =>
          Promise.resolve({ data: null, error: null, count }).then(onFulfilled, onRejected)
      };
      const proxy = new Proxy(base, {
        get(target, property, receiver) {
          if (property in target) return Reflect.get(target, property, receiver);
          return () => proxy;
        }
      });
      return proxy;
    }
  } as unknown as SupabaseClient;
  return new SupabaseHubStore(seed, {
    url: "http://127.0.0.1:1",
    serviceRoleKey: "test-service-role-key",
    client
  });
}

describe("applyLatencyBudgetLadder — governance reserve", () => {
  it("measures telemetry against the budget minus the governance reserve, never the whole budget", () => {
    const decision = ladderAt(0);
    expect(decision.reservedRows).toBe(Math.ceil(BUDGET_ROWS * DEFAULT_GOVERNANCE_RESERVED_FRACTION));
    expect(decision.telemetryBudgetRows).toBe(TELEMETRY_ROWS);
    expect(decision.telemetryBudgetRows + decision.reservedRows).toBe(BUDGET_ROWS);
  });

  it("stops telemetry while the whole governance reserve is still untouched", () => {
    const decision = ladderAt(TELEMETRY_ROWS);
    expect(decision.tier).toBe("stopped");
    expect(decision.writeRawSpans).toBe(false);
    // Telemetry is fully stopped at 1000/1334 of the pool: the 334 reserved rows are intact.
    expect(decision.usedRatio).toBe(1);
    expect(decision.reservedRows).toBe(334);
  });

  it("honors an explicit reservedRows over the fraction and clamps it to the budget", () => {
    expect(applyLatencyBudgetLadder({
      usedRows: 0,
      budgetRows: 1000,
      reservedRows: 900,
      requestedSampleRate: 1
    })).toMatchObject({ reservedRows: 900, telemetryBudgetRows: 100 });
    expect(applyLatencyBudgetLadder({
      usedRows: 0,
      budgetRows: 1000,
      reservedRows: 5000,
      requestedSampleRate: 1
    })).toMatchObject({ reservedRows: 1000, telemetryBudgetRows: 0, tier: "stopped" });
  });

  it("treats a budget entirely consumed by the reserve as stopped, not as unlimited", () => {
    const decision = applyLatencyBudgetLadder({
      usedRows: 0,
      budgetRows: 0,
      requestedSampleRate: 1
    });
    expect(decision).toMatchObject({ tier: "stopped", usedRatio: 1, sampleRate: 0, writeRawSpans: false });
  });
});

describe("applyLatencyBudgetLadder — rungs", () => {
  it("keeps full traces below the coarsen threshold", () => {
    const decision = ladderAt(TELEMETRY_ROWS * LATENCY_BUDGET_COARSEN_AT - 1);
    expect(decision).toMatchObject({
      tier: "full",
      sampleRate: 1,
      maxSpans: DEFAULT_MAX_LATENCY_SPANS,
      retention: "full-trace",
      writeRawSpans: true,
      writeAggregates: true
    });
    expect(decision.lossReason).toBeUndefined();
    expect(droppedLatencySignalSnapshot().total).toBe(0);
  });

  it.each([
    ["exactly at 70%", LATENCY_BUDGET_COARSEN_AT, "aggregate-only", "roots-only"],
    ["exactly at 85%", LATENCY_BUDGET_SAMPLE_CUT_AT, "reduced-sample", "roots-only"],
    ["exactly at 100%", LATENCY_BUDGET_STOP_AT, "stopped", "none"]
  ] as const)("steps down %s of the telemetry budget", (_label, ratio, tier, retention) => {
    const decision = ladderAt(TELEMETRY_ROWS * ratio);
    expect(decision.usedRatio).toBeCloseTo(ratio, 10);
    expect(decision).toMatchObject({ tier, retention });
  });

  it("coarsens to request roots at 70% without touching the sample rate", () => {
    const decision = ladderAt(700, 0.25);
    expect(decision).toMatchObject({
      tier: "aggregate-only",
      sampleRate: 0.25,
      maxSpans: 1,
      retention: "roots-only",
      writeRawSpans: true,
      lossReason: LATENCY_SIGNAL_LOSS_REASONS.coarsen
    });
  });

  it("cuts the raw sample rate at 85% and stays coarsened", () => {
    const decision = ladderAt(850, 0.25);
    expect(decision).toMatchObject({
      tier: "reduced-sample",
      sampleRate: 0.25 * LATENCY_BUDGET_SAMPLE_CUT_FACTOR,
      maxSpans: 1,
      retention: "roots-only",
      writeRawSpans: true,
      lossReason: LATENCY_SIGNAL_LOSS_REASONS.sampleCut
    });
  });

  it("stops raw writes at 100% while aggregates survive", () => {
    const decision = ladderAt(1200, 0.25);
    expect(decision).toMatchObject({
      tier: "stopped",
      sampleRate: 0,
      retention: "none",
      writeRawSpans: false,
      writeAggregates: true,
      lossReason: LATENCY_SIGNAL_LOSS_REASONS.stop
    });
    expect(decision.usedRatio).toBe(1.2);
  });

  it("clamps a nonsense requested sample rate instead of propagating it", () => {
    expect(ladderAt(0, 7).sampleRate).toBe(1);
    expect(ladderAt(0, -3).sampleRate).toBe(0);
  });
});

describe("applyLatencyBudgetLadder — visible loss", () => {
  it("records one keyed signal-loss event per lossy decision and none for a lossless one", () => {
    ladderAt(0);
    expect(droppedLatencySignalSnapshot()).toMatchObject({
      metricKey: LATENCY_DROPPED_SIGNAL_METRIC_KEY,
      total: 0,
      byReason: {}
    });

    ladderAt(700);
    ladderAt(700);
    ladderAt(900);
    ladderAt(1000);

    expect(droppedLatencySignalSnapshot()).toMatchObject({
      total: 4,
      byReason: {
        [LATENCY_SIGNAL_LOSS_REASONS.coarsen]: 2,
        [LATENCY_SIGNAL_LOSS_REASONS.sampleCut]: 1,
        [LATENCY_SIGNAL_LOSS_REASONS.stop]: 1
      }
    });
  });

  it("reports the running total on the decision itself so a caller cannot miss it", () => {
    expect(ladderAt(1000).droppedSignalCount).toBe(1);
    expect(ladderAt(1000).droppedSignalCount).toBe(2);
    expect(ladderAt(0).droppedSignalCount).toBe(2);
  });

  it("drains the counter exactly once", () => {
    ladderAt(1000);
    expect(drainDroppedLatencySignals().total).toBe(1);
    expect(droppedLatencySignalSnapshot()).toMatchObject({ total: 0, byReason: {} });
    expect(drainDroppedLatencySignals().total).toBe(0);
  });

  it("accepts explicit out-of-band loss and rejects a non-finite count", () => {
    expect(recordDroppedLatencySignal("collector-buffer-overflow", 12)).toBe(12);
    expect(recordDroppedLatencySignal("collector-buffer-overflow", 0)).toBe(12);
    expect(recordDroppedLatencySignal("collector-buffer-overflow", -5)).toBe(12);
    expect(() => recordDroppedLatencySignal("collector-buffer-overflow", Number.NaN))
      .toThrow(/^Dropped latency signal count must be finite\.$/);
  });
});

describe("applyLatencyBudgetLadder — throw paths", () => {
  const invalidBudgets: Array<[string, LatencyBudgetInput]> = [
    ["usedRows", { usedRows: Number.NaN, budgetRows: 10, requestedSampleRate: 1 }],
    ["usedRows", { usedRows: -1, budgetRows: 10, requestedSampleRate: 1 }],
    ["budgetRows", { usedRows: 0, budgetRows: Number.POSITIVE_INFINITY, requestedSampleRate: 1 }],
    ["budgetRows", { usedRows: 0, budgetRows: -10, requestedSampleRate: 1 }],
    ["reservedRows", { usedRows: 0, budgetRows: 10, reservedRows: -1, requestedSampleRate: 1 }]
  ];

  it.each(invalidBudgets)("rejects a non-finite or negative %s", (label, input) => {
    expect(() => applyLatencyBudgetLadder(input))
      .toThrow(new RegExp(`^Latency budget ${label} must be a finite non-negative number\\.$`));
  });

  it.each([-0.1, 1.1, Number.NaN])("rejects a reservedFraction outside [0,1]: %s", (reservedFraction) => {
    expect(() => applyLatencyBudgetLadder({
      usedRows: 0,
      budgetRows: 10,
      reservedFraction,
      requestedSampleRate: 1
    })).toThrow(/^Latency budget reservedFraction must be between 0 and 1\.$/);
  });
});

describe("resolveLatencyCaptureSampleRate with a budget", () => {
  it("is unchanged when no budget is supplied", () => {
    expect(resolveLatencyCaptureSampleRate({ durableRuntime: true, env: {} }))
      .toBe(DEFAULT_DURABLE_LATENCY_SAMPLE_RATE);
    expect(resolveLatencyCaptureSampleRate({ durableRuntime: false, env: {} })).toBe(0);
    expect(droppedLatencySignalSnapshot().total).toBe(0);
  });

  it("puts the durable default through the ladder when the host knows its budget", () => {
    expect(resolveLatencyCaptureSampleRate({
      durableRuntime: true,
      env: {},
      budget: { usedRows: 0, budgetRows: BUDGET_ROWS }
    })).toBe(DEFAULT_DURABLE_LATENCY_SAMPLE_RATE);

    expect(resolveLatencyCaptureSampleRate({
      durableRuntime: true,
      env: {},
      budget: { usedRows: 900, budgetRows: BUDGET_ROWS }
    })).toBeCloseTo(DEFAULT_DURABLE_LATENCY_SAMPLE_RATE * LATENCY_BUDGET_SAMPLE_CUT_FACTOR, 10);

    expect(resolveLatencyCaptureSampleRate({
      durableRuntime: true,
      env: {},
      budget: { usedRows: TELEMETRY_ROWS, budgetRows: BUDGET_ROWS }
    })).toBe(0);
  });

  it("does not resurrect capture that the env switch turned off", () => {
    expect(resolveLatencyCaptureSampleRate({
      durableRuntime: true,
      env: { SERAI_BENCH_TRACE: "0" },
      budget: { usedRows: 0, budgetRows: BUDGET_ROWS }
    })).toBe(0);
  });
});

describe("resolveLatencyCaptureDecision for production callers", () => {
  it("returns the whole coarsening decision instead of discarding retention and span limits", () => {
    const decision = resolveLatencyCaptureDecision({
      durableRuntime: true,
      env: {},
      budget: { usedRows: 700, budgetRows: BUDGET_ROWS, requestedMaxSpans: 321 }
    });

    expect(decision).toMatchObject({
      tier: "aggregate-only",
      sampleRate: DEFAULT_DURABLE_LATENCY_SAMPLE_RATE,
      maxSpans: 1,
      retention: "roots-only",
      writeRawSpans: true,
      writeAggregates: true,
      lossReason: LATENCY_SIGNAL_LOSS_REASONS.coarsen
    });
  });

  it("returns no decision and records no budget loss when capture is explicitly disabled", () => {
    const decision = resolveLatencyCaptureDecision({
      durableRuntime: true,
      env: { SERAI_BENCH_TRACE: "0" },
      budget: { usedRows: TELEMETRY_ROWS, budgetRows: BUDGET_ROWS }
    });

    expect(decision).toBeUndefined();
    expect(droppedLatencySignalSnapshot().total).toBe(0);
  });
});

describe("production latency durable-count authority", () => {
  it.each([
    ["null", null],
    ["NaN", Number.NaN],
    ["positive infinity", Number.POSITIVE_INFINITY],
    ["unsafe integer", Number.MAX_SAFE_INTEGER + 1]
  ])("treats a malformed Supabase %s COUNT as unavailable and fails closed", async (_label, count) => {
    const store = productionCountStore(count);

    await expect(store.countBenchLatencySpans(SCOPE_A)).rejects.toThrow(
      /^bench_latency_spans count unavailable:/
    );
    await expect(resolveAuthoritativeProductionLatencyCaptureDecision({
      store,
      ...SCOPE_A,
      durableRuntime: true,
      env: { SERAI_LATENCY_BUDGET_ROWS: String(BUDGET_ROWS) }
    })).resolves.toMatchObject({
      tier: "stopped",
      writeRawSpans: false,
      sampleRate: 0
    });
  });

  it.each([
    ["NaN", Number.NaN],
    ["positive infinity", Number.POSITIVE_INFINITY],
    ["negative", -1],
    ["fractional", 699.5],
    ["unsafe integer", Number.MAX_SAFE_INTEGER + 1],
    ["numeric string", "700"],
    ["null", null],
    ["undefined", undefined]
  ])("fails raw capture closed for a malformed %s authoritative count", async (_label, value) => {
    const dataset = productionDataset();
    const decision = await resolveAuthoritativeProductionLatencyCaptureDecision({
      store: {
        snapshot: () => dataset,
        countBenchLatencySpans: async () => value as number
      },
      ...SCOPE_A,
      durableRuntime: true,
      env: { SERAI_LATENCY_BUDGET_ROWS: String(BUDGET_ROWS) }
    });

    expect(decision).toMatchObject({
      tier: "stopped",
      writeRawSpans: false,
      sampleRate: 0
    });
  });

  it("fails raw capture closed when a direct authoritative override is malformed", () => {
    expect(resolveProductionLatencyCaptureDecision({
      dataset: productionDataset(),
      ...SCOPE_A,
      durableRuntime: true,
      authoritativeUsedRows: Number.NaN,
      env: { SERAI_LATENCY_BUDGET_ROWS: String(BUDGET_ROWS) }
    })).toMatchObject({ tier: "stopped", writeRawSpans: false });
  });

  it("reconciles an undercounted durable COUNT with hydrated rows in the same exact scope", async () => {
    const dataset = productionDataset([
      ...Array.from({ length: 850 }, (_, index) => latencySpan(index, SCOPE_A)),
      ...Array.from({ length: 50 }, (_, index) => latencySpan(index, SCOPE_B))
    ]);
    const decision = await resolveAuthoritativeProductionLatencyCaptureDecision({
      store: {
        snapshot: () => dataset,
        countBenchLatencySpans: async () => 1
      },
      ...SCOPE_A,
      durableRuntime: true,
      env: { SERAI_LATENCY_BUDGET_ROWS: String(BUDGET_ROWS) }
    });

    expect(decision).toMatchObject({
      tier: "reduced-sample",
      usedRatio: 0.85,
      retention: "roots-only"
    });
  });
});

describe("persistDroppedLatencySignalMetrics — callback and scope failures", () => {
  const recordLoss = (
    scope: TestSignalScope,
    usedRows: number
  ) => applyLatencyBudgetLadder({
    usedRows,
    budgetRows: BUDGET_ROWS,
    requestedSampleRate: 0.25,
    signalScope: scope
  });

  it("restores a scoped drain when beginTracking throws before append", async () => {
    recordLoss(SCOPE_A, 700);
    let appended = false;

    const written = await persistDroppedLatencySignalMetrics({
      append: (rows) => {
        appended = true;
        return [...rows];
      },
      discard: () => undefined,
      beginTracking: () => {
        throw new Error("synthetic begin failure");
      }
    }, NOW, SCOPE_A);

    expect(written).toBe(0);
    expect(appended).toBe(false);
    expect(droppedLatencySignalSnapshot()).toMatchObject({
      total: 1,
      byReason: { [LATENCY_SIGNAL_LOSS_REASONS.coarsen]: 1 }
    });
  });

  it("seals the owned synchronous append before awaiting flush", async () => {
    recordLoss(SCOPE_A, 700);
    const token = Symbol("owned-loss-metric");
    const order: string[] = [];

    const written = await persistDroppedLatencySignalMetrics({
      append: (rows) => {
        order.push("append");
        return [...rows];
      },
      discard: () => undefined,
      beginTracking: () => {
        order.push("begin");
        return token;
      },
      sealTracking: (received) => {
        expect(received).toBe(token);
        order.push("seal");
        return true;
      },
      flush: async () => {
        order.push("flush");
      },
      consumeTracking: (received) => {
        expect(received).toBe(token);
        order.push("consume");
        return { outcomes: [{ sequence: 1, outcome: "succeeded" }] };
      }
    }, NOW, SCOPE_A);

    expect(written).toBe(1);
    expect(order).toEqual(["begin", "append", "seal", "flush", "consume"]);
    expect(droppedLatencySignalSnapshot(SCOPE_A).total).toBe(0);
  });

  it("discards every optimistic append exactly once when sealing throws", async () => {
    recordLoss(SCOPE_A, 700);
    recordLoss(SCOPE_A, 1000);
    const optimistic = [{ id: "coarsen" }, { id: "stop" }];
    const discards: Array<{ appended: typeof optimistic; indexes: number[] }> = [];

    const written = await persistDroppedLatencySignalMetrics({
      append: () => optimistic,
      discard: (appended, indexes) => {
        discards.push({ appended: [...appended], indexes: [...indexes] });
      },
      beginTracking: () => Symbol("throwing-seal"),
      sealTracking: () => {
        throw new Error("synthetic seal failure");
      }
    }, NOW, SCOPE_A);

    expect(written).toBe(0);
    expect(discards).toEqual([{ appended: optimistic, indexes: [0, 1] }]);
    expect(droppedLatencySignalSnapshot(SCOPE_A)).toMatchObject({
      total: 2,
      byReason: {
        [LATENCY_SIGNAL_LOSS_REASONS.coarsen]: 1,
        [LATENCY_SIGNAL_LOSS_REASONS.stop]: 1
      }
    });
  });

  it("restores the drain and swallows consumeTracking plus discard failures", async () => {
    recordLoss(SCOPE_A, 700);
    let discardCalls = 0;

    const written = await persistDroppedLatencySignalMetrics({
      append: (rows) => [...rows],
      discard: () => {
        discardCalls += 1;
        throw new Error("synthetic discard failure");
      },
      flush: async () => undefined,
      beginTracking: () => Symbol("throwing-consumer"),
      consumeTracking: () => {
        throw new Error("synthetic consume failure");
      }
    }, NOW, SCOPE_A);

    expect(written).toBe(0);
    expect(discardCalls).toBe(1);
    expect(droppedLatencySignalSnapshot().total).toBe(1);
  });

  it.each([
    ["missing outcomes", {}],
    ["non-array outcomes", { outcomes: null }],
    ["throwing outcomes getter", Object.defineProperty({}, "outcomes", {
      get: () => {
        throw new Error("synthetic outcomes getter failure");
      }
    })],
    ["fractional sequence", { outcomes: [{ sequence: 1.5, outcome: "succeeded" }] }],
    ["unknown outcome", { outcomes: [{ sequence: 1, outcome: "written" }] }]
  ])("fails closed for %s without leaking a validator exception", async (_label, tracked) => {
    recordLoss(SCOPE_A, 700);

    const written = await persistDroppedLatencySignalMetrics({
      append: (rows) => [...rows],
      discard: () => undefined,
      flush: async () => undefined,
      beginTracking: () => Symbol("malformed-tracking"),
      consumeTracking: () => tracked as never
    }, NOW, SCOPE_A);

    expect(written).toBe(0);
    expect(droppedLatencySignalSnapshot().total).toBe(1);
  });

  it("keeps only the durably confirmed prefix of a valid partial outcome", async () => {
    recordLoss(SCOPE_A, 700);
    recordLoss(SCOPE_A, 1000);
    const discarded: number[][] = [];

    const written = await persistDroppedLatencySignalMetrics({
      append: (rows) => [...rows],
      discard: (_appended, indexes) => discarded.push([...indexes]),
      flush: async () => {
        throw new Error("synthetic partial flush failure");
      },
      beginTracking: () => Symbol("partial-tracking"),
      consumeTracking: () => ({
        outcomes: [
          { sequence: 1, outcome: "succeeded" },
          { sequence: 2, outcome: "failed" }
        ]
      })
    }, NOW, SCOPE_A);

    expect(written).toBe(1);
    expect(discarded).toEqual([[1]]);
    expect(droppedLatencySignalSnapshot()).toMatchObject({
      total: 1,
      byReason: { [LATENCY_SIGNAL_LOSS_REASONS.stop]: 1 }
    });
  });

  it("never lets a scoped flush consume the legacy unscoped bucket", async () => {
    recordDroppedLatencySignal("legacy-unscoped-loss");
    recordLoss(SCOPE_A, 700);
    recordLoss(SCOPE_A_CLI, 850);
    recordLoss(SCOPE_B, 1000);

    const persistScope = async (scope: TestSignalScope) => {
      const persisted: DroppedLatencySignalMetricRow[] = [];
      const written = await persistDroppedLatencySignalMetrics({
        append: (rows) => {
          persisted.push(...rows);
          return [...rows];
        },
        discard: () => undefined,
        flush: async () => undefined
      }, NOW, scope);
      return { persisted, written };
    };

    const scopeA = await persistScope(SCOPE_A);
    expect(scopeA.written).toBe(1);
    expect(scopeA.persisted.map((row) => row.dims.reason)).toEqual([
      LATENCY_SIGNAL_LOSS_REASONS.coarsen
    ]);

    const scopeB = await persistScope(SCOPE_B);
    expect(scopeB.written).toBe(1);
    expect(scopeB.persisted.map((row) => row.dims.reason)).toEqual([
      LATENCY_SIGNAL_LOSS_REASONS.stop
    ]);
    expect(droppedLatencySignalSnapshot()).toMatchObject({
      total: 2,
      byReason: {
        "legacy-unscoped-loss": 1,
        [LATENCY_SIGNAL_LOSS_REASONS.sampleCut]: 1
      }
    });

    const scopeACli = await persistScope(SCOPE_A_CLI);
    expect(scopeACli.written).toBe(1);
    expect(scopeACli.persisted.map((row) => row.dims.reason)).toEqual([
      LATENCY_SIGNAL_LOSS_REASONS.sampleCut
    ]);
    expect(droppedLatencySignalSnapshot()).toMatchObject({
      total: 1,
      byReason: { "legacy-unscoped-loss": 1 }
    });

    const unscopedRows: DroppedLatencySignalMetricRow[] = [];
    expect(await persistDroppedLatencySignalMetrics({
      append: (rows) => {
        unscopedRows.push(...rows);
        return [...rows];
      },
      discard: () => undefined,
      flush: async () => undefined
    }, NOW)).toBe(1);
    expect(unscopedRows.map((row) => row.dims.reason)).toEqual(["legacy-unscoped-loss"]);
    expect(droppedLatencySignalSnapshot().total).toBe(0);
  });

  it("never retries workspace A's failed metric under workspace B", async () => {
    recordLoss(SCOPE_A, 700);
    await persistDroppedLatencySignalMetrics({
      append: (rows) => [...rows],
      discard: () => undefined,
      flush: async () => {
        throw new Error("workspace A metric failure");
      }
    }, NOW, SCOPE_A);

    recordLoss(SCOPE_B, 1000);
    const workspaceBRows: DroppedLatencySignalMetricRow[] = [];
    expect(await persistDroppedLatencySignalMetrics({
      append: (rows) => {
        workspaceBRows.push(...rows);
        return [...rows];
      },
      discard: () => undefined,
      flush: async () => undefined
    }, NOW, SCOPE_B)).toBe(1);
    expect(workspaceBRows.map((row) => row.dims.reason)).toEqual([
      LATENCY_SIGNAL_LOSS_REASONS.stop
    ]);

    const workspaceARetryRows: DroppedLatencySignalMetricRow[] = [];
    expect(await persistDroppedLatencySignalMetrics({
      append: (rows) => {
        workspaceARetryRows.push(...rows);
        return [...rows];
      },
      discard: () => undefined,
      flush: async () => undefined
    }, NOW, SCOPE_A)).toBe(1);
    expect(workspaceARetryRows.map((row) => row.dims.reason)).toEqual([
      LATENCY_SIGNAL_LOSS_REASONS.coarsen
    ]);
    expect(droppedLatencySignalSnapshot().total).toBe(0);
  });
});

describe("aggregate-only retention is real, not advisory", () => {
  it("keeps the request root and drops child spans at maxSpans 1, counting the loss", () => {
    const decision = applyLatencyBudgetLadder({
      usedRows: 700,
      budgetRows: BUDGET_ROWS,
      requestedSampleRate: 1
    });
    let tick = 0;
    const tracer = createBufferingLatencyTracer({
      workspaceId: "ws_demo",
      maxSpans: decision.maxSpans,
      sampleRate: decision.sampleRate,
      idFactory: () => `span_${tick++}`,
      clock: { now: () => tick, isoNow: () => "2026-08-24T00:00:00.000Z" }
    });
    tracer.startSpan({ unitKind: "tool", unitName: "hub.invoke_tool" }).end();
    tracer.startSpan({ unitKind: "store", unitName: "store.hydrate" }).end();
    const drained = tracer.drain();

    expect(drained).toHaveLength(1);
    expect(drained[0]).toMatchObject({ unitKind: "request", unitName: "request" });
    // The collector's own dropped-span accounting makes the coarsening visible in the row.
    expect(drained[0]!.metadata).toMatchObject({ droppedSpans: 2 });
  });
});
