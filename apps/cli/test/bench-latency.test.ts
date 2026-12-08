import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  InMemoryHubStore,
  LATENCY_DROPPED_SIGNAL_METRIC_KEY,
  LATENCY_SIGNAL_LOSS_REASONS,
  SupabaseHubStore,
  appendMetricSnapshots,
  applyProductionLatencyCaptureDecision as applySharedProductionLatencyCaptureDecision,
  applyLatencyBudgetLadder,
  createBufferingLatencyTracer,
  createDemoDataset,
  drainAllDroppedLatencySignals,
  droppedLatencySignalSnapshot,
  hydrationSectionsForCliCommand,
  resolveProductionLatencyCaptureDecision as resolveSharedProductionLatencyCaptureDecision,
  type LatencySpanRecord,
  type LatencyTracer
} from "@serai/core";
import {
  applyProductionLatencyCaptureDecision,
  finishAndPersistLatency,
  flushDroppedLatencySignalMetrics,
  resolveProductionLatencyCaptureDecision
} from "../src/bench/latency-telemetry.js";
import { resolveLatencyBenchScenarioTuning } from "../src/bench/latency.js";

import { SPAWN_CHILD_WATCHDOG_MS, useSpawnSuiteTimeouts } from "./spawn-suite-timeouts.js";
import { cliNodeArgs } from "./cli-launch.js";

// This suite spawns the tsx CLI per case to measure real bench latency; a single child costs seconds
// under fleet load, so the package's 30s default is an arithmetic false red here, not a hang
// signal. See spawn-suite-timeouts.ts.
useSpawnSuiteTimeouts();

const cliRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const workspaceRoot = resolve(cliRoot, "../..");

// Credential-free spawns must never read the operator's real `~/.serai` enrollments:
// a divergent legacy `agent.json` on the host would otherwise print a stderr warning
// and couple the empty-stderr assertions below to machine state.
let fixtureHome = "";

beforeAll(() => {
  fixtureHome = mkdtempSync(join(tmpdir(), "serai-cli-bench-latency-home-"));
});

afterAll(() => {
  rmSync(fixtureHome, { recursive: true, force: true });
  fixtureHome = "";
});
const cliEntry = resolve(cliRoot, "src/index.ts");
const tsxCli = fileURLToPath(new URL("../node_modules/tsx/dist/cli.mjs", import.meta.url));

interface RunResult {
  stdout: string;
  stderr: string;
  code: number | null;
}

// Shared per-child SIGKILL watchdog; see spawn-suite-timeouts.ts for why it is 60s.
const RUN_HUB_TIMEOUT_MS = SPAWN_CHILD_WATCHDOG_MS;
const OLD_CODE_VERSION = "1111111111111111111111111111111111111111";
const LATENCY_SCOPE = { workspaceId: "ws_demo", projectId: "proj_serai" };
const OTHER_LATENCY_SCOPE = { workspaceId: "ws_latency_other", projectId: "proj_latency_other" };
const LATENCY_BUDGET_ENV = {
  SERAI_LATENCY_TRACE: "1",
  SERAI_LATENCY_SAMPLE_RATE: "0.25",
  SERAI_LATENCY_BUDGET_ROWS: "1334"
};

async function runHub(args: string[], env?: Record<string, string>): Promise<RunResult> {
  const { FORCE_COLOR: _forceColor, ...parentEnv } = process.env;
  return await new Promise<RunResult>((resolveResult, reject) => {
    const child = spawn(process.execPath, cliNodeArgs(args, [tsxCli, cliEntry]), {
      cwd: workspaceRoot,
      env: {
        ...parentEnv,
        HOME: fixtureHome,
        USERPROFILE: fixtureHome,
        NO_COLOR: "1",
        SERAI_RUNTIME_MODE: "demo",
        SUPABASE_URL: "",
        NEXT_PUBLIC_SUPABASE_URL: "",
        SUPABASE_SERVICE_ROLE_KEY: "",
        SERAI_CONTEXT_CACHE_PATH: "off",
        SERAI_ENFORCEMENT: "",
        CLAUDECODE: "",
        CLAUDE_CODE_ENTRYPOINT: "",
        ...env
      }
    });
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error(`runHub timed out after ${RUN_HUB_TIMEOUT_MS}ms: hub ${args.join(" ")}\n--- stdout ---\n${stdout}\n--- stderr ---\n${stderr}`));
    }, RUN_HUB_TIMEOUT_MS);
    timer.unref?.();
    child.stdout.on("data", (chunk: Buffer) => {
      stdout += chunk.toString();
    });
    child.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString();
    });
    child.on("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolveResult({ stdout, stderr, code });
    });
  });
}

function parseJson(stdout: string): unknown {
  return JSON.parse(stdout);
}

function cleanLatencyDataset() {
  const dataset = createDemoDataset();
  dataset.benchLatencySpans = [];
  dataset.metricSnapshots = [];
  return dataset;
}

class CliDurableCountStore extends InMemoryHubStore {
  override readonly capabilities = {
    backendKind: "jsonl",
    approvalReservationAtomicity: "local-file-linearizable",
    workflowClaimAtomicity: "local-file-linearizable",
    triggerDispatchAtomicity: "local-file-linearizable"
  } as const;

  constructor(
    private readonly usedRows: number,
    private readonly countFailure?: Error
  ) {
    super(cleanLatencyDataset());
  }

  override async countBenchLatencySpans(): Promise<number> {
    if (this.countFailure) throw this.countFailure;
    return this.usedRows;
  }
}

class CliRawAppendFailureStore extends CliDurableCountStore {
  rawAppendAttempts = 0;

  override async appendBenchLatencySpans(_records: LatencySpanRecord[]): Promise<void> {
    this.rawAppendAttempts += 1;
    throw new Error("synthetic CLI raw latency append failure");
  }
}

class CliThrowingSnapshotStore extends CliDurableCountStore {
  rawAppendAttempts = 0;

  override snapshot(): ReturnType<InMemoryHubStore["snapshot"]> {
    throw new Error("synthetic CLI snapshot failure");
  }

  override async appendBenchLatencySpans(_records: LatencySpanRecord[]): Promise<void> {
    this.rawAppendAttempts += 1;
  }
}

function cliTrace(
  scope: { workspaceId: string; projectId?: string } = LATENCY_SCOPE,
  prefix = "cli_latency_contract"
): LatencyTracer {
  let id = 0;
  const tracer = createBufferingLatencyTracer({
    ...scope,
    surface: "cli",
    sampleRate: 0.25,
    unitName: "cli.latency_contract",
    idFactory: () => `${prefix}_${id++}`,
    clock: { now: () => id, isoNow: () => "2026-08-30T00:00:00.000Z" }
  });
  tracer.startSpan({ unitKind: "store", unitName: "store.hydrate" }).end();
  return tracer;
}

describe("production latency budget wiring", () => {
  beforeEach(() => {
    drainAllDroppedLatencySignals();
  });

  it("re-exports the shared Core decision and filtering contract", () => {
    expect(resolveProductionLatencyCaptureDecision).toBe(resolveSharedProductionLatencyCaptureDecision);
    expect(applyProductionLatencyCaptureDecision).toBe(applySharedProductionLatencyCaptureDecision);
  });

  it("uses the latest durable row observation and consumes the full coarsening decision", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    appendMetricSnapshots(store, { workspaceId: "ws_demo", projectId: "proj_serai" }, [{
      metricKey: "lifecycle.entry.rows",
      dims: { registryId: "table:bench_latency_spans" },
      value: 700,
      window: "point",
      source: "projection",
      recordedAt: "2026-08-30T00:00:00.000Z"
    }]);

    const decision = resolveProductionLatencyCaptureDecision({
      dataset: store.snapshot(),
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      durableRuntime: true,
      env: { SERAI_LATENCY_BUDGET_ROWS: "1334" }
    });

    expect(decision).toMatchObject({
      tier: "aggregate-only",
      usedRatio: 0.7,
      maxSpans: 1,
      retention: "roots-only",
      writeRawSpans: true,
      lossReason: LATENCY_SIGNAL_LOSS_REASONS.coarsen
    });

    let id = 0;
    const tracer = createBufferingLatencyTracer({
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      sampleRate: 0.25,
      idFactory: () => `latency_policy_${id++}`,
      clock: { now: () => id, isoNow: () => "2026-08-30T00:00:00.000Z" }
    });
    tracer.startSpan({ unitKind: "store", unitName: "store.hydrate" }).end();
    const retained = applyProductionLatencyCaptureDecision(tracer.drain(), decision!);
    expect(retained).toHaveLength(1);
    expect(retained[0]).toMatchObject({ unitKind: "request" });
    expect(retained[0]?.parentSpanId).toBeUndefined();
  });

  it.each([
    "task:note",
    "session-start",
    "context-frame",
    "version",
    "hook-stop"
  ])("uses authoritative durable usage after the bounded %s hydration diet", async (command) => {
    const dataset = createDemoDataset();
    dataset.metricSnapshots = [];
    dataset.benchLatencySpans = [];
    const sections = hydrationSectionsForCliCommand(command);
    expect(sections).toEqual(expect.any(Array));
    expect(sections).not.toContain("metrics");

    class AuthoritativeLatencyStore extends InMemoryHubStore {
      override readonly capabilities = {
        backendKind: "jsonl",
        approvalReservationAtomicity: "local-file-linearizable",
        workflowClaimAtomicity: "local-file-linearizable",
        triggerDispatchAtomicity: "local-file-linearizable"
      } as const;

      override async countBenchLatencySpans(): Promise<number> {
        return 315_000;
      }
    }
    const store = new AuthoritativeLatencyStore(dataset);
    let id = 0;
    const tracer = createBufferingLatencyTracer({
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      sampleRate: 0.25,
      unitName: `cli.${command}`,
      idFactory: () => `latency_authority_${id++}`,
      clock: { now: () => id, isoNow: () => "2026-08-30T00:00:00.000Z" }
    });
    tracer.startSpan({ unitKind: "store", unitName: "store.hydrate" }).end();

    await finishAndPersistLatency(tracer, "ok", undefined, {
      store,
      flush: async () => undefined,
      env: { SERAI_LATENCY_BUDGET_ROWS: "600000" }
    });

    // The exact shared finish path used by every listed command consumes the authoritative count:
    // 70% keeps only the request root (maxSpans=1, roots-only), despite an empty fresh snapshot.
    expect(store.snapshot().benchLatencySpans).toHaveLength(1);
    expect(store.snapshot().benchLatencySpans[0]).toMatchObject({
      unitKind: "request",
      unitName: `cli.${command}`
    });
  });

  it("turns the stopped decision into zero durable raw rows", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    appendMetricSnapshots(store, { workspaceId: "ws_demo", projectId: "proj_serai" }, [{
      metricKey: "lifecycle.entry.rows",
      dims: { registryId: "table:bench_latency_spans" },
      value: 1000,
      window: "point",
      source: "projection"
    }]);
    const decision = resolveProductionLatencyCaptureDecision({
      dataset: store.snapshot(),
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      durableRuntime: true,
      env: { SERAI_LATENCY_BUDGET_ROWS: "1334" }
    });
    const tracer = createBufferingLatencyTracer({ workspaceId: "ws_demo", sampleRate: 0.25 });

    expect(decision).toMatchObject({ tier: "stopped", writeRawSpans: false });
    expect(applyProductionLatencyCaptureDecision(tracer.drain(), decision!)).toEqual([]);
  });

  it("persists every drained signal-loss reason once and clears the process counter", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    applyLatencyBudgetLadder({ usedRows: 700, budgetRows: 1334, requestedSampleRate: 0.25, signalScope: LATENCY_SCOPE });
    applyLatencyBudgetLadder({ usedRows: 1000, budgetRows: 1334, requestedSampleRate: 0.25, signalScope: LATENCY_SCOPE });

    const written = await flushDroppedLatencySignalMetrics(store, {
      workspaceId: "ws_demo",
      projectId: "proj_serai"
    }, "2026-08-30T00:00:00.000Z");

    expect(written).toBe(2);
    expect(droppedLatencySignalSnapshot().total).toBe(0);
    expect(store.snapshot().metricSnapshots).toEqual(expect.arrayContaining([
      expect.objectContaining({
        metricKey: LATENCY_DROPPED_SIGNAL_METRIC_KEY,
        dims: { reason: LATENCY_SIGNAL_LOSS_REASONS.coarsen },
        value: 1
      }),
      expect.objectContaining({
        metricKey: LATENCY_DROPPED_SIGNAL_METRIC_KEY,
        dims: { reason: LATENCY_SIGNAL_LOSS_REASONS.stop },
        value: 1
      })
    ]));
  });

  it("restores a drained loss counter when a queued Supabase metric fails, then clears it after retry", async () => {
    let failMetricInserts = 1;
    let metricInsertAttempts = 0;
    const makeBuilder = (table: string) => {
      let single = false;
      const builder: Record<string, unknown> = {
        select: () => builder,
        eq: () => builder,
        is: () => builder,
        or: () => builder,
        gt: () => builder,
        in: () => builder,
        order: () => builder,
        limit: () => builder,
        range: () => builder,
        maybeSingle: () => {
          single = true;
          return builder;
        },
        single: () => {
          single = true;
          return builder;
        },
        insert: () => {
          if (table === "metric_snapshots") {
            metricInsertAttempts += 1;
            if (failMetricInserts > 0) {
              failMetricInserts -= 1;
              return Promise.resolve({ error: { message: "synthetic queued metric failure" } });
            }
          }
          return Promise.resolve({ error: null });
        },
        upsert: () => Promise.resolve({ error: null }),
        update: () => builder,
        delete: () => builder,
        then: (onFulfilled: (value: unknown) => unknown, onRejected?: (reason: unknown) => unknown) => {
          const data = single
            ? table === "projects"
              ? { id: "proj_serai", workspace_id: "ws_demo", owner_id: "owner_demo", slug: "serai" }
              : { id: "ws_demo", owner_id: "owner_demo", slug: "northwind" }
            : [];
          return Promise.resolve({ data, error: null }).then(onFulfilled, onRejected);
        }
      };
      return builder;
    };
    const client = {
      from: (table: string) => makeBuilder(table),
      rpc: () => Promise.resolve({ data: [], error: null })
    };
    const store = new SupabaseHubStore(createDemoDataset(), {
      url: "http://127.0.0.1:1",
      serviceRoleKey: "test-only-service-role-value",
      client: client as never
    });
    const persistence = {
      flush: async () => {
        await store.flush();
      },
      beginTracking: () => store.beginTrackedWriteBatch(),
      sealTracking: (token: unknown) => store.sealTrackedWriteBatch(token),
      consumeTracking: (token: unknown) => store.consumeTrackedWriteBatch(token)
    };
    applyLatencyBudgetLadder({ usedRows: 700, budgetRows: 1000, requestedSampleRate: 0.25, signalScope: LATENCY_SCOPE });
    const failedWrite = await flushDroppedLatencySignalMetrics(
      store,
      { workspaceId: "ws_demo", projectId: "proj_serai" },
      "2026-08-30T00:00:00.000Z",
      persistence
    );
    await store.flush().catch(() => undefined);

    expect(failedWrite).toBe(0);
    expect(droppedLatencySignalSnapshot()).toMatchObject({ total: 1 });
    expect(store.snapshot().metricSnapshots.filter(
      (row) => row.metricKey === LATENCY_DROPPED_SIGNAL_METRIC_KEY
    )).toEqual([]);

    const retriedWrite = await flushDroppedLatencySignalMetrics(
      store,
      { workspaceId: "ws_demo", projectId: "proj_serai" },
      "2026-08-30T00:01:00.000Z",
      persistence
    );

    expect(retriedWrite).toBe(1);
    expect(metricInsertAttempts).toBe(2);
    expect(droppedLatencySignalSnapshot().total).toBe(0);
  });

  it("keeps an unrelated concurrent Supabase failure outside the owned loss-metric batch", async () => {
    let failUnrelatedInserts = 1;
    const durableLossValues: number[] = [];
    const makeBuilder = (table: string) => {
      let single = false;
      const builder: Record<string, unknown> = {
        select: () => builder,
        eq: () => builder,
        is: () => builder,
        or: () => builder,
        gt: () => builder,
        in: () => builder,
        order: () => builder,
        limit: () => builder,
        range: () => builder,
        maybeSingle: () => {
          single = true;
          return builder;
        },
        single: () => {
          single = true;
          return builder;
        },
        insert: (row: unknown) => {
          if (table === "metric_snapshots") {
            const metricRow = row as { metric_key?: string; value?: number };
            if (metricRow.metric_key === LATENCY_DROPPED_SIGNAL_METRIC_KEY) {
              durableLossValues.push(Number(metricRow.value));
            }
            if (metricRow.metric_key === "test.unrelated.concurrent" && failUnrelatedInserts > 0) {
              failUnrelatedInserts -= 1;
              return Promise.resolve({ error: { message: "synthetic unrelated queued failure" } });
            }
          }
          return Promise.resolve({ error: null });
        },
        upsert: () => Promise.resolve({ error: null }),
        update: () => builder,
        delete: () => builder,
        then: (onFulfilled: (value: unknown) => unknown, onRejected?: (reason: unknown) => unknown) => {
          const data = single
            ? table === "projects"
              ? { id: "proj_serai", workspace_id: "ws_demo", owner_id: "owner_demo", slug: "serai" }
              : { id: "ws_demo", owner_id: "owner_demo", slug: "northwind" }
            : [];
          return Promise.resolve({ data, error: null }).then(onFulfilled, onRejected);
        }
      };
      return builder;
    };
    const client = {
      from: (table: string) => makeBuilder(table),
      rpc: () => Promise.resolve({ data: [], error: null })
    };
    const store = new SupabaseHubStore(createDemoDataset(), {
      url: "http://127.0.0.1:1",
      serviceRoleKey: "test-only-service-role-value",
      client: client as never
    });
    const signalScope = { ...LATENCY_SCOPE, surface: "cli" as const };
    const persistence = {
      flush: async () => {
        await store.flush();
      },
      beginTracking: () => store.beginTrackedWriteBatch(),
      sealTracking: (token: unknown) => {
        const sealed = store.sealTrackedWriteBatch(token);
        store.appendMetricSnapshot({
          id: "metric_unrelated_concurrent",
          ...LATENCY_SCOPE,
          metricKey: "test.unrelated.concurrent",
          dims: {},
          value: 1,
          window: "point",
          source: "manual",
          recordedAt: "2026-08-30T00:00:00.000Z"
        });
        return sealed;
      },
      consumeTracking: (token: unknown) => store.consumeTrackedWriteBatch(token)
    };
    applyLatencyBudgetLadder({
      usedRows: 700,
      budgetRows: 1334,
      requestedSampleRate: 0.25,
      signalScope
    });

    const first = await flushDroppedLatencySignalMetrics(
      store,
      signalScope,
      "2026-08-30T00:00:00.000Z",
      persistence
    );
    const counterAfterFirst = droppedLatencySignalSnapshot(signalScope).total;
    const retry = await flushDroppedLatencySignalMetrics(
      store,
      signalScope,
      "2026-08-30T00:01:00.000Z",
      persistence
    );

    expect({ first, counterAfterFirst, retry }).toEqual({
      first: 1,
      counterAfterFirst: 0,
      retry: 0
    });
    expect(durableLossValues).toEqual([1]);
    expect(store.snapshot().metricSnapshots.filter(
      (row) => row.metricKey === LATENCY_DROPPED_SIGNAL_METRIC_KEY
    )).toEqual([
      expect.objectContaining({
        workspaceId: LATENCY_SCOPE.workspaceId,
        projectId: LATENCY_SCOPE.projectId,
        dims: { reason: LATENCY_SIGNAL_LOSS_REASONS.coarsen },
        value: 1
      })
    ]);
    expect(droppedLatencySignalSnapshot(signalScope).total).toBe(0);
  });

  it("restores only undurable reasons when a tracked metric batch partially succeeds", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    applyLatencyBudgetLadder({ usedRows: 700, budgetRows: 1334, requestedSampleRate: 0.25, signalScope: LATENCY_SCOPE });
    applyLatencyBudgetLadder({ usedRows: 1000, budgetRows: 1334, requestedSampleRate: 0.25, signalScope: LATENCY_SCOPE });
    const firstToken = Symbol("first-partial-batch");
    const secondToken = Symbol("second-retry-batch");
    let batch = 0;
    const persistence = {
      beginTracking: () => batch++ === 0 ? firstToken : secondToken,
      flush: async () => {
        if (batch === 1) throw new Error("synthetic partial metric failure");
      },
      consumeTracking: (token: unknown) => token === firstToken
        ? {
            outcomes: [
              { sequence: 1, outcome: "succeeded" as const },
              { sequence: 2, outcome: "failed" as const }
            ]
          }
        : {
            outcomes: [{ sequence: 3, outcome: "succeeded" as const }]
          }
    };

    const partiallyWritten = await flushDroppedLatencySignalMetrics(
      store,
      { workspaceId: "ws_demo", projectId: "proj_serai" },
      "2026-08-30T00:00:00.000Z",
      persistence
    );

    expect(partiallyWritten).toBe(1);
    expect(droppedLatencySignalSnapshot()).toMatchObject({
      total: 1,
      byReason: { [LATENCY_SIGNAL_LOSS_REASONS.stop]: 1 }
    });

    const retriedWrite = await flushDroppedLatencySignalMetrics(
      store,
      { workspaceId: "ws_demo", projectId: "proj_serai" },
      "2026-08-30T00:01:00.000Z",
      persistence
    );

    expect(retriedWrite).toBe(1);
    expect(droppedLatencySignalSnapshot().total).toBe(0);
    const persistedReasons = store.snapshot().metricSnapshots
      .filter((row) => row.metricKey === LATENCY_DROPPED_SIGNAL_METRIC_KEY)
      .map((row) => row.dims.reason);
    expect(persistedReasons).toHaveLength(2);
    expect(new Set(persistedReasons)).toEqual(new Set([
      LATENCY_SIGNAL_LOSS_REASONS.coarsen,
      LATENCY_SIGNAL_LOSS_REASONS.stop
    ]));
  });

  it.each([
    {
      label: "short",
      outcomes: [{ sequence: 1, outcome: "succeeded" as const }]
    },
    {
      label: "long",
      outcomes: [
        { sequence: 1, outcome: "succeeded" as const },
        { sequence: 2, outcome: "failed" as const },
        { sequence: 3, outcome: "succeeded" as const }
      ]
    },
    {
      label: "duplicate-sequence",
      outcomes: [
        { sequence: 1, outcome: "succeeded" as const },
        { sequence: 1, outcome: "failed" as const }
      ]
    },
    {
      label: "out-of-order",
      outcomes: [
        { sequence: 2, outcome: "succeeded" as const },
        { sequence: 1, outcome: "failed" as const }
      ]
    }
  ])("fails closed for a $label tracked-write vector", async ({ outcomes }) => {
    const store = new InMemoryHubStore(createDemoDataset());
    applyLatencyBudgetLadder({ usedRows: 700, budgetRows: 1334, requestedSampleRate: 0.25, signalScope: LATENCY_SCOPE });
    applyLatencyBudgetLadder({ usedRows: 1000, budgetRows: 1334, requestedSampleRate: 0.25, signalScope: LATENCY_SCOPE });
    const token = Symbol("malformed-tracked-write-batch");

    const written = await flushDroppedLatencySignalMetrics(
      store,
      { workspaceId: "ws_demo", projectId: "proj_serai" },
      "2026-08-30T00:00:00.000Z",
      {
        beginTracking: () => token,
        flush: async () => {
          throw new Error("synthetic tracked metric failure");
        },
        consumeTracking: () => ({ outcomes })
      }
    );

    expect(written).toBe(0);
    expect(droppedLatencySignalSnapshot().total).toBe(2);
    expect(store.snapshot().metricSnapshots.filter(
      (row) => row.metricKey === LATENCY_DROPPED_SIGNAL_METRIC_KEY
    )).toEqual([]);
  });

  it.each(["pending", "skipped"] as const)(
    "restores only the undurable reason for a valid %s tracked outcome",
    async (outcome) => {
      const store = new InMemoryHubStore(createDemoDataset());
      applyLatencyBudgetLadder({ usedRows: 700, budgetRows: 1334, requestedSampleRate: 0.25, signalScope: LATENCY_SCOPE });
      applyLatencyBudgetLadder({ usedRows: 1000, budgetRows: 1334, requestedSampleRate: 0.25, signalScope: LATENCY_SCOPE });
      const token = Symbol(`valid-${outcome}-tracked-write-batch`);

      const written = await flushDroppedLatencySignalMetrics(
        store,
        { workspaceId: "ws_demo", projectId: "proj_serai" },
        "2026-08-30T00:00:00.000Z",
        {
          beginTracking: () => token,
          flush: async () => {
            throw new Error("synthetic partial metric failure");
          },
          consumeTracking: () => ({
            outcomes: [
              { sequence: 1, outcome: "succeeded" },
              { sequence: 2, outcome }
            ]
          })
        }
      );

      expect(written).toBe(1);
      expect(droppedLatencySignalSnapshot()).toMatchObject({
        total: 1,
        byReason: { [LATENCY_SIGNAL_LOSS_REASONS.stop]: 1 }
      });
      expect(store.snapshot().metricSnapshots.filter(
        (row) => row.metricKey === LATENCY_DROPPED_SIGNAL_METRIC_KEY
      )).toHaveLength(1);
    }
  );

  it.each([
    {
      label: "missing token",
      persistence: {
        beginTracking: () => undefined,
        flush: async (): Promise<void> => {
          throw new Error("synthetic untracked metric failure");
        }
      }
    },
    {
      label: "missing consume result",
      persistence: {
        beginTracking: () => Symbol("missing-consume-result"),
        flush: async (): Promise<void> => undefined,
        consumeTracking: () => undefined
      }
    }
  ])("fails closed with $label", async ({ persistence }) => {
    const store = new InMemoryHubStore(createDemoDataset());
    applyLatencyBudgetLadder({ usedRows: 700, budgetRows: 1334, requestedSampleRate: 0.25, signalScope: LATENCY_SCOPE });
    applyLatencyBudgetLadder({ usedRows: 1000, budgetRows: 1334, requestedSampleRate: 0.25, signalScope: LATENCY_SCOPE });

    const written = await flushDroppedLatencySignalMetrics(
      store,
      { workspaceId: "ws_demo", projectId: "proj_serai" },
      "2026-08-30T00:00:00.000Z",
      persistence
    );

    expect(written).toBe(0);
    expect(droppedLatencySignalSnapshot().total).toBe(2);
    expect(store.snapshot().metricSnapshots.filter(
      (row) => row.metricKey === LATENCY_DROPPED_SIGNAL_METRIC_KEY
    )).toEqual([]);
  });

  it("isolates a throwing snapshot from an otherwise successful CLI result", async () => {
    const store = new CliThrowingSnapshotStore(0);
    const commandPath = async () => {
      const result = { ok: true, source: "handler" };
      await finishAndPersistLatency(cliTrace(), "ok", undefined, {
        store,
        env: LATENCY_BUDGET_ENV
      });
      return result;
    };

    await expect(commandPath()).resolves.toEqual({ ok: true, source: "handler" });
    expect(store.rawAppendAttempts).toBe(0);
    expect(droppedLatencySignalSnapshot({ ...LATENCY_SCOPE, surface: "cli" })).toMatchObject({
      total: 1,
      byReason: { [LATENCY_SIGNAL_LOSS_REASONS.policyFailure]: 1 }
    });
  });

  it("isolates raw append failure from an otherwise successful CLI result", async () => {
    const store = new CliRawAppendFailureStore(0);

    await expect(finishAndPersistLatency(cliTrace(), "ok", undefined, {
      store,
      env: LATENCY_BUDGET_ENV
    })).resolves.toBeUndefined();

    expect(store.rawAppendAttempts).toBe(1);
    expect(store.snapshot().benchLatencySpans).toEqual([]);
    expect(droppedLatencySignalSnapshot({ ...LATENCY_SCOPE, surface: "cli" })).toMatchObject({
      total: 1,
      byReason: { [LATENCY_SIGNAL_LOSS_REASONS.rawWriteFailure]: 1 }
    });
  });

  it("fails closed without replacing the CLI result when the durable count throws", async () => {
    const store = new CliDurableCountStore(0, new Error("synthetic CLI count failure"));

    await expect(finishAndPersistLatency(cliTrace(), "ok", undefined, {
      store,
      env: LATENCY_BUDGET_ENV
    })).resolves.toBeUndefined();

    expect(store.snapshot().benchLatencySpans).toEqual([]);
    expect(store.snapshot().metricSnapshots).toEqual([
      expect.objectContaining({
        dims: { reason: LATENCY_SIGNAL_LOSS_REASONS.stop },
        value: 1
      })
    ]);
  });

  it.each([
    ["NaN", Number.NaN],
    ["negative", -1],
    ["fractional", 700.5]
  ])("fails closed without replacing the CLI result for a malformed %s count", async (_label, count) => {
    const store = new CliDurableCountStore(count);

    await expect(finishAndPersistLatency(cliTrace(), "ok", undefined, {
      store,
      env: LATENCY_BUDGET_ENV
    })).resolves.toBeUndefined();

    expect(store.snapshot().benchLatencySpans).toEqual([]);
    expect(store.snapshot().metricSnapshots).toEqual([
      expect.objectContaining({
        dims: { reason: LATENCY_SIGNAL_LOSS_REASONS.stop },
        value: 1
      })
    ]);
  });

  it.each(["finish", "drain"] as const)(
    "isolates a tracer %s exception from an otherwise successful CLI result",
    async (phase) => {
      const tracer: LatencyTracer = {
        enabled: true,
        traceId: `throwing_${phase}_trace`,
        startSpan: () => ({ id: "unused", end: () => undefined }),
        finish: () => {
          if (phase === "finish") throw new Error("synthetic CLI finish failure");
        },
        drain: () => {
          if (phase === "drain") throw new Error("synthetic CLI drain failure");
          return [];
        }
      };

      await expect(finishAndPersistLatency(tracer)).resolves.toBeUndefined();
    }
  );

  it("preserves the original handler error when tracer.finish throws", async () => {
    const original = new Error("original CLI handler failure");
    const throwingTracer: LatencyTracer = {
      enabled: true,
      traceId: "cli_throwing_finish_trace",
      startSpan: () => ({ id: "unused", end: () => undefined }),
      finish: () => {
        throw new Error("synthetic CLI latency finish failure");
      },
      drain: () => []
    };
    const commandPath = async () => {
      try {
        throw original;
      } catch (error) {
        await finishAndPersistLatency(throwingTracer, "error", { phase: "handler" });
        throw error;
      }
    };

    await expect(commandPath()).rejects.toBe(original);
  });

  it("keeps beginTracking failure retryable while writing the permitted CLI root", async () => {
    const store = new CliDurableCountStore(700);

    await expect(finishAndPersistLatency(cliTrace(), "ok", undefined, {
      store,
      env: LATENCY_BUDGET_ENV,
      beginTracking: () => {
        throw new Error("synthetic CLI beginTracking failure");
      }
    })).resolves.toBeUndefined();

    expect(store.snapshot().benchLatencySpans).toHaveLength(1);
    expect(store.snapshot().metricSnapshots).toEqual([]);
    expect(droppedLatencySignalSnapshot({ ...LATENCY_SCOPE, surface: "cli" })).toMatchObject({
      total: 1,
      byReason: { [LATENCY_SIGNAL_LOSS_REASONS.coarsen]: 1 }
    });
  });

  it("keeps failed CLI metric retries attached to their exact scope", async () => {
    const store = new CliDurableCountStore(700);
    const signalScopeA = { ...LATENCY_SCOPE, surface: "cli" as const };
    const signalScopeB = { ...OTHER_LATENCY_SCOPE, surface: "cli" as const };

    await finishAndPersistLatency(cliTrace(LATENCY_SCOPE, "cli_scope_a"), "ok", undefined, {
      store,
      env: LATENCY_BUDGET_ENV,
      flush: async () => {
        throw new Error("synthetic scope A metric failure");
      }
    });
    await finishAndPersistLatency(cliTrace(OTHER_LATENCY_SCOPE, "cli_scope_b"), "ok", undefined, {
      store,
      env: LATENCY_BUDGET_ENV,
      flush: async () => undefined
    });

    expect(store.snapshot().metricSnapshots.filter(
      (row) => row.workspaceId === signalScopeB.workspaceId && row.projectId === signalScopeB.projectId
    )).toEqual([
      expect.objectContaining({
        dims: { reason: LATENCY_SIGNAL_LOSS_REASONS.coarsen },
        value: 1
      })
    ]);
    expect(droppedLatencySignalSnapshot(signalScopeA)).toMatchObject({
      total: 1,
      byReason: { [LATENCY_SIGNAL_LOSS_REASONS.coarsen]: 1 }
    });
    expect(droppedLatencySignalSnapshot(signalScopeB).total).toBe(0);

    await flushDroppedLatencySignalMetrics(store, signalScopeA, "2026-08-30T00:01:00.000Z", {
      flush: async () => undefined
    });

    expect(store.snapshot().metricSnapshots.filter(
      (row) => row.workspaceId === signalScopeA.workspaceId && row.projectId === signalScopeA.projectId
    )).toEqual([
      expect.objectContaining({
        dims: { reason: LATENCY_SIGNAL_LOSS_REASONS.coarsen },
        value: 1
      })
    ]);
    expect(droppedLatencySignalSnapshot().total).toBe(0);
  });
});

describe("hub bench-latency-run", () => {
  let tempDir: string;
  let storePath: string;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), "serai-cli-bench-latency-"));
    storePath = join(tempDir, "store.jsonl");
  });

  afterEach(() => {
    rmSync(tempDir, { recursive: true, force: true });
  });

  // Every span and the run receipt are stamped with the tuning the run resolved. A stored override
  // the current code cannot apply used to be relabelled as DEFAULT_TUNING by the silently-falling-
  // back read, publishing the run under a configuration it never ran.
  it("refuses to start a latency run it would stamp with a tuning it could not read", async () => {
    const runId = "bench_latency_invalid_tuning";
    writeFileSync(`${storePath}.tuning-overrides.jsonl`, `${JSON.stringify({
      id: "wto_fixture_unreadable",
      workspaceId: "ws_demo",
      revision: 1,
      values: { "fixture.retired_knob": 1 },
      status: "active",
      proposedBy: "agent_codex",
      proposedAt: "2026-09-22T00:00:00.000Z",
      activatedAt: "2026-09-22T00:00:01.000Z"
    })}\n`, "utf8");

    const result = await runHub([
      "bench-latency-run",
      "--json",
      "--workspace", "ws_demo",
      "--project", "proj_serai",
      "--actor", "agent_codex",
      "--runId", runId,
      "--reps", "1"
    ], { SERAI_STORE_PATH: storePath });

    expect(result.code).not.toBe(0);
    const refusal = (parseJson(result.stdout) as { error?: { message?: string } }).error?.message ?? "";
    expect(refusal).toMatch(/^INVALID_EVIDENCE: ws_demo workspace tuning defaulted after error \(STORED_TUNING_OVERRIDE_INVALID\) on 1 attempt\(s\)/);
    // Bounded classification only: the stored values never reach the operator-facing error.
    expect(refusal).not.toContain("fixture.retired_knob");
    // Nothing was published under the wrong label.
    expect(result.stdout).not.toContain("\"spanCount\"");
    // The CLI's own command-latency capture may still record the refused invocation; no benchmark
    // scenario span for this run may exist.
    const spansPath = `${storePath}.bench-latency-spans.jsonl`;
    const persisted = existsSync(spansPath) ? readFileSync(spansPath, "utf8") : "";
    expect(persisted).not.toContain(runId);
    expect(persisted).not.toContain("bench-latency.");
  });

  it("runs the fixed synthetic latency suite and persists spans for comparison reports", async () => {
    const runId = "bench_latency_cli_test";
    const env = { SERAI_STORE_PATH: storePath };
    const result = await runHub([
      "bench-latency-run",
      "--json",
      "--workspace", "ws_demo",
      "--project", "proj_serai",
      "--actor", "agent_codex",
      "--runId", runId,
      "--reps", "1"
    ], { ...env, SERAI_COMMIT: OLD_CODE_VERSION });
    expect(result.code).toBe(0);
    expect(result.stderr).toBe("");

    const parsed = parseJson(result.stdout) as {
      runId: string;
      codeVersion: string;
      suite: string;
      scenarioCount: number;
      spanCount: number;
      failedScenarioCount: number;
      scenarios: Array<{
        name: string;
        rep: number;
        status: string;
        spanCount: number;
        totalMs: number;
        topSpan?: { durationMs: number };
      }>;
      report: {
        traceId?: string;
        sessionRef?: string;
        totalMs: number;
        spans: Array<{ durationMs: number; percentOfTrace: number; metadata?: { rep?: number } }>;
        aggregates: Array<{ unitKind: string; unitName: string; count: number; p95Ms: number }>;
      };
      receipt: { metadata?: { runId?: string; runLabel?: string } };
    };
    expect(parsed.runId).toBe(runId);
    expect(parsed.codeVersion).toBe(OLD_CODE_VERSION);
    expect(parsed.suite).toBe("standard");
    expect(parsed.failedScenarioCount).toBe(0);
    expect(parsed.scenarios.map((scenario) => scenario.name)).toEqual([
      "store.hydrate-flush",
      "context.bundle-frame",
      "retrieval.local",
      "retrieval.mem0-vector-boot",
      "retrieval.host-vector-cache-boot",
      "hook.session-start",
      "hook.pretool-allow",
      "hook.pretool-needs-approval",
      "hook.posttool-record",
      "tool.invoke-read",
      "tool.invoke-gated-write"
    ]);
    expect(parsed.scenarios.every((scenario) => scenario.rep === 0)).toBe(true);
    expect(parsed.scenarios.every((scenario) => scenario.status === "ok" && scenario.spanCount > 0)).toBe(true);
    expect(parsed.spanCount).toBeGreaterThan(parsed.scenarioCount);
    expect(parsed.report.traceId).toBeUndefined();
    expect(parsed.report.sessionRef).toBe(runId);
    expect(parsed.report.totalMs).toBeGreaterThanOrEqual(Math.max(...parsed.scenarios.map((scenario) => scenario.totalMs)));
    expect(
      parsed.scenarios.every((scenario) => !scenario.topSpan || scenario.totalMs >= scenario.topSpan.durationMs)
    ).toBe(true);
    expect(parsed.report.spans.every((span) => span.percentOfTrace >= 0 && span.percentOfTrace <= 100)).toBe(true);
    expect(parsed.report.spans.every((span) => span.metadata?.rep !== -1)).toBe(true);
    expect(parsed.report.aggregates).toEqual(expect.arrayContaining([
      expect.objectContaining({ unitKind: "store", unitName: "store.hydrate" }),
      expect.objectContaining({ unitKind: "subsystem", unitName: "context.bundle" }),
      expect.objectContaining({ unitKind: "subsystem", unitName: "retrieval.in-memory" }),
      expect.objectContaining({ unitKind: "subsystem", unitName: "memory.external-search" }),
      expect.objectContaining({ unitKind: "subsystem", unitName: "retrieval.local-vector" }),
      expect.objectContaining({ unitKind: "hook", unitName: "hook.PreToolUse" }),
      expect.objectContaining({ unitKind: "tool", unitName: "hub.get_context" })
    ]));
    expect(parsed.receipt.metadata?.runLabel).toBe(runId);
    // The run is published with where its tuning came from: this workspace has no override, which
    // is a VALID default — distinct from a read that failed and fell back to the same defaults.
    const stampedProvenance = { source: "default-no-override", measurementStatus: "VALID", tuningVersion: expect.any(String), effectiveTuningHash: expect.stringMatching(/^[a-f0-9]{64}$/) };
    expect((parsed as unknown as { tuningProvenance?: unknown }).tuningProvenance).toEqual(stampedProvenance);
    expect((parsed.receipt.metadata as { tuningProvenance?: unknown } | undefined)?.tuningProvenance).toEqual(stampedProvenance);
    expect(parsed.receipt.metadata?.runId).toBeUndefined();

    const report = await runHub([
      "bench-latency-report",
      "--json",
      "--workspace", "ws_demo",
      "--project", "proj_serai",
      "--actor", "agent_codex",
      "--session", runId
    ], env);
    expect(report.code).toBe(0);
    expect(report.stderr).toBe("");
    const reportPayload = parseJson(report.stdout) as {
      codeVersion: string;
      spanCount: number;
      report: {
        traceId?: string;
        sessionRef?: string;
        spans: Array<{ percentOfTrace: number }>;
        aggregates: Array<{ unitKind: string; unitName: string; count: number }>;
      };
    };
    expect(reportPayload.codeVersion).toBe(OLD_CODE_VERSION);
    expect(reportPayload.spanCount).toBe(parsed.spanCount);
    expect(reportPayload.report.traceId).toBeUndefined();
    expect(reportPayload.report.sessionRef).toBe(runId);
    expect(reportPayload.report.spans.every((span) => span.percentOfTrace >= 0 && span.percentOfTrace <= 100)).toBe(true);
    expect(reportPayload.report.aggregates.some((aggregate) => aggregate.unitName === "tool.executor")).toBe(true);
  });
});

describe("resolveLatencyBenchScenarioTuning", () => {
  it("fails closed when a direct scenario capture cannot apply the stored tuning", async () => {
    const secret = ["sk", "FAKE_TEST_TOKEN_xxxxxxxxxxxxxxxxxxxxx"].join("-");
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      const error = await resolveLatencyBenchScenarioTuning({
        getActiveWorkspaceTuningOverride: async () => ({
          id: "wto_direct_capture_invalid",
          workspaceId: "ws_direct_capture",
          revision: 1,
          values: { [secret]: 1 },
          status: "active",
          proposedBy: "agent_codex",
          proposedAt: "2026-10-07T00:00:00.000Z",
          activatedAt: "2026-10-07T00:00:01.000Z"
        })
      }, "ws_direct_capture").then(() => undefined, (caught: unknown) => caught as Error);
      expect(error?.message).toMatch(
        /^INVALID_EVIDENCE: ws_direct_capture workspace tuning defaulted after error \(STORED_TUNING_OVERRIDE_INVALID\) on 1 attempt\(s\)/
      );
      expect(error?.message).not.toContain(secret);
    } finally {
      warn.mockRestore();
    }
  });

  it("does not read the store when the caller already pinned a tuning", async () => {
    const tuning = { tuningVersion: "test.pinned" } as Parameters<typeof resolveLatencyBenchScenarioTuning>[2];
    await expect(resolveLatencyBenchScenarioTuning({
      getActiveWorkspaceTuningOverride: async () => { throw new Error("must not read"); }
    }, "", tuning)).resolves.toBe(tuning);
  });
});
