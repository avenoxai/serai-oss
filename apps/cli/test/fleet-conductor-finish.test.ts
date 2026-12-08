import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createDemoDataset,
  computeGovernanceRoi,
  InMemoryHubStore,
  type ConductorPolicy,
  type HubDataset
} from "@serai/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  runFleetConductor,
  type FleetConductorResult,
  type FleetLaneProcessInspection
} from "../src/fleet-conductor.js";
import {
  conductorPathsForManifest,
  readConductorAttentionSnapshot,
  readConductorJournalLines
} from "../src/fleet-conductor-contract.js";
import { readFleetManifest, writeFleetManifest, type FleetManifest } from "../src/fleet-supervisor.js";

// BL-1743: the conductor must finish over a fully-terminal fleet without the
// event watch, must not treat a cumulative log size as proof of life, must treat
// a lane's `.exit` file as process-terminal, and must never run unbounded.

const T0 = "2026-08-15T10:00:00.000Z";
const WS = "ws_finish";
const PROJECT = "project_finish";
const ACTOR = "agent_conductor";
const DELEGATE = "agent_lane";
const DEAD_PID = 2 ** 30;

type TaskRow = HubDataset["workflowTasks"][number];
type RunRow = HubDataset["runs"][number];
type TerminalStatus = "succeeded" | "failed" | "blocked" | "cancelled";
type PointRead = Awaited<ReturnType<InMemoryHubStore["readWorkflowTaskPoint"]>>;

/**
 * A hub whose WATCH is blind and whose POINT READS are authoritative — the exact
 * asymmetry of the 2026-08-14 outage: the snapshot the conductor hydrates never
 * shows the terminal rows, while the durable task rows have been terminal for
 * hours.
 */
class ReconcileStore extends InMemoryHubStore {
  /** taskId → terminal status only the point read can see. */
  readonly durableTerminal = new Map<string, TerminalStatus>();
  /** taskIds whose point read reports the backend as unavailable. */
  readonly unavailable = new Set<string>();
  pointReads = 0;

  constructor(dataset: HubDataset) {
    super(dataset, { clone: false });
  }

  async flush(): Promise<void> {}

  async refresh(): Promise<unknown> {
    return this.snapshot();
  }

  override async readWorkflowTaskPoint(
    input: Parameters<InMemoryHubStore["readWorkflowTaskPoint"]>[0]
  ): Promise<PointRead> {
    this.pointReads += 1;
    const taskId = String(input.taskId);
    if (this.unavailable.has(taskId)) {
      return { state: "unavailable", retryable: true, failure: "backend_unavailable" };
    }
    const result = await super.readWorkflowTaskPoint(input);
    const terminal = this.durableTerminal.get(taskId);
    if (!terminal || result.state !== "found" || !result.value) return result;
    return {
      ...result,
      value: {
        ...result.value,
        task: { ...result.value.task, status: terminal, completedAt: now(), updatedAt: now() }
      }
    };
  }
}

function now(): string {
  return new Date(Date.now()).toISOString();
}

function runRow(id: string): RunRow {
  return {
    id,
    workspaceId: WS,
    projectId: PROJECT,
    scope: "project",
    actorId: ACTOR,
    surface: "codex",
    status: "running",
    title: id,
    safeSummary: {},
    lastSequence: 0,
    startedAt: T0,
    updatedAt: T0
  };
}

function taskRow(id: string, runId: string): TaskRow {
  return {
    id,
    workspaceId: WS,
    projectId: PROJECT,
    scope: "project",
    kind: "delegation",
    status: "running",
    title: id,
    runId,
    actorId: ACTOR,
    assignedActorId: DELEGATE,
    assignedSurface: "codex",
    safeInput: {},
    sourceReceiptIds: [],
    createdAt: T0,
    updatedAt: T0
  };
}

function fleetDataset(laneCount: number): HubDataset {
  const dataset = createDemoDataset();
  dataset.runs = [runRow("run-parent")];
  dataset.workflowTasks = [];
  for (let index = 0; index < laneCount; index += 1) {
    const suffix = String.fromCharCode(97 + index);
    dataset.runs.push(runRow(`run-${suffix}`));
    dataset.workflowTasks.push(taskRow(`task-${suffix}`, `run-${suffix}`));
  }
  dataset.delegationMessages = [];
  dataset.runEvents = [];
  dataset.receipts = [];
  return dataset;
}

interface LaneFixture {
  laneRole?: string;
  /** Bytes recorded on the manifest row as the last observation. */
  observedBytes?: number;
  /** Bytes the log file actually holds now. */
  currentBytes?: number;
  /** Exact provider stream content; overrides currentBytes when supplied. */
  logContent?: string;
  /** Writes the wrapper's exit-status sidecar and declares it on the manifest row. */
  exitStatus?: number;
  /** Declares an exit path on the row without creating the file. */
  exitPathOnly?: boolean;
  pid?: number;
}

function writeManifest(manifestPath: string, lanes: LaneFixture[]): void {
  const rows: FleetManifest["lanes"] = lanes.map((fixture, index) => {
    const suffix = String.fromCharCode(97 + index);
    const laneId = `lane-${suffix}`;
    const worktreePath = join(root, laneId);
    const sidecar = join(worktreePath, ".serai", "fleet");
    mkdirSync(sidecar, { recursive: true });
    const logPath = join(sidecar, `${laneId}.err.log`);
    writeFileSync(logPath, fixture.logContent ?? "x".repeat(fixture.currentBytes ?? 0));
    const exitStatusPath = join(sidecar, `${laneId}.exit`);
    if (fixture.exitStatus !== undefined) writeFileSync(exitStatusPath, `${fixture.exitStatus}\n`);
    return {
      index,
      laneId,
      taskId: `task-${suffix}`,
      runId: `run-${suffix}`,
      assignedActorId: DELEGATE,
      baseCommit: "abc123",
      worktreePath,
      setupCommands: [],
      spawnCommand: "node noop.js",
      prompt: `lane ${suffix}`,
      model: "test-model",
      tier: "test",
      staggerOffsetMs: 0,
      title: `Lane ${suffix}`,
      laneRole: fixture.laneRole ?? "executor",
      laneClaims: [],
      env: {},
      status: "spawned",
      pid: fixture.pid ?? process.pid,
      spawnedAt: T0,
      respawnCount: 0,
      stderrPath: logPath,
      ...(fixture.exitStatus !== undefined || fixture.exitPathOnly ? { exitStatusPath } : {}),
      ...(fixture.observedBytes !== undefined
        ? { lastObservedLogBytes: fixture.observedBytes, lastObservedAt: T0 }
        : {})
    };
  });
  writeFleetManifest(manifestPath, {
    schemaVersion: 1,
    kind: "serai-fleet-manifest",
    createdAt: T0,
    updatedAt: T0,
    workspaceId: WS,
    projectId: PROJECT,
    actorId: ACTOR,
    surface: "codex",
    profile: "manual",
    parentRunId: "run-parent",
    fanOutGroupId: `fog-finish-${rows.length}`,
    resourceBudget: {
      profile: "manual",
      requestedLanes: rows.length,
      recommendedMaxConcurrent: rows.length,
      blocked: false,
      launchStaggerMs: 0,
      checkinTimeoutMinutes: 1,
      assumptions: { reserveMemoryBytes: 0, estimatedLaneMemoryBytes: 1, profileMaxConcurrent: rows.length },
      limits: {
        requested: rows.length,
        profile: rows.length,
        cpu: rows.length,
        memory: rows.length,
        existingProcesses: rows.length
      },
      resources: {},
      warnings: []
    },
    plan: { kind: "fleet-supervisor-plan.v1", generatedAt: T0, laneCount: rows.length, waves: [], warnings: [] },
    lanes: rows
  });
}

function policy(overrides: Partial<ConductorPolicy> = {}): ConductorPolicy {
  return {
    respawn: { maxRespawns: 1 },
    answers: [],
    gates: {},
    // 600s: the poll cycle must never be the thing that finishes these fleets.
    pollFallbackSeconds: 600,
    finishReconcileSeconds: 120,
    checkinTimeoutMinutes: 1,
    logStallMinutes: 120,
    operatorAttestation: {
      by: "fleet-test@example.invalid",
      reason: "reviewed test spawn template"
    },
    ...overrides
  };
}

interface DaemonInput {
  manifestPath: string;
  store: ReconcileStore;
  policy?: ConductorPolicy;
  events: string[];
  terminated: number[][];
  inspectLaneProcess?: (lane: FleetManifest["lanes"][number]) => FleetLaneProcessInspection;
  runGate?: (command: string, cwd: string | undefined, timeoutMs: number) => Promise<{ exitCode: number }>;
  runBaselineGate?: DaemonInput["runGate"];
  livenessMs?: number;
  captureRealtime?: (emit: () => void) => void;
}

function startDaemon(input: DaemonInput): Promise<FleetConductorResult> {
  let broadcast: ((message: { payload: { table: string } }) => void) | undefined;
  const channel = {
    on: vi.fn((
      _type: string,
      _filter: Record<string, unknown>,
      handler: (message: { payload: { table: string } }) => void
    ) => {
      broadcast = handler;
      return channel;
    }),
    subscribe: vi.fn(() => channel)
  };
  input.captureRealtime?.(() => broadcast?.({ payload: { table: "workflow_tasks" } }));
  return runFleetConductor({
    manifestPath: input.manifestPath,
    policy: input.policy ?? policy(),
    store: input.store,
    refreshForPoll: async () => {
      await input.store.refresh();
    },
    realtimeClient: { channel: vi.fn(() => channel), removeChannel: vi.fn() },
    spawnLane: (manifest, laneId) => {
      input.events.push(`spawn:${laneId}`);
      return {
        ...manifest,
        lanes: manifest.lanes.map((lane) => lane.laneId === laneId
          ? { ...lane, status: "spawned", pid: process.pid, spawnedAt: now(), respawnCount: lane.respawnCount + 1 }
          : lane)
      };
    },
    inspectLaneProcess: input.inspectLaneProcess ?? ((lane) => ({
      state: lane.pid === process.pid ? "owned" : "dead",
      detail: "finish test process"
    })),
    laneWorktreeMissing: () => false,
    laneWorktreeDirty: () => false,
    ...(input.runGate ? { runGate: input.runGate } : {}),
    ...(input.runBaselineGate ? { runBaselineGate: input.runBaselineGate, gateBaselineCwd: root } : {}),
    sampleResources: () => ({
      cpuCount: 4,
      freeMemoryBytes: 100 * 1024 ** 3,
      loadAverage1m: 0,
      existingCodexProcesses: 0
    }),
    terminateLaneProcesses: (lanes) => {
      const pids = lanes.flatMap((lane) => lane.pid === undefined ? [] : [lane.pid]);
      input.terminated.push(pids);
      return { termSignaled: pids.length, killSignaled: 0, survivors: 0 };
    },
    intervals: {
      controlPollMs: 60_000,
      livenessMs: input.livenessMs ?? 60_000,
      heartbeatMs: 60_000,
      debounceMs: 100
    },
    now
  });
}

async function flushDaemon(): Promise<void> {
  await Promise.resolve();
  await vi.advanceTimersByTimeAsync(0);
  await Promise.resolve();
}

async function stopDaemon(daemon: Promise<FleetConductorResult>): Promise<void> {
  const listener = process.listeners("SIGTERM")
    .find((candidate) => !signalListenersBefore.has(candidate)) as (() => void) | undefined;
  listener?.();
  await daemon;
}

function journalEntries(manifestPath: string): Array<Record<string, unknown>> {
  return readConductorJournalLines(conductorPathsForManifest(manifestPath).journalPath)
    .filter((line) => line.trim().length > 0)
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

function checkpointSummaries(manifestPath: string): string[] {
  return journalEntries(manifestPath).flatMap((entry) => {
    if (entry.kind !== "effect") return [];
    const effect = entry.effect as { kind?: string; summary?: string } | undefined;
    return effect?.kind === "record-checkpoint" && typeof effect.summary === "string" ? [effect.summary] : [];
  });
}

function checkpointBody(manifestPath: string, summary: string): Record<string, unknown> | undefined {
  for (const entry of journalEntries(manifestPath)) {
    if (entry.kind !== "effect") continue;
    const effect = entry.effect as { kind?: string; summary?: string; body?: Record<string, unknown> } | undefined;
    if (effect?.kind === "record-checkpoint" && effect.summary === summary) return effect.body;
  }
  return undefined;
}

function eventKinds(manifestPath: string): string[] {
  return journalEntries(manifestPath).flatMap((entry) =>
    entry.kind === "event" ? [String((entry.event as { kind?: unknown }).kind)] : []);
}

let root: string;
let signalListenersBefore: Set<NodeJS.SignalsListener>;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "serai-fleet-finish-"));
  vi.useFakeTimers();
  vi.setSystemTime(new Date(T0));
  signalListenersBefore = new Set(process.listeners("SIGTERM"));
});

afterEach(() => {
  for (const listener of process.listeners("SIGTERM")) {
    if (!signalListenersBefore.has(listener)) process.removeListener("SIGTERM", listener);
  }
  vi.useRealTimers();
  rmSync(root, { recursive: true, force: true });
});

describe("conductor role classification", () => {
  it.each([
    ["qa", true], ["quality", true], ["reviewer", true], [" Gate_Review ", true],
    ["implementation", false], ["unknown", false], ["constructor", false]
  ] as const)("classifies %s for lane seeds and baseline gates", async (laneRole, readOnly) => {
    const manifestPath = join(root, "roles", "manifest.json");
    writeManifest(manifestPath, [{ laneRole }]);
    const runBaselineGate = vi.fn(async () => ({ exitCode: 0 }));
    const daemon = startDaemon({
      manifestPath,
      store: new ReconcileStore(fleetDataset(1)),
      events: [], terminated: [],
      runGate: async () => ({ exitCode: 0 }),
      runBaselineGate,
      policy: policy({ gates: { "lane-a": { command: "fixture-gate" } } })
    });
    await flushDaemon();
    await stopDaemon(daemon);
    const snapshot = readConductorAttentionSnapshot(conductorPathsForManifest(manifestPath).journalPath);
    expect(snapshot.state?.lanes["lane-a"]?.readOnly).toBe(readOnly);
    expect(runBaselineGate).toHaveBeenCalledTimes(readOnly ? 0 : 1);
  });
});

describe("poll-fallback finish over a fully terminal fleet", () => {
  it("finishes from durable task terminality when the watch never delivers the completions", async () => {
    const manifestPath = join(root, "reconcile", "manifest.json");
    writeManifest(manifestPath, [{ currentBytes: 4096 }, { currentBytes: 4096 }]);
    const store = new ReconcileStore(fleetDataset(2));
    store.durableTerminal.set("task-a", "succeeded");
    store.durableTerminal.set("task-b", "succeeded");
    const events: string[] = [];
    const terminated: number[][] = [];
    const daemon = startDaemon({
      manifestPath,
      store,
      events,
      terminated,
      // Keep the liveness pass out of it: this proves the RECONCILE finishes.
      livenessMs: 10 * 60 * 60 * 1_000
    });

    await flushDaemon();
    // The hydrated snapshot still says running, so nothing has settled yet.
    expect(eventKinds(manifestPath)).not.toContain("completion");

    await vi.advanceTimersByTimeAsync(120_000);
    await expect(daemon).resolves.toMatchObject({ outcome: "completed" });

    expect(checkpointSummaries(manifestPath)).toContain("all-tasks-terminal-reconciled");
    expect(checkpointBody(manifestPath, "all-tasks-terminal-reconciled")).toMatchObject({
      kind: "all-tasks-terminal-reconciled",
      detectedBy: "poll-fallback-reconcile",
      lanes: [
        { laneId: "lane-a", taskId: "task-a", runStatus: "succeeded" },
        { laneId: "lane-b", taskId: "task-b", runStatus: "succeeded" }
      ]
    });
    const snapshot = readConductorAttentionSnapshot(conductorPathsForManifest(manifestPath).journalPath);
    expect(snapshot.state?.lanes["lane-a"]?.status).toBe("settled");
    expect(snapshot.state?.lanes["lane-b"]?.status).toBe("settled");
    // Residual lane process groups are terminated by the existing finish sweep.
    expect(terminated.at(-1)).toEqual([process.pid, process.pid]);
    expect(events).toEqual([]);
  });

  it("refuses to finish while any lane task is still non-terminal", async () => {
    const manifestPath = join(root, "partial", "manifest.json");
    writeManifest(manifestPath, [{ currentBytes: 4096 }, { currentBytes: 4096 }]);
    const store = new ReconcileStore(fleetDataset(2));
    store.durableTerminal.set("task-a", "succeeded");
    const terminated: number[][] = [];
    const daemon = startDaemon({
      manifestPath,
      store,
      events: [],
      terminated,
      livenessMs: 10 * 60 * 60 * 1_000
    });

    try {
      await flushDaemon();
      await vi.advanceTimersByTimeAsync(120_000);
      expect(checkpointSummaries(manifestPath)).not.toContain("all-tasks-terminal-reconciled");
      expect(terminated).toEqual([]);
      expect(readConductorAttentionSnapshot(conductorPathsForManifest(manifestPath).journalPath).state?.phase)
        .toBe("running");
    } finally {
      await stopDaemon(daemon);
    }
  });

  it("treats an unavailable point read as ignorance, not terminality", async () => {
    const manifestPath = join(root, "unavailable", "manifest.json");
    writeManifest(manifestPath, [{ currentBytes: 4096 }, { currentBytes: 4096 }]);
    const store = new ReconcileStore(fleetDataset(2));
    store.durableTerminal.set("task-a", "succeeded");
    store.unavailable.add("task-b");
    const terminated: number[][] = [];
    const daemon = startDaemon({
      manifestPath,
      store,
      events: [],
      terminated,
      livenessMs: 10 * 60 * 60 * 1_000
    });

    try {
      await flushDaemon();
      await vi.advanceTimersByTimeAsync(120_000);
      expect(checkpointSummaries(manifestPath)).not.toContain("all-tasks-terminal-reconciled");
      expect(terminated).toEqual([]);
    } finally {
      await stopDaemon(daemon);
    }
  });

  it("names the blocking lane once when every task is terminal but the fleet cannot finish", async () => {
    const manifestPath = join(root, "blocked", "manifest.json");
    writeManifest(manifestPath, [{ currentBytes: 4096 }]);
    const dataset = fleetDataset(1);
    const store = new ReconcileStore(dataset);
    store.durableTerminal.set("task-a", "succeeded");
    let releaseGate: (() => void) | undefined;
    let emitRealtime: () => void = () => undefined;
    const daemon = startDaemon({
      manifestPath,
      store,
      events: [],
      terminated: [],
      policy: policy({ gates: { "lane-a": { command: "pnpm test" } } }),
      // The gate never returns, so the fleet is legitimately not finishable.
      runGate: () => new Promise((resolve) => {
        releaseGate = () => resolve({ exitCode: 0 });
      }),
      livenessMs: 10 * 60 * 60 * 1_000,
      captureRealtime: (emit) => {
        emitRealtime = emit;
      }
    });

    try {
      await flushDaemon();
      // The watch delivers the completion on a nudged cycle, so the lane enters
      // its gate only after the conductor's own timers are armed.
      dataset.workflowTasks[0]!.status = "succeeded";
      dataset.workflowTasks[0]!.completedAt = now();
      dataset.workflowTasks[0]!.updatedAt = now();
      emitRealtime();
      await vi.advanceTimersByTimeAsync(100);
      await flushDaemon();
      expect(readConductorAttentionSnapshot(conductorPathsForManifest(manifestPath).journalPath)
        .state?.lanes["lane-a"]?.status).toBe("settling-gate");

      await vi.advanceTimersByTimeAsync(120_000);
      expect(checkpointBody(manifestPath, "all-tasks-terminal-finish-blocked")).toMatchObject({
        kind: "all-tasks-terminal-finish-blocked",
        phase: "running",
        blockingLanes: ["lane-a=settling-gate"]
      });

      // The same blocked signature is reported once, not once per reconcile tick.
      await vi.advanceTimersByTimeAsync(240_000);
      expect(checkpointSummaries(manifestPath).filter((summary) => summary === "all-tasks-terminal-finish-blocked"))
        .toHaveLength(1);
    } finally {
      releaseGate?.();
      await stopDaemon(daemon);
    }
  });
});
describe("lane reap usage telemetry", () => {
  it("normalizes structured provider usage onto lane state, task metadata, and a ROI-readable receipt", async () => {
    const manifestPath = join(root, "lane-metrics-observed", "manifest.json");
    writeManifest(manifestPath, [{
      logContent: [
        '{"type":"item.completed","item":{"type":"agent_message","text":"done"}}',
        '{"type":"turn.completed","usage":{"input_tokens":1000,"cached_input_tokens":250,"output_tokens":125}}'
      ].join("\n")
    }]);
    const dataset = fleetDataset(1);
    dataset.workflowTasks[0] = {
      ...dataset.workflowTasks[0]!,
      status: "succeeded",
      completedAt: T0,
      updatedAt: T0
    };
    const store = new ReconcileStore(dataset);
    const daemon = startDaemon({ manifestPath, store, events: [], terminated: [] });

    await expect(daemon).resolves.toMatchObject({ outcome: "completed" });

    const task = store.snapshot().workflowTasks.find((item) => item.id === "task-a");
    expect(task?.metadata?.laneMetrics).toMatchObject({
      usage: {
        inputTokens: 750,
        outputTokens: 125,
        cachedInputTokens: 250,
        provider: "codex"
      },
      source: "codex-jsonl",
      recordedAt: T0,
      receiptId: expect.any(String)
    });
    const metrics = task?.metadata?.laneMetrics as { receiptId?: string } | undefined;
    const receipt = store.snapshot().receipts.find((item) => item.id === metrics?.receiptId);
    expect(receipt).toMatchObject({
      toolName: "hub.fleet.lane_reap",
      status: "executed",
      metadata: {
        laneMetrics: {
          usage: {
            inputTokens: 750,
            outputTokens: 125,
            cachedInputTokens: 250,
            provider: "codex"
          },
          source: "codex-jsonl",
          recordedAt: T0
        },
        usage: {
          inputTokens: 750,
          outputTokens: 125,
          cachedInputTokens: 250,
          provider: "codex"
        }
      }
    });
    expect(computeGovernanceRoi(store.snapshot().receipts).reportedCost).toMatchObject({
      receiptsWithUsage: 1,
      inputTokens: 750,
      outputTokens: 125,
      cachedInputTokens: 250
    });
    expect(readConductorAttentionSnapshot(conductorPathsForManifest(manifestPath).journalPath)
      .state?.lanes["lane-a"]?.laneMetrics).toEqual(task?.metadata?.laneMetrics);
  });

  it("persists usage unavailable instead of fabricated zeros when the lane stream has no evidence", async () => {
    const manifestPath = join(root, "lane-metrics-unavailable", "manifest.json");
    writeManifest(manifestPath, [{ logContent: "final lane report without provider usage\n" }]);
    const dataset = fleetDataset(1);
    dataset.workflowTasks[0] = {
      ...dataset.workflowTasks[0]!,
      status: "succeeded",
      completedAt: T0,
      updatedAt: T0
    };
    const store = new ReconcileStore(dataset);
    const daemon = startDaemon({ manifestPath, store, events: [], terminated: [] });

    await expect(daemon).resolves.toMatchObject({ outcome: "completed" });

    const task = store.snapshot().workflowTasks.find((item) => item.id === "task-a");
    expect(task?.metadata?.laneMetrics).toMatchObject({
      usage: "unavailable",
      source: "unavailable",
      recordedAt: T0,
      receiptId: expect.any(String)
    });
    const metrics = task?.metadata?.laneMetrics as { receiptId?: string } | undefined;
    const receipt = store.snapshot().receipts.find((item) => item.id === metrics?.receiptId);
    expect(receipt?.metadata?.laneMetrics).toMatchObject({
      usage: "unavailable",
      source: "unavailable",
      recordedAt: T0
    });
    expect(receipt?.metadata).not.toHaveProperty("usage");
  });
});


describe("lane exit-status file as a process-terminal signal", () => {
  it("folds the completion instead of respawning when the exit file meets a terminal task", async () => {
    const manifestPath = join(root, "exit-terminal", "manifest.json");
    writeManifest(manifestPath, [{ currentBytes: 4096, observedBytes: 10, exitStatus: 0, pid: DEAD_PID }]);
    const store = new ReconcileStore(fleetDataset(1));
    store.durableTerminal.set("task-a", "succeeded");
    const events: string[] = [];
    const terminated: number[][] = [];
    const daemon = startDaemon({
      manifestPath,
      store,
      events,
      terminated,
      inspectLaneProcess: () => ({ state: "dead", detail: "wrapper exited" })
    });

    await flushDaemon();
    await vi.advanceTimersByTimeAsync(60_000);
    await expect(daemon).resolves.toMatchObject({ outcome: "completed" });

    expect(eventKinds(manifestPath)).toContain("terminal-stall-ignored");
    expect(events).toEqual([]);
    // The stale spawn-time baseline (10 bytes) must not have vetoed anything.
    expect(checkpointSummaries(manifestPath)).not.toContain("stall-vetoed-by-log-growth");
  });

  it("records an orphaned-completion suspect instead of respawning a process that already exited", async () => {
    const manifestPath = join(root, "exit-orphan", "manifest.json");
    writeManifest(manifestPath, [{ currentBytes: 4096, observedBytes: 10, exitStatus: 137, pid: DEAD_PID }]);
    const events: string[] = [];
    const terminated: number[][] = [];
    const daemon = startDaemon({
      manifestPath,
      store: new ReconcileStore(fleetDataset(1)),
      events,
      terminated,
      inspectLaneProcess: () => ({ state: "dead", detail: "wrapper exited" })
    });

    try {
      await flushDaemon();
      await vi.advanceTimersByTimeAsync(60_000);

      expect(checkpointBody(manifestPath, "orphaned-completion-suspect")).toMatchObject({
        kind: "orphaned-completion-suspect",
        laneId: "lane-a",
        taskId: "task-a",
        exitStatus: 137
      });
      expect(events).toEqual([]);
      expect(terminated).toEqual([]);
      // A dead lane holding a big log was stall-exempt forever before BL-1743.
      expect(checkpointSummaries(manifestPath)).not.toContain("stall-vetoed-by-log-growth");
      expect(readConductorAttentionSnapshot(conductorPathsForManifest(manifestPath).journalPath)
        .state?.lanes["lane-a"]?.status).toBe("spawned");

      // Once per spawn episode, not once per liveness pass.
      await vi.advanceTimersByTimeAsync(180_000);
      expect(checkpointSummaries(manifestPath).filter((summary) => summary === "orphaned-completion-suspect"))
        .toHaveLength(1);
    } finally {
      await stopDaemon(daemon);
    }
  });

  it("still respawns a stalled lane that declared an exit path but never wrote the file", async () => {
    const manifestPath = join(root, "exit-absent", "manifest.json");
    writeManifest(manifestPath, [{ currentBytes: 4096, observedBytes: 4096, exitPathOnly: true, pid: DEAD_PID }]);
    const events: string[] = [];
    const daemon = startDaemon({
      manifestPath,
      store: new ReconcileStore(fleetDataset(1)),
      events,
      terminated: [],
      inspectLaneProcess: () => ({ state: "dead", detail: "leader exited" })
    });

    try {
      await flushDaemon();
      await vi.advanceTimersByTimeAsync(60_000);
      expect(events).toEqual(["spawn:lane-a"]);
      expect(checkpointSummaries(manifestPath)).not.toContain("orphaned-completion-suspect");
    } finally {
      await stopDaemon(daemon);
    }
  });
});

describe("delta-based lane log observations", () => {
  it("persists each sampled log size so the next observation measures a real delta", async () => {
    const manifestPath = join(root, "observe", "manifest.json");
    writeManifest(manifestPath, [{ currentBytes: 4096, observedBytes: 10 }]);
    const daemon = startDaemon({
      manifestPath,
      store: new ReconcileStore(fleetDataset(1)),
      events: [],
      terminated: []
    });

    try {
      await flushDaemon();
      expect(readFleetManifest(manifestPath).lanes[0]!.lastObservedLogBytes).toBe(10);

      await vi.advanceTimersByTimeAsync(60_000);
      const observed = readFleetManifest(manifestPath).lanes[0]!;
      expect(observed.lastObservedLogBytes).toBe(4096);
      expect(observed.lastObservedAt).toBe(new Date(Date.parse(T0) + 60_000).toISOString());
    } finally {
      await stopDaemon(daemon);
    }
  });
});

describe("absolute conductor runtime ceiling", () => {
  it("halts, names every non-terminal lane and releases the fleet at the ceiling", async () => {
    const manifestPath = join(root, "ceiling", "manifest.json");
    writeManifest(manifestPath, [{ currentBytes: 4096, observedBytes: 4096 }]);
    const terminated: number[][] = [];
    const events: string[] = [];
    const daemon = startDaemon({
      manifestPath,
      store: new ReconcileStore(fleetDataset(1)),
      events,
      terminated,
      policy: policy({ maxConductorHours: 1, checkinTimeoutMinutes: 120 }),
      livenessMs: 10 * 60 * 60 * 1_000
    });

    await flushDaemon();
    await vi.advanceTimersByTimeAsync(59 * 60_000);
    expect(checkpointSummaries(manifestPath)).not.toContain("conductor-max-runtime-exceeded");

    await vi.advanceTimersByTimeAsync(2 * 60_000);
    await expect(daemon).resolves.toMatchObject({ outcome: "halted" });

    expect(checkpointBody(manifestPath, "conductor-max-runtime-exceeded")).toMatchObject({
      kind: "conductor-max-runtime-exceeded",
      maxConductorHours: 1,
      nonTerminalLanes: [{ laneId: "lane-a", taskId: "task-a", status: "spawned" }]
    });
    expect(eventKinds(manifestPath)).toContain("halt-requested");
    const snapshot = readConductorAttentionSnapshot(conductorPathsForManifest(manifestPath).journalPath);
    expect(snapshot.state?.lanes["lane-a"]?.status).toBe("quarantined");
    expect(snapshot.state?.outcome).toBe("halted");
    expect(terminated.length).toBeGreaterThan(0);
    expect(events).toEqual([]);
  });

  it("leaves a fleet running below the ceiling", async () => {
    const manifestPath = join(root, "under-ceiling", "manifest.json");
    writeManifest(manifestPath, [{ currentBytes: 4096, observedBytes: 4096 }]);
    const daemon = startDaemon({
      manifestPath,
      store: new ReconcileStore(fleetDataset(1)),
      events: [],
      terminated: [],
      policy: policy({ maxConductorHours: 24, checkinTimeoutMinutes: 120 }),
      livenessMs: 10 * 60 * 60 * 1_000
    });

    try {
      await flushDaemon();
      await vi.advanceTimersByTimeAsync(6 * 60 * 60_000);
      expect(checkpointSummaries(manifestPath)).not.toContain("conductor-max-runtime-exceeded");
      expect(readConductorAttentionSnapshot(conductorPathsForManifest(manifestPath).journalPath).state?.phase)
        .toBe("running");
    } finally {
      await stopDaemon(daemon);
    }
  });
});
