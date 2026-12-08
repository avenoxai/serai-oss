import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createDemoDataset,
  InMemoryHubStore,
  parseConductorPolicy,
  type ConductorPolicy,
  type HubDataset
} from "@serai/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  hasFleetLaneMissedInitialCheckIn,
  observeFleetLaneLogWatchdog,
  runFleetConductor,
  type FleetConductorResult,
  type FleetLaneProcessInspection,
  type FleetLaneLogWatchdogObservation
} from "../src/fleet-conductor.js";
import {
  conductorPathsForManifest,
  readConductorAttentionSnapshot
} from "../src/fleet-conductor-contract.js";
import {
  classifyFleetLaneLiveness,
  readFleetManifest,
  writeFleetManifest,
  type FleetManifest
} from "../src/fleet-supervisor.js";

const T0 = "2026-07-21T10:00:00.000Z";
const T2 = "2026-07-21T10:02:00.000Z";
const WS = "ws_stall";
const PROJECT = "project_stall";
const ACTOR = "agent_conductor";
const DELEGATE = "agent_lane";

type TaskRow = HubDataset["workflowTasks"][number];
type RunRow = HubDataset["runs"][number];

class StallStore extends InMemoryHubStore {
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

function baseline(logBytes = 10): FleetLaneLogWatchdogObservation {
  return {
    episodeKey: T0,
    logBytes,
    unchangedSince: T0,
    stallEmitted: false
  };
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

function fleetDataset(laneCount = 1): HubDataset {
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

function writeSpawnedManifest(manifestPath: string, laneCount = 1): void {
  const lanes: FleetManifest["lanes"] = Array.from({ length: laneCount }, (_, index) => {
    const suffix = String.fromCharCode(97 + index);
    return {
      index,
      laneId: `lane-${suffix}`,
      taskId: `task-${suffix}`,
      runId: `run-${suffix}`,
      assignedActorId: DELEGATE,
      baseCommit: "abc123",
      worktreePath: join(root, `lane-${suffix}`),
      setupCommands: [],
      spawnCommand: "node noop.js",
      prompt: `lane ${suffix}`,
      model: "test-model",
      tier: "test",
      staggerOffsetMs: 0,
      title: `Lane ${suffix}`,
      laneRole: "executor",
      laneClaims: [],
      env: {},
      status: "spawned",
      pid: process.pid,
      spawnedAt: T0,
      respawnCount: 0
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
    operatorAttestation: {
      by: "fleet-test@example.invalid",
      reason: "reviewed test spawn template"
    },
    parentRunId: "run-parent",
    fanOutGroupId: `fog-stall-${laneCount}`,
    resourceBudget: {
      profile: "manual",
      requestedLanes: laneCount,
      recommendedMaxConcurrent: laneCount,
      blocked: false,
      launchStaggerMs: 0,
      checkinTimeoutMinutes: 1,
      assumptions: { reserveMemoryBytes: 0, estimatedLaneMemoryBytes: 1, profileMaxConcurrent: laneCount },
      limits: { requested: laneCount, profile: laneCount, cpu: laneCount, memory: laneCount, existingProcesses: laneCount },
      resources: {},
      warnings: []
    },
    plan: { kind: "fleet-supervisor-plan.v1", generatedAt: T0, laneCount, waves: [], warnings: [] },
    lanes
  });
}

function stallPolicy(maxRespawns: number): ConductorPolicy {
  return {
    respawn: { maxRespawns },
    answers: [],
    gates: {},
    pollFallbackSeconds: 600,
    checkinTimeoutMinutes: 1,
    logStallMinutes: 120
  };
}

function spawnLaneWith(events: string[]): (manifest: FleetManifest, laneId: string) => FleetManifest {
  return (manifest, laneId) => {
    events.push(`spawn:${laneId}`);
    return {
      ...manifest,
      lanes: manifest.lanes.map((lane) => lane.laneId === laneId
        ? { ...lane, status: "spawned", pid: process.pid, spawnedAt: now(), respawnCount: lane.respawnCount + 1 }
        : lane)
    };
  };
}

/**
 * Points the lane at a real log file and replays the supervisor's spawn-time size,
 * so the conductor can compare growth the way it does in a live fleet.
 */
function armLaneLog(manifestPath: string, laneId: string, input: { observedBytes: number; currentBytes: number }): void {
  const manifest = readFleetManifest(manifestPath);
  const logPath = join(root, `${laneId}.log`);
  writeFileSync(logPath, "x".repeat(input.currentBytes));
  writeFleetManifest(manifestPath, {
    ...manifest,
    lanes: manifest.lanes.map((lane) => lane.laneId === laneId
      ? { ...lane, logPath, lastObservedLogBytes: input.observedBytes, lastObservedAt: T0 }
      : lane)
  });
}

/**
 * A delegate-authored run event that is not a progress note: the hub watch counts it
 * as contact (so it reports no stall) while the conductor's own never-checked-in
 * clock — which only reads DelegationProgressNoted — still fires.
 */
function recordDelegateContact(dataset: HubDataset, runId: string, occurredAt: string): void {
  dataset.runEvents.push({
    id: `event-${runId}`,
    workspaceId: WS,
    projectId: PROJECT,
    scope: "project",
    runId,
    sequence: 1,
    actorId: DELEGATE,
    surface: "codex",
    eventType: "CheckpointWritten",
    safePayload: {},
    occurredAt
  });
}

function recordDelegateProgress(dataset: HubDataset, runId: string, taskId: string, occurredAt: string): void {
  dataset.runEvents.push({
    id: `progress-${runId}-${occurredAt}`,
    workspaceId: WS,
    projectId: PROJECT,
    scope: "project",
    runId,
    sequence: dataset.runEvents.length + 1,
    actorId: DELEGATE,
    surface: "codex",
    eventType: "DelegationProgressNoted",
    safePayload: { taskId },
    occurredAt
  });
}

function startStallDaemon(input: {
  manifestPath: string;
  store: StallStore;
  maxRespawns: number;
  events: string[];
  terminateLaneProcesses: (pids: number[]) => { termSignaled: number; killSignaled: number; survivors: number };
  inspectLaneProcess?: (lane: FleetManifest["lanes"][number]) => FleetLaneProcessInspection;
  laneWorktreeDirty?: (lane: FleetManifest["lanes"][number]) => boolean;
  logStallMinutes?: number;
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
    policy: {
      ...stallPolicy(input.maxRespawns),
      logStallMinutes: input.logStallMinutes ?? stallPolicy(input.maxRespawns).logStallMinutes
    },
    store: input.store,
    refreshForPoll: async () => {
      await input.store.refresh();
    },
    realtimeClient: { channel: vi.fn(() => channel), removeChannel: vi.fn() },
    spawnLane: spawnLaneWith(input.events),
    inspectLaneProcess: input.inspectLaneProcess ?? ((lane) => ({
      state: lane.pid === process.pid ? "owned" : "dead",
      detail: "stall test process"
    })),
    laneWorktreeMissing: () => false,
    laneWorktreeDirty: input.laneWorktreeDirty ?? (() => false),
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

async function flushDaemonMicrotasks(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
  await vi.advanceTimersByTimeAsync(0);
  await Promise.resolve();
}

/** The hub-watch cycle runs on start; the liveness pass only runs on its interval. */
async function flushLivenessPass(): Promise<void> {
  await flushDaemonMicrotasks();
  await vi.advanceTimersByTimeAsync(60_000);
  await flushDaemonMicrotasks();
}

async function stopDaemon(daemon: Promise<FleetConductorResult>): Promise<void> {
  const listener = process.listeners("SIGTERM")
    .find((candidate) => !signalListenersBefore.has(candidate)) as (() => void) | undefined;
  listener?.();
  await daemon;
}

function completeTask(store: StallStore, taskId: string): void {
  const task = store.snapshot().workflowTasks.find((candidate) => candidate.id === taskId);
  if (!task) throw new Error(`missing task ${taskId}`);
  task.status = "succeeded";
  task.completedAt = T2;
  task.updatedAt = T2;
}

let root: string;
let signalListenersBefore: Set<NodeJS.SignalsListener>;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "serai-stall-watchdog-"));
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

describe("fleet stall watchdog clock seams", () => {
  it("arms a never-checked-in lane at spawnedAt and fires exactly at the timeout", () => {
    vi.setSystemTime(new Date(Date.parse(T0) + 15 * 60_000 - 1));
    expect(hasFleetLaneMissedInitialCheckIn({
      checkedAt: now(),
      spawnedAt: T0,
      checkinTimeoutMinutes: 15
    })).toBe(false);

    vi.setSystemTime(new Date(Date.parse(T0) + 15 * 60_000));
    expect(hasFleetLaneMissedInitialCheckIn({
      checkedAt: now(),
      spawnedAt: T0,
      checkinTimeoutMinutes: 15
    })).toBe(true);
  });

  it("does not use the spawnedAt path after any hub check-in", () => {
    vi.setSystemTime(new Date(Date.parse(T0) + 60 * 60_000));
    expect(hasFleetLaneMissedInitialCheckIn({
      checkedAt: now(),
      spawnedAt: T0,
      lastHubCheckInAt: new Date(Date.parse(T0) + 1_000).toISOString(),
      checkinTimeoutMinutes: 15
    })).toBe(false);
  });

  it("resets the no-growth clock when combined log bytes grow", () => {
    vi.setSystemTime(new Date(Date.parse(T0) + 4 * 60_000));
    const grown = observeFleetLaneLogWatchdog({
      checkedAt: now(),
      spawnedAt: T0,
      logBytes: 11,
      logStallMinutes: 5,
      previous: baseline()
    });
    expect(grown).toMatchObject({ stalled: false, observation: { logBytes: 11, unchangedSince: now() } });

    vi.setSystemTime(new Date(Date.parse(T0) + 9 * 60_000 - 1));
    expect(observeFleetLaneLogWatchdog({
      checkedAt: now(),
      spawnedAt: T0,
      logBytes: 11,
      logStallMinutes: 5,
      previous: grown.observation
    }).stalled).toBe(false);

    vi.setSystemTime(new Date(Date.parse(T0) + 9 * 60_000));
    expect(observeFleetLaneLogWatchdog({
      checkedAt: now(),
      spawnedAt: T0,
      logBytes: 11,
      logStallMinutes: 5,
      previous: grown.observation
    }).stalled).toBe(true);
  });

  it("emits exactly once while logs remain frozen, then rearms after growth", () => {
    vi.setSystemTime(new Date(Date.parse(T0) + 5 * 60_000));
    const first = observeFleetLaneLogWatchdog({
      checkedAt: now(),
      spawnedAt: T0,
      logBytes: 10,
      logStallMinutes: 5,
      previous: baseline()
    });
    expect(first.stalled).toBe(true);

    vi.setSystemTime(new Date(Date.parse(T0) + 6 * 60_000));
    const duplicate = observeFleetLaneLogWatchdog({
      checkedAt: now(),
      spawnedAt: T0,
      logBytes: 10,
      logStallMinutes: 5,
      previous: first.observation
    });
    expect(duplicate.stalled).toBe(false);

    const grown = observeFleetLaneLogWatchdog({
      checkedAt: now(),
      spawnedAt: T0,
      logBytes: 12,
      logStallMinutes: 5,
      previous: duplicate.observation
    });
    vi.setSystemTime(new Date(Date.parse(T0) + 11 * 60_000));
    expect(observeFleetLaneLogWatchdog({
      checkedAt: now(),
      spawnedAt: T0,
      logBytes: 12,
      logStallMinutes: 5,
      previous: grown.observation
    }).stalled).toBe(true);
  });

  it("re-baselines on resume instead of immediately firing from an old observation", () => {
    vi.setSystemTime(new Date(Date.parse(T0) + 60 * 60_000));
    const resumed = observeFleetLaneLogWatchdog({
      checkedAt: now(),
      spawnedAt: T0,
      logBytes: 10,
      logStallMinutes: 5,
      previous: baseline(),
      rebaseline: true
    });
    expect(resumed).toMatchObject({
      stalled: false,
      observation: { unchangedSince: now(), stallEmitted: false }
    });
  });

  it("exempts terminal lanes from the log watchdog", () => {
    vi.setSystemTime(new Date(Date.parse(T0) + 60 * 60_000));
    expect(observeFleetLaneLogWatchdog({
      checkedAt: now(),
      spawnedAt: T0,
      logBytes: 10,
      logStallMinutes: 5,
      previous: baseline(),
      terminal: true
    }).stalled).toBe(false);
  });
});

describe("logStallMinutes policy", () => {
  it("defaults to 15 and rejects values outside 5-120", () => {
    expect(parseConductorPolicy({}).logStallMinutes).toBe(15);
    expect(() => parseConductorPolicy({ logStallMinutes: 4 })).toThrow(/between 5 and 120/);
    expect(() => parseConductorPolicy({ logStallMinutes: 121 })).toThrow(/between 5 and 120/);
  });
});

describe("stall action process safety", () => {
  beforeEach(() => {
    vi.setSystemTime(new Date(T2));
  });

  it("terminates a live lane process before a stall-triggered respawn", async () => {
    const manifestPath = join(root, "respawn", "manifest.json");
    writeSpawnedManifest(manifestPath);
    const events: string[] = [];
    const daemon = startStallDaemon({
      manifestPath,
      store: new StallStore(fleetDataset()),
      maxRespawns: 1,
      events,
      terminateLaneProcesses: (pids) => {
        events.push(`terminate:${pids.join(",")}`);
        return { termSignaled: pids.length, killSignaled: 0, survivors: 0 };
      }
    });

    try {
      await flushDaemonMicrotasks();
      expect(events).toEqual([`terminate:${process.pid}`, "spawn:lane-a"]);
    } finally {
      await stopDaemon(daemon);
    }
  });

  it("terminates a live lane before marking it quarantined at the respawn cap", async () => {
    const manifestPath = join(root, "quarantine", "manifest.json");
    writeSpawnedManifest(manifestPath);
    const events: string[] = [];
    const daemon = startStallDaemon({
      manifestPath,
      store: new StallStore(fleetDataset()),
      maxRespawns: 0,
      events,
      terminateLaneProcesses: (pids) => {
        events.push(`terminate:${pids.join(",")}`);
        const state = readConductorAttentionSnapshot(conductorPathsForManifest(manifestPath).journalPath).state;
        expect(state?.lanes["lane-a"]?.status).toBe("spawned");
        return { termSignaled: pids.length, killSignaled: 0, survivors: 0 };
      }
    });

    try {
      await flushDaemonMicrotasks();
      expect(events).toEqual([`terminate:${process.pid}`]);
      expect(readConductorAttentionSnapshot(conductorPathsForManifest(manifestPath).journalPath).state?.lanes["lane-a"]?.status)
        .toBe("quarantined");
    } finally {
      await stopDaemon(daemon);
    }
  });

  it("suppresses termination and respawn when the durable completion race is journaled", async () => {
    class CompletionRaceStore extends StallStore {
      taskAChecks = 0;

      override async readWorkflowTaskPoint(input: Parameters<InMemoryHubStore["readWorkflowTaskPoint"]>[0]) {
        if (input.taskId === "task-a") {
          this.taskAChecks += 1;
          if (this.taskAChecks === 2) completeTask(this, "task-a");
        }
        return await super.readWorkflowTaskPoint(input);
      }
    }

    const manifestPath = join(root, "completion", "manifest.json");
    writeSpawnedManifest(manifestPath, 2);
    const dataset = fleetDataset(2);
    const taskB = dataset.workflowTasks.find((task) => task.id === "task-b")!;
    taskB.createdAt = T2;
    taskB.updatedAt = T2;
    const store = new CompletionRaceStore(dataset);
    const events: string[] = [];
    const daemon = startStallDaemon({
      manifestPath,
      store,
      maxRespawns: 1,
      events,
      terminateLaneProcesses: (pids) => {
        events.push(`terminate:${pids.join(",")}`);
        return { termSignaled: pids.length, killSignaled: 0, survivors: 0 };
      }
    });

    try {
      await flushDaemonMicrotasks();
      expect(store.taskAChecks).toBe(2);
      expect(events).toEqual([]);
      expect(readConductorAttentionSnapshot(conductorPathsForManifest(manifestPath).journalPath).state?.lanes["lane-a"])
        .toMatchObject({ status: "settled", runStatus: "succeeded" });
    } finally {
      await stopDaemon(daemon);
    }
  });

  it("respawns a dead-pid lane without calling the termination helper", async () => {
    const manifestPath = join(root, "dead", "manifest.json");
    writeSpawnedManifest(manifestPath);
    const manifest = readFleetManifest(manifestPath);
    writeFleetManifest(manifestPath, {
      ...manifest,
      lanes: manifest.lanes.map((lane) => ({ ...lane, pid: 2 ** 30 }))
    });
    const events: string[] = [];
    const terminateLaneProcesses = vi.fn(() => ({ termSignaled: 0, killSignaled: 0, survivors: 0 }));
    const daemon = startStallDaemon({
      manifestPath,
      store: new StallStore(fleetDataset()),
      maxRespawns: 1,
      events,
      terminateLaneProcesses
    });

    try {
      await flushDaemonMicrotasks();
      expect(terminateLaneProcesses).not.toHaveBeenCalled();
      expect(events).toEqual(["spawn:lane-a"]);
    } finally {
      await stopDaemon(daemon);
    }
  });

  it("does not signal a reused live pid that fails lane ownership verification", async () => {
    const manifestPath = join(root, "foreign", "manifest.json");
    writeSpawnedManifest(manifestPath);
    const events: string[] = [];
    const terminateLaneProcesses = vi.fn(() => ({ termSignaled: 0, killSignaled: 0, survivors: 0 }));
    const daemon = startStallDaemon({
      manifestPath,
      store: new StallStore(fleetDataset()),
      maxRespawns: 1,
      events,
      terminateLaneProcesses,
      inspectLaneProcess: () => ({ state: "foreign", detail: "reused pid belongs to another process" })
    });

    try {
      await flushDaemonMicrotasks();
      expect(terminateLaneProcesses).not.toHaveBeenCalled();
      expect(events).toEqual(["spawn:lane-a"]);
    } finally {
      await stopDaemon(daemon);
    }
  });

  it("withholds termination and respawn while the lane worktree holds uncommitted work", async () => {
    const manifestPath = join(root, "dirty", "manifest.json");
    writeSpawnedManifest(manifestPath);
    const events: string[] = [];
    const terminateLaneProcesses = vi.fn(() => ({ termSignaled: 0, killSignaled: 0, survivors: 0 }));
    const daemon = startStallDaemon({
      manifestPath,
      store: new StallStore(fleetDataset()),
      maxRespawns: 1,
      events,
      terminateLaneProcesses,
      laneWorktreeDirty: () => true
    });

    try {
      await flushDaemonMicrotasks();
      expect(terminateLaneProcesses).not.toHaveBeenCalled();
      expect(events).toEqual([]);
      expect(readConductorAttentionSnapshot(conductorPathsForManifest(manifestPath).journalPath).state?.lanes["lane-a"]?.status)
        .toBe("spawned");
    } finally {
      await stopDaemon(daemon);
    }
  });

  it("withholds termination at the respawn cap while the lane worktree holds uncommitted work", async () => {
    const manifestPath = join(root, "dirty-quarantine", "manifest.json");
    writeSpawnedManifest(manifestPath);
    const events: string[] = [];
    const terminateLaneProcesses = vi.fn(() => ({ termSignaled: 0, killSignaled: 0, survivors: 0 }));
    const daemon = startStallDaemon({
      manifestPath,
      store: new StallStore(fleetDataset()),
      maxRespawns: 0,
      events,
      terminateLaneProcesses,
      laneWorktreeDirty: () => true
    });

    try {
      await flushDaemonMicrotasks();
      expect(terminateLaneProcesses).not.toHaveBeenCalled();
      expect(readConductorAttentionSnapshot(conductorPathsForManifest(manifestPath).journalPath).state?.lanes["lane-a"]?.status)
        .toBe("spawned");
    } finally {
      await stopDaemon(daemon);
    }
  });

  it("does not signal or respawn after a same-worktree ownership-marker mismatch", async () => {
    const manifestPath = join(root, "unknown", "manifest.json");
    writeSpawnedManifest(manifestPath);
    const events: string[] = [];
    const terminateLaneProcesses = vi.fn(() => ({ termSignaled: 0, killSignaled: 0, survivors: 0 }));
    const daemon = startStallDaemon({
      manifestPath,
      store: new StallStore(fleetDataset()),
      maxRespawns: 1,
      events,
      terminateLaneProcesses,
      inspectLaneProcess: () => ({
        state: "unknown",
        detail: "same-worktree process arguments do not contain the lane ownership marker"
      })
    });

    try {
      await flushDaemonMicrotasks();
      expect(terminateLaneProcesses).not.toHaveBeenCalled();
      expect(events).toEqual([]);
      expect(readConductorAttentionSnapshot(conductorPathsForManifest(manifestPath).journalPath).state?.lanes["lane-a"]?.status)
        .toBe("spawned");
    } finally {
      await stopDaemon(daemon);
    }
  });
});

// Three independent kill paths reach a lane: the hub watch's stall report, the
// conductor's own never-checked-in clock, and the liveness classifier. A lane
// writing megabytes is working, so each path must read the log before it kills —
// and each is covered on its own, because a veto on one is no proof for the others.
describe("log growth vetoes every stall kill path", () => {
  beforeEach(() => {
    vi.setSystemTime(new Date(T2));
  });

  it("spares a hub-reported stall while the lane log is still growing", async () => {
    const manifestPath = join(root, "hub-stall-growing", "manifest.json");
    writeSpawnedManifest(manifestPath);
    armLaneLog(manifestPath, "lane-a", { observedBytes: 10, currentBytes: 4096 });
    const events: string[] = [];
    const terminateLaneProcesses = vi.fn(() => ({ termSignaled: 0, killSignaled: 0, survivors: 0 }));
    const daemon = startStallDaemon({
      manifestPath,
      store: new StallStore(fleetDataset()),
      maxRespawns: 1,
      events,
      terminateLaneProcesses
    });

    try {
      await flushDaemonMicrotasks();
      expect(terminateLaneProcesses).not.toHaveBeenCalled();
      expect(events).toEqual([]);
      expect(readConductorAttentionSnapshot(conductorPathsForManifest(manifestPath).journalPath).state?.lanes["lane-a"]?.status)
        .toBe("spawned");
    } finally {
      await stopDaemon(daemon);
    }
  });

  it("advances an initial growth veto so a subsequently frozen log stalls after logStallMinutes", async () => {
    const manifestPath = join(root, "hub-stall-growth-then-freeze", "manifest.json");
    writeSpawnedManifest(manifestPath);
    armLaneLog(manifestPath, "lane-a", { observedBytes: 10, currentBytes: 4096 });
    const dataset = fleetDataset();
    const store = new StallStore(dataset);
    const terminateLaneProcesses = vi.fn(() => ({ termSignaled: 1, killSignaled: 0, survivors: 0 }));
    const daemon = startStallDaemon({
      manifestPath,
      store,
      maxRespawns: 0,
      events: [],
      terminateLaneProcesses,
      logStallMinutes: 5
    });

    try {
      await flushDaemonMicrotasks();
      expect(terminateLaneProcesses).not.toHaveBeenCalled();
      // Keep hub/check-in liveness green so only the local no-growth clock can
      // terminate this lane after the one growth-veto episode.
      recordDelegateProgress(
        dataset,
        "run-a",
        "task-a",
        new Date(Date.parse(T2) + 10 * 60_000).toISOString()
      );

      await vi.advanceTimersByTimeAsync(4 * 60_000);
      await flushDaemonMicrotasks();
      expect(terminateLaneProcesses).not.toHaveBeenCalled();

      await vi.advanceTimersByTimeAsync(60_000);
      await flushDaemonMicrotasks();
      expect(terminateLaneProcesses).toHaveBeenCalledTimes(1);
      expect(readConductorAttentionSnapshot(conductorPathsForManifest(manifestPath).journalPath).state?.lanes["lane-a"]?.status)
        .toBe("quarantined");
    } finally {
      await stopDaemon(daemon);
    }
  });

  it("samples growth between liveness ticks when a realtime hub stall arrives", async () => {
    const manifestPath = join(root, "realtime-stall-growth", "manifest.json");
    writeSpawnedManifest(manifestPath);
    armLaneLog(manifestPath, "lane-a", { observedBytes: 10, currentBytes: 10 });
    const dataset = fleetDataset();
    recordDelegateProgress(
      dataset,
      "run-a",
      "task-a",
      new Date(Date.parse(T2) + 10 * 60_000).toISOString()
    );
    const store = new StallStore(dataset);
    const terminateLaneProcesses = vi.fn(() => ({ termSignaled: 1, killSignaled: 0, survivors: 0 }));
    let emitRealtime: () => void = () => undefined;
    const daemon = startStallDaemon({
      manifestPath,
      store,
      maxRespawns: 0,
      events: [],
      terminateLaneProcesses,
      captureRealtime: (emit) => {
        emitRealtime = emit;
      }
    });

    try {
      await flushDaemonMicrotasks();
      await flushLivenessPass();
      const logPath = readFleetManifest(manifestPath).lanes[0]?.logPath;
      if (!logPath) throw new Error("expected armed lane log");
      writeFileSync(logPath, "x".repeat(4096));
      dataset.runEvents = [];

      emitRealtime();
      await vi.advanceTimersByTimeAsync(100);
      await flushDaemonMicrotasks();
      expect(terminateLaneProcesses).not.toHaveBeenCalled();

      // The growth observation was consumed by the first realtime stall. With
      // no further bytes, a second stall is no longer permanently vetoed.
      emitRealtime();
      await vi.advanceTimersByTimeAsync(100);
      await flushDaemonMicrotasks();
      expect(terminateLaneProcesses).toHaveBeenCalledTimes(1);
    } finally {
      await stopDaemon(daemon);
    }
  });

  it("still acts on a hub-reported stall when the lane log is frozen", async () => {
    const manifestPath = join(root, "hub-stall-frozen", "manifest.json");
    writeSpawnedManifest(manifestPath);
    armLaneLog(manifestPath, "lane-a", { observedBytes: 4096, currentBytes: 4096 });
    const events: string[] = [];
    const daemon = startStallDaemon({
      manifestPath,
      store: new StallStore(fleetDataset()),
      maxRespawns: 1,
      events,
      terminateLaneProcesses: (pids) => {
        events.push(`terminate:${pids.join(",")}`);
        return { termSignaled: pids.length, killSignaled: 0, survivors: 0 };
      }
    });

    try {
      await flushDaemonMicrotasks();
      expect(events).toEqual([`terminate:${process.pid}`, "spawn:lane-a"]);
    } finally {
      await stopDaemon(daemon);
    }
  });

  it("spares the conductor's never-checked-in clock while the lane log is still growing", async () => {
    const manifestPath = join(root, "checkin-growing", "manifest.json");
    writeSpawnedManifest(manifestPath);
    armLaneLog(manifestPath, "lane-a", { observedBytes: 10, currentBytes: 4096 });
    const dataset = fleetDataset();
    recordDelegateContact(dataset, "run-a", T0);
    const events: string[] = [];
    const terminateLaneProcesses = vi.fn(() => ({ termSignaled: 0, killSignaled: 0, survivors: 0 }));
    const daemon = startStallDaemon({
      manifestPath,
      store: new StallStore(dataset),
      maxRespawns: 1,
      events,
      terminateLaneProcesses
    });

    try {
      await flushLivenessPass();
      expect(terminateLaneProcesses).not.toHaveBeenCalled();
      expect(events).toEqual([]);
      expect(readConductorAttentionSnapshot(conductorPathsForManifest(manifestPath).journalPath).state?.lanes["lane-a"]?.status)
        .toBe("spawned");
    } finally {
      await stopDaemon(daemon);
    }
  });

  it("still acts on the never-checked-in clock when the lane log is frozen", async () => {
    const manifestPath = join(root, "checkin-frozen", "manifest.json");
    writeSpawnedManifest(manifestPath);
    armLaneLog(manifestPath, "lane-a", { observedBytes: 4096, currentBytes: 4096 });
    const dataset = fleetDataset();
    recordDelegateContact(dataset, "run-a", T0);
    const events: string[] = [];
    const daemon = startStallDaemon({
      manifestPath,
      store: new StallStore(dataset),
      maxRespawns: 1,
      events,
      terminateLaneProcesses: (pids) => {
        events.push(`terminate:${pids.join(",")}`);
        return { termSignaled: pids.length, killSignaled: 0, survivors: 0 };
      }
    });

    try {
      await flushLivenessPass();
      expect(events).toEqual([`terminate:${process.pid}`, "spawn:lane-a"]);
    } finally {
      await stopDaemon(daemon);
    }
  });
});

describe("classifyFleetLaneLiveness pid death", () => {
  const DEAD_PID = 2 ** 30;

  function laneWithLog(input: {
    pid?: number;
    observedBytes: number;
    currentBytes: number;
  }): FleetManifest["lanes"][number] {
    const manifestPath = join(root, "liveness", "manifest.json");
    writeSpawnedManifest(manifestPath);
    const lane = readFleetManifest(manifestPath).lanes[0]!;
    const logPath = join(root, "liveness.log");
    writeFileSync(logPath, "x".repeat(input.currentBytes));
    return {
      ...lane,
      pid: input.pid,
      logPath,
      lastObservedLogBytes: input.observedBytes,
      lastObservedAt: T0
    };
  }

  it("does not call a lane dead on an unanswering pid while its log grows", () => {
    // The `codex exec` process group outlives its wrapper: the recorded leader pid
    // stops answering while a detached descendant keeps writing megabytes.
    expect(classifyFleetLaneLiveness({
      lane: laneWithLog({ pid: DEAD_PID, observedBytes: 10, currentBytes: 4096 }),
      nowMs: Date.parse(T2),
      staleMinutes: 1
    })).toMatchObject({
      state: "suspect",
      dead: false,
      reason: "pid-not-alive-with-log-growth",
      logGrowthBytes: 4086
    });
  });

  it("calls a lane dead when the pid stops answering and the log is frozen", () => {
    expect(classifyFleetLaneLiveness({
      lane: laneWithLog({ pid: DEAD_PID, observedBytes: 4096, currentBytes: 4096 }),
      nowMs: Date.parse(T2),
      staleMinutes: 1
    })).toMatchObject({ dead: true, reason: "pid-not-alive" });
  });

  it("treats a lane with no recorded pid and recent log growth as suspect", () => {
    expect(classifyFleetLaneLiveness({
      lane: laneWithLog({ pid: undefined, observedBytes: 10, currentBytes: 4096 }),
      nowMs: Date.parse(T2),
      staleMinutes: 1
    })).toMatchObject({ state: "suspect", dead: false, reason: "pid-not-alive-with-log-growth" });
  });

  it("leaves a live lane with a recent check-in alone", () => {
    expect(classifyFleetLaneLiveness({
      lane: laneWithLog({ pid: process.pid, observedBytes: 4096, currentBytes: 4096 }),
      nowMs: Date.parse(T2),
      lastHubCheckInAt: T2,
      staleMinutes: 10
    })).toMatchObject({ dead: false, reason: undefined });
  });

  it("still calls a live-pid lane with a terminal task dead", () => {
    expect(classifyFleetLaneLiveness({
      lane: laneWithLog({ pid: process.pid, observedBytes: 10, currentBytes: 4096 }),
      nowMs: Date.parse(T2),
      staleMinutes: 1,
      taskStatus: "succeeded"
    })).toMatchObject({ dead: true, reason: "terminal-task-live-pid" });
  });
});
