import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  InMemoryHubStore,
  LATENCY_DROPPED_SIGNAL_METRIC_KEY,
  LATENCY_SIGNAL_LOSS_REASONS,
  applyProductionLatencyCaptureDecision,
  createBufferingLatencyTracer,
  createDemoDataset,
  drainAllDroppedLatencySignals,
  droppedLatencySignalSnapshot,
  resolveAuthoritativeProductionLatencyCaptureDecision,
  resolveLatencyCaptureSampleRate,
  resolveProductionLatencyCaptureDecision,
  sha256,
  type LatencySpanRecord,
  type LatencyTracer
} from "@serai/core";
import {
  finishAndPersistMcpLatency,
  flushMcpDroppedLatencySignalMetrics,
  newMcpLatencyTracer,
  persistMcpLatencySpans,
} from "../src/server-context.js";
import type { LatencyBudgetEnv } from "@serai/core";

const WORKSPACE_ID = "ws_demo";
const PROJECT_ID = "proj_serai";
const OTHER_WORKSPACE_ID = "ws_latency_other";
const OTHER_PROJECT_ID = "proj_latency_other";
const NOW = "2026-08-30T00:00:00.000Z";
const BUDGET_ENV = {
  SERAI_LATENCY_TRACE: "1",
  SERAI_LATENCY_SAMPLE_RATE: "0.25",
  SERAI_LATENCY_BUDGET_ROWS: "1334"
} satisfies LatencyBudgetEnv;

function cleanDataset() {
  const dataset = createDemoDataset();
  dataset.benchLatencySpans = [];
  dataset.metricSnapshots = [];
  return dataset;
}

class DurableCountStore extends InMemoryHubStore {
  override readonly capabilities = {
    backendKind: "jsonl",
    approvalReservationAtomicity: "local-file-linearizable",
    workflowClaimAtomicity: "local-file-linearizable",
    triggerDispatchAtomicity: "local-file-linearizable"
  } as const;

  readonly countQueries: Array<{ workspaceId: string; projectId?: string }> = [];

  constructor(
    private readonly usedRows: number,
    private readonly countFailure?: Error
  ) {
    super(cleanDataset());
  }

  override async countBenchLatencySpans(query: {
    workspaceId: string;
    projectId?: string;
  }): Promise<number> {
    this.countQueries.push(query);
    if (this.countFailure) throw this.countFailure;
    return this.usedRows;
  }
}

class MalformedCountStore extends DurableCountStore {
  rawAppendAttempts = 0;

  constructor(private readonly malformedCount: unknown) {
    super(0);
  }

  override async countBenchLatencySpans(query: {
    workspaceId: string;
    projectId?: string;
  }): Promise<number> {
    this.countQueries.push(query);
    return this.malformedCount as number;
  }

  override async appendBenchLatencySpans(records: LatencySpanRecord[]): Promise<void> {
    this.rawAppendAttempts += 1;
    await super.appendBenchLatencySpans(records);
  }
}

class RawAppendFailureStore extends DurableCountStore {
  rawAppendAttempts = 0;

  override async appendBenchLatencySpans(_records: LatencySpanRecord[]): Promise<void> {
    this.rawAppendAttempts += 1;
    throw new Error("synthetic raw latency append failure");
  }
}

class ThrowingSnapshotStore extends DurableCountStore {
  rawAppendAttempts = 0;

  override snapshot(): ReturnType<InMemoryHubStore["snapshot"]> {
    throw new Error("synthetic snapshot failure");
  }

  override async appendBenchLatencySpans(_records: LatencySpanRecord[]): Promise<void> {
    this.rawAppendAttempts += 1;
  }
}

class DiscardSnapshotFailureStore extends DurableCountStore {
  snapshotCalls = 0;
  rawAppendAttempts = 0;

  override snapshot(): ReturnType<InMemoryHubStore["snapshot"]> {
    this.snapshotCalls += 1;
    if (this.snapshotCalls > 1) throw new Error("synthetic metric discard snapshot failure");
    return super.snapshot();
  }

  override async appendBenchLatencySpans(records: LatencySpanRecord[]): Promise<void> {
    this.rawAppendAttempts += 1;
    await super.appendBenchLatencySpans(records);
  }
}

function finishedTrace(
  sampleRate = 0.25,
  scope: { workspaceId: string; projectId?: string } = {
    workspaceId: WORKSPACE_ID,
    projectId: PROJECT_ID
  },
  prefix = "mcp_latency_budget"
) {
  let id = 0;
  const tracer = createBufferingLatencyTracer({
    workspaceId: scope.workspaceId,
    projectId: scope.projectId,
    surface: "mcp",
    sampleRate,
    unitName: "mcp.latency_budget_test",
    idFactory: () => `${prefix}_${id++}`,
    clock: { now: () => id, isoNow: () => NOW }
  });
  tracer.startSpan({ unitKind: "store", unitName: "store.hydrate" }).end();
  tracer.finish();
  return tracer;
}

beforeEach(() => {
  drainAllDroppedLatencySignals();
  vi.useFakeTimers();
  vi.setSystemTime(new Date(NOW));
});

afterEach(() => {
  drainAllDroppedLatencySignals();
  vi.useRealTimers();
});

describe("MCP latency capture adapter", () => {
  it.each([
    ["durable default", true, {}, 0.25],
    ["ephemeral default", false, {}, 0],
    ["bench disable precedence", true, {
      SERAI_BENCH_TRACE: "0",
      SERAI_LATENCY_TRACE: "1",
      SERAI_LATENCY_SAMPLE_RATE: "1"
    }, 0],
    ["bench full-capture precedence", false, {
      SERAI_BENCH_TRACE: "1",
      SERAI_LATENCY_TRACE: "0",
      SERAI_LATENCY_SAMPLE_RATE: "0"
    }, 1],
    ["invalid bench switch", true, { SERAI_BENCH_TRACE: "yes" }, 0],
    ["legacy disable", true, { SERAI_LATENCY_TRACE: "0" }, 0],
    ["legacy sampled capture", false, {
      SERAI_LATENCY_TRACE: "1",
      SERAI_LATENCY_SAMPLE_RATE: "0.4"
    }, 0.4],
    ["invalid legacy switch", true, { SERAI_LATENCY_TRACE: "yes" }, 0],
    ["invalid legacy sample", false, {
      SERAI_LATENCY_TRACE: "1",
      SERAI_LATENCY_SAMPLE_RATE: "not-a-rate"
    }, 1],
    ["negative legacy sample", false, {
      SERAI_LATENCY_TRACE: "1",
      SERAI_LATENCY_SAMPLE_RATE: "-1"
    }, 0]
  ] as const)("uses Core's %s contract", async (_label, durableRuntime, env, expectedRate) => {
    expect(resolveLatencyCaptureSampleRate({ durableRuntime, env })).toBe(expectedRate);

    const tracer = await newMcpLatencyTracer({
      toolName: "hub_latency_contract",
      workspaceId: WORKSPACE_ID,
      projectId: PROJECT_ID
    }, {
      durableRuntime,
      env,
      random: () => 0
    });

    if (expectedRate === 0) {
      expect(tracer).toBeUndefined();
      return;
    }
    expect(tracer).toBeDefined();
    expect(tracer!.drain()[0]?.sampleRate).toBe(expectedRate);
  });

  it("treats tracer-construction faults as disabled telemetry", async () => {
    await expect(newMcpLatencyTracer({
      toolName: "hub_latency_construction_failure",
      workspaceId: WORKSPACE_ID,
      projectId: PROJECT_ID
    }, {
      durableRuntime: true,
      env: {},
      random: () => {
        throw new Error("synthetic sampling RNG failure");
      }
    })).resolves.toBeUndefined();
  });
});

describe("MCP production latency budget persistence", () => {
  it.each([
    {
      label: "full",
      usedRows: 0,
      tier: "full",
      sampleRate: 0.25,
      maxSpans: 200,
      retention: "full-trace",
      retained: 3
    },
    {
      label: "aggregate-only",
      usedRows: 700,
      tier: "aggregate-only",
      sampleRate: 0.25,
      maxSpans: 1,
      retention: "roots-only",
      retained: 1
    },
    {
      label: "reduced-sample",
      usedRows: 850,
      tier: "reduced-sample",
      sampleRate: 0.05,
      maxSpans: 1,
      retention: "roots-only",
      retained: 1
    },
    {
      label: "stopped",
      usedRows: 1000,
      tier: "stopped",
      sampleRate: 0,
      maxSpans: 200,
      retention: "none",
      retained: 0
    }
  ] as const)("applies the authoritative $label rung", async (expected) => {
    const store = new DurableCountStore(expected.usedRows);
    const decision = await resolveAuthoritativeProductionLatencyCaptureDecision({
      store,
      workspaceId: WORKSPACE_ID,
      projectId: PROJECT_ID,
      durableRuntime: true,
      env: BUDGET_ENV
    });

    expect(store.countQueries).toEqual([{ workspaceId: WORKSPACE_ID, projectId: PROJECT_ID }]);
    expect(decision).toMatchObject({
      tier: expected.tier,
      sampleRate: expected.sampleRate,
      maxSpans: expected.maxSpans,
      retention: expected.retention
    });

    const records = finishedTrace(expected.sampleRate || 0.25).drain();
    const retained = applyProductionLatencyCaptureDecision(records, decision!);
    expect(retained).toHaveLength(expected.retained);
    if (expected.retention === "roots-only") {
      expect(retained.every((record) => record.parentSpanId === undefined)).toBe(true);
    }
  });

  it.each([
    ["full", 0, 0.25, 3, undefined],
    ["aggregate-only", 700, 0.25, 1, LATENCY_SIGNAL_LOSS_REASONS.coarsen],
    ["reduced-sample", 850, 0.05, 1, LATENCY_SIGNAL_LOSS_REASONS.sampleCut],
    ["stopped", 1000, 0.25, 0, LATENCY_SIGNAL_LOSS_REASONS.stop]
  ] as const)("makes the MCP adapter consume Core's %s policy", async (
    _tier,
    usedRows,
    capturedSampleRate,
    retained,
    lossReason
  ) => {
    const store = new DurableCountStore(usedRows);

    await persistMcpLatencySpans(finishedTrace(capturedSampleRate), {
      store,
      env: BUDGET_ENV,
      flush: async () => undefined
    });

    expect(store.snapshot().benchLatencySpans).toHaveLength(retained);
    if (retained === 1) {
      expect(store.snapshot().benchLatencySpans[0]?.parentSpanId).toBeUndefined();
    }
    expect(store.snapshot().metricSnapshots.map((row) => row.dims.reason))
      .toEqual(lossReason ? [lossReason] : []);
    expect(store.countQueries).toEqual([{ workspaceId: WORKSPACE_ID, projectId: PROJECT_ID }]);
  });

  it("enforces the full-rung maxSpans ceiling", () => {
    const decision = resolveProductionLatencyCaptureDecision({
      dataset: cleanDataset(),
      workspaceId: WORKSPACE_ID,
      projectId: PROJECT_ID,
      durableRuntime: true,
      authoritativeUsedRows: 0,
      env: BUDGET_ENV
    });
    const root = finishedTrace().drain().find((record) => !record.parentSpanId)!;
    const oversized = Array.from({ length: 205 }, (_, index) => ({
      ...root,
      id: `mcp_latency_oversized_${index}`,
      spanId: `mcp_latency_oversized_span_${index}`
    }));

    expect(applyProductionLatencyCaptureDecision(oversized, decision!)).toHaveLength(200);
  });

  it("applies deterministic second-stage sampling and records the effective rate", () => {
    const decision = resolveProductionLatencyCaptureDecision({
      dataset: cleanDataset(),
      workspaceId: WORKSPACE_ID,
      projectId: PROJECT_ID,
      durableRuntime: true,
      authoritativeUsedRows: 850,
      env: BUDGET_ENV
    });
    const root = finishedTrace(0.25).drain().find((record) => !record.parentSpanId)!;
    let suffix = 0;
    let traceId = "";
    do {
      traceId = `mcp_latency_sampled_${suffix++}`;
    } while (Number.parseInt(sha256(traceId).slice(0, 13), 16) / 0x10_0000_0000_0000 >= 0.2);
    let rejectedTraceId = "";
    do {
      rejectedTraceId = `mcp_latency_rejected_${suffix++}`;
    } while (Number.parseInt(sha256(rejectedTraceId).slice(0, 13), 16) / 0x10_0000_0000_0000 < 0.2);

    const retained = applyProductionLatencyCaptureDecision([{ ...root, traceId }], decision!);
    expect(retained).toHaveLength(1);
    expect(retained[0]?.sampleRate).toBe(0.05);
    expect(applyProductionLatencyCaptureDecision([
      { ...root, traceId: rejectedTraceId }
    ], decision!)).toEqual([]);
  });

  it("persists only the request root and the coarsening loss metric", async () => {
    const store = new DurableCountStore(700);
    await persistMcpLatencySpans(finishedTrace(), {
      store,
      env: BUDGET_ENV,
      flush: async () => undefined
    });

    expect(store.snapshot().benchLatencySpans).toEqual([
      expect.objectContaining({
        unitKind: "request",
        unitName: "mcp.latency_budget_test"
      })
    ]);
    expect(store.snapshot().benchLatencySpans[0]?.parentSpanId).toBeUndefined();
    expect(store.snapshot().metricSnapshots).toEqual([
      expect.objectContaining({
        metricKey: LATENCY_DROPPED_SIGNAL_METRIC_KEY,
        dims: { reason: LATENCY_SIGNAL_LOSS_REASONS.coarsen },
        value: 1
      })
    ]);
    expect(droppedLatencySignalSnapshot().total).toBe(0);
  });

  it("fails raw persistence closed when the authoritative count is unavailable", async () => {
    const store = new DurableCountStore(0, new Error("authoritative count unavailable"));
    await persistMcpLatencySpans(finishedTrace(), {
      store,
      env: BUDGET_ENV,
      flush: async () => undefined
    });

    expect(store.snapshot().benchLatencySpans).toEqual([]);
    expect(store.snapshot().metricSnapshots).toEqual([
      expect.objectContaining({
        metricKey: LATENCY_DROPPED_SIGNAL_METRIC_KEY,
        dims: { reason: LATENCY_SIGNAL_LOSS_REASONS.stop },
        value: 1
      })
    ]);
  });

  it.each([
    ["NaN", Number.NaN],
    ["infinity", Number.POSITIVE_INFINITY],
    ["negative", -1],
    ["fractional", 700.5],
    ["numeric string", "700"]
  ])("fails raw persistence closed for a malformed %s count", async (_label, count) => {
    const store = new MalformedCountStore(count);

    await expect(finishAndPersistMcpLatency(finishedTrace(), "ok", undefined, {
      store,
      env: BUDGET_ENV,
      flush: async () => undefined
    })).resolves.toBeUndefined();

    expect(store.rawAppendAttempts).toBe(0);
    expect(store.snapshot().benchLatencySpans).toEqual([]);
    expect(store.snapshot().metricSnapshots).toEqual([
      expect.objectContaining({
        dims: { reason: LATENCY_SIGNAL_LOSS_REASONS.stop },
        value: 1
      })
    ]);
  });

  it("isolates a throwing snapshot from an otherwise successful MCP result", async () => {
    const store = new ThrowingSnapshotStore(0);
    const handlerPath = async () => {
      const result = { content: [{ type: "text", text: "handler succeeded" }] };
      await finishAndPersistMcpLatency(finishedTrace(), "ok", undefined, {
        store,
        env: BUDGET_ENV
      });
      return result;
    };

    await expect(handlerPath()).resolves.toEqual({
      content: [{ type: "text", text: "handler succeeded" }]
    });
    expect(store.rawAppendAttempts).toBe(0);
    expect(droppedLatencySignalSnapshot({
      workspaceId: WORKSPACE_ID,
      projectId: PROJECT_ID,
      surface: "mcp"
    })).toMatchObject({
      total: 1,
      byReason: { [LATENCY_SIGNAL_LOSS_REASONS.policyFailure]: 1 }
    });
  });

  it("isolates raw append failure from an otherwise successful MCP result", async () => {
    const store = new RawAppendFailureStore(0);

    await expect(finishAndPersistMcpLatency(finishedTrace(), "ok", undefined, {
      store,
      env: BUDGET_ENV,
      flush: async () => undefined
    })).resolves.toBeUndefined();

    expect(store.rawAppendAttempts).toBe(1);
    expect(store.snapshot().benchLatencySpans).toEqual([]);
    expect(droppedLatencySignalSnapshot({
      workspaceId: WORKSPACE_ID,
      projectId: PROJECT_ID,
      surface: "mcp"
    })).toMatchObject({
      total: 1,
      byReason: { [LATENCY_SIGNAL_LOSS_REASONS.rawWriteFailure]: 1 }
    });
  });

  it("preserves the original handler error when tracer.finish itself throws", async () => {
    const original = new Error("original MCP handler failure");
    const throwingTracer: LatencyTracer = {
      enabled: true,
      traceId: "throwing_finish_trace",
      startSpan: () => ({ id: "unused", end: () => undefined }),
      finish: () => {
        throw new Error("synthetic latency finish failure");
      },
      drain: () => []
    };

    const handlerPath = async () => {
      try {
        throw original;
      } catch (error) {
        await finishAndPersistMcpLatency(throwingTracer, "error", { phase: "handler" });
        throw error;
      }
    };

    await expect(handlerPath()).rejects.toBe(original);
  });

  it("keeps dropped-metric beginTracking failure retryable and still writes permitted raw roots", async () => {
    const store = new DurableCountStore(700);

    await expect(finishAndPersistMcpLatency(finishedTrace(), "ok", undefined, {
      store,
      env: BUDGET_ENV,
      beginTracking: () => {
        throw new Error("synthetic beginTracking failure");
      }
    })).resolves.toBeUndefined();

    expect(store.snapshot().benchLatencySpans).toHaveLength(1);
    expect(droppedLatencySignalSnapshot({
      workspaceId: WORKSPACE_ID,
      projectId: PROJECT_ID,
      surface: "mcp"
    })).toMatchObject({
      total: 1,
      byReason: { [LATENCY_SIGNAL_LOSS_REASONS.coarsen]: 1 }
    });
  });

  it("forwards owned-batch sealing before the MCP metric flush", async () => {
    const store = new DurableCountStore(700);
    const token = Symbol("mcp-owned-loss-metric");
    const callbacks: string[] = [];

    await expect(finishAndPersistMcpLatency(finishedTrace(), "ok", undefined, {
      store,
      env: BUDGET_ENV,
      beginTracking: () => {
        callbacks.push("begin");
        return token;
      },
      sealTracking: (received) => {
        expect(received).toBe(token);
        expect(store.snapshot().metricSnapshots).toHaveLength(1);
        callbacks.push("seal");
        return true;
      },
      flush: async () => {
        callbacks.push("flush");
      },
      consumeTracking: (received) => {
        expect(received).toBe(token);
        callbacks.push("consume");
        return { outcomes: [{ sequence: 1, outcome: "succeeded" }] };
      }
    })).resolves.toBeUndefined();

    expect(callbacks).toEqual(["begin", "seal", "flush", "consume"]);
    expect(store.snapshot().benchLatencySpans).toHaveLength(1);
    expect(droppedLatencySignalSnapshot({
      workspaceId: WORKSPACE_ID,
      projectId: PROJECT_ID,
      surface: "mcp"
    }).total).toBe(0);
  });

  it("keeps consumeTracking failure retryable without changing the MCP outcome", async () => {
    const store = new DurableCountStore(700);

    await expect(finishAndPersistMcpLatency(finishedTrace(), "ok", undefined, {
      store,
      env: BUDGET_ENV,
      flush: async () => undefined,
      beginTracking: () => Symbol("throwing-consumer"),
      consumeTracking: () => {
        throw new Error("synthetic consumeTracking failure");
      }
    })).resolves.toBeUndefined();

    expect(store.snapshot().benchLatencySpans).toHaveLength(1);
    expect(store.snapshot().metricSnapshots).toEqual([]);
    expect(droppedLatencySignalSnapshot({
      workspaceId: WORKSPACE_ID,
      projectId: PROJECT_ID,
      surface: "mcp"
    }).total).toBe(1);
  });

  it("swallows metric flush and discard failures while retaining the retry signal", async () => {
    const store = new DiscardSnapshotFailureStore(700);

    await expect(finishAndPersistMcpLatency(finishedTrace(), "ok", undefined, {
      store,
      env: BUDGET_ENV,
      flush: async () => {
        throw new Error("synthetic metric flush failure");
      }
    })).resolves.toBeUndefined();

    expect(store.rawAppendAttempts).toBe(1);
    expect(droppedLatencySignalSnapshot({
      workspaceId: WORKSPACE_ID,
      projectId: PROJECT_ID,
      surface: "mcp"
    }).total).toBe(1);
  });

  it("keeps failed metric retries attached to their original scope", async () => {
    const store = new DurableCountStore(700);
    const scopeA = { workspaceId: WORKSPACE_ID, projectId: PROJECT_ID };
    const scopeB = { workspaceId: OTHER_WORKSPACE_ID, projectId: OTHER_PROJECT_ID };
    const signalScopeA = { ...scopeA, surface: "mcp" as const };

    await persistMcpLatencySpans(finishedTrace(0.25, scopeA, "scope_a_failed"), {
      store,
      env: BUDGET_ENV,
      flush: async () => {
        throw new Error("scope A metric failure");
      }
    });
    await persistMcpLatencySpans(finishedTrace(0.25, scopeB, "scope_b_success"), {
      store,
      env: BUDGET_ENV,
      flush: async () => undefined
    });

    const scopeBMetrics = store.snapshot().metricSnapshots.filter((row) =>
      row.workspaceId === scopeB.workspaceId && row.projectId === scopeB.projectId
    );
    expect(scopeBMetrics).toEqual([
      expect.objectContaining({
        dims: { reason: LATENCY_SIGNAL_LOSS_REASONS.coarsen },
        value: 1
      })
    ]);
    expect(droppedLatencySignalSnapshot(signalScopeA)).toMatchObject({
      total: 1,
      byReason: { [LATENCY_SIGNAL_LOSS_REASONS.coarsen]: 1 }
    });

    await flushMcpDroppedLatencySignalMetrics(store, signalScopeA, NOW, {
      flush: async () => undefined
    });
    const scopeAMetrics = store.snapshot().metricSnapshots.filter((row) =>
      row.workspaceId === scopeA.workspaceId && row.projectId === scopeA.projectId
    );
    expect(scopeAMetrics).toEqual([
      expect.objectContaining({
        dims: { reason: LATENCY_SIGNAL_LOSS_REASONS.coarsen },
        value: 1
      })
    ]);
    expect(droppedLatencySignalSnapshot().total).toBe(0);
  });

  it("serializes concurrent scopes without combining their loss metrics", async () => {
    const store = new DurableCountStore(700);
    const scopeA = { workspaceId: WORKSPACE_ID, projectId: PROJECT_ID };
    const scopeB = { workspaceId: OTHER_WORKSPACE_ID, projectId: OTHER_PROJECT_ID };

    await Promise.all([
      persistMcpLatencySpans(finishedTrace(0.25, scopeA, "scope_a_concurrent"), {
        store,
        env: BUDGET_ENV,
        flush: async () => undefined
      }),
      persistMcpLatencySpans(finishedTrace(0.25, scopeB, "scope_b_concurrent"), {
        store,
        env: BUDGET_ENV,
        flush: async () => undefined
      })
    ]);

    expect(store.snapshot().metricSnapshots.map((row) => ({
      workspaceId: row.workspaceId,
      projectId: row.projectId,
      reason: row.dims.reason,
      value: row.value
    }))).toEqual(expect.arrayContaining([
      { ...scopeA, reason: LATENCY_SIGNAL_LOSS_REASONS.coarsen, value: 1 },
      { ...scopeB, reason: LATENCY_SIGNAL_LOSS_REASONS.coarsen, value: 1 }
    ]));
    expect(store.snapshot().metricSnapshots).toHaveLength(2);
    expect(droppedLatencySignalSnapshot().total).toBe(0);
  });

  it("persists every lossy rung as a scoped dropped-signal metric", async () => {
    const store = new InMemoryHubStore(cleanDataset());
    for (const authoritativeUsedRows of [700, 850, 1000]) {
      resolveProductionLatencyCaptureDecision({
        dataset: store.snapshot(),
        workspaceId: WORKSPACE_ID,
        projectId: PROJECT_ID,
        durableRuntime: true,
        authoritativeUsedRows,
        env: BUDGET_ENV
      });
    }

    const written = await flushMcpDroppedLatencySignalMetrics(
      store,
      { workspaceId: WORKSPACE_ID, projectId: PROJECT_ID },
      NOW
    );

    expect(written).toBe(3);
    expect(droppedLatencySignalSnapshot().total).toBe(0);
    expect(store.snapshot().metricSnapshots.map((row) => row.dims.reason).sort()).toEqual([
      LATENCY_SIGNAL_LOSS_REASONS.coarsen,
      LATENCY_SIGNAL_LOSS_REASONS.sampleCut,
      LATENCY_SIGNAL_LOSS_REASONS.stop
    ].sort());
  });

  it("restores undurable dropped signals for retry", async () => {
    const store = new InMemoryHubStore(cleanDataset());
    resolveProductionLatencyCaptureDecision({
      dataset: store.snapshot(),
      workspaceId: WORKSPACE_ID,
      projectId: PROJECT_ID,
      durableRuntime: true,
      authoritativeUsedRows: 700,
      env: BUDGET_ENV
    });

    const failed = await flushMcpDroppedLatencySignalMetrics(
      store,
      { workspaceId: WORKSPACE_ID, projectId: PROJECT_ID },
      NOW,
      { flush: async () => { throw new Error("synthetic metric failure"); } }
    );
    expect(failed).toBe(0);
    expect(store.snapshot().metricSnapshots).toEqual([]);
    expect(droppedLatencySignalSnapshot()).toMatchObject({
      total: 1,
      byReason: { [LATENCY_SIGNAL_LOSS_REASONS.coarsen]: 1 }
    });

    const retried = await flushMcpDroppedLatencySignalMetrics(
      store,
      { workspaceId: WORKSPACE_ID, projectId: PROJECT_ID },
      NOW
    );
    expect(retried).toBe(1);
    expect(droppedLatencySignalSnapshot().total).toBe(0);
  });
});
