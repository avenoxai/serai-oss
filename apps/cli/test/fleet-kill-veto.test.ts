import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createDemoDataset,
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
  readConductorJournalLines,
  writeConductorControl
} from "../src/fleet-conductor-contract.js";
import {
  classifyFleetLaneLiveness,
  readFleetManifest,
  writeFleetManifest,
  type FleetManifest
} from "../src/fleet-supervisor.js";

const T0 = "2026-07-25T10:00:00.000Z";
const T2 = "2026-07-25T10:02:00.000Z";
const WS = "ws_kill_veto";
const PROJECT = "project_kill_veto";
const ACTOR = "agent_conductor";
const DELEGATE = "agent_lane";
const DEAD_PID = 2 ** 30;

type TaskRow = HubDataset["workflowTasks"][number];
type RunRow = HubDataset["runs"][number];

class KillVetoStore extends InMemoryHubStore {
  constructor(dataset: HubDataset) {
    super(dataset, { clone: false });
  }

  async flush(): Promise<void> {}

  async refresh(): Promise<unknown> {
    return this.snapshot();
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

function taskRow(): TaskRow {
  return {
    id: "task-a",
    workspaceId: WS,
    projectId: PROJECT,
    scope: "project",
    kind: "delegation",
    status: "running",
    title: "task-a",
    runId: "run-a",
    actorId: ACTOR,
    assignedActorId: DELEGATE,
    assignedSurface: "codex",
    safeInput: {},
    sourceReceiptIds: [],
    createdAt: T0,
    updatedAt: T0
  };
}

function fleetDataset(recentProgress = false): HubDataset {
  const dataset = createDemoDataset();
  dataset.runs = [runRow("run-parent"), runRow("run-a")];
  dataset.workflowTasks = [taskRow()];
  dataset.delegationMessages = [];
  dataset.runEvents = recentProgress
    ? [{
        id: "progress-a",
        workspaceId: WS,
        projectId: PROJECT,
        scope: "project",
        runId: "run-a",
        sequence: 1,
        actorId: DELEGATE,
        surface: "codex",
        eventType: "DelegationProgressNoted",
        safePayload: { taskId: "task-a" },
        occurredAt: T2
      }]
    : [];
  dataset.receipts = [];
  return dataset;
}

function writeManifest(manifestPath: string, input: { observedBytes: number; currentBytes: number; pid?: number }): void {
  const logPath = join(root, "lane-a.err.log");
  writeFileSync(logPath, "x".repeat(input.currentBytes));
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
    operatorAttestation: {
      by: "fleet-test@example.invalid",
      reason: "reviewed test spawn template"
    },
    parentRunId: "run-parent",
    fanOutGroupId: "fog-kill-veto",
    resourceBudget: {
      profile: "manual",
      requestedLanes: 1,
      recommendedMaxConcurrent: 1,
      blocked: false,
      launchStaggerMs: 0,
      checkinTimeoutMinutes: 1,
      assumptions: { reserveMemoryBytes: 0, estimatedLaneMemoryBytes: 1, profileMaxConcurrent: 1 },
      limits: { requested: 1, profile: 1, cpu: 1, memory: 1, existingProcesses: 1 },
      resources: {},
      warnings: []
    },
    plan: { kind: "fleet-supervisor-plan.v1", generatedAt: T0, laneCount: 1, waves: [], warnings: [] },
    lanes: [{
      index: 0,
      laneId: "lane-a",
      taskId: "task-a",
      runId: "run-a",
      assignedActorId: DELEGATE,
      baseCommit: "abc123",
      worktreePath: join(root, "lane-a"),
      setupCommands: [],
      spawnCommand: "node noop.js",
      prompt: "lane a",
      model: "test-model",
      tier: "test",
      staggerOffsetMs: 0,
      title: "Lane a",
      laneRole: "executor",
      laneClaims: [],
      env: {},
      status: "spawned",
      pid: input.pid ?? process.pid,
      spawnedAt: T0,
      respawnCount: 0,
      stderrPath: logPath,
      lastObservedLogBytes: input.observedBytes,
      lastObservedAt: T0
    }]
  });
}

function writeFleetRuntimeGitDirt(realSourceDirt = false): void {
  const worktreePath = join(root, "lane-a");
  mkdirSync(worktreePath, { recursive: true });
  const init = spawnSync("git", ["init", "-q"], { cwd: worktreePath, encoding: "utf8" });
  if (init.status !== 0) throw new Error(`git init failed: ${String(init.stderr)}`);
  const fleetDir = join(worktreePath, ".serai", "fleet");
  mkdirSync(fleetDir, { recursive: true });
  writeFileSync(join(fleetDir, "lane-a.pid"), `${DEAD_PID}\n`);
  writeFileSync(join(fleetDir, "lane-a.exit"), "0\n");
  if (realSourceDirt) writeFileSync(join(worktreePath, "source.ts"), "export const dirty = true;\n");
}

function policy(maxRespawns: number): ConductorPolicy {
  return {
    respawn: { maxRespawns },
    answers: [],
    gates: {},
    pollFallbackSeconds: 600,
    checkinTimeoutMinutes: 1,
    logStallMinutes: 5
  };
}

function startDaemon(input: {
  manifestPath: string;
  store: KillVetoStore;
  maxRespawns: number;
  events: string[];
  terminateLaneProcesses: (pids: number[]) => { termSignaled: number; killSignaled: number; survivors: number };
  laneWorktreeDirty?: () => boolean;
  inspectLaneProcess?: (lane: FleetManifest["lanes"][number]) => FleetLaneProcessInspection;
  captureRealtime?: (emit: () => void) => void;
}): Promise<FleetConductorResult> {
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
    policy: policy(input.maxRespawns),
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
          ? {
              ...lane,
              status: "spawned",
              pid: process.pid,
              spawnedAt: now(),
              respawnCount: lane.respawnCount + 1,
              lastObservedLogBytes: lane.stderrPath ? statSync(lane.stderrPath).size : lane.lastObservedLogBytes,
              lastObservedAt: now()
            }
          : lane)
      };
    },
    inspectLaneProcess: input.inspectLaneProcess ?? ((lane) => ({
      state: lane.pid === process.pid ? "owned" : "dead",
      detail: "kill-veto test process"
    })),
    laneWorktreeMissing: () => false,
    ...(input.laneWorktreeDirty ? { laneWorktreeDirty: input.laneWorktreeDirty } : {}),
    sampleResources: () => ({
      cpuCount: 4,
      freeMemoryBytes: 100 * 1024 ** 3,
      loadAverage1m: 0,
      existingCodexProcesses: 0
    }),
    terminateLaneProcesses: (lanes) =>
      input.terminateLaneProcesses(lanes.flatMap((lane) => lane.pid === undefined ? [] : [lane.pid])),
    intervals: { controlPollMs: 60_000, livenessMs: 60_000, heartbeatMs: 60_000, debounceMs: 100 },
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

let root: string;
let signalListenersBefore: Set<NodeJS.SignalsListener>;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "serai-kill-veto-"));
  vi.useFakeTimers();
  vi.setSystemTime(new Date(T2));
  signalListenersBefore = new Set(process.listeners("SIGTERM"));
});

afterEach(() => {
  for (const listener of process.listeners("SIGTERM")) {
    if (!signalListenersBefore.has(listener)) process.removeListener("SIGTERM", listener);
  }
  vi.useRealTimers();
  rmSync(root, { recursive: true, force: true });
});

describe("autonomous fleet kill vetoes", () => {
  it("defers a growing-log stall, journals the veto, then kills once the log freezes", async () => {
    const manifestPath = join(root, "growth", "manifest.json");
    writeManifest(manifestPath, { observedBytes: 10, currentBytes: 4096 });
    const events: string[] = [];
    const terminate = vi.fn(() => ({ termSignaled: 1, killSignaled: 0, survivors: 0 }));
    let emitRealtime: () => void = () => undefined;
    const daemon = startDaemon({
      manifestPath,
      store: new KillVetoStore(fleetDataset()),
      maxRespawns: 1,
      events,
      terminateLaneProcesses: terminate,
      captureRealtime: (emit) => {
        emitRealtime = emit;
      }
    });

    try {
      await flushDaemon();
      expect(terminate).not.toHaveBeenCalled();
      expect(events).toEqual([]);
      expect(journalEntries(manifestPath)).toContainEqual(expect.objectContaining({
        kind: "effect",
        effect: expect.objectContaining({ kind: "record-checkpoint", summary: "stall-vetoed-by-log-growth" })
      }));

      emitRealtime();
      await vi.advanceTimersByTimeAsync(100);
      await flushDaemon();
      expect(terminate).toHaveBeenCalledTimes(1);
      expect(events).toEqual(["spawn:lane-a"]);
    } finally {
      await stopDaemon(daemon);
    }
  });

  it("suppresses a dirty-worktree kill and emits a journaled attention item", async () => {
    const manifestPath = join(root, "dirty", "manifest.json");
    writeManifest(manifestPath, { observedBytes: 4096, currentBytes: 4096 });
    const terminate = vi.fn(() => ({ termSignaled: 1, killSignaled: 0, survivors: 0 }));
    const daemon = startDaemon({
      manifestPath,
      store: new KillVetoStore(fleetDataset()),
      maxRespawns: 1,
      events: [],
      terminateLaneProcesses: terminate,
      laneWorktreeDirty: () => true
    });

    try {
      await flushDaemon();
      expect(terminate).not.toHaveBeenCalled();
      expect(readConductorAttentionSnapshot(conductorPathsForManifest(manifestPath).journalPath).state?.lanes["lane-a"]?.status)
        .toBe("spawned");
      expect(journalEntries(manifestPath)).toContainEqual(expect.objectContaining({
        kind: "effect",
        effect: { kind: "emit-attention", itemId: "lane-uncommitted-work-kill-suppressed:lane-a" }
      }));
      expect(journalEntries(manifestPath)).toContainEqual(expect.objectContaining({
        kind: "event",
        event: expect.objectContaining({
          kind: "attention-raised",
          attentionKind: "lane-uncommitted-work-kill-suppressed",
          laneId: "lane-a"
        })
      }));
      expect(readConductorAttentionSnapshot(conductorPathsForManifest(manifestPath).journalPath).openAttention)
        .toContainEqual(expect.objectContaining({
          id: "lane-uncommitted-work-kill-suppressed:lane-a",
          kind: "lane-uncommitted-work-kill-suppressed",
          laneId: "lane-a",
          taskId: "task-a",
          summary: "lane has uncommitted work; kill suppressed"
        }));
    } finally {
      await stopDaemon(daemon);
    }
  });

  it("kills and respawns a clean lane with frozen logs", async () => {
    const manifestPath = join(root, "clean", "manifest.json");
    writeManifest(manifestPath, { observedBytes: 4096, currentBytes: 4096 });
    const events: string[] = [];
    const daemon = startDaemon({
      manifestPath,
      store: new KillVetoStore(fleetDataset()),
      maxRespawns: 1,
      events,
      terminateLaneProcesses: (pids) => {
        events.push(`terminate:${pids.join(",")}`);
        return { termSignaled: pids.length, killSignaled: 0, survivors: 0 };
      }
    });

    try {
      await flushDaemon();
      expect(events).toEqual([`terminate:${process.pid}`, "spawn:lane-a"]);
    } finally {
      await stopDaemon(daemon);
    }
  });

  it("reaps a dead-pid lane whose only worktree dirt is fleet runtime scratch", async () => {
    const manifestPath = join(root, "runtime-dirt", "manifest.json");
    writeManifest(manifestPath, { observedBytes: 4096, currentBytes: 4096, pid: DEAD_PID });
    writeFleetRuntimeGitDirt();
    const events: string[] = [];
    const daemon = startDaemon({
      manifestPath,
      store: new KillVetoStore(fleetDataset(true)),
      maxRespawns: 1,
      events,
      terminateLaneProcesses: vi.fn(() => ({ termSignaled: 0, killSignaled: 0, survivors: 0 })),
      inspectLaneProcess: () => ({ state: "dead", detail: "leader exited" })
    });

    try {
      await vi.advanceTimersByTimeAsync(60_000);
      await flushDaemon();
      expect(events).toEqual(["spawn:lane-a"]);
      expect(readConductorAttentionSnapshot(conductorPathsForManifest(manifestPath).journalPath).state?.lanes["lane-a"])
        .toMatchObject({ status: "spawned", respawnCount: 1 });
    } finally {
      await stopDaemon(daemon);
    }
  });

  it("still vetoes the dead-pid reaper when real source dirt exists", async () => {
    const manifestPath = join(root, "source-dirt", "manifest.json");
    writeManifest(manifestPath, { observedBytes: 4096, currentBytes: 4096, pid: DEAD_PID });
    writeFleetRuntimeGitDirt(true);
    const events: string[] = [];
    const daemon = startDaemon({
      manifestPath,
      store: new KillVetoStore(fleetDataset(true)),
      maxRespawns: 1,
      events,
      terminateLaneProcesses: vi.fn(() => ({ termSignaled: 0, killSignaled: 0, survivors: 0 })),
      inspectLaneProcess: () => ({ state: "dead", detail: "leader exited" })
    });

    try {
      await vi.advanceTimersByTimeAsync(60_000);
      await flushDaemon();
      expect(events).toEqual([]);
      expect(readConductorAttentionSnapshot(conductorPathsForManifest(manifestPath).journalPath).state?.lanes["lane-a"])
        .toMatchObject({ status: "spawned", respawnCount: 0 });
    } finally {
      await stopDaemon(daemon);
    }
  });

  it("also guards autonomous terminal cleanup when the worktree is dirty", async () => {
    const manifestPath = join(root, "dirty-finish", "manifest.json");
    writeManifest(manifestPath, { observedBytes: 4096, currentBytes: 4096 });
    const dataset = fleetDataset();
    dataset.workflowTasks[0]!.status = "succeeded";
    dataset.workflowTasks[0]!.completedAt = T2;
    dataset.workflowTasks[0]!.updatedAt = T2;
    const terminate = vi.fn(() => ({ termSignaled: 0, killSignaled: 0, survivors: 0 }));
    const daemon = startDaemon({
      manifestPath,
      store: new KillVetoStore(dataset),
      maxRespawns: 1,
      events: [],
      terminateLaneProcesses: terminate,
      laneWorktreeDirty: () => true
    });

    try {
      await flushDaemon();
      expect(terminate).toHaveBeenCalledWith([]);
      expect(journalEntries(manifestPath)).toContainEqual(expect.objectContaining({
        kind: "effect",
        effect: { kind: "emit-attention", itemId: "lane-uncommitted-work-kill-suppressed:lane-a" }
      }));
      expect(readConductorAttentionSnapshot(conductorPathsForManifest(manifestPath).journalPath).openAttention)
        .toContainEqual(expect.objectContaining({
          id: "lane-uncommitted-work-kill-suppressed:lane-a",
          kind: "lane-uncommitted-work-kill-suppressed",
          laneId: "lane-a"
        }));
    } finally {
      await stopDaemon(daemon);
    }
  });

  it("lets an explicit fleet halt terminate a dirty lane", async () => {
    const manifestPath = join(root, "dirty-halt", "manifest.json");
    writeManifest(manifestPath, { observedBytes: 4096, currentBytes: 4096 });
    const dataset = fleetDataset();
    dataset.workflowTasks[0]!.status = "succeeded";
    dataset.workflowTasks[0]!.completedAt = T2;
    dataset.workflowTasks[0]!.updatedAt = T2;
    writeConductorControl(conductorPathsForManifest(manifestPath).controlPath, {
      halt: { reason: "operator requested", requestedAt: T2 }
    });
    const terminate = vi.fn((pids: number[]) => ({
      termSignaled: pids.length,
      killSignaled: 0,
      survivors: 0
    }));
    const daemon = startDaemon({
      manifestPath,
      store: new KillVetoStore(dataset),
      maxRespawns: 1,
      events: [],
      terminateLaneProcesses: terminate,
      laneWorktreeDirty: () => true
    });

    await flushDaemon();
    await expect(daemon).resolves.toMatchObject({ outcome: "halted" });
    expect(terminate).toHaveBeenCalledWith([process.pid]);
  });

  it("classifies dead-pid live evidence as suspect instead of dead", () => {
    const manifestPath = join(root, "suspect", "manifest.json");
    writeManifest(manifestPath, { observedBytes: 10, currentBytes: 4096, pid: DEAD_PID });
    const lane = readFleetManifest(manifestPath).lanes[0]!;

    expect(classifyFleetLaneLiveness({ lane, nowMs: Date.parse(T2), worktreeDirty: false })).toMatchObject({
      state: "suspect",
      dead: false,
      reason: "pid-not-alive-with-log-growth"
    });
    expect(classifyFleetLaneLiveness({
      lane: { ...lane, lastObservedLogBytes: 4096 },
      nowMs: Date.parse(T2),
      worktreeDirty: true,
      staleMinutes: 1
    })).toMatchObject({
      state: "suspect",
      dead: false,
      reason: "pid-not-alive-with-dirty-worktree"
    });
  });

  it("escalates suspect liveness to attention without treating it as free capacity", async () => {
    const manifestPath = join(root, "suspect-attention", "manifest.json");
    writeManifest(manifestPath, { observedBytes: 4096, currentBytes: 4096, pid: DEAD_PID });
    const daemon = startDaemon({
      manifestPath,
      store: new KillVetoStore(fleetDataset(true)),
      maxRespawns: 1,
      events: [],
      terminateLaneProcesses: vi.fn(() => ({ termSignaled: 1, killSignaled: 0, survivors: 0 })),
      inspectLaneProcess: () => ({ state: "dead", detail: "leader exited" }),
      laneWorktreeDirty: () => true
    });

    try {
      await vi.advanceTimersByTimeAsync(60_000);
      await flushDaemon();
      expect(journalEntries(manifestPath)).toContainEqual(expect.objectContaining({
        kind: "effect",
        effect: { kind: "emit-attention", itemId: "lane-liveness-suspect:lane-a" }
      }));
      const attention = readConductorAttentionSnapshot(conductorPathsForManifest(manifestPath).journalPath);
      expect(attention.state?.lanes["lane-a"]?.status)
        .toBe("spawned");
      expect(attention.openAttention).toContainEqual(expect.objectContaining({
        id: "lane-liveness-suspect:lane-a",
        kind: "lane-liveness-suspect",
        laneId: "lane-a",
        summary: "lane liveness is suspect; autonomous kill suppressed"
      }));
    } finally {
      await stopDaemon(daemon);
    }
  });

  it("keeps maxRespawns effective after a one-episode growth veto", async () => {
    const manifestPath = join(root, "bounded", "manifest.json");
    writeManifest(manifestPath, { observedBytes: 10, currentBytes: 4096 });
    const terminate = vi.fn(() => ({ termSignaled: 1, killSignaled: 0, survivors: 0 }));
    let emitRealtime: () => void = () => undefined;
    const daemon = startDaemon({
      manifestPath,
      store: new KillVetoStore(fleetDataset()),
      maxRespawns: 1,
      events: [],
      terminateLaneProcesses: terminate,
      captureRealtime: (emit) => {
        emitRealtime = emit;
      }
    });

    try {
      await flushDaemon();
      expect(terminate).not.toHaveBeenCalled();

      emitRealtime();
      await vi.advanceTimersByTimeAsync(100);
      await flushDaemon();
      expect(terminate).toHaveBeenCalledTimes(1);

      emitRealtime();
      await vi.advanceTimersByTimeAsync(100);
      await flushDaemon();
      expect(terminate).toHaveBeenCalledTimes(2);
      expect(readConductorAttentionSnapshot(conductorPathsForManifest(manifestPath).journalPath).state?.lanes["lane-a"])
        .toMatchObject({ status: "quarantined", respawnCount: 1 });
    } finally {
      await stopDaemon(daemon);
    }
  });
});
