import { spawn, spawnSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { resolveTsxLoaderUrl } from "./tsx-loader-url.js";
import {
  createDemoDataset,
  acquireDaemonLock,
  decodeConductorJournalLine,
  encodeConductorJournalEntry,
  InMemoryHubStore,
  isDaemonLive,
  mergeRunEventsById,
  releaseDaemonLock,
  type ConductorEvent,
  type ConductorJournalEntry,
  type ConductorLaneSeed,
  type ConductorPolicy,
  type HubDataset
} from "@serai/core";
import {
  appendConductorJournalEntry,
  conductorPathsForManifest,
  readConductorAttentionSnapshot,
  readConductorControl,
  readConductorJournalLines,
  writeConductorControl
} from "../src/fleet-conductor-contract.js";
import {
  appendBoundedConductorJournalEntry,
  boundJournalEntryForAtomicAppend,
  boundEventsForAtomicAppend,
  CONDUCTOR_JOURNAL_ATOMIC_APPEND_MAX_BYTES,
  defaultRunGate,
  defaultTerminateLaneProcesses,
  GATE_OUTPUT_TAIL_MAX_BYTES,
  hasFleetLaneExceededRuntimeCeiling,
  laneRunIdsRequiringResync,
  runFleetConductor,
  signalLaneProcessGroup,
  type GateCommandResult,
  type FleetConductorResult,
  type FleetLaneProcessInspection,
  type FleetLaneProcessState
} from "../src/fleet-conductor.js";
import { inspectFleetConductor, mutateFleetManifest, readFleetManifest, writeFleetManifest, type FleetManifest } from "../src/fleet-supervisor.js";
import type { FleetProgramModule } from "../src/fleet-program-contract.js";
import type { RealtimeClientLike } from "../src/sync-daemon.js";
import { spawnLiveForeignProcess, type LiveForeignProcess } from "./helpers/live-foreign-process.js";

const WS = "ws_demo";
const PROJECT = "proj_serai";
const ACTOR = "agent_codex";
const DELEGATE = "agent_claude_code";
const SURFACE = "codex";
const FANOUT = "fog-daemon-test";
const T0 = "2026-07-04T10:00:00.000Z";
const T1 = "2026-07-04T10:01:00.000Z";
const T2 = "2026-07-04T10:02:00.000Z";
const T3 = "2026-07-04T10:03:00.000Z";

type AnswerInput = Parameters<InMemoryHubStore["answerDelegationQuestion"]>[0];
type AnswerResult = ReturnType<InMemoryHubStore["answerDelegationQuestion"]>;
type TaskRow = HubDataset["workflowTasks"][number];
type MessageRow = HubDataset["delegationMessages"][number];
type RunRow = HubDataset["runs"][number];
type SignalName = "SIGINT" | "SIGTERM";

function processInspection(state: FleetLaneProcessState): FleetLaneProcessInspection {
  return { state, detail: `${state} test process` };
}

function runGit(cwd: string, args: string[]): string {
  const result = spawnSync("git", args, {
    cwd,
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "Serai Test",
      GIT_AUTHOR_EMAIL: "serai-test@example.invalid",
      GIT_COMMITTER_NAME: "Serai Test",
      GIT_COMMITTER_EMAIL: "serai-test@example.invalid"
    }
  });
  if (result.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${String(result.stderr)}`);
  return String(result.stdout).trim();
}

function createUnintegratedLaneFixture(): { repoDir: string; laneDir: string; baseCommit: string; laneCommit: string } {
  const repoDir = join(root, "repo");
  const laneDir = join(root, "lane-a");
  mkdirSync(repoDir);
  runGit(repoDir, ["init", "-q"]);
  writeFileSync(join(repoDir, "base.txt"), "base\n");
  runGit(repoDir, ["add", "base.txt"]);
  runGit(repoDir, ["commit", "-qm", "base"]);
  const baseCommit = runGit(repoDir, ["rev-parse", "HEAD"]);
  runGit(repoDir, ["update-ref", "refs/remotes/origin/main", baseCommit]);
  runGit(repoDir, ["worktree", "add", "--detach", laneDir, baseCommit]);
  writeFileSync(join(laneDir, "lane.txt"), "unintegrated\n");
  runGit(laneDir, ["add", "lane.txt"]);
  runGit(laneDir, ["commit", "-qm", "lane commit"]);
  return { repoDir, laneDir, baseCommit, laneCommit: runGit(laneDir, ["rev-parse", "HEAD"]) };
}

type RefreshScope = { workspaceId?: string; projectId?: string; runId?: string; sinceSequence?: number };

class FakeConductorStore extends InMemoryHubStore {
  flushCount = 0;
  refreshCalls: RefreshScope[] = [];
  answerInputs: AnswerInput[] = [];
  /**
   * Durable run_events the HYDRATED window is missing — the rows a truncated
   * snapshot cannot show. A run-scoped read returns this run's suffix past the
   * caller cursor and the store MERGES it by immutable id, exactly as
   * refresh.ts does. Modelling a run-scoped refresh as "replace the facet with
   * whatever came back" is what hid the data-loss defect, so the fake uses the
   * real core primitive rather than re-implementing the semantics.
   */
  durableOnlyRunEvents: HubDataset["runEvents"] = [];
  /** Throws for these runs, modelling a hub read that fails mid-tick. */
  failRunScopedRefreshFor = new Set<string>();
  /** Fires before every read — lets a fixture model a run still emitting events. */
  beforeRefresh?: (input: RefreshScope) => void;
  private readonly liveDataset: HubDataset;

  constructor(dataset: HubDataset) {
    super(dataset, { clone: false });
    this.liveDataset = dataset;
  }

  async flush(): Promise<void> {
    this.flushCount += 1;
  }

  async refresh(input: RefreshScope = {}): Promise<unknown> {
    this.refreshCalls.push(input);
    this.beforeRefresh?.(input);
    if (input.runId !== undefined) {
      if (this.failRunScopedRefreshFor.has(input.runId)) {
        throw new Error(`hydration failed for run ${input.runId}`);
      }
      const suffix = this.durableOnlyRunEvents.filter((event) =>
        event.runId === input.runId
        && (input.sinceSequence === undefined || event.sequence > input.sinceSequence));
      this.liveDataset.runEvents = mergeRunEventsById(this.liveDataset.runEvents, suffix);
    }
    // An unscoped read IS the workspace window, and in this fake the in-memory
    // store is also the durable source, so the hydrated facet already is it.
    return this.snapshot();
  }

  override answerDelegationQuestion(input: AnswerInput): AnswerResult {
    this.answerInputs.push(input);
    return super.answerDelegationQuestion(input);
  }
}

function basePolicy(overrides: Partial<ConductorPolicy> = {}): ConductorPolicy {
  const { respawn, answers, gates, ...rest } = overrides;
  const policy: ConductorPolicy = {
    respawn: { maxRespawns: respawn?.maxRespawns ?? 2 },
    pollFallbackSeconds: rest.pollFallbackSeconds ?? 1,
    checkinTimeoutMinutes: rest.checkinTimeoutMinutes ?? 5,
    logStallMinutes: rest.logStallMinutes ?? 15,
    answers: answers ?? [],
    gates: gates ?? {}
  };
  if (rest.maxConcurrentLanes !== undefined) policy.maxConcurrentLanes = rest.maxConcurrentLanes;
  if (rest.silenceTimeoutMinutes !== undefined) policy.silenceTimeoutMinutes = rest.silenceTimeoutMinutes;
  if (rest.maxLaneMinutes !== undefined) policy.maxLaneMinutes = rest.maxLaneMinutes;
  return policy;
}

function runRow(id: string, overrides: Partial<RunRow> = {}): RunRow {
  return {
    id,
    workspaceId: WS,
    projectId: PROJECT,
    scope: "project",
    actorId: ACTOR,
    surface: SURFACE,
    status: "running",
    title: id,
    safeSummary: {},
    lastSequence: 0,
    startedAt: T0,
    updatedAt: T0,
    ...overrides
  };
}

function taskRow(id: string, runId: string, overrides: Partial<TaskRow> = {}): TaskRow {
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
    assignedSurface: SURFACE,
    safeInput: {},
    sourceReceiptIds: [],
    createdAt: T0,
    updatedAt: T0,
    ...overrides
  };
}

function questionRow(id: string, taskId: string, runId: string, body: string, overrides: Partial<MessageRow> = {}): MessageRow {
  return {
    id,
    workspaceId: WS,
    projectId: PROJECT,
    scope: "project",
    taskId,
    runId,
    kind: "question",
    status: "pending",
    authorActorId: DELEGATE,
    authorSurface: SURFACE,
    body,
    options: ["yes", "no"],
    proposedDefault: "yes",
    safeBody: { preview: body },
    createdAt: T1,
    updatedAt: T1,
    ...overrides
  };
}

function datasetWithFleet(input: {
  tasks?: TaskRow[];
  messages?: MessageRow[];
  runEvents?: HubDataset["runEvents"];
} = {}): HubDataset {
  const dataset = createDemoDataset();
  dataset.runs = [runRow("run-parent"), runRow("run-a"), runRow("run-b"), runRow("run-foreign")];
  dataset.workflowTasks = input.tasks ?? [taskRow("task-a", "run-a"), taskRow("task-b", "run-b")];
  dataset.delegationMessages = input.messages ?? [];
  dataset.runEvents = input.runEvents ?? [];
  dataset.receipts = [];
  return dataset;
}

function delegateRunEvent(input: {
  id: string;
  runId: string;
  eventType: HubDataset["runEvents"][number]["eventType"];
  occurredAt: string;
  taskId?: string;
}): HubDataset["runEvents"][number] {
  return {
    id: input.id,
    workspaceId: WS,
    projectId: PROJECT,
    scope: "project",
    runId: input.runId,
    sequence: 1,
    actorId: DELEGATE,
    surface: SURFACE,
    eventType: input.eventType,
    status: "running",
    safePayload: input.taskId ? { taskId: input.taskId } : {},
    occurredAt: input.occurredAt
  };
}

function completeTask(store: FakeConductorStore, taskId: string, at: string, status: "succeeded" | "failed" | "blocked" | "cancelled" = "succeeded"): void {
  const task = store.snapshot().workflowTasks.find((item) => item.id === taskId);
  if (!task) throw new Error(`missing task ${taskId}`);
  task.status = status;
  task.updatedAt = at;
  if (status === "cancelled") task.cancelledAt = at;
  else task.completedAt = at;
}

function fleetManifest(manifestPath: string, laneOverrides: Partial<FleetManifest["lanes"][number]>[] = []): FleetManifest {
  const suffixes = Array.from({ length: Math.max(2, laneOverrides.length) }, (_, index) => String.fromCharCode(97 + index));
  const lanes: FleetManifest["lanes"] = suffixes.map((suffix, index) => ({
    index,
    laneId: `lane-${suffix}`,
    taskId: `task-${suffix}`,
    runId: `run-${suffix}`,
    baseCommit: "abc123",
    worktreePath: join(root, `lane-${suffix}`),
    setupCommands: [],
    spawnCommand: "node noop.js",
    prompt: `lane ${suffix}`,
    model: "test-model",
    tier: "test",
    staggerOffsetMs: 0,
    title: `Lane ${suffix}`,
    laneRole: suffix === "b" ? "executor" : "executor",
    laneClaims: [],
    env: {},
    status: "planned",
    respawnCount: 0,
    ...laneOverrides[index]
  }));
  return {
    schemaVersion: 1,
    kind: "serai-fleet-manifest",
    createdAt: T0,
    updatedAt: T0,
    workspaceId: WS,
    projectId: PROJECT,
    actorId: ACTOR,
    surface: SURFACE,
    profile: "manual",
    operatorAttestation: {
      by: "fleet-test@example.invalid",
      reason: "reviewed test spawn template"
    },
    parentRunId: "run-parent",
    fanOutGroupId: FANOUT,
    resourceBudget: {
      profile: "manual",
      requestedLanes: lanes.length,
      recommendedMaxConcurrent: 2,
      blocked: false,
      launchStaggerMs: 0,
      checkinTimeoutMinutes: 5,
      assumptions: { reserveMemoryBytes: 0, estimatedLaneMemoryBytes: 1, profileMaxConcurrent: 2 },
      limits: { requested: 2, profile: 2, cpu: 2, memory: 2, existingProcesses: 2 },
      resources: {},
      warnings: []
    },
    plan: { kind: "fleet-supervisor-plan.v1", generatedAt: T0, laneCount: 2, waves: [], warnings: [] },
    lanes
  };
}

function writeManifest(manifestPath: string, overrides: Partial<FleetManifest["lanes"][number]>[] = []): FleetManifest {
  const manifest = fleetManifest(manifestPath, overrides);
  writeFleetManifest(manifestPath, manifest);
  return manifest;
}

function makeSpawnLane(spawnCalls: string[]): (manifest: FleetManifest, laneId: string) => FleetManifest {
  return (manifest, laneId) => {
    spawnCalls.push(laneId);
    return {
      ...manifest,
      updatedAt: new Date().toISOString(),
      lanes: manifest.lanes.map((lane) =>
        lane.laneId === laneId
          ? {
              ...lane,
              status: "spawned",
              pid: 90_000 + spawnCalls.length,
              spawnedAt: new Date().toISOString(),
              respawnCount: lane.respawnCount + 1
            }
          : lane
      )
    };
  };
}

function quietRealtimeClient(): RealtimeClientLike {
  const channel = {
    on: vi.fn(() => channel),
    subscribe: vi.fn(() => channel)
  };
  return {
    channel: vi.fn(() => channel),
    removeChannel: vi.fn()
  };
}

function journalEntries(journalPath: string): ConductorJournalEntry[] {
  return readConductorJournalLines(journalPath)
    .map((line) => decodeConductorJournalLine(line))
    .filter((entry): entry is ConductorJournalEntry => Boolean(entry));
}

function appendTerminalJournal(manifestPath: string, policy: ConductorPolicy): void {
  const paths = conductorPathsForManifest(manifestPath);
  appendConductorJournalEntry(paths.journalPath, {
    v: 1,
    kind: "meta",
    at: T0,
    group: { fanOutGroupId: FANOUT, workspaceId: WS, projectId: PROJECT, actorId: ACTOR, surface: SURFACE },
    policy,
    manifestPath: paths.manifestPath
  });
  appendConductorJournalEntry(paths.journalPath, {
    v: 1,
    kind: "event",
    at: T0,
    event: {
      kind: "lanes-registered",
      at: T0,
      lanes: [
        { laneId: "lane-a", taskId: "task-a" },
        { laneId: "lane-b", taskId: "task-b" }
      ]
    }
  });
  for (const taskId of ["task-a", "task-b"]) {
    appendConductorJournalEntry(paths.journalPath, {
      v: 1,
      kind: "event",
      at: T1,
      event: { kind: "completion", at: T1, taskId, runStatus: "succeeded" }
    });
  }
}

async function flushDaemonMicrotasks(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
  await vi.advanceTimersByTimeAsync(0);
  await Promise.resolve();
}

let root: string;
let signalListenersBefore: Record<SignalName, Set<NodeJS.SignalsListener>>;

function daemonSignalListener(signal: SignalName): (() => void) | undefined {
  return process.listeners(signal).find((listener) => !signalListenersBefore[signal].has(listener)) as (() => void) | undefined;
}

function cleanupSignalListeners(): void {
  for (const signal of ["SIGINT", "SIGTERM"] as const) {
    for (const listener of process.listeners(signal)) {
      if (!signalListenersBefore[signal].has(listener)) process.removeListener(signal, listener);
    }
  }
}

async function stopDaemon(daemon: Promise<FleetConductorResult>): Promise<FleetConductorResult | undefined> {
  daemonSignalListener("SIGTERM")?.();
  return await daemon.catch(() => undefined);
}

function startDaemon(input: {
  manifestPath: string;
  store: FakeConductorStore;
  policy?: ConductorPolicy;
  spawnLane?: (manifest: FleetManifest, laneId: string) => FleetManifest;
  inspectLaneProcess?: (lane: FleetManifest["lanes"][number]) => FleetLaneProcessInspection;
  readLaneLogBytes?: (lane: FleetManifest["lanes"][number]) => number | undefined;
  laneWorktreeDirty?: (lane: FleetManifest["lanes"][number]) => boolean;
  sampleResources?: () => { cpuCount?: number; freeMemoryBytes?: number; loadAverage1m?: number; existingCodexProcesses?: number };
  runGate?: (command: string, cwd: string | undefined, timeoutMs: number) => Promise<GateCommandResult>;
  runBaselineGate?: (command: string, cwd: string | undefined, timeoutMs: number) => Promise<GateCommandResult>;
  gateBaselineCwd?: string;
  terminateLaneProcesses?: (pids: number[]) => { termSignaled: number; killSignaled: number; survivors: number };
  realtimeClient?: RealtimeClientLike;
  resume?: boolean;
  cleanup?: boolean;
  afterClassify?: () => void | Promise<void>;
  afterHaltJournaled?: (input: { disposition: string }) => void | Promise<void>;
  // Worktree-provisioning preflight seams (fresh-start policy path). The manifest
  // fixtures point at directories that never exist on disk, so treat them as
  // present by default; tests that exercise the missing-worktree path override it.
  laneWorktreeMissing?: (lane: FleetManifest["lanes"][number]) => boolean;
  provisionLaneWorktree?: (lane: FleetManifest["lanes"][number]) => void;
  provisionMissingWorktrees?: boolean;
  selfsyncLockPath?: string;
  intervals?: {
    controlPollMs?: number;
    livenessMs?: number;
    heartbeatMs?: number;
    debounceMs?: number;
    finishDrainPollMs?: number;
    finishDrainDeadlineMs?: number;
  };
}): Promise<FleetConductorResult> {
  return runFleetConductor({
    manifestPath: input.manifestPath,
    policy: input.policy ?? basePolicy(),
    resume: input.resume,
    cleanup: input.cleanup,
    afterClassify: input.afterClassify,
    ...(input.afterHaltJournaled ? { afterHaltJournaled: input.afterHaltJournaled } : {}),
    store: input.store,
    refreshForPoll: async (scope) => {
      await input.store.refresh({ workspaceId: WS, projectId: PROJECT, ...(scope ?? {}) });
    },
    realtimeClient: input.realtimeClient ?? quietRealtimeClient(),
    spawnLane: input.spawnLane,
    inspectLaneProcess: input.inspectLaneProcess ?? ((lane) => processInspection(lane.pid ? "owned" : "dead")),
    readLaneLogBytes: input.readLaneLogBytes,
    laneWorktreeDirty: input.laneWorktreeDirty,
    laneWorktreeMissing: input.laneWorktreeMissing ?? (() => false),
    ...(input.provisionLaneWorktree ? { provisionLaneWorktree: input.provisionLaneWorktree } : {}),
    ...(input.provisionMissingWorktrees !== undefined ? { provisionMissingWorktrees: input.provisionMissingWorktrees } : {}),
    ...(input.selfsyncLockPath ? { selfsyncLockPath: input.selfsyncLockPath } : {}),
    sampleResources: input.sampleResources ?? (() => ({
      cpuCount: 4,
      freeMemoryBytes: 100 * 1024 ** 3,
      loadAverage1m: 0,
      existingCodexProcesses: 0
    })),
    runGate: input.runGate,
    ...(input.runBaselineGate ? { runBaselineGate: input.runBaselineGate } : {}),
    ...(input.gateBaselineCwd ? { gateBaselineCwd: input.gateBaselineCwd } : {}),
    terminateLaneProcesses: input.terminateLaneProcesses
      ? (lanes) => input.terminateLaneProcesses!(lanes.flatMap((lane) => lane.pid === undefined ? [] : [lane.pid]))
      : undefined,
    intervals: { controlPollMs: 50, livenessMs: 1_000, heartbeatMs: 1_000, debounceMs: 100, ...input.intervals },
    now: () => new Date().toISOString()
  });
}

// A real idle child stands in for the live newcomer that takes the conductor pidfile over. The
// ownership check reads "taken over" only while the recorded pid answers the liveness probe; the
// old `pid: 1` fixture does on POSIX but not on Windows, where every takeover case would read
// "lost" instead. Nothing here signals the holder: these cases only ever write its pid to a pidfile.
let foreignHolder: LiveForeignProcess;

beforeAll(async () => {
  foreignHolder = await spawnLiveForeignProcess();
});

afterAll(async () => {
  try {
    // Still running at the end: no case killed it, so every takeover case saw a live holder.
    expect(() => process.kill(foreignHolder.pid, 0)).not.toThrow();
  } finally {
    await foreignHolder?.stop();
  }
});

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "serai-conductor-daemon-"));
  vi.useFakeTimers();
  vi.setSystemTime(new Date(T2));
  signalListenersBefore = {
    SIGINT: new Set(process.listeners("SIGINT")),
    SIGTERM: new Set(process.listeners("SIGTERM"))
  };
});

afterEach(() => {
  cleanupSignalListeners();
  vi.useRealTimers();
  rmSync(root, { recursive: true, force: true });
});

describe("defaultRunGate", () => {
  beforeEach(() => {
    vi.useRealTimers();
  });

  it("runs pipefail gates under bash", async () => {
    await expect(defaultRunGate("set -o pipefail; true", root, 5_000)).resolves.toEqual({ exitCode: 0 });
  });

  it("preserves non-zero gate exits", async () => {
    await expect(defaultRunGate("set -o pipefail; false", root, 5_000)).resolves.toEqual({ exitCode: 1 });
  });

  it("captures a combined stdout/stderr tail for a failing gate", async () => {
    await expect(
      defaultRunGate("printf 'stdout detail\\n'; printf 'stderr failure\\n' >&2; exit 7", root, 5_000)
    ).resolves.toEqual({
      exitCode: 7,
      outputTail: {
        text: expect.stringMatching(/stdout detail[\s\S]*stderr failure|stderr failure[\s\S]*stdout detail/),
        truncated: false
      }
    });
  });

  it("does not retain passing gate output", async () => {
    await expect(defaultRunGate("printf 'large passing log'; exit 0", root, 5_000)).resolves.toEqual({ exitCode: 0 });
  });

  it("keeps only the bounded tail and marks truncation", async () => {
    const command = `node -e 'process.stdout.write("x".repeat(${GATE_OUTPUT_TAIL_MAX_BYTES + 512})); process.stderr.write("TAIL_MARKER"); process.exit(3)'`;
    const result = await defaultRunGate(command, root, 5_000);
    expect(result.exitCode).toBe(3);
    expect(result.outputTail?.truncated).toBe(true);
    expect(result.outputTail?.text).toContain("TAIL_MARKER");
    expect(Buffer.byteLength(result.outputTail?.text ?? "", "utf8")).toBeLessThanOrEqual(GATE_OUTPUT_TAIL_MAX_BYTES);
  });

  it("redacts secret-shaped values before returning the tail", async () => {
    const fakeSecret = "sk-FAKE_TEST_TOKEN_xxxxxxxxxxxxxxxxxxxxx";
    const result = await defaultRunGate(`printf '${fakeSecret}\\n' >&2; exit 9`, root, 5_000);
    expect(result.outputTail?.text).toContain("[REDACTED:openai-key]");
    expect(result.outputTail?.text).not.toContain(fakeSecret);
  });

  it("returns exit 124 with the output emitted before timeout", async () => {
    // 250ms margin: shell spawn alone can exceed 25ms on loaded CI runners,
    // and the printf must land before the timeout for the capture invariant
    // to be observable. sleep 1 still guarantees the timeout fires first.
    const result = await defaultRunGate("printf 'before timeout\\n' >&2; sleep 1", root, 250);
    expect(result).toMatchObject({
      exitCode: 124,
      outputTail: {
        text: expect.stringContaining("before timeout"),
        truncated: false
      }
    });
    expect(result.outputTail?.text).toContain("[gate timed out after 250ms]");
  });

  it.runIf(process.platform !== "win32")("cancels an owned baseline gate on foreground-group SIGINT before releasing the conductor", async () => {
    // Real process groups are required: emitting SIGINT inside this test process would
    // neither model terminal delivery nor expose a detached worker escaping Ctrl-C.
    const manifestPath = join(root, "interrupt", "manifest.json");
    writeManifest(manifestPath);
    const ticks = join(root, "ticks");
    const workerPid = join(root, "worker.pid");
    const gatePid = join(root, "gate.pid");
    const resultPath = join(root, "conductor-result.json");
    const worker = join(root, "worker.cjs");
    const launcher = join(root, "conductor.mts");
    const quote = (value: string): string => `'${value.replaceAll("'", "'\\''")}'`;
    writeFileSync(worker, [
      'const fs = require("node:fs");',
      `fs.writeFileSync(${JSON.stringify(workerPid)}, String(process.pid));`,
      "let ticks = 0;",
      `setInterval(() => fs.writeFileSync(${JSON.stringify(ticks)}, String(++ticks)), 20);`,
      "setTimeout(() => process.exit(0), 30_000);"
    ].join("\n"));
    const command = `echo $$ > ${quote(gatePid)}; ${quote(process.execPath)} ${quote(worker)} & wait`;
    const policy = basePolicy({ gates: { "lane-a": { command, timeoutMinutes: 5 } } });
    const cliRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
    writeFileSync(launcher, [
      `import { runFleetConductor } from ${JSON.stringify(new URL("../src/fleet-conductor.ts", import.meta.url).href)};`,
      `import { createDemoDataset, InMemoryHubStore } from ${JSON.stringify(new URL("../../../packages/core/src/index.ts", import.meta.url).href)};`,
      'import { writeFileSync } from "node:fs";',
      `const result = await runFleetConductor({
        manifestPath: ${JSON.stringify(manifestPath)},
        policy: ${JSON.stringify(policy)},
        store: new InMemoryHubStore(createDemoDataset()),
        gateBaselineCwd: ${JSON.stringify(root)},
        laneWorktreeMissing: () => false
      });`,
      `writeFileSync(${JSON.stringify(resultPath)}, JSON.stringify(result));`
    ].join("\n"));
    const child = spawn(process.execPath, ["--import", resolveTsxLoaderUrl(), launcher], {
      cwd: cliRoot,
      detached: true,
      env: { ...process.env, HOME: root, TMPDIR: root, TSX_TSCONFIG_PATH: join(cliRoot, "tsconfig.source.json") },
      stdio: ["ignore", "pipe", "pipe"]
    });
    let output = "";
    child.stdout.on("data", (chunk) => { output += String(chunk); });
    child.stderr.on("data", (chunk) => { output += String(chunk); });
    try {
      await vi.waitFor(() => expect(existsSync(ticks), output).toBe(true), { timeout: 15_000 });
      process.kill(-child.pid!, "SIGINT");
      await vi.waitFor(() => expect(child.exitCode, output).toBe(0), { timeout: 5_000 });
      expect(JSON.parse(readFileSync(resultPath, "utf8"))).toMatchObject({ interrupted: true });
      expect(existsSync(conductorPathsForManifest(manifestPath).pidPath)).toBe(false);
      expect(readConductorJournalLines(conductorPathsForManifest(manifestPath).journalPath).join("\n"))
        .not.toContain('"kind":"gate-baseline-recorded"');
      const stoppedAt = readFileSync(ticks, "utf8");
      // Observe the real worker clock only after the conductor has exited.
      await delay(100);
      expect(readFileSync(ticks, "utf8")).toBe(stoppedAt);
    } finally {
      for (const file of [workerPid, gatePid]) {
        if (!existsSync(file)) continue;
        const pid = Number(readFileSync(file, "utf8"));
        if (!Number.isSafeInteger(pid) || pid <= 0) continue;
        try { process.kill(pid, "SIGKILL"); } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
        }
      }
      if (child.pid) {
        try { process.kill(-child.pid, "SIGKILL"); } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
        }
      }
      await vi.waitFor(() => expect(child.exitCode !== null || child.signalCode !== null).toBe(true), { timeout: 5_000 });
    }
  }, 30_000);
});

describe("defaultTerminateLaneProcesses", () => {
  // These run under the suite-wide fake timers on purpose: the grace loop used
  // to bound itself with a Date.now() deadline, and a frozen clock plus an
  // unkillable candidate (the test process itself) made it spin forever — the
  // 2026-07 apps/cli suite-hang signature. A regression here hangs, not fails.
  it("excludes the conductor's own pid instead of signalling or waiting on it", () => {
    const lane = writeManifest(join(root, "own-pid.json"), [{ pid: process.pid }]).lanes[0]!;
    expect(defaultTerminateLaneProcesses([lane])).toEqual({
      termSignaled: 0,
      killSignaled: 0,
      survivors: 0
    });
  });

  it("treats dead or invalid pids as already settled without signalling", () => {
    const lanes = writeManifest(join(root, "dead-pids.json"), [{ pid: 2 ** 30 }, { pid: -5 }, { pid: 0 }]).lanes;
    expect(defaultTerminateLaneProcesses(lanes)).toEqual({
      termSignaled: 0,
      killSignaled: 0,
      survivors: 0
    });
  });

  it("rechecks ownership after TERM and suppresses KILL after a pid generation swap", () => {
    const lane = writeManifest(join(root, "pid-swap.json"), [{ pid: 77_777 }]).lanes[0]!;
    const signals: Array<{ pid: number; signal: NodeJS.Signals }> = [];
    let inspections = 0;

    expect(defaultTerminateLaneProcesses([lane], {
      graceMs: 0,
      isLaneProcessAlive: () => true,
      inspectLaneProcess: () => {
        inspections += 1;
        return inspections === 1
          ? { state: "owned", detail: "original generation" }
          : { state: "unknown", detail: "pid generation changed after TERM" };
      },
      signalLaneProcessGroup: (pid, signal) => {
        signals.push({ pid, signal });
        return true;
      },
      wait: () => {}
    })).toEqual({
      termSignaled: 1,
      killSignaled: 0,
      survivors: 1
    });
    expect(signals).toEqual([{ pid: 77_777, signal: "SIGTERM" }]);
  });

  it("counts an owned-to-foreign transition after TERM as a live survivor", () => {
    const lane = writeManifest(join(root, "pid-foreign-swap.json"), [{ pid: 77_778 }]).lanes[0]!;
    const signals: Array<{ pid: number; signal: NodeJS.Signals }> = [];
    let inspections = 0;

    expect(defaultTerminateLaneProcesses([lane], {
      graceMs: 0,
      isLaneProcessAlive: () => true,
      inspectLaneProcess: () => {
        inspections += 1;
        return inspections === 1
          ? { state: "owned", detail: "original generation" }
          : { state: "foreign", detail: "pid now resolves outside the lane worktree" };
      },
      signalLaneProcessGroup: (pid, signal) => {
        signals.push({ pid, signal });
        return true;
      },
      wait: () => {}
    })).toEqual({
      termSignaled: 1,
      killSignaled: 0,
      survivors: 1
    });
    expect(signals).toEqual([{ pid: 77_778, signal: "SIGTERM" }]);
  });

  it("never falls back to a positive PID after a process-group signal fails", () => {
    const kill = vi.fn((_target: number, _signal: NodeJS.Signals): void => {
      throw Object.assign(new Error("process group missing"), { code: "ESRCH" });
    });

    expect(signalLaneProcessGroup(99_999, "SIGTERM", kill)).toBe(false);
    expect(kill).toHaveBeenCalledTimes(1);
    expect(kill).toHaveBeenCalledWith(-99_999, "SIGTERM");
  });

  it("keeps a live owned lane eligible for KILL when its TERM signal fails", () => {
    const lane = writeManifest(join(root, "term-failure.json"), [{ pid: 88_888 }]).lanes[0]!;
    const signals: NodeJS.Signals[] = [];
    let alive = true;

    expect(defaultTerminateLaneProcesses([lane], {
      graceMs: 0,
      isLaneProcessAlive: () => alive,
      inspectLaneProcess: () => ({ state: "owned", detail: "same generation" }),
      signalLaneProcessGroup: (_pid, signal) => {
        signals.push(signal);
        if (signal === "SIGKILL") alive = false;
        return signal === "SIGKILL";
      },
      wait: () => {}
    })).toEqual({
      termSignaled: 0,
      killSignaled: 1,
      survivors: 0
    });
    expect(signals).toEqual(["SIGTERM", "SIGKILL"]);
  });
});

describe("fleet host self-sync exclusion", () => {
  it("refuses before spawning when the host self-sync marker is present", async () => {
    const manifestPath = join(root, "selfsync-race", "manifest.json");
    writeManifest(manifestPath);
    const selfsyncLockPath = join(root, "fleet-host-selfsync.lock");
    mkdirSync(selfsyncLockPath, { recursive: true });
    const spawnLane = vi.fn(makeSpawnLane([]));

    await expect(startDaemon({
      manifestPath,
      store: new FakeConductorStore(datasetWithFleet()),
      spawnLane,
      selfsyncLockPath
    })).rejects.toThrow(/fleet host self-sync is active/);

    expect(spawnLane).not.toHaveBeenCalled();
    expect(existsSync(conductorPathsForManifest(manifestPath).pidPath)).toBe(false);
  });
});

describe("fleet lane runtime ceiling", () => {
  it("is opt-in, ignores a missing timestamp, and fires exactly at the boundary", () => {
    expect(hasFleetLaneExceededRuntimeCeiling({ checkedAt: T3, spawnedAt: T0 })).toBe(false);
    expect(hasFleetLaneExceededRuntimeCeiling({ checkedAt: T3, maxLaneMinutes: 1 })).toBe(false);
    expect(hasFleetLaneExceededRuntimeCeiling({
      checkedAt: "2026-07-04T10:00:59.999Z",
      spawnedAt: T0,
      maxLaneMinutes: 1
    })).toBe(false);
    expect(hasFleetLaneExceededRuntimeCeiling({
      checkedAt: T1,
      spawnedAt: T0,
      maxLaneMinutes: 1
    })).toBe(true);
  });

  it("terminates only lanes that exceed the configured runtime ceiling", async () => {
    const manifestPath = join(root, "manifest.json");
    writeManifest(manifestPath, [
      { status: "spawned", pid: process.pid, spawnedAt: T0 },
      { status: "spawned", pid: process.pid, spawnedAt: T2 }
    ]);
    const store = new FakeConductorStore(datasetWithFleet({
      tasks: [
        taskRow("task-a", "run-a", { createdAt: T2, updatedAt: T2 }),
        taskRow("task-b", "run-b", { createdAt: T2, updatedAt: T2 })
      ]
    }));
    const terminated: number[][] = [];
    const daemon = startDaemon({
      manifestPath,
      store,
      policy: basePolicy({ pollFallbackSeconds: 600, checkinTimeoutMinutes: 120, maxLaneMinutes: 1 }),
      terminateLaneProcesses: (pids) => {
        terminated.push(pids);
        return { termSignaled: pids.length, killSignaled: 0, survivors: 0 };
      }
    });

    try {
      await flushDaemonMicrotasks();
      await vi.advanceTimersByTimeAsync(1_100);
      await flushDaemonMicrotasks();
      await vi.advanceTimersByTimeAsync(1_100);
      await flushDaemonMicrotasks();

      expect(terminated).toEqual([[process.pid]]);
      const paths = conductorPathsForManifest(manifestPath);
      const entries = journalEntries(paths.journalPath);
      expect(entries).toContainEqual(expect.objectContaining({
        kind: "event",
        event: expect.objectContaining({ kind: "lane-overrun", laneId: "lane-a", limitMinutes: 1 })
      }));
      expect(entries).toContainEqual(expect.objectContaining({
        kind: "effect-result",
        effectKind: "terminate-lane",
        ok: true,
        detail: "lane process termination: term=1 kill=0 survivors=0"
      }));
      const snapshot = readConductorAttentionSnapshot(paths.journalPath);
      expect(snapshot.state?.lanes["lane-a"]?.status).toBe("quarantined");
      expect(snapshot.state?.lanes["lane-b"]?.status).toBe("spawned");
      expect(entries).not.toContainEqual(expect.objectContaining({
        kind: "event",
        event: expect.objectContaining({ kind: "lane-overrun", laneId: "lane-b" })
      }));
    } finally {
      await stopDaemon(daemon);
    }
  });

  it("never terminates a long-running lane when the ceiling is omitted", async () => {
    const manifestPath = join(root, "manifest.json");
    writeManifest(manifestPath, [
      { status: "spawned", pid: process.pid, spawnedAt: T0 },
      { status: "spawned", pid: process.pid, spawnedAt: T0 }
    ]);
    const terminated: number[][] = [];
    const daemon = startDaemon({
      manifestPath,
      store: new FakeConductorStore(datasetWithFleet()),
      policy: basePolicy({ pollFallbackSeconds: 600, checkinTimeoutMinutes: 120 }),
      terminateLaneProcesses: (pids) => {
        terminated.push(pids);
        return { termSignaled: pids.length, killSignaled: 0, survivors: 0 };
      }
    });

    try {
      await flushDaemonMicrotasks();
      await vi.advanceTimersByTimeAsync(1_100);
      await flushDaemonMicrotasks();
      expect(terminated).toEqual([]);
      const snapshot = readConductorAttentionSnapshot(conductorPathsForManifest(manifestPath).journalPath);
      expect(snapshot.state?.lanes["lane-a"]?.status).toBe("spawned");
      expect(snapshot.state?.lanes["lane-b"]?.status).toBe("spawned");
    } finally {
      await stopDaemon(daemon);
    }
  });

  it("keeps an overrunning lane retryable when process termination leaves survivors", async () => {
    const manifestPath = join(root, "overrun-survivor", "manifest.json");
    writeManifest(manifestPath, [
      { status: "spawned", pid: process.pid, spawnedAt: T0 },
      { status: "spawned", pid: process.pid, spawnedAt: T2 }
    ]);
    const store = new FakeConductorStore(datasetWithFleet({
      tasks: [
        taskRow("task-a", "run-a", { createdAt: T2, updatedAt: T2 }),
        taskRow("task-b", "run-b", { createdAt: T2, updatedAt: T2 })
      ]
    }));
    const terminateLaneProcesses = vi.fn(() => ({ termSignaled: 1, killSignaled: 1, survivors: 1 }));
    const daemon = startDaemon({
      manifestPath,
      store,
      policy: basePolicy({ pollFallbackSeconds: 600, checkinTimeoutMinutes: 120, maxLaneMinutes: 1 }),
      terminateLaneProcesses
    });

    try {
      await flushDaemonMicrotasks();
      await vi.advanceTimersByTimeAsync(1_100);
      await flushDaemonMicrotasks();

      expect(terminateLaneProcesses).toHaveBeenCalledWith([process.pid]);
      const paths = conductorPathsForManifest(manifestPath);
      const snapshot = readConductorAttentionSnapshot(paths.journalPath);
      expect(snapshot.state?.lanes["lane-a"]?.status).toBe("spawned");
      expect(journalEntries(paths.journalPath)).not.toContainEqual(expect.objectContaining({
        kind: "event",
        event: expect.objectContaining({ kind: "lane-overrun", laneId: "lane-a" })
      }));
    } finally {
      await stopDaemon(daemon);
    }
  });
});

describe("runFleetConductor", () => {
  it("fresh-start journals meta, lane registration, and spawns unspawned lanes", async () => {
    const manifestPath = join(root, "manifest.json");
    writeManifest(manifestPath);
    const store = new FakeConductorStore(datasetWithFleet());
    const spawnCalls: string[] = [];
    const daemon = startDaemon({ manifestPath, store, spawnLane: makeSpawnLane(spawnCalls) });

    try {
      await flushDaemonMicrotasks();

      expect(spawnCalls).toEqual(["lane-a", "lane-b"]);
      const paths = conductorPathsForManifest(manifestPath);
      const entries = journalEntries(paths.journalPath);
      expect(entries.filter((entry) => entry.kind === "meta")).toHaveLength(1);
      expect(entries).toContainEqual(expect.objectContaining({ kind: "event", event: expect.objectContaining({ kind: "lanes-registered" }) }));
      expect(entries.filter((entry) => entry.kind === "event" && entry.event.kind === "lane-spawned")).toHaveLength(2);
    } finally {
      await stopDaemon(daemon);
    }
  });

  it("quarantines a supervisor-declared initial spawn failure instead of journaling lane-spawned", async () => {
    const manifestPath = join(root, "manifest.json");
    writeManifest(manifestPath);
    const store = new FakeConductorStore(datasetWithFleet());
    const successfulSpawn = makeSpawnLane([]);
    const daemon = startDaemon({
      manifestPath,
      store,
      spawnLane: (manifest, laneId) => laneId === "lane-a"
        ? {
            ...manifest,
            lanes: manifest.lanes.map((lane) => lane.laneId === laneId
              ? {
                  ...lane,
                  status: "failed",
                  failure: { code: "spawn-failed", message: "instant exit-status=23" }
                }
              : lane)
          }
        : successfulSpawn(manifest, laneId)
    });

    try {
      await flushDaemonMicrotasks();
      const entries = journalEntries(conductorPathsForManifest(manifestPath).journalPath);
      expect(entries).toContainEqual(expect.objectContaining({
        kind: "event",
        event: expect.objectContaining({ kind: "respawn-failed", laneId: "lane-a", error: "instant exit-status=23" })
      }));
      expect(entries).not.toContainEqual(expect.objectContaining({
        kind: "event",
        event: expect.objectContaining({ kind: "lane-spawned", laneId: "lane-a" })
      }));
      expect(readConductorAttentionSnapshot(conductorPathsForManifest(manifestPath).journalPath).openAttention).toContainEqual(
        expect.objectContaining({ kind: "quarantined", laneId: "lane-a" })
      );
    } finally {
      await stopDaemon(daemon);
    }
  });

  it("bounds initial lane spawn by the conductor concurrency cap and refills on settle", async () => {
    const manifestPath = join(root, "manifest.json");
    writeManifest(manifestPath, [{}, {}, {}]);
    const store = new FakeConductorStore(datasetWithFleet({
      tasks: [
        taskRow("task-a", "run-a"),
        taskRow("task-b", "run-b"),
        taskRow("task-c", "run-c")
      ]
    }));
    const spawnCalls: string[] = [];
    const daemon = startDaemon({
      manifestPath,
      store,
      spawnLane: makeSpawnLane(spawnCalls),
      policy: basePolicy({ maxConcurrentLanes: 2, checkinTimeoutMinutes: 120 }),
      intervals: { livenessMs: 600_000 }
    });

    try {
      await flushDaemonMicrotasks();
      expect(spawnCalls).toEqual(["lane-a", "lane-b"]);

      completeTask(store, "task-a", new Date(Date.now() + 1_000).toISOString());
      await vi.advanceTimersByTimeAsync(1_100);
      await flushDaemonMicrotasks();

      expect(spawnCalls).toEqual(["lane-a", "lane-b", "lane-c"]);
    } finally {
      await stopDaemon(daemon);
    }
  });

  it("re-evaluates recovered host capacity at refill with hysteresis under the policy ceiling", async () => {
    const manifestPath = join(root, "manifest.json");
    const manifest = writeManifest(manifestPath, [{}, {}, {}]);
    writeFleetManifest(manifestPath, {
      ...manifest,
      resourceBudget: {
        ...manifest.resourceBudget,
        requestedLanes: 3,
        recommendedMaxConcurrent: 1,
        limits: { ...manifest.resourceBudget.limits, requested: 3, profile: 3, cpu: 1, memory: 3, existingProcesses: 3 }
      }
    });
    const store = new FakeConductorStore(datasetWithFleet({
      tasks: [taskRow("task-a", "run-a"), taskRow("task-b", "run-b"), taskRow("task-c", "run-c")]
    }));
    const spawnCalls: string[] = [];
    const samples = [
      { cpuCount: 4, freeMemoryBytes: 100 * 1024 ** 3, loadAverage1m: 8, existingCodexProcesses: 0 },
      { cpuCount: 4, freeMemoryBytes: 100 * 1024 ** 3, loadAverage1m: 0, existingCodexProcesses: 1 },
      { cpuCount: 4, freeMemoryBytes: 100 * 1024 ** 3, loadAverage1m: 0, existingCodexProcesses: 1 }
    ];
    let sampleIndex = 0;
    const daemon = startDaemon({
      manifestPath,
      store,
      spawnLane: makeSpawnLane(spawnCalls),
      sampleResources: () => samples[Math.min(sampleIndex++, samples.length - 1)]!,
      policy: basePolicy({ maxConcurrentLanes: 2, checkinTimeoutMinutes: 120 }),
      intervals: { livenessMs: 600_000 }
    });

    try {
      await flushDaemonMicrotasks();
      expect(spawnCalls).toEqual(["lane-a"]);

      await vi.advanceTimersByTimeAsync(1_100);
      await flushDaemonMicrotasks();
      expect(spawnCalls).toEqual(["lane-a", "lane-b"]);

      completeTask(store, "task-a", new Date(Date.now() + 1_000).toISOString());
      await vi.advanceTimersByTimeAsync(1_100);
      await flushDaemonMicrotasks();
      expect(spawnCalls).toEqual(["lane-a", "lane-b", "lane-c"]);
    } finally {
      await stopDaemon(daemon);
    }
  });

  it("reconciles an externally spawned queued lane before spawn without double-driving it", async () => {
    const manifestPath = join(root, "manifest.json");
    writeManifest(manifestPath, [{}, {}, {}]);
    const store = new FakeConductorStore(datasetWithFleet({
      tasks: [taskRow("task-a", "run-a"), taskRow("task-b", "run-b"), taskRow("task-c", "run-c")]
    }));
    const spawnCalls: string[] = [];
    const daemon = startDaemon({
      manifestPath,
      store,
      spawnLane: makeSpawnLane(spawnCalls),
      inspectLaneProcess: (lane) => processInspection(lane.pid === 77_777 ? "owned" : "dead"),
      policy: basePolicy({ maxConcurrentLanes: 1, checkinTimeoutMinutes: 120 }),
      intervals: { livenessMs: 600_000 }
    });

    try {
      await flushDaemonMicrotasks();
      expect(spawnCalls).toEqual(["lane-a"]);

      writeFleetManifest(manifestPath, {
        ...readFleetManifest(manifestPath),
        lanes: readFleetManifest(manifestPath).lanes.map((lane) => lane.laneId === "lane-b"
          ? { ...lane, status: "spawned", pid: 77_777, pidfilePath: join(lane.worktreePath, ".serai", "fleet", "lane-b.pid"), spawnedAt: T3 }
          : lane)
      });
      completeTask(store, "task-a", new Date(Date.now() + 1_000).toISOString());
      await vi.advanceTimersByTimeAsync(1_100);
      await flushDaemonMicrotasks();

      expect(spawnCalls).toEqual(["lane-a"]);
      const entries = journalEntries(conductorPathsForManifest(manifestPath).journalPath);
      expect(entries).toContainEqual(expect.objectContaining({
        kind: "event",
        event: expect.objectContaining({ kind: "lane-spawned", laneId: "lane-b", pid: 77_777 })
      }));
      expect(entries).not.toContainEqual(expect.objectContaining({
        kind: "event",
        event: expect.objectContaining({ kind: "respawn-failed", laneId: "lane-b" })
      }));
      expect(readConductorAttentionSnapshot(conductorPathsForManifest(manifestPath).journalPath).openAttention).not.toContainEqual(
        expect.objectContaining({ kind: "quarantined", laneId: "lane-b" })
      );
    } finally {
      await stopDaemon(daemon);
    }
  });

  it("does not append or spawn another lane after the pidfile is taken over before the next heartbeat", async () => {
    const manifestPath = join(root, "manifest.json");
    writeManifest(manifestPath);
    const store = new FakeConductorStore(datasetWithFleet());
    const paths = conductorPathsForManifest(manifestPath);
    const spawnCalls: string[] = [];
    let journalCountAtTakeover = -1;
    const stderrWrites: string[] = [];
    const stderrSpy = vi.spyOn(process.stderr, "write").mockImplementation(((chunk: unknown) => {
      stderrWrites.push(String(chunk));
      return true;
    }) as typeof process.stderr.write);
    try {
      const daemon = startDaemon({
        manifestPath,
        store,
        spawnLane: (manifest, laneId) => {
          const next = makeSpawnLane(spawnCalls)(manifest, laneId);
          if (laneId === "lane-a") {
            journalCountAtTakeover = journalEntries(paths.journalPath).length;
            writeFileSync(
              paths.pidPath,
              JSON.stringify({ pid: foreignHolder.pid, startedAt: T3, heartbeatAt: T3 }),
              "utf8"
            );
          }
          return next;
        }
      });

      await expect(daemon).resolves.toEqual({ interrupted: true, journalPath: paths.journalPath });
      expect(spawnCalls).toEqual(["lane-a"]);
      expect(stderrWrites.join("")).toMatch(/pidfile taken over before journal-event lane-spawned; yielding without effect/);
      expect(journalEntries(paths.journalPath)).toHaveLength(journalCountAtTakeover);
      expect(JSON.parse(readFileSync(paths.pidPath, "utf8"))).toMatchObject({ pid: foreignHolder.pid, startedAt: T3 });
    } finally {
      stderrSpy.mockRestore();
    }
  });

  it("does not signal a lane when ownership is lost after lane inspection", async () => {
    const manifestPath = join(root, "terminate-takeover", "manifest.json");
    writeManifest(manifestPath, [
      { status: "spawned", pid: process.pid, spawnedAt: T0 },
      { status: "planned" }
    ]);
    const paths = conductorPathsForManifest(manifestPath);
    const store = new FakeConductorStore(datasetWithFleet({
      tasks: [taskRow("task-a", "run-a", { createdAt: T0 }), taskRow("task-b", "run-b", { createdAt: T2, updatedAt: T2 })]
    }));
    const terminateLaneProcesses = vi.fn(() => ({ termSignaled: 0, killSignaled: 0, survivors: 0 }));
    let inspectionCount = 0;
    let journalCountAtTakeover = -1;
    const stderrWrites: string[] = [];
    const stderrSpy = vi.spyOn(process.stderr, "write").mockImplementation(((chunk: unknown) => {
      stderrWrites.push(String(chunk));
      return true;
    }) as typeof process.stderr.write);

    try {
      const daemon = startDaemon({
        manifestPath,
        store,
        policy: basePolicy({ checkinTimeoutMinutes: 1, respawn: { maxRespawns: 1 } }),
        spawnLane: makeSpawnLane([]),
        inspectLaneProcess: () => {
          inspectionCount += 1;
          if (inspectionCount === 1) {
            journalCountAtTakeover = journalEntries(paths.journalPath).length;
            writeFileSync(paths.pidPath, JSON.stringify({ pid: foreignHolder.pid, startedAt: T3, heartbeatAt: T3 }), "utf8");
          }
          return processInspection("owned");
        },
        terminateLaneProcesses
      });

      await flushDaemonMicrotasks();
      await vi.advanceTimersByTimeAsync(1_000);
      await flushDaemonMicrotasks();
      await expect(daemon).resolves.toEqual({ interrupted: true, journalPath: paths.journalPath });
      expect(terminateLaneProcesses).not.toHaveBeenCalled();
      expect(stderrWrites.join("")).toMatch(/pidfile taken over before terminate-lane lane-a; yielding without effect/);
      expect(journalEntries(paths.journalPath)).toHaveLength(journalCountAtTakeover);
      expect(JSON.parse(readFileSync(paths.pidPath, "utf8"))).toMatchObject({ pid: foreignHolder.pid, startedAt: T3 });
    } finally {
      stderrSpy.mockRestore();
    }
  });

  it("yields when the heartbeat timer observes a live-newcomer pidfile takeover", async () => {
    const manifestPath = join(root, "manifest.json");
    writeManifest(manifestPath, [
      { status: "spawned", pid: 90_001, spawnedAt: T1 },
      { status: "spawned", pid: 90_002, spawnedAt: T1 }
    ]);
    const store = new FakeConductorStore(datasetWithFleet());
    const paths = conductorPathsForManifest(manifestPath);
    const stderrWrites: string[] = [];
    const stderrSpy = vi.spyOn(process.stderr, "write").mockImplementation(((chunk: unknown) => {
      stderrWrites.push(String(chunk));
      return true;
    }) as typeof process.stderr.write);
    try {
      const daemon = startDaemon({
        manifestPath,
        store,
        policy: basePolicy({ pollFallbackSeconds: 600 }),
        spawnLane: makeSpawnLane([]),
        intervals: { heartbeatMs: 1_000, livenessMs: 600_000 }
      });

      await flushDaemonMicrotasks();
      writeFileSync(paths.pidPath, JSON.stringify({ pid: foreignHolder.pid, startedAt: T3, heartbeatAt: T3 }), "utf8");
      await vi.advanceTimersByTimeAsync(1_000);

      await expect(daemon).resolves.toEqual({ interrupted: true, journalPath: paths.journalPath });
      expect(stderrWrites.join("")).toMatch(/pidfile taken over; yielding/);
    } finally {
      stderrSpy.mockRestore();
    }
  });

  it("resume restores the declared policy from the journal meta instead of defaults", async () => {
    const { resolveConductorDaemonPolicy } = await import("../src/handlers/fleet-conductor-daemon.js");
    const declared = basePolicy({
      answers: [{ questionEquals: "which base?", answer: "main" }],
      maxConcurrentLanes: 2,
      silenceTimeoutMinutes: 45,
      checkinTimeoutMinutes: 25,
      // meta policies were produced by the parser, so they respect its bounds —
      // the fixture must too (the harness default of 1s is a live-daemon-only shortcut)
      pollFallbackSeconds: 60
    });
    const metaLine = encodeConductorJournalEntry({
      v: 1,
      kind: "meta",
      at: T0,
      group: { fanOutGroupId: FANOUT, workspaceId: WS, projectId: PROJECT, actorId: ACTOR, surface: SURFACE },
      policy: declared,
      manifestPath: "/tmp/manifest.json"
    }).trim();

    const resumed = resolveConductorDaemonPolicy({ policyFlag: undefined, resume: true, journalLines: [metaLine] });
    expect(resumed.silenceTimeoutMinutes).toBe(45);
    expect(resumed.maxConcurrentLanes).toBe(2);
    expect(resumed.checkinTimeoutMinutes).toBe(25);
    expect(resumed.answers).toEqual([{ questionEquals: "which base?", answer: "main" }]);

    const flagWins = resolveConductorDaemonPolicy({
      policyFlag: "/tmp/policy.json",
      resume: true,
      journalLines: [metaLine],
      readPolicyFile: () => ({ respawn: { maxRespawns: 0 } })
    });
    expect(flagWins.respawn.maxRespawns).toBe(0);
    expect(flagWins.silenceTimeoutMinutes).toBeUndefined();

    const fresh = resolveConductorDaemonPolicy({ policyFlag: undefined, resume: false, journalLines: [] });
    expect(fresh.silenceTimeoutMinutes).toBeUndefined();
  });

  it("refuses a fresh start over an existing journal — recovery belongs to resume", async () => {
    const manifestPath = join(root, "manifest.json");
    writeManifest(manifestPath);
    const store = new FakeConductorStore(datasetWithFleet());
    const spawnCalls: string[] = [];
    const first = startDaemon({ manifestPath, store, spawnLane: makeSpawnLane(spawnCalls) });
    await flushDaemonMicrotasks();
    await stopDaemon(first);

    const secondSpawnCalls: string[] = [];
    await expect(
      startDaemon({ manifestPath, store: new FakeConductorStore(datasetWithFleet()), spawnLane: makeSpawnLane(secondSpawnCalls) })
    ).rejects.toThrow(/journal already exists .*use fleet resume/);
    expect(secondSpawnCalls).toEqual([]); // no lane was double-driven
    expect(existsSync(conductorPathsForManifest(manifestPath).pidPath)).toBe(false);
  });

  it("answers a declared pending question once and records answer-posted", async () => {
    const manifestPath = join(root, "manifest.json");
    writeManifest(manifestPath);
    const store = new FakeConductorStore(datasetWithFleet({
      messages: [questionRow("msg-answer", "task-a", "run-a", "Use the declared answer?")]
    }));
    const spawnCalls: string[] = [];
    const daemon = startDaemon({
      manifestPath,
      store,
      spawnLane: makeSpawnLane(spawnCalls),
      policy: basePolicy({ answers: [{ questionEquals: "Use the declared answer?", answer: "yes" }] })
    });

    try {
      await flushDaemonMicrotasks();
      expect(store.answerInputs).toEqual([
        expect.objectContaining({
          messageId: "msg-answer",
          answer: "yes",
          ownerOverride: true,
          reason: "fleet-conductor declared answer table"
        })
      ]);
      expect(journalEntries(conductorPathsForManifest(manifestPath).journalPath)).toContainEqual(
        expect.objectContaining({ kind: "event", event: expect.objectContaining({ kind: "answer-posted", messageId: "msg-answer" }) })
      );

      await vi.advanceTimersByTimeAsync(1_000);
      await flushDaemonMicrotasks();
      expect(store.answerInputs).toHaveLength(1);
    } finally {
      await stopDaemon(daemon);
    }
  });

  it("escalates an undeclared question into attention without answering", async () => {
    const manifestPath = join(root, "manifest.json");
    writeManifest(manifestPath);
    const store = new FakeConductorStore(datasetWithFleet({
      messages: [questionRow("msg-open", "task-a", "run-a", "Pick a branch?")]
    }));
    const daemon = startDaemon({ manifestPath, store, spawnLane: makeSpawnLane([]) });

    try {
      await flushDaemonMicrotasks();
      expect(store.answerInputs).toHaveLength(0);
      const attention = readConductorAttentionSnapshot(conductorPathsForManifest(manifestPath).journalPath);
      expect(attention.openAttention).toEqual([
        expect.objectContaining({ kind: "question", messageId: "msg-open", summary: "Pick a branch?" })
      ]);
    } finally {
      await stopDaemon(daemon);
    }
  });

  it("filters foreign task questions before they reach the journal", async () => {
    const manifestPath = join(root, "manifest.json");
    writeManifest(manifestPath);
    const store = new FakeConductorStore(datasetWithFleet({
      tasks: [taskRow("task-a", "run-a"), taskRow("task-b", "run-b"), taskRow("task-foreign", "run-foreign")],
      messages: [questionRow("msg-foreign", "task-foreign", "run-foreign", "Use the declared answer?")]
    }));
    const daemon = startDaemon({
      manifestPath,
      store,
      spawnLane: makeSpawnLane([]),
      policy: basePolicy({ answers: [{ questionEquals: "Use the declared answer?", answer: "yes" }] })
    });

    try {
      await flushDaemonMicrotasks();
      expect(store.answerInputs).toHaveLength(0);
      const journalText = readConductorJournalLines(conductorPathsForManifest(manifestPath).journalPath).join("\n");
      expect(journalText).not.toContain("msg-foreign");
    } finally {
      await stopDaemon(daemon);
    }
  });

  it("finishes completed lanes and releases the pidfile", async () => {
    const manifestPath = join(root, "manifest.json");
    writeManifest(manifestPath, [
      { status: "spawned", pid: 71_001 },
      { status: "spawned", pid: 71_002 }
    ]);
    const store = new FakeConductorStore(datasetWithFleet({
      tasks: [
        taskRow("task-a", "run-a", {
          status: "succeeded",
          completedAt: T1,
          updatedAt: T1,
          safeResult: { summary: "durable lane report", diagnostics: [{ status: "passed" }] },
          resultReceiptId: "receipt-result-a"
        }),
        taskRow("task-b", "run-b", { status: "succeeded", completedAt: T1, updatedAt: T1 })
      ]
    }));
    const terminated: number[][] = [];
    const result = await startDaemon({
      manifestPath,
      store,
      spawnLane: makeSpawnLane([]),
      terminateLaneProcesses: (pids) => {
        terminated.push(pids);
        return { termSignaled: pids.length, killSignaled: 0, survivors: 0 };
      }
    });

    expect(result).toEqual({ outcome: "completed", journalPath: conductorPathsForManifest(manifestPath).journalPath });
    expect(existsSync(join(root, "lane-a", ".serai", "fleet", "lane-a.out.log"))).toBe(false);
    expect(journalEntries(conductorPathsForManifest(manifestPath).journalPath)).toContainEqual(
      expect.objectContaining({
        kind: "event",
        event: expect.objectContaining({
          kind: "completion",
          taskId: "task-a",
          safeResult: { summary: "durable lane report", diagnostics: [{ status: "passed" }] },
          resultReceiptId: "receipt-result-a"
        })
      })
    );
    expect(readFleetManifest(manifestPath).lanes).toEqual([
      expect.objectContaining({ laneId: "lane-a", status: "settled", settledAt: T1, runStatus: "succeeded" }),
      expect.objectContaining({ laneId: "lane-b", status: "settled", settledAt: T1, runStatus: "succeeded" })
    ]);
    expect(terminated).toEqual([[71_001, 71_002]]);
    expect(journalEntries(conductorPathsForManifest(manifestPath).journalPath)).toContainEqual(
      expect.objectContaining({
        kind: "effect-result",
        effectKind: "finish",
        ok: true,
        detail: "lane process cleanup: term=2 kill=0 survivors=0 unknown=0 dirty-withheld=0 writing-withheld=0"
      })
    );
    expect(existsSync(conductorPathsForManifest(manifestPath).pidPath)).toBe(false);
  });

  it("settles the parent run at finish instead of leaving it running for the janitor (G107)", async () => {
    // Every conductor write to the parent run is `status: "running"`, and a fan-out
    // parent is skipped by reapCandidateForRun and by the join evaluator (no declared
    // joinPolicy), so it stayed non-terminal until the async janitor swept it —
    // session-start kept projecting the finished fleet as still running.
    const manifestPath = join(root, "settle-parent", "manifest.json");
    writeManifest(manifestPath, [
      { status: "spawned", pid: 71_001, runId: "run-parent" },
      { status: "spawned", pid: 71_002, runId: "run-parent" }
    ]);
    const store = new FakeConductorStore(datasetWithFleet({
      tasks: [
        taskRow("task-a", "run-parent", { status: "succeeded", completedAt: T1, updatedAt: T1, fanOutGroupId: FANOUT }),
        taskRow("task-b", "run-parent", { status: "succeeded", completedAt: T1, updatedAt: T1, fanOutGroupId: FANOUT })
      ]
    }));
    expect(store.snapshot().runs.find((run) => run.id === "run-parent")?.status).toBe("running");

    const result = await startDaemon({
      manifestPath,
      store,
      spawnLane: makeSpawnLane([]),
      terminateLaneProcesses: (pids) => ({ termSignaled: pids.length, killSignaled: 0, survivors: 0 })
    });

    expect(result.outcome).toBe("completed");
    expect(store.snapshot().runs.find((run) => run.id === "run-parent")?.status).toBe("succeeded");
    expect(journalEntries(conductorPathsForManifest(manifestPath).journalPath)).toContainEqual(
      expect.objectContaining({
        kind: "effect-result",
        effectKind: "finish",
        ok: true,
        detail: "parent run run-parent settled: succeeded"
      })
    );
  });

  it("derives a failed parent run from a failed child at finish (G107)", async () => {
    const manifestPath = join(root, "settle-parent-failed", "manifest.json");
    writeManifest(manifestPath, [
      { status: "spawned", pid: 71_001, runId: "run-parent" },
      { status: "spawned", pid: 71_002, runId: "run-parent" }
    ]);
    const store = new FakeConductorStore(datasetWithFleet({
      tasks: [
        taskRow("task-a", "run-parent", { status: "succeeded", completedAt: T1, updatedAt: T1, fanOutGroupId: FANOUT }),
        taskRow("task-b", "run-parent", { status: "failed", completedAt: T1, updatedAt: T1, fanOutGroupId: FANOUT, error: "lane b failed" })
      ]
    }));

    await startDaemon({
      manifestPath,
      store,
      spawnLane: makeSpawnLane([]),
      terminateLaneProcesses: (pids) => ({ termSignaled: pids.length, killSignaled: 0, survivors: 0 })
    });

    expect(store.snapshot().runs.find((run) => run.id === "run-parent")?.status).toBe("failed");
  });

  it("never derives a status for a parent run with no workflow task (G107)", async () => {
    // The fixture's children hang off run-a/run-b, so run-parent owns nothing:
    // settling it as "cancelled" would be a status no task earned.
    const manifestPath = join(root, "settle-parent-childless", "manifest.json");
    writeManifest(manifestPath, [
      { status: "spawned", pid: 71_001 },
      { status: "spawned", pid: 71_002 }
    ]);
    const store = new FakeConductorStore(datasetWithFleet({
      tasks: [
        taskRow("task-a", "run-a", { status: "succeeded", completedAt: T1, updatedAt: T1 }),
        taskRow("task-b", "run-b", { status: "succeeded", completedAt: T1, updatedAt: T1 })
      ]
    }));

    await startDaemon({
      manifestPath,
      store,
      spawnLane: makeSpawnLane([]),
      terminateLaneProcesses: (pids) => ({ termSignaled: pids.length, killSignaled: 0, survivors: 0 })
    });

    expect(store.snapshot().runs.find((run) => run.id === "run-parent")?.status).toBe("running");
    expect(journalEntries(conductorPathsForManifest(manifestPath).journalPath)).toContainEqual(
      expect.objectContaining({
        kind: "effect-result",
        effectKind: "finish",
        ok: true,
        detail: "parent run run-parent settlement skipped: no workflow task to derive a status from"
      })
    );
  });

  it("named flip: drains a writing lane through two quiescent samples before cleanup (G064)", async () => {
    // A read-only lane still composing its final report on stdout after task-complete
    // has nothing uncommitted. The OLD test pinned one growing sample to an interrupted
    // conductor forever; the bounded drain now stays alive and requires two quiet samples.
    const manifestPath = join(root, "still-writing", "manifest.json");
    writeManifest(manifestPath, [
      { status: "spawned", pid: 71_001, spawnedAt: T0, runId: "run-parent", lastObservedLogBytes: 10, lastObservedAt: T0 },
      { status: "spawned", pid: 71_002, spawnedAt: T0, runId: "run-parent", lastObservedLogBytes: 4096, lastObservedAt: T0 }
    ]);
    const store = new FakeConductorStore(datasetWithFleet({
      tasks: [
        taskRow("task-a", "run-parent", { status: "succeeded", completedAt: T1, updatedAt: T1, fanOutGroupId: FANOUT }),
        taskRow("task-b", "run-parent", { status: "succeeded", completedAt: T1, updatedAt: T1, fanOutGroupId: FANOUT })
      ]
    }));
    const terminated: number[][] = [];
    let laneASamples = 0;

    const daemon = startDaemon({
      manifestPath,
      store,
      spawnLane: makeSpawnLane([]),
      // Initial lane-a sample grows; the next two are consecutively quiescent.
      readLaneLogBytes: (lane) => lane.laneId === "lane-a"
        ? [4096, 4096, 4096][laneASamples++] ?? 4096
        : 4096,
      terminateLaneProcesses: (pids) => {
        terminated.push(pids);
        return { termSignaled: pids.length, killSignaled: 0, survivors: 0 };
      },
      intervals: { finishDrainPollMs: 1_000, finishDrainDeadlineMs: 10_000 }
    });

    await flushDaemonMicrotasks();
    // The frozen sibling is cleaned immediately, but the writing lane and parent stay live.
    expect(terminated).toEqual([[71_002]]);
    expect(store.snapshot().runs.find((run) => run.id === "run-parent")?.status).toBe("running");
    await vi.advanceTimersByTimeAsync(1_000);
    expect(terminated).toEqual([[71_002]]);
    await vi.advanceTimersByTimeAsync(1_000);
    await expect(daemon).resolves.toMatchObject({ outcome: "completed" });
    expect(terminated).toEqual([[71_002], [71_001]]);
    expect(store.snapshot().runs.find((run) => run.id === "run-parent")?.status).toBe("succeeded");

    const entries = journalEntries(conductorPathsForManifest(manifestPath).journalPath);
    expect(entries).toContainEqual(expect.objectContaining({
      kind: "effect-result",
      effectKind: "finish",
      ok: false,
      detail: "lane process cleanup: term=1 kill=0 survivors=0 unknown=0 dirty-withheld=0 writing-withheld=1"
    }));
    expect(entries).toContainEqual(expect.objectContaining({
      kind: "event",
      event: expect.objectContaining({
        kind: "attention-raised",
        attentionKind: "lane-still-writing-kill-suppressed",
        laneId: "lane-a"
      })
    }));
    const cleanupIndex = entries.findIndex((entry) => entry.kind === "effect-result"
      && entry.effectKind === "finish"
      && entry.ok === true
      && entry.detail?.includes("lane process cleanup"));
    const parentIndex = entries.findIndex((entry) => entry.kind === "effect-result"
      && entry.effectKind === "finish"
      && entry.detail === "parent run run-parent settled: succeeded");
    expect(cleanupIndex).toBeGreaterThan(-1);
    expect(parentIndex).toBeGreaterThan(cleanupIndex);
  });

  it("terminates a forever-writing owned clean lane at the bounded drain deadline (G064)", async () => {
    const manifestPath = join(root, "forever-writing", "manifest.json");
    writeManifest(manifestPath, [
      { status: "spawned", pid: 72_001, spawnedAt: T0, runId: "run-parent", lastObservedLogBytes: 10, lastObservedAt: T0 },
      { status: "spawned", pid: 72_002, spawnedAt: T0, runId: "run-parent", lastObservedLogBytes: 4096, lastObservedAt: T0 }
    ]);
    const store = new FakeConductorStore(datasetWithFleet({
      tasks: [
        taskRow("task-a", "run-parent", { status: "succeeded", completedAt: T1, updatedAt: T1, fanOutGroupId: FANOUT }),
        taskRow("task-b", "run-parent", { status: "succeeded", completedAt: T1, updatedAt: T1, fanOutGroupId: FANOUT })
      ]
    }));
    const terminated: number[][] = [];
    let bytes = 100;
    const daemon = startDaemon({
      manifestPath,
      store,
      spawnLane: makeSpawnLane([]),
      readLaneLogBytes: (lane) => lane.laneId === "lane-a" ? (bytes += 100) : 4096,
      terminateLaneProcesses: (pids) => {
        terminated.push(pids);
        return { termSignaled: pids.length, killSignaled: 0, survivors: 0 };
      },
      intervals: { finishDrainPollMs: 1_000, finishDrainDeadlineMs: 2_500 }
    });

    await flushDaemonMicrotasks();
    expect(terminated).toEqual([[72_002]]);
    expect(store.snapshot().runs.find((run) => run.id === "run-parent")?.status).toBe("running");
    await vi.advanceTimersByTimeAsync(2_499);
    expect(terminated).toEqual([[72_002]]);
    await vi.advanceTimersByTimeAsync(1);
    await expect(daemon).resolves.toMatchObject({ outcome: "completed" });
    expect(terminated).toEqual([[72_002], [72_001]]);
    expect(store.snapshot().runEvents).toContainEqual(expect.objectContaining({
      eventType: "CheckpointWritten",
      title: "lane-final-report-drain-deadline",
      safePayload: expect.objectContaining({
        laneId: "lane-a",
        detail: "bounded final-report drain expired; terminating owned clean lane process",
        deadlineMs: 2_500
      })
    }));
    expect(store.snapshot().runs.find((run) => run.id === "run-parent")?.status).toBe("succeeded");
  });

  it("kills every clean lane at finish when no log is growing (G064 negative)", async () => {
    const manifestPath = join(root, "frozen-logs", "manifest.json");
    writeManifest(manifestPath, [
      { status: "spawned", pid: 71_001, spawnedAt: T0, lastObservedLogBytes: 4096, lastObservedAt: T0 },
      { status: "spawned", pid: 71_002, spawnedAt: T0, lastObservedLogBytes: 4096, lastObservedAt: T0 }
    ]);
    const store = new FakeConductorStore(datasetWithFleet({
      tasks: [
        taskRow("task-a", "run-a", { status: "succeeded", completedAt: T1, updatedAt: T1 }),
        taskRow("task-b", "run-b", { status: "succeeded", completedAt: T1, updatedAt: T1 })
      ]
    }));
    const terminated: number[][] = [];

    const result = await startDaemon({
      manifestPath,
      store,
      spawnLane: makeSpawnLane([]),
      readLaneLogBytes: () => 4096,
      terminateLaneProcesses: (pids) => {
        terminated.push(pids);
        return { termSignaled: pids.length, killSignaled: 0, survivors: 0 };
      }
    });

    expect(terminated).toEqual([[71_001, 71_002]]);
    expect(result.outcome).toBe("completed");
    expect(journalEntries(conductorPathsForManifest(manifestPath).journalPath)).toContainEqual(
      expect.objectContaining({
        kind: "effect-result",
        effectKind: "finish",
        ok: true,
        detail: "lane process cleanup: term=2 kill=0 survivors=0 unknown=0 dirty-withheld=0 writing-withheld=0"
      })
    );
  });

  it("does not signal manifest pids that fail lane ownership verification during finish", async () => {
    const manifestPath = join(root, "foreign-pids", "manifest.json");
    writeManifest(manifestPath, [
      { status: "spawned", pid: 71_001 },
      { status: "spawned", pid: 71_002 }
    ]);
    const store = new FakeConductorStore(datasetWithFleet({
      tasks: [
        taskRow("task-a", "run-a", { status: "succeeded", completedAt: T1, updatedAt: T1 }),
        taskRow("task-b", "run-b", { status: "succeeded", completedAt: T1, updatedAt: T1 })
      ]
    }));
    const terminateLaneProcesses = vi.fn(() => ({ termSignaled: 0, killSignaled: 0, survivors: 0 }));

    const result = await startDaemon({
      manifestPath,
      store,
      inspectLaneProcess: () => processInspection("foreign"),
      terminateLaneProcesses
    });

    expect(result.outcome).toBe("completed");
    expect(terminateLaneProcesses).toHaveBeenCalledOnce();
    expect(terminateLaneProcesses).toHaveBeenCalledWith([]);
  });

  it("withholds final cleanup and the terminal outcome after a same-worktree ownership mismatch", async () => {
    const manifestPath = join(root, "unknown-pids", "manifest.json");
    writeManifest(manifestPath, [
      { status: "spawned", pid: 71_001 },
      { status: "spawned", pid: 71_002 }
    ]);
    const store = new FakeConductorStore(datasetWithFleet({
      tasks: [
        taskRow("task-a", "run-a", { status: "succeeded", completedAt: T1, updatedAt: T1 }),
        taskRow("task-b", "run-b", { status: "succeeded", completedAt: T1, updatedAt: T1 })
      ]
    }));
    const terminateLaneProcesses = vi.fn(() => ({ termSignaled: 0, killSignaled: 0, survivors: 0 }));

    const result = await startDaemon({
      manifestPath,
      store,
      inspectLaneProcess: () => ({
        state: "unknown",
        detail: "same-worktree process arguments do not contain the lane ownership marker"
      }),
      terminateLaneProcesses
    });

    expect(result).toEqual({
      interrupted: true,
      cleanupPendingSurvivors: 2,
      journalPath: conductorPathsForManifest(manifestPath).journalPath
    });
    expect(result.outcome).toBeUndefined();
    expect(terminateLaneProcesses).toHaveBeenCalledWith([]);
    expect(journalEntries(conductorPathsForManifest(manifestPath).journalPath)).toContainEqual(expect.objectContaining({
      kind: "effect-result",
      effectKind: "finish",
      ok: false,
      detail: "lane process cleanup: term=0 kill=0 survivors=0 unknown=2 dirty-withheld=0 writing-withheld=0"
    }));
  });

  it("withholds a terminal outcome when final process cleanup leaves survivors", async () => {
    const manifestPath = join(root, "cleanup-survivor", "manifest.json");
    writeManifest(manifestPath, [
      { status: "spawned", pid: 71_001 },
      { status: "spawned", pid: 71_002 }
    ]);
    const store = new FakeConductorStore(datasetWithFleet({
      tasks: [
        taskRow("task-a", "run-a", { status: "succeeded", completedAt: T1, updatedAt: T1 }),
        taskRow("task-b", "run-b", { status: "succeeded", completedAt: T1, updatedAt: T1 })
      ]
    }));

    const result = await startDaemon({
      manifestPath,
      store,
      terminateLaneProcesses: () => ({ termSignaled: 2, killSignaled: 2, survivors: 1 })
    });

    expect(result).toEqual({
      interrupted: true,
      cleanupPendingSurvivors: 1,
      journalPath: conductorPathsForManifest(manifestPath).journalPath
    });
    expect(result.outcome).toBeUndefined();
    expect(journalEntries(conductorPathsForManifest(manifestPath).journalPath)).toContainEqual(expect.objectContaining({
      kind: "effect-result",
      effectKind: "finish",
      ok: false,
      detail: "lane process cleanup: term=2 kill=2 survivors=1 unknown=0 dirty-withheld=0 writing-withheld=0"
    }));
  });

  it("reconciles durable terminal tasks even when their completion is behind the watch cursor", async () => {
    const manifestPath = join(root, "manifest.json");
    writeManifest(manifestPath, [
      { status: "spawned", pid: process.pid, spawnedAt: T0 },
      { status: "spawned", pid: process.pid, spawnedAt: T0 }
    ]);
    const store = new FakeConductorStore(datasetWithFleet({
      tasks: [
        taskRow("task-a", "run-a"),
        taskRow("task-b", "run-b", { status: "succeeded", completedAt: T1, updatedAt: T1 })
      ]
    }));
    const daemon = startDaemon({
      manifestPath,
      store,
      policy: basePolicy({ pollFallbackSeconds: 1 }),
      spawnLane: makeSpawnLane([]),
      terminateLaneProcesses: (pids) => ({ termSignaled: pids.length, killSignaled: 0, survivors: 0 }),
      intervals: { livenessMs: 600_000 }
    });

    await flushDaemonMicrotasks();
    completeTask(store, "task-a", T0);
    await vi.advanceTimersByTimeAsync(1_200);
    const result = await daemon;

    expect(result.outcome).toBe("completed");
    const completions = journalEntries(conductorPathsForManifest(manifestPath).journalPath)
      .filter((entry): entry is Extract<ConductorJournalEntry, { kind: "event" }> => entry.kind === "event")
      .map((entry) => entry.event)
      .filter((event) => event.kind === "completion");
    expect(completions).toEqual(expect.arrayContaining([
      expect.objectContaining({ taskId: "task-a", at: T0, runStatus: "succeeded" }),
      expect.objectContaining({ taskId: "task-b", at: T1, runStatus: "succeeded" })
    ]));
  });

  it("emits journal and stdout attention when completed writable lane commits are not integrated", async () => {
    const { repoDir, laneDir, baseCommit, laneCommit } = createUnintegratedLaneFixture();
    const manifestPath = join(root, "manifest.json");
    writeManifest(manifestPath, [
      { status: "spawned", pid: 71_001, baseCommit, worktreePath: laneDir, laneRole: "executor" },
      { status: "spawned", pid: 71_002, baseCommit, worktreePath: join(root, "lane-b"), laneRole: "qa" }
    ]);
    const store = new FakeConductorStore(datasetWithFleet({
      tasks: [
        taskRow("task-a", "run-a", { status: "succeeded", completedAt: T1, updatedAt: T1 }),
        taskRow("task-b", "run-b", { status: "succeeded", completedAt: T1, updatedAt: T1 })
      ]
    }));
    const stdoutWrites: string[] = [];
    const stdoutSpy = vi.spyOn(process.stdout, "write").mockImplementation(((chunk: unknown) => {
      stdoutWrites.push(String(chunk));
      return true;
    }) as typeof process.stdout.write);
    try {
      const result = await startDaemon({
        manifestPath,
        store,
        spawnLane: makeSpawnLane([]),
        terminateLaneProcesses: (pids) => ({ termSignaled: pids.length, killSignaled: 0, survivors: 0 })
      });

      expect(result.outcome).toBe("completed");
      const journal = journalEntries(conductorPathsForManifest(manifestPath).journalPath);
      expect(journal).toContainEqual(expect.objectContaining({
        kind: "effect",
        effect: expect.objectContaining({
          kind: "record-checkpoint",
          summary: "completed-but-unintegrated",
          body: expect.objectContaining({
            kind: "completed-but-unintegrated",
            lanes: [expect.objectContaining({ laneId: "lane-a", commits: [laneCommit] })]
          })
        })
      }));
      expect(journal).toContainEqual(expect.objectContaining({
        kind: "event",
        event: expect.objectContaining({
          kind: "attention-raised",
          attentionKind: "completed-but-unintegrated",
          subject: FANOUT
        })
      }));
      expect(readConductorAttentionSnapshot(conductorPathsForManifest(manifestPath).journalPath).openAttention)
        .toContainEqual(expect.objectContaining({
          id: `completed-but-unintegrated:${FANOUT}`,
          kind: "completed-but-unintegrated",
          summary: "1 writable lane(s) completed with commits not reachable from origin/main."
        }));
      const output = stdoutWrites.join("");
      expect(output).toContain(`completed-but-unintegrated:${FANOUT}`);
      expect(output).toContain(`lane-a -> ${laneCommit}`);
      expect(output).toContain(`git -C ${laneDir} rebase \"$(git -C ${realpathSync(repoDir)} rev-parse HEAD)\"`);
      expect(output).toContain(`git -C ${realpathSync(repoDir)} merge --ff-only \"$(git -C ${laneDir} rev-parse HEAD)\"`);
      expect(output).not.toContain("push");
    } finally {
      stdoutSpy.mockRestore();
    }
  });

  it("respawns stalled lanes under the cap and quarantines when maxRespawns is zero", async () => {
    const claudeSpawnCommand = "claude -p 'lane a' --model sonnet --output-format stream-json";
    const manifestPath = join(root, "manifest.json");
    writeManifest(manifestPath, [{
      providerAdapter: "claude/sonnet/default",
      assignedSurface: "claude-code",
      spawnCommand: claudeSpawnCommand
    }]);
    const store = new FakeConductorStore(datasetWithFleet({
      tasks: [taskRow("task-a", "run-a", { createdAt: T0 }), taskRow("task-b", "run-b", { createdAt: T2, updatedAt: T2 })]
    }));
    const spawnCalls: string[] = [];
    const respawnCommands: string[] = [];
    const spawnLane = makeSpawnLane(spawnCalls);
    const daemon = startDaemon({
      manifestPath,
      store,
      spawnLane: (manifest, laneId) => {
        if (laneId === "lane-a") respawnCommands.push(manifest.lanes[0]!.spawnCommand);
        return spawnLane(manifest, laneId);
      },
      policy: basePolicy({ checkinTimeoutMinutes: 1 })
    });

    try {
      await flushDaemonMicrotasks();
      expect(spawnCalls.filter((laneId) => laneId === "lane-a")).toHaveLength(2);
      expect(respawnCommands).toEqual([claudeSpawnCommand, claudeSpawnCommand]);
      expect(journalEntries(conductorPathsForManifest(manifestPath).journalPath)).toContainEqual(
        expect.objectContaining({ kind: "event", event: expect.objectContaining({ kind: "lane-spawned", laneId: "lane-a" }) })
      );
    } finally {
      await stopDaemon(daemon);
    }

    const cappedManifestPath = join(root, "capped", "manifest.json");
    writeManifest(cappedManifestPath, [{
      providerAdapter: "claude/sonnet/default",
      assignedSurface: "claude-code",
      spawnCommand: claudeSpawnCommand
    }]);
    const cappedStore = new FakeConductorStore(datasetWithFleet({
      tasks: [taskRow("task-a", "run-a", { createdAt: T0 }), taskRow("task-b", "run-b", { createdAt: T2, updatedAt: T2 })]
    }));
    const cappedSpawnCalls: string[] = [];
    const cappedSpawnCommands: string[] = [];
    const cappedSpawnLane = makeSpawnLane(cappedSpawnCalls);
    const capped = startDaemon({
      manifestPath: cappedManifestPath,
      store: cappedStore,
      spawnLane: (manifest, laneId) => {
        if (laneId === "lane-a") cappedSpawnCommands.push(manifest.lanes[0]!.spawnCommand);
        return cappedSpawnLane(manifest, laneId);
      },
      policy: basePolicy({ checkinTimeoutMinutes: 1, respawn: { maxRespawns: 0 } })
    });

    try {
      await flushDaemonMicrotasks();
      expect(cappedSpawnCalls.filter((laneId) => laneId === "lane-a")).toHaveLength(1);
      expect(cappedSpawnCommands).toEqual([claudeSpawnCommand]);
      const attention = readConductorAttentionSnapshot(conductorPathsForManifest(cappedManifestPath).journalPath);
      expect(attention.openAttention).toEqual([
        expect.objectContaining({ kind: "quarantined", laneId: "lane-a" })
      ]);
      expect(attention.state?.phase).toBe("running");

      completeTask(cappedStore, "task-a", T3);
      completeTask(cappedStore, "task-b", T3);
      await vi.advanceTimersByTimeAsync(1_100);
      await flushDaemonMicrotasks();

      await expect(capped).resolves.toEqual({
        outcome: "completed",
        journalPath: conductorPathsForManifest(cappedManifestPath).journalPath
      });
      const settled = readConductorAttentionSnapshot(conductorPathsForManifest(cappedManifestPath).journalPath);
      expect(settled.state?.lanes["lane-a"]).toMatchObject({
        status: "settled",
        runStatus: "succeeded",
        quarantineReason: "stalled (never-checked-in) after 0 respawns"
      });
      expect(settled.resolvedAttention).toContainEqual(expect.objectContaining({ kind: "quarantined", laneId: "lane-a" }));
    } finally {
      await stopDaemon(capped);
    }
  });

  it("arms never-checked-in from spawnedAt even when another delegate event fools the hub contact projection", async () => {
    const manifestPath = join(root, "spawn-baseline", "manifest.json");
    writeManifest(manifestPath, [
      { status: "spawned", pid: process.pid, spawnedAt: T2, lastObservedAt: T2, lastObservedLogBytes: 0 },
      { status: "spawned", pid: process.pid, spawnedAt: T2, lastObservedAt: T2, lastObservedLogBytes: 0 }
    ]);
    const store = new FakeConductorStore(datasetWithFleet({
      tasks: [
        taskRow("task-a", "run-a", { createdAt: T0 }),
        taskRow("task-b", "run-b", { status: "succeeded", completedAt: T2, updatedAt: T2 })
      ],
      runEvents: [delegateRunEvent({
        id: "event-a",
        runId: "run-a",
        eventType: "CheckpointWritten",
        occurredAt: T0
      })]
    }));
    const daemon = startDaemon({
      manifestPath,
      store,
      policy: basePolicy({
        checkinTimeoutMinutes: 1,
        logStallMinutes: 120,
        respawn: { maxRespawns: 0 }
      }),
      readLaneLogBytes: () => 1
    });

    try {
      await flushDaemonMicrotasks();
      await vi.advanceTimersByTimeAsync(59_999);
      await flushDaemonMicrotasks();
      expect(journalEntries(conductorPathsForManifest(manifestPath).journalPath)).not.toContainEqual(
        expect.objectContaining({
          kind: "event",
          event: expect.objectContaining({ kind: "stall", taskId: "task-a" })
        })
      );

      await vi.advanceTimersByTimeAsync(1);
      await flushDaemonMicrotasks();
      const stalls = journalEntries(conductorPathsForManifest(manifestPath).journalPath)
        .filter((entry) => entry.kind === "event" && entry.event.kind === "stall" && entry.event.taskId === "task-a");
      expect(stalls).toEqual([
        expect.objectContaining({
          event: expect.objectContaining({
            kind: "stall",
            stallKind: "never-checked-in",
            stalledSince: T3
          })
        })
      ]);
    } finally {
      await stopDaemon(daemon);
    }
  });

  it("applies frozen-log watchdogs only to writable lanes", async () => {
    vi.setSystemTime(new Date(Date.parse(T0) + 6 * 60_000));
    const manifestPath = join(root, "log-role-guard", "manifest.json");
    writeManifest(manifestPath, [
      {
        laneRole: "code-reviewer",
        status: "spawned",
        pid: process.pid,
        spawnedAt: T0,
        lastObservedAt: T0,
        lastObservedLogBytes: 10
      },
      {
        laneRole: "executor",
        status: "spawned",
        pid: process.pid,
        spawnedAt: T0,
        lastObservedAt: T0,
        lastObservedLogBytes: 10
      }
    ]);
    const recentCheckIn = new Date(Date.parse(T0) + 5.5 * 60_000).toISOString();
    const store = new FakeConductorStore(datasetWithFleet({
      runEvents: [
        delegateRunEvent({
          id: "event-checkin-a",
          runId: "run-a",
          eventType: "DelegationProgressNoted",
          occurredAt: recentCheckIn,
          taskId: "task-a"
        }),
        delegateRunEvent({
          id: "event-checkin-b",
          runId: "run-b",
          eventType: "DelegationProgressNoted",
          occurredAt: recentCheckIn,
          taskId: "task-b"
        })
      ]
    }));
    const spawnCalls: string[] = [];
    const terminateLaneProcesses = vi.fn((pids: number[]) => ({
      termSignaled: pids.length,
      killSignaled: 0,
      survivors: 0
    }));
    const daemon = startDaemon({
      manifestPath,
      store,
      spawnLane: makeSpawnLane(spawnCalls),
      policy: basePolicy({
        checkinTimeoutMinutes: 120,
        logStallMinutes: 5,
        respawn: { maxRespawns: 1 }
      }),
      readLaneLogBytes: () => 10,
      terminateLaneProcesses
    });

    try {
      await flushDaemonMicrotasks();
      await vi.advanceTimersByTimeAsync(1_000);
      await flushDaemonMicrotasks();
      expect(spawnCalls).toEqual(["lane-b"]);
      expect(terminateLaneProcesses).toHaveBeenCalledTimes(1);
      const stalls = journalEntries(conductorPathsForManifest(manifestPath).journalPath)
        .filter((entry) => entry.kind === "event" && entry.event.kind === "stall");
      expect(stalls).toEqual([
        expect.objectContaining({
          event: expect.objectContaining({ taskId: "task-b", stallKind: "silent" })
        })
      ]);
      expect(readConductorAttentionSnapshot(conductorPathsForManifest(manifestPath).journalPath).state?.lanes["lane-a"]?.status)
        .toBe("spawned");
    } finally {
      await stopDaemon(daemon);
    }
  });

  it("re-baselines frozen logs on daemon resume before arming a new writable episode", async () => {
    vi.setSystemTime(new Date(Date.parse(T0) + 6 * 60_000));
    const manifestPath = join(root, "log-resume", "manifest.json");
    const manifest = writeManifest(manifestPath, [
      {
        laneRole: "executor",
        status: "spawned",
        pid: process.pid,
        spawnedAt: T0,
        lastObservedAt: T0,
        lastObservedLogBytes: 10
      },
      {
        laneRole: "executor",
        status: "spawned",
        pid: process.pid,
        spawnedAt: T0,
        lastObservedAt: T0,
        lastObservedLogBytes: 10
      }
    ]);
    const policy = basePolicy({
      checkinTimeoutMinutes: 120,
      logStallMinutes: 5,
      respawn: { maxRespawns: 1 }
    });
    const paths = conductorPathsForManifest(manifestPath);
    const group = {
      fanOutGroupId: FANOUT,
      workspaceId: WS,
      projectId: PROJECT,
      actorId: ACTOR,
      surface: SURFACE,
      parentRunId: "run-parent"
    };
    appendConductorJournalEntry(paths.journalPath, {
      v: 1,
      kind: "meta",
      at: T0,
      group,
      policy,
      manifestPath
    });
    appendConductorJournalEntry(paths.journalPath, {
      v: 1,
      kind: "event",
      at: T0,
      event: {
        kind: "lanes-registered",
        at: T0,
        lanes: manifest.lanes.map((lane) => ({
          laneId: lane.laneId,
          taskId: lane.taskId!,
          runId: lane.runId,
          worktreePath: lane.worktreePath,
          readOnly: false
        }))
      }
    });
    for (const lane of manifest.lanes) {
      appendConductorJournalEntry(paths.journalPath, {
        v: 1,
        kind: "event",
        at: T0,
        event: { kind: "lane-spawned", at: T0, laneId: lane.laneId, pid: lane.pid }
      });
    }
    const recentCheckIn = new Date(Date.parse(T0) + 5.5 * 60_000).toISOString();
    const dataset = datasetWithFleet({
      tasks: [
        taskRow("task-a", "run-a"),
        taskRow("task-b", "run-b", { status: "succeeded", completedAt: recentCheckIn, updatedAt: recentCheckIn })
      ],
      runEvents: [delegateRunEvent({
        id: "event-resume-checkin-a",
        runId: "run-a",
        eventType: "DelegationProgressNoted",
        occurredAt: recentCheckIn,
        taskId: "task-a"
      })]
    });
    const spawnCalls: string[] = [];
    const terminateLaneProcesses = vi.fn((pids: number[]) => ({
      termSignaled: pids.length,
      killSignaled: 0,
      survivors: 0
    }));
    const daemon = startDaemon({
      manifestPath,
      store: new FakeConductorStore(dataset),
      resume: true,
      spawnLane: makeSpawnLane(spawnCalls),
      policy,
      readLaneLogBytes: () => 10,
      terminateLaneProcesses
    });

    try {
      await flushDaemonMicrotasks();
      await vi.advanceTimersByTimeAsync(1_000);
      await flushDaemonMicrotasks();
      expect(spawnCalls).toEqual([]);
      expect(terminateLaneProcesses).not.toHaveBeenCalled();
      expect(journalEntries(paths.journalPath)).not.toContainEqual(expect.objectContaining({
        kind: "event",
        event: expect.objectContaining({ kind: "stall", taskId: "task-a" })
      }));

      await vi.advanceTimersByTimeAsync(5 * 60_000);
      await flushDaemonMicrotasks();
      expect(spawnCalls).toEqual(["lane-a"]);
      expect(terminateLaneProcesses).toHaveBeenCalledTimes(1);
    } finally {
      await stopDaemon(daemon);
    }
  });

  it("point-reads terminal truth again immediately before respawn and records an honest no-op", async () => {
    class CompletionRaceStore extends FakeConductorStore {
      taskAChecks = 0;

      override async readWorkflowTaskPoint(input: Parameters<InMemoryHubStore["readWorkflowTaskPoint"]>[0]) {
        if (input.taskId === "task-a") {
          this.taskAChecks += 1;
          if (this.taskAChecks === 2) completeTask(this, "task-a", T2);
        }
        return await super.readWorkflowTaskPoint(input);
      }
    }

    const manifestPath = join(root, "manifest.json");
    writeManifest(manifestPath, [
      { status: "spawned", pid: process.pid, spawnedAt: T0 },
      { status: "spawned", pid: process.pid, spawnedAt: T2 }
    ]);
    const store = new CompletionRaceStore(datasetWithFleet({
      tasks: [
        taskRow("task-a", "run-a", { createdAt: T0 }),
        taskRow("task-b", "run-b", { createdAt: T2, updatedAt: T2 })
      ]
    }));
    const spawnCalls: string[] = [];
    const daemon = startDaemon({
      manifestPath,
      store,
      spawnLane: makeSpawnLane(spawnCalls),
      policy: basePolicy({ checkinTimeoutMinutes: 1 }),
      intervals: { livenessMs: 600_000 }
    });

    try {
      await flushDaemonMicrotasks();
      expect(store.taskAChecks).toBe(2);
      expect(spawnCalls).toEqual([]);
      const entries = journalEntries(conductorPathsForManifest(manifestPath).journalPath);
      expect(entries).toContainEqual(expect.objectContaining({
        kind: "event",
        event: expect.objectContaining({
          kind: "terminal-stall-ignored",
          taskId: "task-a",
          runStatus: "succeeded",
          attemptedAction: "respawn"
        })
      }));
      expect(entries).toContainEqual(expect.objectContaining({
        kind: "event",
        event: expect.objectContaining({ kind: "completion", taskId: "task-a", runStatus: "succeeded" })
      }));
      expect(entries).toContainEqual(expect.objectContaining({
        kind: "effect-result",
        effectKind: "respawn-lane",
        ok: true,
        detail: "terminal succeeded; respawn skipped"
      }));
      expect(entries).not.toContainEqual(expect.objectContaining({
        kind: "event",
        event: expect.objectContaining({ kind: "respawn-failed", laneId: "lane-a" })
      }));
    } finally {
      await stopDaemon(daemon);
    }
  });

  it("rechecks terminal truth after termination before starting a replacement process", async () => {
    const manifestPath = join(root, "post-termination-race", "manifest.json");
    writeManifest(manifestPath, [
      { status: "spawned", pid: process.pid, spawnedAt: T0 },
      { status: "spawned", pid: process.pid, spawnedAt: T2 }
    ]);
    const store = new FakeConductorStore(datasetWithFleet({
      tasks: [
        taskRow("task-a", "run-a", { createdAt: T0 }),
        taskRow("task-b", "run-b", { createdAt: T2, updatedAt: T2 })
      ]
    }));
    const spawnCalls: string[] = [];
    const terminateLaneProcesses = vi.fn((pids: number[]) => {
      completeTask(store, "task-a", T2);
      return { termSignaled: pids.length, killSignaled: 0, survivors: 0 };
    });
    const daemon = startDaemon({
      manifestPath,
      store,
      spawnLane: makeSpawnLane(spawnCalls),
      terminateLaneProcesses,
      policy: basePolicy({ checkinTimeoutMinutes: 1 }),
      intervals: { livenessMs: 600_000 }
    });

    try {
      await flushDaemonMicrotasks();
      expect(terminateLaneProcesses).toHaveBeenCalledWith([process.pid]);
      expect(spawnCalls).toEqual([]);
      const entries = journalEntries(conductorPathsForManifest(manifestPath).journalPath);
      expect(entries).toContainEqual(expect.objectContaining({
        kind: "effect-result",
        effectKind: "respawn-lane",
        ok: true,
        detail: "terminal succeeded after termination; respawn skipped"
      }));
      expect(entries).toContainEqual(expect.objectContaining({
        kind: "event",
        event: expect.objectContaining({ kind: "completion", taskId: "task-a", runStatus: "succeeded" })
      }));
    } finally {
      await stopDaemon(daemon);
    }
  });

  it("propagates a supervisor-declared respawn failure instead of recording a second successful spawn", async () => {
    const manifestPath = join(root, "manifest.json");
    writeManifest(manifestPath);
    const store = new FakeConductorStore(datasetWithFleet({
      tasks: [taskRow("task-a", "run-a", { createdAt: T0 }), taskRow("task-b", "run-b", { createdAt: T2, updatedAt: T2 })]
    }));
    const spawnCounts = new Map<string, number>();
    const successfulSpawn = makeSpawnLane([]);
    const daemon = startDaemon({
      manifestPath,
      store,
      spawnLane: (manifest, laneId) => {
        const count = (spawnCounts.get(laneId) ?? 0) + 1;
        spawnCounts.set(laneId, count);
        if (laneId === "lane-a" && count > 1) {
          return {
            ...manifest,
            lanes: manifest.lanes.map((lane) => lane.laneId === laneId
              ? {
                  ...lane,
                  status: "failed",
                  pid: undefined,
                  failure: { code: "worktree-base-mismatch", message: "lane HEAD moved" }
                }
              : lane)
          };
        }
        return successfulSpawn(manifest, laneId);
      },
      policy: basePolicy({ checkinTimeoutMinutes: 1 })
    });

    try {
      await flushDaemonMicrotasks();
      expect(spawnCounts.get("lane-a")).toBe(2);
      const entries = journalEntries(conductorPathsForManifest(manifestPath).journalPath);
      expect(entries).toContainEqual(expect.objectContaining({
        kind: "effect-result",
        effectKind: "respawn-lane",
        ok: false,
        detail: "lane HEAD moved"
      }));
      expect(entries).toContainEqual(expect.objectContaining({
        kind: "event",
        event: expect.objectContaining({ kind: "respawn-failed", laneId: "lane-a", error: "lane HEAD moved" })
      }));
      expect(entries.filter((entry) => entry.kind === "event" && entry.event.kind === "lane-spawned" && entry.event.laneId === "lane-a")).toHaveLength(1);
    } finally {
      await stopDaemon(daemon);
    }
  });

  it("keeps the heartbeat fresh while a startup gate baseline is pending", async () => {
    const manifestPath = join(root, "pending-baseline", "manifest.json");
    writeManifest(manifestPath);
    const store = new FakeConductorStore(datasetWithFleet());
    let releaseBaseline: (value: GateCommandResult) => void = () => {};
    const baseline = new Promise<GateCommandResult>((resolve) => { releaseBaseline = resolve; });
    const daemon = startDaemon({
      manifestPath,
      store,
      spawnLane: makeSpawnLane([]),
      runBaselineGate: () => baseline,
      policy: basePolicy({ gates: { "lane-a": { command: "pnpm test:lane" } } }),
      intervals: { heartbeatMs: 30_000 }
    });
    try {
      await flushDaemonMicrotasks();
      await vi.advanceTimersByTimeAsync(150_000);
      const live = inspectFleetConductor({ manifestPath });
      expect(live).toMatchObject({ pidAlive: true, stale: false, dead: false });
      expect(live.heartbeatAgeMs).toBeLessThan(30_001);
    } finally {
      releaseBaseline({ exitCode: 0 });
      await flushDaemonMicrotasks();
      await stopDaemon(daemon);
    }
  });

  it("runs declared gates after succeeded lane completion and escalates non-zero exits", async () => {
    const passManifestPath = join(root, "gate-pass", "manifest.json");
    writeManifest(passManifestPath);
    const passStore = new FakeConductorStore(datasetWithFleet({
      tasks: [
        taskRow("task-a", "run-a", { status: "succeeded", completedAt: T1, updatedAt: T1 }),
        taskRow("task-b", "run-b", { status: "succeeded", completedAt: T1, updatedAt: T1 })
      ]
    }));
    const runGatePass = vi.fn(async (): Promise<GateCommandResult> => ({
      exitCode: 0,
      outputTail: { text: "passing output must not enter the journal", truncated: false }
    }));
    await expect(startDaemon({
      manifestPath: passManifestPath,
      store: passStore,
      spawnLane: makeSpawnLane([]),
      runGate: runGatePass,
      policy: basePolicy({ gates: { "lane-a": { command: "pnpm test:lane", timeoutMinutes: 3 } } })
    })).resolves.toMatchObject({ outcome: "completed" });
    expect(runGatePass).toHaveBeenCalledWith("pnpm test:lane", join(root, "lane-a"), 180_000);
    expect(readConductorAttentionSnapshot(conductorPathsForManifest(passManifestPath).journalPath).openAttention).not.toContainEqual(
      expect.objectContaining({ kind: "gate-failed" })
    );
    expect(journalEntries(conductorPathsForManifest(passManifestPath).journalPath)).toContainEqual(
      expect.objectContaining({
        kind: "event",
        event: { kind: "gate-finished", at: expect.any(String), laneId: "lane-a", exitCode: 0 }
      })
    );

    const failManifestPath = join(root, "gate-fail", "manifest.json");
    writeManifest(failManifestPath);
    const failStore = new FakeConductorStore(datasetWithFleet({
      tasks: [
        taskRow("task-a", "run-a", { status: "succeeded", completedAt: T1, updatedAt: T1 }),
        taskRow("task-b", "run-b", { status: "succeeded", completedAt: T1, updatedAt: T1 })
      ]
    }));
    await expect(startDaemon({
      manifestPath: failManifestPath,
      store: failStore,
      spawnLane: makeSpawnLane([]),
      runGate: vi.fn(async () => ({
        exitCode: 7,
        outputTail: { text: "FAIL policy-cedar.test.ts\\nexpected p95 < 5", truncated: false }
      })),
      policy: basePolicy({ gates: { "lane-a": { command: "pnpm test:lane" } } })
    })).resolves.toMatchObject({ outcome: "halted" });
    const failedSnapshot = readConductorAttentionSnapshot(conductorPathsForManifest(failManifestPath).journalPath);
    expect(failedSnapshot.openAttention).toContainEqual(
      expect.objectContaining({
        kind: "gate-failed",
        laneId: "lane-a",
        outputTail: { text: expect.stringContaining("policy-cedar.test.ts"), truncated: false }
      })
    );
    expect(failedSnapshot.state?.lanes["lane-a"]?.gate?.outputTail).toEqual({
      text: "FAIL policy-cedar.test.ts\\nexpected p95 < 5",
      truncated: false
    });
  });

  it("journals a gate process warning beside the real exit code without failing the gate", async () => {
    const manifestPath = join(root, "gate-warning", "manifest.json");
    writeManifest(manifestPath);
    const store = new FakeConductorStore(datasetWithFleet({
      tasks: [
        taskRow("task-a", "run-a", { status: "succeeded", completedAt: T1, updatedAt: T1 }),
        taskRow("task-b", "run-b", { status: "succeeded", completedAt: T1, updatedAt: T1 })
      ]
    }));
    const warning = "gate shell exited with code 0 but its output pipes were still open after 2000ms; a background process started by the gate is probably still running and was not signalled";
    await expect(startDaemon({
      manifestPath,
      store,
      spawnLane: makeSpawnLane([]),
      runGate: vi.fn(async (): Promise<GateCommandResult> => ({ exitCode: 0, warnings: [warning] })),
      policy: basePolicy({ gates: { "lane-a": { command: "pnpm test:lane" } } })
    })).resolves.toMatchObject({ outcome: "completed" });

    const entries = journalEntries(conductorPathsForManifest(manifestPath).journalPath);
    expect(entries).toContainEqual(expect.objectContaining({
      kind: "effect-result",
      effectKind: "run-gate",
      ok: true,
      detail: `exitCode=0; warning=${warning}`
    }));
    // A warning is not a failure: the gate finished 0 and nothing asks for attention.
    expect(entries).toContainEqual(expect.objectContaining({
      kind: "event",
      event: { kind: "gate-finished", at: expect.any(String), laneId: "lane-a", exitCode: 0 }
    }));
    expect(readConductorAttentionSnapshot(conductorPathsForManifest(manifestPath).journalPath).openAttention).not.toContainEqual(
      expect.objectContaining({ kind: "gate-failed" })
    );
  });

  it.each([
    { exitCode: 0, label: "a passing" },
    { exitCode: 7, label: "a failing" }
  ])("journals $label baseline gate's process warning with the lanes it ran for", async ({ exitCode }) => {
    const manifestPath = join(root, `baseline-warning-${exitCode}`, "manifest.json");
    writeManifest(manifestPath);
    const store = new FakeConductorStore(datasetWithFleet({
      tasks: [
        taskRow("task-a", "run-a", { status: "succeeded", completedAt: T1, updatedAt: T1 }),
        taskRow("task-b", "run-b", { status: "succeeded", completedAt: T1, updatedAt: T1 })
      ]
    }));
    const warning = "gate shell exited with code 0 but its output pipes were still open after 2000ms; a background process started by the gate is probably still running and was not signalled";
    const stderr = vi.spyOn(process.stderr, "write").mockReturnValue(true);
    try {
      await startDaemon({
        manifestPath,
        store,
        spawnLane: makeSpawnLane([]),
        runGate: vi.fn(async (): Promise<GateCommandResult> => ({ exitCode: 0 })),
        runBaselineGate: vi.fn(async (): Promise<GateCommandResult> => ({ exitCode, warnings: [warning] })),
        policy: basePolicy({ gates: { "lane-a": { command: "pnpm test:lane" }, "lane-b": { command: "pnpm test:lane" } } })
      });

      const entries = journalEntries(conductorPathsForManifest(manifestPath).journalPath);
      const baselineResults = entries.filter((entry) =>
        entry.kind === "effect-result" && typeof entry.detail === "string" && entry.detail.startsWith("baseline "));
      // One shared command, one baseline run, one journaled warning naming both lanes.
      expect(baselineResults).toEqual([expect.objectContaining({
        kind: "effect-result",
        effectKind: "run-gate",
        ok: true,
        detail: `baseline lanes=lane-a,lane-b; exitCode=${exitCode}; warning=${warning}`
      })]);
      // The stderr line stays, and the baseline itself is still recorded per lane.
      expect(stderr.mock.calls.map((call) => String(call[0]))).toContain(
        `[serai] fleet-conductor baseline gate warning (lane-a,lane-b): ${warning}\n`
      );
      expect(entries.filter((entry) => entry.kind === "event" && entry.event.kind === "gate-baseline-recorded")
        .map((entry) => entry.kind === "event" && entry.event.kind === "gate-baseline-recorded" ? [entry.event.laneId, entry.event.exitCode] : []))
        .toEqual([["lane-a", exitCode], ["lane-b", exitCode]]);
    } finally {
      stderr.mockRestore();
    }
  });

  it("journals nothing extra for a baseline gate that did not warn", async () => {
    const manifestPath = join(root, "baseline-clean", "manifest.json");
    writeManifest(manifestPath);
    const store = new FakeConductorStore(datasetWithFleet({
      tasks: [
        taskRow("task-a", "run-a", { status: "succeeded", completedAt: T1, updatedAt: T1 }),
        taskRow("task-b", "run-b", { status: "succeeded", completedAt: T1, updatedAt: T1 })
      ]
    }));
    await startDaemon({
      manifestPath,
      store,
      spawnLane: makeSpawnLane([]),
      runGate: vi.fn(async (): Promise<GateCommandResult> => ({ exitCode: 0 })),
      runBaselineGate: vi.fn(async (): Promise<GateCommandResult> => ({ exitCode: 0, warnings: [] })),
      policy: basePolicy({ gates: { "lane-a": { command: "pnpm test:lane" } } })
    });
    const entries = journalEntries(conductorPathsForManifest(manifestPath).journalPath);
    expect(entries.some((entry) => entry.kind === "event" && entry.event.kind === "gate-baseline-recorded")).toBe(true);
    expect(entries.filter((entry) =>
      entry.kind === "effect-result" && typeof entry.detail === "string" && entry.detail.startsWith("baseline "))).toEqual([]);
  });

  it("passes a lane's recorded Node runtime to its gate and keeps the 3-argument call for legacy lanes", async () => {
    const manifestPath = join(root, "gate-node-runtime", "manifest.json");
    const nodeRuntime = { execPath: "/opt/serai-test-node-22/bin/node", modules: "127" };
    // lane-a was provisioned with a recorded runtime; lane-b predates runtime recording.
    writeManifest(manifestPath, [{ nodeRuntime }, {}]);
    const store = new FakeConductorStore(datasetWithFleet({
      tasks: [
        taskRow("task-a", "run-a", { status: "succeeded", completedAt: T1, updatedAt: T1 }),
        taskRow("task-b", "run-b", { status: "succeeded", completedAt: T1, updatedAt: T1 })
      ]
    }));
    const runGate = vi.fn(async (..._args: unknown[]): Promise<GateCommandResult> => ({ exitCode: 0 }));
    await expect(startDaemon({
      manifestPath,
      store,
      spawnLane: makeSpawnLane([]),
      runGate,
      policy: basePolicy({
        gates: {
          "lane-a": { command: "pnpm test:lane", timeoutMinutes: 3 },
          "lane-b": { command: "pnpm test:lane", timeoutMinutes: 3 }
        }
      })
    })).resolves.toMatchObject({ outcome: "completed" });
    expect(runGate).toHaveBeenCalledTimes(2);
    expect(runGate).toHaveBeenCalledWith("pnpm test:lane", join(root, "lane-a"), 180_000, nodeRuntime);
    expect(runGate).toHaveBeenCalledWith("pnpm test:lane", join(root, "lane-b"), 180_000);
    const legacyCall = runGate.mock.calls.find((call) => call[1] === join(root, "lane-b"));
    expect(legacyCall).toHaveLength(3);
  });

  it("never pins the main-checkout STEP-0 baseline to a lane's recorded Node runtime", async () => {
    const manifestPath = join(root, "gate-baseline-node-runtime", "manifest.json");
    // Every lane carries a runtime, so any lane's could be picked; the baseline runs in the
    // main checkout, whose native modules came from the operator's install, not a lane's.
    writeManifest(manifestPath, [
      { nodeRuntime: { execPath: "/opt/serai-test-node-22/bin/node", modules: "127" } },
      { nodeRuntime: { execPath: "/opt/serai-test-node-22/bin/node", modules: "127" } }
    ]);
    const store = new FakeConductorStore(datasetWithFleet({
      tasks: [
        taskRow("task-a", "run-a", { status: "succeeded", completedAt: T1, updatedAt: T1 }),
        taskRow("task-b", "run-b", { status: "succeeded", completedAt: T1, updatedAt: T1 })
      ]
    }));
    const mainCheckout = join(root, "main-checkout");
    const runBaselineGate = vi.fn(async (..._args: unknown[]): Promise<GateCommandResult> => ({ exitCode: 0 }));
    await expect(startDaemon({
      manifestPath,
      store,
      spawnLane: makeSpawnLane([]),
      runGate: vi.fn(async (): Promise<GateCommandResult> => ({ exitCode: 0 })),
      runBaselineGate,
      gateBaselineCwd: mainCheckout,
      policy: basePolicy({ gates: { "lane-a": { command: "pnpm test:lane", timeoutMinutes: 3 } } })
    })).resolves.toMatchObject({ outcome: "completed" });
    expect(runBaselineGate).toHaveBeenCalledTimes(1);
    expect(runBaselineGate.mock.calls[0]).toEqual(["pnpm test:lane", mainCheckout, 180_000]);
  });

  it("journals a redacted diagnostic tail when a gate runner throws into the 124 path", async () => {
    const manifestPath = join(root, "gate-timeout-error", "manifest.json");
    writeManifest(manifestPath);
    const store = new FakeConductorStore(datasetWithFleet({
      tasks: [
        taskRow("task-a", "run-a", { status: "succeeded", completedAt: T1, updatedAt: T1 }),
        taskRow("task-b", "run-b", { status: "succeeded", completedAt: T1, updatedAt: T1 })
      ]
    }));
    const fakeSecret = "sk-FAKE_TEST_TOKEN_xxxxxxxxxxxxxxxxxxxxx";
    await expect(startDaemon({
      manifestPath,
      store,
      spawnLane: makeSpawnLane([]),
      runGate: vi.fn(async () => {
        throw new Error(`timeout while reading ${fakeSecret}`);
      }),
      policy: basePolicy({ gates: { "lane-a": { command: "pnpm test:lane" } } })
    })).resolves.toMatchObject({ outcome: "halted" });

    const gateFinished = journalEntries(conductorPathsForManifest(manifestPath).journalPath)
      .find((entry) => entry.kind === "event" && entry.event.kind === "gate-finished");
    expect(gateFinished).toMatchObject({
      kind: "event",
      event: {
        kind: "gate-finished",
        laneId: "lane-a",
        exitCode: 124,
        outputTail: {
          text: expect.stringContaining("[REDACTED:openai-key]"),
          truncated: false
        }
      }
    });
    expect(JSON.stringify(gateFinished)).not.toContain(fakeSecret);
  });

  it("bounds the effect-result a RUNNING daemon appends, not just the pure bounder", async () => {
    // Wiring regression. The bounder itself is covered directly below, but the
    // fix only takes effect at two production call sites; reverting them to the
    // unbounded appender left every other test in this file green. This one
    // drives the real daemon effect loop and reads the bytes off disk.
    const manifestPath = join(root, "bounded-effect-result-wiring", "manifest.json");
    writeManifest(manifestPath);
    const store = new FakeConductorStore(datasetWithFleet({
      tasks: [
        taskRow("task-a", "run-a", { status: "succeeded", completedAt: T1, updatedAt: T1 }),
        taskRow("task-b", "run-b", { status: "succeeded", completedAt: T1, updatedAt: T1 })
      ]
    }));
    const marker = "GATE_RUNNER_EXPLODED";
    await expect(startDaemon({
      manifestPath,
      store,
      spawnLane: makeSpawnLane([]),
      runGate: vi.fn(async () => {
        throw new Error(`${marker} ${"x".repeat(4 * CONDUCTOR_JOURNAL_ATOMIC_APPEND_MAX_BYTES)}`);
      }),
      policy: basePolicy({ gates: { "lane-a": { command: "pnpm test:lane" } } })
    })).resolves.toMatchObject({ outcome: "halted" });

    const journalPath = conductorPathsForManifest(manifestPath).journalPath;
    const rawLines = readFileSync(journalPath, "utf8").split("\n").filter((line) => line.length > 0);
    const gateResultLines = rawLines.filter((line) => {
      const entry = decodeConductorJournalLine(line);
      return entry?.kind === "effect-result" && entry.effectKind === "run-gate";
    });

    // The oversized detail really reached the journal through this path.
    expect(gateResultLines.length).toBeGreaterThan(0);
    expect(gateResultLines.map((line) => decodeConductorJournalLine(line))).toContainEqual(
      expect.objectContaining({
        kind: "effect-result",
        effectKind: "run-gate",
        ok: false,
        detail: expect.stringMatching(new RegExp(`^${marker} `))
      })
    );
    // ...and every appended byte, terminating newline included, stayed inside
    // the budget the record kind is supposed to respect.
    for (const line of gateResultLines) {
      expect(Buffer.byteLength(line, "utf8") + 1).toBeLessThanOrEqual(CONDUCTOR_JOURNAL_ATOMIC_APPEND_MAX_BYTES);
    }
  });

  it("honors a halt control file and resolves halted after lanes settle", async () => {
    const manifestPath = join(root, "manifest.json");
    writeManifest(manifestPath);
    const store = new FakeConductorStore(datasetWithFleet());
    const daemon = startDaemon({ manifestPath, store, spawnLane: makeSpawnLane([]) });

    await flushDaemonMicrotasks();
    writeConductorControl(conductorPathsForManifest(manifestPath).controlPath, {
      halt: { reason: "operator stop", requestedAt: T2 }
    });
    completeTask(store, "task-a", T3);
    completeTask(store, "task-b", T3);
    await vi.advanceTimersByTimeAsync(1_000);
    await flushDaemonMicrotasks();
    await expect(daemon).resolves.toMatchObject({ outcome: "halted" });
    expect(journalEntries(conductorPathsForManifest(manifestPath).journalPath)).toContainEqual(
      expect.objectContaining({ kind: "event", event: expect.objectContaining({ kind: "halt-requested", reason: "operator stop" }) })
    );
  });

  it("never re-consumes a halt already delivered by a previous conductor generation", async () => {
    const manifestPath = join(root, "halt-resume", "manifest.json");
    writeManifest(manifestPath);
    const paths = conductorPathsForManifest(manifestPath);
    const first = startDaemon({ manifestPath, store: new FakeConductorStore(datasetWithFleet()), spawnLane: makeSpawnLane([]) });

    await flushDaemonMicrotasks();
    writeConductorControl(paths.controlPath, { halt: { reason: "operator stop", requestedAt: T2 } });
    await vi.advanceTimersByTimeAsync(100);
    await flushDaemonMicrotasks();
    const delivered = readConductorControl(paths.controlPath).halt!;
    const haltCount = journalEntries(paths.journalPath).filter(
      (entry) => entry.kind === "event" && entry.event.kind === "halt-requested"
    ).length;
    expect(delivered).toMatchObject({
      consumedAt: expect.any(String),
      consumedBy: { pid: process.pid, startedAt: expect.any(String), generation: 1 },
      disposition: "obeyed"
    });
    await stopDaemon(first);

    vi.setSystemTime(new Date(T3));
    const second = startDaemon({
      manifestPath,
      store: new FakeConductorStore(datasetWithFleet()),
      resume: true,
      spawnLane: makeSpawnLane([])
    });
    await flushDaemonMicrotasks();
    await vi.advanceTimersByTimeAsync(100);
    await flushDaemonMicrotasks();

    expect(journalEntries(paths.journalPath).filter(
      (entry) => entry.kind === "event" && entry.event.kind === "halt-requested"
    )).toHaveLength(haltCount);
    expect(readConductorControl(paths.controlPath).halt).toEqual(delivered);
    await stopDaemon(second);
  });

  it("writes a durable identity for each successive conductor resume", async () => {
    const manifestPath = join(root, "successive-generation-resumes", "manifest.json");
    writeManifest(manifestPath);
    const paths = conductorPathsForManifest(manifestPath);

    const first = startDaemon({
      manifestPath,
      store: new FakeConductorStore(datasetWithFleet()),
      spawnLane: makeSpawnLane([])
    });
    await flushDaemonMicrotasks();
    await stopDaemon(first);

    vi.setSystemTime(new Date(T3));
    const second = startDaemon({
      manifestPath,
      store: new FakeConductorStore(datasetWithFleet()),
      resume: true,
      spawnLane: makeSpawnLane([])
    });
    await flushDaemonMicrotasks();
    await stopDaemon(second);

    vi.setSystemTime(new Date("2026-07-04T10:04:00.000Z"));
    const third = startDaemon({
      manifestPath,
      store: new FakeConductorStore(datasetWithFleet()),
      resume: true,
      spawnLane: makeSpawnLane([])
    });
    await flushDaemonMicrotasks();
    await stopDaemon(third);

    const identities = journalEntries(paths.journalPath).filter(
      (entry) => entry.kind === "meta" || entry.kind === "generation"
    );
    expect(identities).toMatchObject([
      { kind: "meta", generation: 1 },
      { kind: "generation", generation: 2, startedAt: T3 },
      { kind: "generation", generation: 3, startedAt: "2026-07-04T10:04:00.000Z" }
    ]);
  });

  it("journals a halt before stamping the control record consumed", async () => {
    const manifestPath = join(root, "halt-order", "manifest.json");
    writeManifest(manifestPath);
    const paths = conductorPathsForManifest(manifestPath);
    const observedInGap: Array<{ journaled: boolean; consumed: boolean }> = [];
    const daemon = startDaemon({
      manifestPath,
      store: new FakeConductorStore(datasetWithFleet()),
      spawnLane: makeSpawnLane([]),
      afterHaltJournaled: () => {
        observedInGap.push({
          journaled: journalEntries(paths.journalPath).some(
            (entry) => entry.kind === "event" && entry.event.kind === "halt-requested"
          ),
          consumed: Boolean(readConductorControl(paths.controlPath).halt?.consumedAt)
        });
      }
    });

    await flushDaemonMicrotasks();
    writeConductorControl(paths.controlPath, { halt: { reason: "operator stop", requestedAt: T2 } });
    await vi.advanceTimersByTimeAsync(50);
    await flushDaemonMicrotasks();

    // Inside the gap the durable record already carries the halt and the control
    // file has not yet claimed it — the inverse would lose halts on a crash.
    expect(observedInGap).toEqual([{ journaled: true, consumed: false }]);
    expect(readConductorControl(paths.controlPath).halt).toMatchObject({
      consumedAt: expect.any(String),
      disposition: "obeyed"
    });
    await stopDaemon(daemon);
  });

  it("re-consumes an unstamped halt on resume when the conductor dies in the journal/stamp gap", async () => {
    const manifestPath = join(root, "halt-gap-crash", "manifest.json");
    writeManifest(manifestPath);
    const paths = conductorPathsForManifest(manifestPath);
    let gapHits = 0;
    const first = startDaemon({
      manifestPath,
      store: new FakeConductorStore(datasetWithFleet()),
      spawnLane: makeSpawnLane([]),
      // A kill inside the gap: everything after this point never runs.
      afterHaltJournaled: () => {
        gapHits += 1;
        throw new Error("simulated conductor kill before the halt control stamp");
      }
    });

    await flushDaemonMicrotasks();
    writeConductorControl(paths.controlPath, { halt: { reason: "operator stop", requestedAt: T2 } });
    await vi.advanceTimersByTimeAsync(50);
    await flushDaemonMicrotasks();
    expect(gapHits).toBeGreaterThanOrEqual(1);

    // The crash left the halt DURABLE and the control record honest: no
    // disposition at all, and above all never "obeyed" for an unapplied halt.
    const crashed = readConductorControl(paths.controlPath).halt!;
    expect(crashed.consumedAt).toBeUndefined();
    expect(crashed.disposition).toBeUndefined();
    expect(journalEntries(paths.journalPath)).toContainEqual(expect.objectContaining({
      kind: "event",
      event: expect.objectContaining({ kind: "halt-requested", reason: "operator stop" })
    }));
    await stopDaemon(first);

    // Resume: the journal replays into halting and the still-open control
    // request is consumed by the new generation instead of being lost.
    vi.setSystemTime(new Date(T3));
    const second = startDaemon({
      manifestPath,
      store: new FakeConductorStore(datasetWithFleet()),
      resume: true,
      spawnLane: makeSpawnLane([])
    });
    await flushDaemonMicrotasks();
    await vi.advanceTimersByTimeAsync(50);
    await flushDaemonMicrotasks();

    const resumed = readConductorAttentionSnapshot(paths.journalPath).state!;
    expect(["halting", "finished"]).toContain(resumed.phase);
    expect(resumed.haltReason).toBe("operator stop");
    if (resumed.phase === "finished") expect(resumed.outcome).toBe("halted");
    // The still-open request is consumed by the new generation rather than
    // silently dropped; the halt itself was already durable before the stamp.
    expect(readConductorControl(paths.controlPath).halt).toMatchObject({
      consumedAt: expect.any(String),
      disposition: "obeyed"
    });
    await stopDaemon(second);
  });

  it("appends a halt once per generation even when its control stamp never lands", async () => {
    const manifestPath = join(root, "halt-stamp-never-lands", "manifest.json");
    writeManifest(manifestPath);
    const paths = conductorPathsForManifest(manifestPath);
    const stderrWrites: string[] = [];
    const stderrSpy = vi.spyOn(process.stderr, "write").mockImplementation(((chunk: unknown) => {
      stderrWrites.push(String(chunk));
      return true;
    }) as typeof process.stderr.write);
    try {
      const daemon = startDaemon({
        manifestPath,
        store: new FakeConductorStore(datasetWithFleet()),
        spawnLane: makeSpawnLane([]),
        // A racing pass stamps the record consumed inside the gap, so this
        // generation's own stamp comes back "already-consumed" every time.
        afterHaltJournaled: () => {
          writeConductorControl(paths.controlPath, {
            halt: {
              reason: "operator stop",
              requestedAt: T2,
              consumedAt: T3,
              consumedBy: { pid: 4242, startedAt: T3, generation: 7 },
              disposition: "obeyed"
            }
          });
        }
      });

      await flushDaemonMicrotasks();
      writeConductorControl(paths.controlPath, { halt: { reason: "operator stop", requestedAt: T2 } });
      // Many control ticks and poll cycles, all re-entering consumeControl.
      await vi.advanceTimersByTimeAsync(3_000);
      await flushDaemonMicrotasks();

      // Exactly one durable halt-requested. Without the per-generation ACK the
      // journal grows one record per second for a halt already applied.
      expect(journalEntries(paths.journalPath).filter(
        (entry) => entry.kind === "event" && entry.event.kind === "halt-requested"
      )).toHaveLength(1);
      // And the warning names the real outcome instead of promising a
      // re-consumption a consumed record can never get.
      const written = stderrWrites.join("");
      expect(written).toMatch(/already stamped it consumed; the halt is applied exactly once/);
      expect(written).not.toMatch(/stays open for re-consumption/);
      await stopDaemon(daemon);
    } finally {
      stderrSpy.mockRestore();
    }
  });

  it("leaves the control request unconsumed when the halt never reaches the journal", async () => {
    const manifestPath = join(root, "halt-append-withheld", "manifest.json");
    writeManifest(manifestPath);
    const paths = conductorPathsForManifest(manifestPath);
    const daemon = startDaemon({
      manifestPath,
      store: new FakeConductorStore(datasetWithFleet()),
      spawnLane: makeSpawnLane([])
    });

    await flushDaemonMicrotasks();
    // A live newcomer takes the pidfile, so this generation writes nothing.
    // Note WHICH guard stops it: ownership is checked before the append, so the
    // early `ownsForEffect("halt-consumption")` return fires here, not the
    // post-append `!applied` branch — that one is defense-in-depth for
    // ownership lost in the window between the two checks, which no seam can
    // open deterministically. What both guarantee is asserted below: an
    // unapplied halt is never recorded as consumed, in any disposition.
    writeFileSync(paths.pidPath, JSON.stringify({ pid: foreignHolder.pid, startedAt: T3, heartbeatAt: T3 }), "utf8");
    writeConductorControl(paths.controlPath, { halt: { reason: "operator stop", requestedAt: T2 } });
    await vi.advanceTimersByTimeAsync(50);
    await flushDaemonMicrotasks();

    expect(journalEntries(paths.journalPath)).not.toContainEqual(expect.objectContaining({
      kind: "event",
      event: expect.objectContaining({ kind: "halt-requested" })
    }));
    expect(readConductorControl(paths.controlPath).halt?.consumedAt).toBeUndefined();
    expect(readConductorControl(paths.controlPath).halt?.disposition).toBeUndefined();
    await stopDaemon(daemon);
  });

  it("obeys an aged unconsumed halt on resume instead of dropping it past the boot grace", async () => {
    const manifestPath = join(root, "aged-halt-resume", "manifest.json");
    writeManifest(manifestPath);
    const paths = conductorPathsForManifest(manifestPath);
    // Generation 1 boots, then dies without ever seeing the operator's halt.
    const first = startDaemon({ manifestPath, store: new FakeConductorStore(datasetWithFleet()), spawnLane: makeSpawnLane([]) });
    await flushDaemonMicrotasks();
    await stopDaemon(first);
    writeConductorControl(paths.controlPath, { halt: { reason: "operator stop", requestedAt: T2 } });

    // The operator resumes a full minute later — far past HALT_GRACE_MS.
    vi.setSystemTime(new Date(T3));
    const second = startDaemon({
      manifestPath,
      store: new FakeConductorStore(datasetWithFleet()),
      resume: true,
      spawnLane: makeSpawnLane([])
    });
    await flushDaemonMicrotasks();
    await vi.advanceTimersByTimeAsync(50);
    await flushDaemonMicrotasks();

    expect(readConductorControl(paths.controlPath).halt).toMatchObject({ disposition: "obeyed" });
    expect(journalEntries(paths.journalPath)).toContainEqual(expect.objectContaining({
      kind: "event",
      event: expect.objectContaining({ kind: "halt-requested", at: T2, reason: "operator stop" })
    }));
    await stopDaemon(second);
  });

  it("names the reissue command when a fresh start drops an unconsumed halt as predating", async () => {
    const manifestPath = join(root, "dropped-halt-warning", "manifest.json");
    writeManifest(manifestPath);
    const paths = conductorPathsForManifest(manifestPath);
    writeConductorControl(paths.controlPath, { halt: { reason: "yesterday", requestedAt: T0 } });
    const stderrWrites: string[] = [];
    const stderrSpy = vi.spyOn(process.stderr, "write").mockImplementation(((chunk: unknown) => {
      stderrWrites.push(String(chunk));
      return true;
    }) as typeof process.stderr.write);
    try {
      const daemon = startDaemon({ manifestPath, store: new FakeConductorStore(datasetWithFleet()), spawnLane: makeSpawnLane([]) });
      await flushDaemonMicrotasks();
      await vi.advanceTimersByTimeAsync(50);
      await flushDaemonMicrotasks();

      const written = stderrWrites.join("");
      expect(written).toMatch(/DROPPING an unconsumed operator halt/);
      expect(written).toContain(`hub fleet halt --manifest ${paths.manifestPath} --reason yesterday`);
      expect(readConductorControl(paths.controlPath).halt).toMatchObject({
        disposition: "ignored:predates-generation"
      });
      await stopDaemon(daemon);
    } finally {
      stderrSpy.mockRestore();
    }
  });

  it("stamps and audits a stale v1 halt without obeying it", async () => {
    const manifestPath = join(root, "stale-v1-halt", "manifest.json");
    writeManifest(manifestPath);
    const paths = conductorPathsForManifest(manifestPath);
    writeFileSync(paths.controlPath, JSON.stringify({ halt: { reason: "yesterday", requestedAt: T0 } }), "utf8");
    const daemon = startDaemon({ manifestPath, store: new FakeConductorStore(datasetWithFleet()), spawnLane: makeSpawnLane([]) });

    await flushDaemonMicrotasks();
    await vi.advanceTimersByTimeAsync(100);
    await flushDaemonMicrotasks();

    expect(readConductorControl(paths.controlPath).halt).toMatchObject({
      consumedAt: expect.any(String),
      disposition: "ignored:predates-generation"
    });
    expect(journalEntries(paths.journalPath)).toContainEqual(expect.objectContaining({
      kind: "event",
      event: expect.objectContaining({
        kind: "halt-ignored",
        requestedAt: T0,
        disposition: "ignored:predates-generation"
      })
    }));
    expect(journalEntries(paths.journalPath)).not.toContainEqual(expect.objectContaining({
      kind: "event",
      event: expect.objectContaining({ kind: "halt-requested" })
    }));
    await stopDaemon(daemon);
  });

  it("obeys a halt requested inside the startup grace window", async () => {
    const manifestPath = join(root, "grace-halt", "manifest.json");
    writeManifest(manifestPath);
    const paths = conductorPathsForManifest(manifestPath);
    const requestedAt = new Date(Date.parse(T2) - 2_000).toISOString();
    writeFileSync(paths.controlPath, JSON.stringify({ halt: { reason: "boot race", requestedAt } }), "utf8");
    const daemon = startDaemon({ manifestPath, store: new FakeConductorStore(datasetWithFleet()), spawnLane: makeSpawnLane([]) });

    await flushDaemonMicrotasks();
    await vi.advanceTimersByTimeAsync(100);
    await flushDaemonMicrotasks();

    expect(readConductorControl(paths.controlPath).halt).toMatchObject({ disposition: "obeyed" });
    expect(journalEntries(paths.journalPath)).toContainEqual(expect.objectContaining({
      kind: "event",
      event: expect.objectContaining({ kind: "halt-requested", at: requestedAt, reason: "boot race" })
    }));
    await stopDaemon(daemon);
  });

  it("stamps and audits an unparseable halt without obeying it", async () => {
    const manifestPath = join(root, "unparseable-halt", "manifest.json");
    writeManifest(manifestPath);
    const paths = conductorPathsForManifest(manifestPath);
    writeConductorControl(paths.controlPath, { halt: { reason: "bad clock", requestedAt: "not-an-iso-time" } });
    const daemon = startDaemon({ manifestPath, store: new FakeConductorStore(datasetWithFleet()), spawnLane: makeSpawnLane([]) });

    await flushDaemonMicrotasks();
    await vi.advanceTimersByTimeAsync(100);
    await flushDaemonMicrotasks();

    expect(readConductorControl(paths.controlPath).halt).toMatchObject({ disposition: "ignored:unparseable" });
    expect(journalEntries(paths.journalPath)).toContainEqual(expect.objectContaining({
      kind: "event",
      event: expect.objectContaining({ kind: "halt-ignored", disposition: "ignored:unparseable" })
    }));
    await stopDaemon(daemon);
  });

  it("debounces realtime nudges only for conductor-relevant tables", async () => {
    let broadcastHandler: ((message: { payload?: unknown }) => void) | undefined;
    const channel = {
      on: vi.fn((type: "broadcast", filter: { event: string }, callback: (message: { payload?: unknown }) => void) => {
        broadcastHandler = callback;
        return channel;
      }),
      subscribe: vi.fn(() => channel)
    };
    const realtimeClient: RealtimeClientLike = {
      channel: vi.fn(() => channel),
      removeChannel: vi.fn()
    };
    const manifestPath = join(root, "manifest.json");
    writeManifest(manifestPath);
    const store = new FakeConductorStore(datasetWithFleet());
    const daemon = startDaemon({
      manifestPath,
      store,
      spawnLane: makeSpawnLane([]),
      realtimeClient,
      policy: basePolicy({ pollFallbackSeconds: 60 }),
      intervals: { controlPollMs: 10_000 }
    });

    try {
      await flushDaemonMicrotasks();
      expect(store.refreshCalls).toHaveLength(1);
      expect(realtimeClient.channel).toHaveBeenCalledWith(`hub:workspace:${WS}`, { config: { private: true } });

      broadcastHandler?.({ payload: { table: "memories" } });
      await vi.advanceTimersByTimeAsync(100);
      expect(store.refreshCalls).toHaveLength(1);

      broadcastHandler?.({ payload: { table: "run_events" } });
      await vi.advanceTimersByTimeAsync(99);
      expect(store.refreshCalls).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(1);
      await flushDaemonMicrotasks();
      expect(store.refreshCalls).toHaveLength(2);
    } finally {
      await stopDaemon(daemon);
    }
  });

  it("resumes from journal without duplicate meta and reconciles spawn-pending lanes", async () => {
    const manifestPath = join(root, "manifest.json");
    writeManifest(manifestPath);
    const dataset = datasetWithFleet({
      tasks: [taskRow("task-a", "run-a", { createdAt: T0 }), taskRow("task-b", "run-b", { createdAt: T2, updatedAt: T2 })]
    });
    const store = new FakeConductorStore(dataset);
    const firstSpawnCalls: string[] = [];
    let crashOnLaneARespawn = true;
    const crashingSpawn = (manifest: FleetManifest, laneId: string): FleetManifest => {
      const laneACalls = firstSpawnCalls.filter((item) => item === "lane-a").length;
      if (laneId === "lane-a" && laneACalls >= 1 && crashOnLaneARespawn) {
        daemonSignalListener("SIGTERM")?.();
        throw new Error("simulated crash after stall journal");
      }
      firstSpawnCalls.push(laneId);
      return makeSpawnLane([])(manifest, laneId);
    };
    const crashed = startDaemon({
      manifestPath,
      store,
      spawnLane: crashingSpawn,
      policy: basePolicy({ checkinTimeoutMinutes: 1 })
    });

    await expect(crashed).resolves.toMatchObject({ interrupted: true });
    expect(readConductorAttentionSnapshot(conductorPathsForManifest(manifestPath).journalPath).state?.lanes["lane-a"]?.status).toBe("spawn-pending");

    crashOnLaneARespawn = false;
    const taskA = dataset.workflowTasks.find((task) => task.id === "task-a")!;
    taskA.createdAt = T3;
    taskA.updatedAt = T3;
    const taskB = dataset.workflowTasks.find((task) => task.id === "task-b")!;
    taskB.createdAt = T3;
    taskB.updatedAt = T3;
    vi.setSystemTime(new Date(T3));
    const resumeStore = new FakeConductorStore(dataset);
    const resumeSpawnCalls: string[] = [];
    const resumed = startDaemon({
      manifestPath,
      store: resumeStore,
      spawnLane: makeSpawnLane(resumeSpawnCalls),
      inspectLaneProcess: () => processInspection("dead"),
      resume: true,
      policy: basePolicy({ checkinTimeoutMinutes: 1 })
    });

    try {
      await flushDaemonMicrotasks();
      expect(resumeSpawnCalls).toEqual(["lane-a"]);
      const entries = journalEntries(conductorPathsForManifest(manifestPath).journalPath);
      expect(entries.filter((entry) => entry.kind === "meta")).toHaveLength(1);
      expect(readConductorAttentionSnapshot(conductorPathsForManifest(manifestPath).journalPath).state?.lanes["lane-a"]?.status).toBe("spawned");
    } finally {
      await stopDaemon(resumed);
    }
  });

  it("SIGTERM returns interrupted, keeps the journal resumable, and does not write finish", async () => {
    const manifestPath = join(root, "manifest.json");
    writeManifest(manifestPath);
    const store = new FakeConductorStore(datasetWithFleet());
    const daemon = startDaemon({ manifestPath, store, spawnLane: makeSpawnLane([]) });

    await flushDaemonMicrotasks();
    const listener = daemonSignalListener("SIGTERM");
    expect(listener).toBeDefined();
    listener?.();
    await expect(daemon).resolves.toEqual({ interrupted: true, journalPath: conductorPathsForManifest(manifestPath).journalPath });
    expect(isDaemonLive(conductorPathsForManifest(manifestPath).pidPath, new Date(T2))).toBe(false);
    const entries = journalEntries(conductorPathsForManifest(manifestPath).journalPath);
    expect(entries.some((entry) => entry.kind === "effect" && entry.effect.kind === "finish")).toBe(false);
  });
});

// Integration-hardening pins (conductor-v2 P0 integration pass): the control
// poll must stay on local fs, and a transiently-throwing hub refresh must not
// kill the daemon — the documented store_hydration_failed class retries on the
// next tick instead of becoming an unhandled rejection.
describe("integration hardening", () => {
  it("control polling stays local — zero hub refreshes until a NEW halt request lands", async () => {
    const manifestPath = join(root, "manifest.json");
    writeManifest(manifestPath, [
      { status: "spawned", pid: 90_001, spawnedAt: T1 },
      { status: "spawned", pid: 90_002, spawnedAt: T1 }
    ]);
    const store = new FakeConductorStore(datasetWithFleet());
    const daemon = startDaemon({
      manifestPath,
      store,
      policy: basePolicy({ pollFallbackSeconds: 600 }),
      spawnLane: makeSpawnLane([]),
      intervals: { livenessMs: 600_000 }
    });
    await flushDaemonMicrotasks();
    const baseline = store.refreshCalls.length;
    expect(baseline).toBeGreaterThan(0);

    // 40 control ticks with no halt file: not one hub refresh.
    await vi.advanceTimersByTimeAsync(2_000);
    expect(store.refreshCalls.length).toBe(baseline);

    // Settle both lanes first so the halt-triggered cycle finishes the fleet.
    // The initial cycle advanced the watch cursor to the fake now — completions
    // count only strictly past it, so settle at the (advanced) current time.
    const settleAt = new Date(Date.now() + 1_000).toISOString();
    completeTask(store, "task-a", settleAt);
    completeTask(store, "task-b", settleAt);
    const paths = conductorPathsForManifest(manifestPath);
    writeConductorControl(paths.controlPath, {
      halt: { reason: "operator stop", requestedAt: new Date().toISOString() }
    });
    await vi.advanceTimersByTimeAsync(300);
    expect(store.refreshCalls.length).toBeGreaterThan(baseline);
    const result = await daemon;
    expect(result.outcome).toBe("halted");
  });

  it("journals halt within bounded control ticks while a hub refresh is still blocked", async () => {
    class SlowRefreshStore extends FakeConductorStore {
      blockRefresh = false;
      releaseRefresh: (() => void) | undefined;

      override async refresh(input: { workspaceId?: string; projectId?: string } = {}): Promise<unknown> {
        if (!this.blockRefresh) return await super.refresh(input);
        this.refreshCalls.push(input);
        return await new Promise<unknown>((resolve) => {
          this.releaseRefresh = () => resolve(this.snapshot());
        });
      }
    }

    const manifestPath = join(root, "manifest.json");
    writeManifest(manifestPath, [
      { status: "spawned", pid: process.pid, spawnedAt: T1 },
      { status: "spawned", pid: process.pid, spawnedAt: T1 }
    ]);
    const store = new SlowRefreshStore(datasetWithFleet());
    const daemon = startDaemon({
      manifestPath,
      store,
      policy: basePolicy({ pollFallbackSeconds: 1 }),
      spawnLane: makeSpawnLane([]),
      intervals: { controlPollMs: 50, livenessMs: 600_000 }
    });

    try {
      await flushDaemonMicrotasks();
      store.blockRefresh = true;
      await vi.advanceTimersByTimeAsync(1_100);
      await flushDaemonMicrotasks();
      expect(store.releaseRefresh).toBeTypeOf("function");

      const paths = conductorPathsForManifest(manifestPath);
      writeConductorControl(paths.controlPath, {
        halt: { reason: "operator stop under saturation", requestedAt: T3 }
      });
      await vi.advanceTimersByTimeAsync(150);
      await flushDaemonMicrotasks();

      expect(journalEntries(paths.journalPath)).toContainEqual(expect.objectContaining({
        kind: "event",
        event: expect.objectContaining({
          kind: "halt-requested",
          at: T3,
          reason: "operator stop under saturation"
        })
      }));
    } finally {
      store.blockRefresh = false;
      store.releaseRefresh?.();
      await flushDaemonMicrotasks();
      await stopDaemon(daemon);
    }
  });

  it("a throwing hub refresh is contained — the daemon survives and the next tick completes the fleet", async () => {
    class FlakyStore extends FakeConductorStore {
      failNext = 0;
      override async refresh(input: { workspaceId?: string; projectId?: string } = {}): Promise<unknown> {
        if (this.failNext > 0) {
          this.failNext -= 1;
          throw new Error("store_hydration_failed: workflow_tasks select timeout");
        }
        return await super.refresh(input);
      }
    }
    const manifestPath = join(root, "manifest.json");
    writeManifest(manifestPath, [
      { status: "spawned", pid: 90_001, spawnedAt: T1 },
      { status: "spawned", pid: 90_002, spawnedAt: T1 }
    ]);
    const store = new FlakyStore(datasetWithFleet());
    store.failNext = 1;
    const spawnLane = makeSpawnLane([]);
    const stderrWrites: string[] = [];
    const stderrSpy = vi.spyOn(process.stderr, "write").mockImplementation(((chunk: unknown) => {
      stderrWrites.push(String(chunk));
      return true;
    }) as typeof process.stderr.write);
    try {
      const daemon = startDaemon({
        manifestPath,
        store,
        policy: basePolicy({ pollFallbackSeconds: 1 }),
        spawnLane,
        intervals: { livenessMs: 600_000 }
      });
      await flushDaemonMicrotasks();
      expect(stderrWrites.join("")).toMatch(/cycle failed \(retrying next tick\).*store_hydration_failed/);

      const settleAt = new Date(Date.now() + 1_000).toISOString();
      completeTask(store, "task-a", settleAt);
      completeTask(store, "task-b", settleAt);
      await vi.advanceTimersByTimeAsync(1_200);
      const result = await daemon;
      expect(result.outcome).toBe("completed");
      expect(isDaemonLive(conductorPathsForManifest(manifestPath).pidPath)).toBe(false);
    } finally {
      stderrSpy.mockRestore();
    }
  });
});

// Reviewer findings (lane-1 code-review, conductor-v2 P0): answers must not be
// journaled durable before flush proves it, and resume must un-strand a
// spawn-pending lane whose process survived the crash.
describe("reviewer-finding regressions", () => {
  it("a failing flush converts pending answers to answer-failed — replay never believes a lost answer", async () => {
    class FlushFailStore extends FakeConductorStore {
      failFlushes = 0;
      override async flush(): Promise<void> {
        if (this.failFlushes > 0) {
          this.failFlushes -= 1;
          throw new Error("delegation_messages upsert failed: simulated outage");
        }
        await super.flush();
      }
    }
    const manifestPath = join(root, "manifest.json");
    writeManifest(manifestPath, [
      { status: "spawned", pid: 90_001, spawnedAt: T1 },
      { status: "spawned", pid: 90_002, spawnedAt: T1 }
    ]);
    const question = questionRow("q-flush", "task-a", "run-a", "use combined tree?");
    const store = new FlushFailStore(datasetWithFleet({ messages: [question] }));
    store.failFlushes = 2; // startup flush (contained) + the answer cycle flush
    const stderrSpy = vi.spyOn(process.stderr, "write").mockImplementation((() => true) as typeof process.stderr.write);
    try {
      const daemon = startDaemon({
        manifestPath,
        store,
        policy: basePolicy({
          pollFallbackSeconds: 600,
          answers: [{ questionEquals: "use combined tree?", answer: "yes" }]
        }),
        spawnLane: makeSpawnLane([]),
        intervals: { livenessMs: 600_000 }
      });
      await flushDaemonMicrotasks();

      // The store call happened, but durability failed at flush: the journal must
      // carry answer-failed (never answer-posted) and escalate answer-error.
      expect(store.answerInputs).toHaveLength(1);
      const kinds = journalEntries(conductorPathsForManifest(manifestPath).journalPath)
        .filter((entry): entry is Extract<ConductorJournalEntry, { kind: "event" }> => entry.kind === "event")
        .map((entry) => entry.event.kind);
      expect(kinds).toContain("answer-failed");
      expect(kinds).not.toContain("answer-posted");
      const snapshot = readConductorAttentionSnapshot(conductorPathsForManifest(manifestPath).journalPath);
      expect(snapshot.openAttention.map((item) => item.kind)).toContain("answer-error");

      const result = await stopDaemon(daemon);
      expect(result?.interrupted).toBe(true);
    } finally {
      stderrSpy.mockRestore();
    }
  });

  it("resume reconciles a spawn-pending lane whose process survived the crash", async () => {
    const manifestPath = join(root, "manifest.json");
    // lane-a: respawned pre-crash, pid alive (this test process); journal never
    // got the lane-spawned line. lane-b: already spawned normally.
    writeManifest(manifestPath, [
      { status: "spawned", pid: process.pid, spawnedAt: T1, respawnCount: 1 },
      { status: "spawned", pid: 90_002, spawnedAt: T1 }
    ]);
    const paths = conductorPathsForManifest(manifestPath);
    const policy = basePolicy({ pollFallbackSeconds: 600 });
    appendConductorJournalEntry(paths.journalPath, {
      v: 1,
      kind: "meta",
      at: T0,
      group: { fanOutGroupId: FANOUT, workspaceId: WS, projectId: PROJECT, actorId: ACTOR, surface: SURFACE, parentRunId: "run-parent" },
      policy,
      manifestPath: paths.manifestPath
    });
    const register: ConductorJournalEntry = {
      v: 1,
      kind: "event",
      at: T0,
      event: {
        kind: "lanes-registered",
        at: T0,
        lanes: [
          { laneId: "lane-a", taskId: "task-a", runId: "run-a" },
          { laneId: "lane-b", taskId: "task-b", runId: "run-b" }
        ]
      }
    };
    appendConductorJournalEntry(paths.journalPath, register);
    appendConductorJournalEntry(paths.journalPath, {
      v: 1,
      kind: "event",
      at: T1,
      event: { kind: "lane-spawned", at: T1, laneId: "lane-b", pid: 90_002 }
    });
    // The stall that requested lane-a's respawn — reducer leaves it spawn-pending.
    appendConductorJournalEntry(paths.journalPath, {
      v: 1,
      kind: "event",
      at: T1,
      event: { kind: "stall", at: T1, taskId: "task-a", stallKind: "never-checked-in", stalledSince: T0 }
    });

    const spawnCalls: string[] = [];
    const store = new FakeConductorStore(datasetWithFleet());
    const daemon = startDaemon({
      manifestPath,
      store,
      policy,
      resume: true,
      spawnLane: makeSpawnLane(spawnCalls),
      intervals: { livenessMs: 600_000 }
    });
    await flushDaemonMicrotasks();

    // No respawn (the pid is alive) — the missing lane-spawned is reconciled in.
    expect(spawnCalls).toEqual([]);
    const snapshot = readConductorAttentionSnapshot(paths.journalPath);
    expect(snapshot.state?.lanes["lane-a"]).toMatchObject({ status: "spawned", respawnCount: 1, spawnedAt: T1 });
    expect(journalEntries(paths.journalPath)).toContainEqual(expect.objectContaining({
      kind: "event",
      at: T1,
      event: expect.objectContaining({ kind: "lane-spawned", laneId: "lane-a", at: T1 })
    }));

    const result = await stopDaemon(daemon);
    expect(result?.interrupted).toBe(true);
  });

  it("resumes over a journal whose tail line was truncated mid-write", async () => {
    const manifestPath = join(root, "torn-journal", "manifest.json");
    writeManifest(manifestPath, [
      { status: "spawned", pid: 71_001, spawnedAt: T1 },
      { status: "spawned", pid: 71_002, spawnedAt: T1 }
    ]);
    const paths = conductorPathsForManifest(manifestPath);
    const policy = basePolicy({ pollFallbackSeconds: 600 });
    appendConductorJournalEntry(paths.journalPath, {
      v: 1,
      kind: "meta",
      at: T0,
      group: { fanOutGroupId: FANOUT, workspaceId: WS, projectId: PROJECT, actorId: ACTOR, surface: SURFACE },
      policy,
      manifestPath: paths.manifestPath
    });
    appendConductorJournalEntry(paths.journalPath, {
      v: 1,
      kind: "event",
      at: T0,
      event: {
        kind: "lanes-registered",
        at: T0,
        lanes: [
          { laneId: "lane-a", taskId: "task-a" },
          { laneId: "lane-b", taskId: "task-b" }
        ]
      }
    });
    appendConductorJournalEntry(paths.journalPath, {
      v: 1,
      kind: "event",
      at: T1,
      event: { kind: "lane-spawned", at: T1, laneId: "lane-a", pid: 71_001 }
    });
    const tornEntry = encodeConductorJournalEntry({
      v: 1,
      kind: "event",
      at: T1,
      event: { kind: "lane-spawned", at: T1, laneId: "lane-b", pid: 71_002 }
    });
    const torn = tornEntry.slice(0, Math.floor(tornEntry.length / 2));
    appendFileSync(paths.journalPath, torn, "utf8");
    expect(readConductorAttentionSnapshot(paths.journalPath).warnings)
      .toContainEqual(expect.stringMatching(/corrupt tail line ignored/));

    const spawnCalls: string[] = [];
    const daemon = startDaemon({
      manifestPath,
      store: new FakeConductorStore(datasetWithFleet()),
      policy,
      resume: true,
      inspectLaneProcess: () => processInspection("owned"),
      spawnLane: makeSpawnLane(spawnCalls),
      intervals: { livenessMs: 600_000 }
    });
    await flushDaemonMicrotasks();

    expect(spawnCalls).toEqual([]);
    expect(journalEntries(paths.journalPath)).toContainEqual(expect.objectContaining({
      kind: "event",
      event: expect.objectContaining({ kind: "lane-spawned", laneId: "lane-b", pid: 71_002 })
    }));
    const journalText = readFileSync(paths.journalPath, "utf8");
    expect(journalText).toContain(torn);
    const meaningfulLines = journalText.split("\n").filter((line) => line.length > 0);
    const tornLineIndex = meaningfulLines.indexOf(torn);
    expect(tornLineIndex).toBeGreaterThanOrEqual(0);
    expect(decodeConductorJournalLine(meaningfulLines[tornLineIndex + 1]!)).toMatchObject({
      kind: "generation",
      generation: 1
    });
    expect(meaningfulLines.slice(tornLineIndex + 2).map(decodeConductorJournalLine)).toContainEqual(
      expect.objectContaining({
        kind: "event",
        event: expect.objectContaining({ kind: "lane-spawned", laneId: "lane-b" })
      })
    );
    expect(readConductorAttentionSnapshot(paths.journalPath).warnings)
      .toContainEqual(expect.stringMatching(/corrupt line ignored/));

    const result = await stopDaemon(daemon);
    expect(result?.interrupted).toBe(true);
  });

  it("refuses a terminal resume without acquiring the driver lock or sweeping lanes", async () => {
    const manifestPath = join(root, "terminal-resume", "manifest.json");
    writeManifest(manifestPath, [
      { status: "spawned", pid: 71_001, spawnedAt: T1 },
      { status: "spawned", pid: 71_002, spawnedAt: T1 }
    ]);
    const paths = conductorPathsForManifest(manifestPath);
    const policy = basePolicy({ pollFallbackSeconds: 600 });
    appendTerminalJournal(manifestPath, policy);
    const terminateLaneProcesses = vi.fn(() => ({ termSignaled: 0, killSignaled: 0, survivors: 0 }));
    const inspectLaneProcess = vi.fn(() => {
      expect(existsSync(paths.pidPath)).toBe(false);
      return processInspection("owned");
    });

    const result = await startDaemon({
      manifestPath,
      store: new FakeConductorStore(datasetWithFleet()),
      policy,
      resume: true,
      inspectLaneProcess,
      terminateLaneProcesses
    });

    expect(result).toMatchObject({
      resumed: false,
      reason: expect.stringMatching(/journal is terminal.*completed/),
      generation: 1,
      lanes: { owned: 2, dead: 0, unknown: 0 },
      next: expect.stringMatching(/fleet resume .*--cleanup/),
      journalPath: paths.journalPath
    });
    expect(terminateLaneProcesses).not.toHaveBeenCalled();
    expect(existsSync(paths.pidPath)).toBe(false);
    expect(readFleetManifest(manifestPath).lanes).toEqual([
      expect.objectContaining({ laneId: "lane-a", status: "settled", settledAt: T1, runStatus: "succeeded" }),
      expect.objectContaining({ laneId: "lane-b", status: "settled", settledAt: T1, runStatus: "succeeded" })
    ]);
  });

  it("sweeps a terminal journal under conductor.cleanup.pid and never conductor.pid", async () => {
    const manifestPath = join(root, "terminal-cleanup", "manifest.json");
    writeManifest(manifestPath, [
      { status: "spawned", pid: 71_001, spawnedAt: T1 },
      { status: "spawned", pid: 71_002, spawnedAt: T1 }
    ]);
    const paths = conductorPathsForManifest(manifestPath);
    const policy = basePolicy({ pollFallbackSeconds: 600 });
    appendTerminalJournal(manifestPath, policy);
    const terminateLaneProcesses = vi.fn((pids: number[]) => {
      expect(existsSync(paths.cleanupPidPath)).toBe(true);
      expect(existsSync(paths.pidPath)).toBe(false);
      return { termSignaled: pids.length, killSignaled: 0, survivors: 0 };
    });

    const result = await startDaemon({
      manifestPath,
      store: new FakeConductorStore(datasetWithFleet()),
      policy,
      resume: true,
      cleanup: true,
      inspectLaneProcess: () => processInspection("owned"),
      laneWorktreeDirty: () => false,
      terminateLaneProcesses
    });

    expect(result).toMatchObject({ resumed: false, cleanup: "completed" });
    expect(terminateLaneProcesses).toHaveBeenCalledWith([71_001, 71_002]);
    expect(existsSync(paths.pidPath)).toBe(false);
    expect(existsSync(paths.cleanupPidPath)).toBe(false);
    // The sweep signalled real processes, so it owes the journal a receipt.
    expect(journalEntries(paths.journalPath)).toContainEqual({
      v: 1,
      kind: "effect-result",
      at: expect.any(String),
      effectKind: "finish",
      ok: true,
      detail: "terminal cleanup: term=2 kill=0 survivors=0 unknown=0 dirty-withheld=0"
    });
  });

  it("records survivors, unknown ownership, and withheld dirty lanes in the cleanup sweep receipt", async () => {
    const manifestPath = join(root, "terminal-cleanup-pending", "manifest.json");
    writeManifest(manifestPath, [
      { status: "spawned", pid: 72_001, spawnedAt: T1 },
      { status: "spawned", pid: 72_002, spawnedAt: T1 },
      { status: "spawned", pid: 72_003, spawnedAt: T1 }
    ]);
    const paths = conductorPathsForManifest(manifestPath);
    const policy = basePolicy({ pollFallbackSeconds: 600 });
    appendTerminalJournal(manifestPath, policy);

    const result = await startDaemon({
      manifestPath,
      store: new FakeConductorStore(datasetWithFleet()),
      policy,
      resume: true,
      cleanup: true,
      // lane-a owned and clean (terminable), lane-b owned but dirty (withheld),
      // lane-c ownership unknown (never signalled).
      inspectLaneProcess: (lane) => processInspection(lane.laneId === "lane-c" ? "unknown" : "owned"),
      laneWorktreeDirty: (lane) => lane.laneId === "lane-b",
      terminateLaneProcesses: () => ({ termSignaled: 1, killSignaled: 1, survivors: 1 })
    });

    expect(result).toMatchObject({ resumed: false, cleanup: "pending", cleanupPendingSurvivors: 3 });
    expect(journalEntries(paths.journalPath)).toContainEqual({
      v: 1,
      kind: "effect-result",
      at: expect.any(String),
      effectKind: "finish",
      ok: false,
      detail: "terminal cleanup: term=1 kill=1 survivors=1 unknown=1 dirty-withheld=1"
    });
  });

  it("writes no cleanup receipt when the sweep never ran", async () => {
    const manifestPath = join(root, "terminal-no-cleanup", "manifest.json");
    writeManifest(manifestPath, [
      { status: "spawned", pid: 73_001, spawnedAt: T1 },
      { status: "spawned", pid: 73_002, spawnedAt: T1 }
    ]);
    const paths = conductorPathsForManifest(manifestPath);
    const policy = basePolicy({ pollFallbackSeconds: 600 });
    appendTerminalJournal(manifestPath, policy);
    const before = journalEntries(paths.journalPath).length;

    // Terminal report WITHOUT --cleanup: nothing is signalled, so nothing is
    // recorded — an effect-result must never describe an effect that never ran.
    const result = await startDaemon({
      manifestPath,
      store: new FakeConductorStore(datasetWithFleet()),
      policy,
      resume: true,
      inspectLaneProcess: () => processInspection("owned")
    });

    expect(result).toMatchObject({ resumed: false });
    expect(result).not.toHaveProperty("cleanup");
    expect(journalEntries(paths.journalPath)).toHaveLength(before);
  });

  it("declines a concurrent terminal cleanup pass instead of racing it", async () => {
    const manifestPath = join(root, "terminal-cleanup-race", "manifest.json");
    writeManifest(manifestPath, [
      { status: "spawned", pid: 71_001, spawnedAt: T1 },
      { status: "spawned", pid: 71_002, spawnedAt: T1 }
    ]);
    const paths = conductorPathsForManifest(manifestPath);
    const policy = basePolicy({ pollFallbackSeconds: 600 });
    appendTerminalJournal(manifestPath, policy);
    const held = acquireDaemonLock(paths.cleanupPidPath, new Date(T2));
    const terminateLaneProcesses = vi.fn(() => ({ termSignaled: 0, killSignaled: 0, survivors: 0 }));
    try {
      const result = await startDaemon({
        manifestPath,
        store: new FakeConductorStore(datasetWithFleet()),
        policy,
        resume: true,
        cleanup: true,
        inspectLaneProcess: () => processInspection("owned"),
        terminateLaneProcesses
      });

      expect(result).toMatchObject({ resumed: false, cleanup: "skipped", reason: "another cleanup pass is running" });
      expect(terminateLaneProcesses).not.toHaveBeenCalled();
      expect(existsSync(paths.pidPath)).toBe(false);
    } finally {
      releaseDaemonLock(paths.cleanupPidPath, held!.startedAt);
    }
  });

  it("reclassifies journal tail changes after taking the driver lock", async () => {
    const manifestPath = join(root, "startup-reclassify", "manifest.json");
    writeManifest(manifestPath);
    const paths = conductorPathsForManifest(manifestPath);
    const policy = basePolicy({ pollFallbackSeconds: 600 });
    appendConductorJournalEntry(paths.journalPath, {
      v: 1,
      kind: "meta",
      at: T0,
      group: { fanOutGroupId: FANOUT, workspaceId: WS, projectId: PROJECT, actorId: ACTOR, surface: SURFACE },
      policy,
      manifestPath: paths.manifestPath
    });
    appendConductorJournalEntry(paths.journalPath, {
      v: 1,
      kind: "event",
      at: T0,
      event: {
        kind: "lanes-registered",
        at: T0,
        lanes: [
          { laneId: "lane-a", taskId: "task-a" },
          { laneId: "lane-b", taskId: "task-b" }
        ]
      }
    });

    await expect(startDaemon({
      manifestPath,
      store: new FakeConductorStore(datasetWithFleet()),
      policy,
      resume: true,
      afterClassify: () => {
        for (const taskId of ["task-a", "task-b"]) {
          appendConductorJournalEntry(paths.journalPath, {
            v: 1,
            kind: "event",
            at: T1,
            event: { kind: "completion", at: T1, taskId, runStatus: "succeeded" }
          });
        }
      }
    })).rejects.toThrow(/classification changed from work-resume to no-work-terminal/);
    expect(existsSync(paths.pidPath)).toBe(false);
  });
});

describe("lane assignment guard", () => {
  it("warns loudly when manifest lanes lack assignedActorId — their questions cannot route", async () => {
    const manifestPath = join(root, "manifest.json");
    writeManifest(manifestPath, [
      { status: "spawned", pid: 90_001, spawnedAt: T1 },
      { status: "spawned", pid: 90_002, spawnedAt: T1, assignedActorId: DELEGATE }
    ]);
    const stderrWrites: string[] = [];
    const stderrSpy = vi.spyOn(process.stderr, "write").mockImplementation(((chunk: unknown) => {
      stderrWrites.push(String(chunk));
      return true;
    }) as typeof process.stderr.write);
    try {
      const daemon = startDaemon({
        manifestPath,
        store: new FakeConductorStore(datasetWithFleet()),
        policy: basePolicy({ pollFallbackSeconds: 600 }),
        spawnLane: makeSpawnLane([]),
        intervals: { livenessMs: 600_000 }
      });
      await flushDaemonMicrotasks();
      expect(stderrWrites.join("")).toMatch(/lanes without assignedActorId \(lane-a\).*questions cannot reach the conductor/);
      await stopDaemon(daemon);
    } finally {
      stderrSpy.mockRestore();
    }
  });
});

// launch-without-provision rake (flywheel + routing-last-mile): a fresh `fleet run`
// whose lanes were never provisioned must NOT spawn straight into worktree-missing
// and quarantine every lane. It provisions the missing worktree, or refuses loudly.
describe("missing-worktree provision-or-refuse at fresh start", () => {
  it("provisions a missing lane worktree before spawning instead of quarantining it", async () => {
    const manifestPath = join(root, "manifest.json");
    writeManifest(manifestPath, [
      { setupCommands: ["git worktree add --detach /tmp/lane-a HEAD"] },
      { setupCommands: ["git worktree add --detach /tmp/lane-b HEAD"] }
    ]);
    const store = new FakeConductorStore(datasetWithFleet());
    const spawnCalls: string[] = [];
    const provisioned = new Set<string>();
    const daemon = startDaemon({
      manifestPath,
      store,
      spawnLane: makeSpawnLane(spawnCalls),
      laneWorktreeMissing: (lane) => !provisioned.has(lane.laneId),
      provisionLaneWorktree: (lane) => {
        provisioned.add(lane.laneId);
      }
    });

    try {
      await flushDaemonMicrotasks();
      expect([...provisioned].sort()).toEqual(["lane-a", "lane-b"]);
      expect(spawnCalls).toEqual(["lane-a", "lane-b"]);
      const attention = readConductorAttentionSnapshot(conductorPathsForManifest(manifestPath).journalPath);
      expect(attention.openAttention).not.toContainEqual(expect.objectContaining({ kind: "quarantined" }));
    } finally {
      await stopDaemon(daemon);
    }
  });

  it("patches a runtime recorded at provisioning into that lane on disk without clobbering concurrent manifest edits", async () => {
    const manifestPath = join(root, "manifest.json");
    writeManifest(manifestPath, [
      { setupCommands: ["git worktree add --detach /tmp/lane-a HEAD"] },
      { setupCommands: ["git worktree add --detach /tmp/lane-b HEAD"] }
    ]);
    const nodeRuntime = { execPath: "/opt/serai-test-node-22/bin/node", modules: "127" };
    const store = new FakeConductorStore(datasetWithFleet());
    const spawnCalls: string[] = [];
    const provisioned = new Set<string>();
    const daemon = startDaemon({
      manifestPath,
      store,
      spawnLane: makeSpawnLane(spawnCalls),
      laneWorktreeMissing: (lane) => !provisioned.has(lane.laneId),
      provisionLaneWorktree: (lane) => {
        provisioned.add(lane.laneId);
        if (lane.laneId !== "lane-a") return;
        lane.nodeRuntime = nodeRuntime;
        // Another writer (a `hub fleet` verb) edits a different lane under the manifest lock
        // while lane-a is provisioning.
        mutateFleetManifest(manifestPath, (current) => ({
          ...current,
          lanes: current.lanes.map((item) => item.laneId === "lane-b" ? { ...item, title: "edited on disk mid-provision" } : item)
        }));
      }
    });

    try {
      await flushDaemonMicrotasks();
      expect(spawnCalls).toEqual(["lane-a", "lane-b"]);
      const onDisk = readFleetManifest(manifestPath);
      expect(onDisk.lanes.find((lane) => lane.laneId === "lane-a")?.nodeRuntime).toEqual(nodeRuntime);
      expect(onDisk.lanes.find((lane) => lane.laneId === "lane-b")?.nodeRuntime).toBeUndefined();
      expect(onDisk.lanes.find((lane) => lane.laneId === "lane-b")?.title).toBe("edited on disk mid-provision");
    } finally {
      await stopDaemon(daemon);
    }
  });

  it("refuses to start on a missing worktree when provisioning is disabled, leaving no journal to block a re-run", async () => {
    const manifestPath = join(root, "manifest.json");
    writeManifest(manifestPath);
    const store = new FakeConductorStore(datasetWithFleet());
    const spawnCalls: string[] = [];

    await expect(startDaemon({
      manifestPath,
      store,
      spawnLane: makeSpawnLane(spawnCalls),
      laneWorktreeMissing: () => true,
      provisionMissingWorktrees: false
    })).rejects.toThrow(/lane lane-a cannot spawn: worktree missing.*provision first/);

    // No silent quarantine, no spawn, and — critically — no journal, so a corrected
    // re-run is not blocked by the "journal already exists" fresh-start guard.
    expect(spawnCalls).toEqual([]);
    expect(existsSync(conductorPathsForManifest(manifestPath).journalPath)).toBe(false);
  });
});

// sticky-quarantine rake (routing-last-mile): a manifest that persists a
// worktree-missing failure must be retried by the next run, not skipped forever.
describe("worktree-missing quarantine reset at fresh start", () => {
  it("resets a persisted worktree-missing failure back to spawnable and drives it", async () => {
    const manifestPath = join(root, "manifest.json");
    writeManifest(manifestPath, [
      { status: "failed", respawnCount: 1, failure: { code: "worktree-missing", message: "worktree path does not exist", expected: join(root, "lane-a") } },
      { status: "planned" }
    ]);
    const store = new FakeConductorStore(datasetWithFleet());
    const spawnCalls: string[] = [];
    const daemon = startDaemon({ manifestPath, store, spawnLane: makeSpawnLane(spawnCalls) });

    try {
      await flushDaemonMicrotasks();
      // The previously-failed lane is spawned again (not skipped), and the persisted
      // manifest reflects the reset instead of the sticky failure.
      expect(spawnCalls).toEqual(["lane-a", "lane-b"]);
      const persisted = readFleetManifest(manifestPath).lanes.find((lane) => lane.laneId === "lane-a")!;
      expect(persisted.failure).toBeUndefined();
      const attention = readConductorAttentionSnapshot(conductorPathsForManifest(manifestPath).journalPath);
      expect(attention.openAttention).not.toContainEqual(expect.objectContaining({ kind: "quarantined" }));
    } finally {
      await stopDaemon(daemon);
    }
  });
});

// halt-hang rake (routing-last-mile): `fleet halt` on a fleet whose lanes never
// spawned (or all died) must not park forever in "halting" waiting on hub tasks
// that will never settle. With no live lane process, the halt resolves at once.
describe("halt fast path with no live lane process", () => {
  it("resolves halted immediately when every lane is dead and no task ever settles", async () => {
    const manifestPath = join(root, "manifest.json");
    writeManifest(manifestPath, [
      { status: "spawned", pid: 90_001, spawnedAt: T1 },
      { status: "spawned", pid: 90_002, spawnedAt: T1 }
    ]);
    // Tasks stay non-terminal on purpose — nothing will ever settle them.
    const store = new FakeConductorStore(datasetWithFleet({
      tasks: [taskRow("task-a", "run-a", { createdAt: T0 }), taskRow("task-b", "run-b", { createdAt: T0 })]
    }));
    const daemon = startDaemon({
      manifestPath,
      store,
      spawnLane: makeSpawnLane([]),
      inspectLaneProcess: () => processInspection("dead"),
      terminateLaneProcesses: () => ({ termSignaled: 0, killSignaled: 0, survivors: 0 }),
      policy: basePolicy({ pollFallbackSeconds: 600, checkinTimeoutMinutes: 120 }),
      intervals: { controlPollMs: 50, livenessMs: 600_000 }
    });

    await flushDaemonMicrotasks();
    writeConductorControl(conductorPathsForManifest(manifestPath).controlPath, {
      halt: { reason: "operator stop, nothing alive", requestedAt: T3 }
    });
    await vi.advanceTimersByTimeAsync(300);
    await flushDaemonMicrotasks();

    await expect(daemon).resolves.toMatchObject({ outcome: "halted" });
    const paths = conductorPathsForManifest(manifestPath);
    const entries = journalEntries(paths.journalPath);
    for (const laneId of ["lane-a", "lane-b"]) {
      expect(entries).toContainEqual(expect.objectContaining({
        kind: "event",
        event: expect.objectContaining({ kind: "respawn-failed", laneId, error: "halt requested with no live lane process" })
      }));
    }
    const snapshot = readConductorAttentionSnapshot(paths.journalPath);
    expect(snapshot.finished).toBe(true);
    // Proven WITHOUT any task ever reaching a terminal status.
    expect(store.snapshot().workflowTasks.every((task) => task.status === "running")).toBe(true);
  });

  it("still waits for a live lane to settle rather than force-quarantining it on halt", async () => {
    const manifestPath = join(root, "manifest.json");
    writeManifest(manifestPath, [
      { status: "spawned", pid: 90_001, spawnedAt: T1 },
      { status: "spawned", pid: 90_002, spawnedAt: T1 }
    ]);
    const store = new FakeConductorStore(datasetWithFleet());
    const daemon = startDaemon({
      manifestPath,
      store,
      spawnLane: makeSpawnLane([]),
      inspectLaneProcess: () => processInspection("owned"), // both lanes are proven owned
      terminateLaneProcesses: () => ({ termSignaled: 0, killSignaled: 0, survivors: 0 }),
      policy: basePolicy({ pollFallbackSeconds: 600, checkinTimeoutMinutes: 120 }),
      intervals: { controlPollMs: 50, livenessMs: 600_000 }
    });

    try {
      await flushDaemonMicrotasks();
      writeConductorControl(conductorPathsForManifest(manifestPath).controlPath, {
        halt: { reason: "operator stop with live lanes", requestedAt: T3 }
      });
      await vi.advanceTimersByTimeAsync(300);
      await flushDaemonMicrotasks();

      // Live lanes are NOT force-quarantined — the halt waits for them to settle.
      const entries = journalEntries(conductorPathsForManifest(manifestPath).journalPath);
      expect(entries).not.toContainEqual(expect.objectContaining({
        kind: "event",
        event: expect.objectContaining({ kind: "respawn-failed", error: "halt requested with no live lane process" })
      }));
      const snapshot = readConductorAttentionSnapshot(conductorPathsForManifest(manifestPath).journalPath);
      expect(snapshot.finished).toBe(false);
      expect(snapshot.state?.phase).toBe("halting");
    } finally {
      await stopDaemon(daemon);
    }
  });
});

describe("boundEventsForAtomicAppend", () => {
  const gateFinished = (text: string, truncated = false): ConductorEvent => ({
    kind: "gate-finished",
    at: T1,
    laneId: "lane-a",
    exitCode: 7,
    outputTail: { text, truncated }
  });
  // Realistic seeds: UUID task/run ids and an absolute worktree path are what a
  // real registration carries, and they are why the record trips the ceiling at
  // roughly 18 lanes rather than at some implausible fleet width.
  const laneSeeds = (count: number): ConductorLaneSeed[] =>
    Array.from({ length: count }, (_unused, index) => {
      const suffix = String(index).padStart(12, "0");
      return {
        laneId: `lane-${String(index).padStart(3, "0")}`,
        taskId: `30000000-0000-4000-8000-${suffix}`,
        runId: `40000000-0000-4000-8000-${suffix}`,
        worktreePath: `/Users/operator/projects/serai/.serai/cache/fleets/fog-wide/worktrees/lane-${String(index).padStart(3, "0")}`
      };
    });
  // The payload appendConductorJournalEntry actually writes: the encoded line,
  // its newline, and the leading newline the torn-tail repair may prepend.
  const appendedBytes = (event: ConductorEvent): number =>
    Buffer.byteLength(encodeConductorJournalEntry({ v: 1, kind: "event", at: event.at, event }), "utf8") + 2;
  const allWithinBound = (events: ConductorEvent[], bound = CONDUCTOR_JOURNAL_ATOMIC_APPEND_MAX_BYTES): boolean =>
    events.every((event) => appendedBytes(event) <= bound);

  it("passes a record that already fits through untouched", () => {
    const event = gateFinished("FAIL policy-cedar.test.ts");
    expect(boundEventsForAtomicAppend(event)).toEqual([event]);
    expect(boundEventsForAtomicAppend(event)[0]).toBe(event);
  });

  it("bounds the FULL appended payload, framing included", () => {
    // Measuring only the encoded line under-counts by up to two bytes — the
    // record's own newline plus the torn-tail repair's leading one — so a
    // record could land at 4097/4098 while claiming to respect 4096.
    for (const size of [GATE_OUTPUT_TAIL_MAX_BYTES, 4_000, 4_050, 4_090]) {
      const bounded = boundEventsForAtomicAppend(gateFinished("x".repeat(size)));
      expect(allWithinBound(bounded)).toBe(true);
    }
  });

  it("shrinks a 16KB gate tail and marks it truncated", () => {
    const oversized = gateFinished("x".repeat(GATE_OUTPUT_TAIL_MAX_BYTES));
    expect(appendedBytes(oversized)).toBeGreaterThan(CONDUCTOR_JOURNAL_ATOMIC_APPEND_MAX_BYTES);

    const bounded = boundEventsForAtomicAppend(oversized);

    expect(bounded).toHaveLength(1);
    expect(allWithinBound(bounded)).toBe(true);
    expect(bounded[0]).toMatchObject({ kind: "gate-finished", laneId: "lane-a", exitCode: 7 });
    expect((bounded[0] as { outputTail?: { truncated: boolean } }).outputTail?.truncated).toBe(true);
  });

  it("keeps the END of the tail, where a gate's verdict lives", () => {
    const bounded = boundEventsForAtomicAppend(gateFinished(`${"filler ".repeat(2_000)}FINAL_VERDICT_MARKER`));
    expect((bounded[0] as { outputTail?: { text: string } }).outputTail?.text.endsWith("FINAL_VERDICT_MARKER")).toBe(true);
  });

  it("packs the tail up to the ceiling rather than to a fixed small cap", () => {
    const bounded = boundEventsForAtomicAppend(gateFinished("y".repeat(GATE_OUTPUT_TAIL_MAX_BYTES)));
    const packed = (bounded[0] as unknown as { outputTail: { text: string } }).outputTail.text;
    const oneMore = { ...bounded[0], outputTail: { text: `z${packed}`, truncated: true } } as ConductorEvent;
    expect(appendedBytes(oneMore)).toBeGreaterThan(CONDUCTOR_JOURNAL_ATOMIC_APPEND_MAX_BYTES);
  });

  it("keeps the tail when dropping it could not achieve the bound anyway", () => {
    // At a 64-byte budget the record overflows with or without the tail, so
    // destroying the operator's only gate diagnostic buys exactly nothing.
    const bounded = boundEventsForAtomicAppend(gateFinished("x".repeat(GATE_OUTPUT_TAIL_MAX_BYTES)), 64);
    expect(bounded).toHaveLength(1);
    expect(bounded[0]).toHaveProperty("outputTail");
    expect((bounded[0] as { outputTail?: { text: string } }).outputTail?.text).toHaveLength(GATE_OUTPUT_TAIL_MAX_BYTES);
  });

  it("chunks an oversized lane registration instead of truncating the lane list", () => {
    // The FIRST event every conductor writes. It trips the ceiling around 18
    // lanes, and dropping lanes here would silently un-drive them.
    const event: ConductorEvent = { kind: "lanes-registered", at: T1, lanes: laneSeeds(60) };
    expect(appendedBytes(event)).toBeGreaterThan(CONDUCTOR_JOURNAL_ATOMIC_APPEND_MAX_BYTES);

    const bounded = boundEventsForAtomicAppend(event);

    expect(bounded.length).toBeGreaterThan(1);
    expect(allWithinBound(bounded)).toBe(true);
    // The head keeps the boot->running transition; the rest merge additively.
    expect(bounded[0]!.kind).toBe("lanes-registered");
    expect(bounded.slice(1).every((chunk) => chunk.kind === "lanes-added")).toBe(true);
    // Not one lane is lost, duplicated, or reordered.
    const rebuilt = bounded.flatMap((chunk) => (chunk as { lanes: ConductorLaneSeed[] }).lanes);
    expect(rebuilt).toEqual(laneSeeds(60));
  });

  it("chunks an oversized lanes-added without promoting it back to a registration", () => {
    const bounded = boundEventsForAtomicAppend({ kind: "lanes-added", at: T1, lanes: laneSeeds(60) });
    expect(bounded.length).toBeGreaterThan(1);
    expect(bounded.every((chunk) => chunk.kind === "lanes-added")).toBe(true);
    expect(allWithinBound(bounded)).toBe(true);
  });

  it("never returns zero records — bounding shrinks, it does not drop", () => {
    // A bounding pass that returned [] would silently delete the event. Assert
    // it for every shape the function branches on, at a budget nothing can meet.
    const shapes: ConductorEvent[] = [
      gateFinished("x".repeat(GATE_OUTPUT_TAIL_MAX_BYTES)),
      { kind: "lanes-registered", at: T1, lanes: laneSeeds(30) },
      { kind: "lanes-registered", at: T1, lanes: [] },
      { kind: "respawn-failed", at: T1, laneId: "lane-a", error: "e".repeat(2_000) },
      { kind: "cursor-advanced", at: T1, sinceTime: T1 }
    ];
    for (const shape of shapes) {
      expect(boundEventsForAtomicAppend(shape, 32).length).toBeGreaterThan(0);
    }
  });

  it("bounds a record whose only unbounded field is an error string", () => {
    const event: ConductorEvent = {
      kind: "respawn-failed",
      at: T1,
      laneId: "lane-a",
      error: `LEADING_MESSAGE ${"e".repeat(GATE_OUTPUT_TAIL_MAX_BYTES)}`
    };
    const bounded = boundEventsForAtomicAppend(event);
    expect(bounded).toHaveLength(1);
    expect(allWithinBound(bounded)).toBe(true);
    // The message leads and the noise trails, so the START is what survives.
    expect((bounded[0] as { error: string }).error.startsWith("LEADING_MESSAGE ")).toBe(true);
  });

  it("bounds an oversized operator halt reason", () => {
    const bounded = boundEventsForAtomicAppend({
      kind: "halt-requested",
      at: T1,
      reason: `STOP_NOW ${"r".repeat(GATE_OUTPUT_TAIL_MAX_BYTES)}`
    });
    expect(allWithinBound(bounded)).toBe(true);
    expect((bounded[0] as { reason: string }).reason.startsWith("STOP_NOW ")).toBe(true);
  });

  it("bounds a DELEGATE-controlled question body", () => {
    // The conductor does not control this length at all — the delegate writes
    // it, and multi-KB bodies are ordinary. This is the field that makes the
    // bounded set load-bearing rather than theoretical.
    const bounded = boundEventsForAtomicAppend({
      kind: "question",
      at: T1,
      taskId: "task-a",
      messageId: "msg-1",
      body: `SHOULD I SHIP? ${"context ".repeat(1_200)}`
    });
    expect(allWithinBound(bounded)).toBe(true);
    expect((bounded[0] as { body: string }).body.startsWith("SHOULD I SHIP? ")).toBe(true);
  });

  const attentionRaised = (summary: string, tailText: string): ConductorEvent => ({
    kind: "attention-raised",
    at: T1,
    attentionKind: "gate-failed",
    subject: "lane-a",
    laneId: "lane-a",
    summary,
    outputTail: { text: tailText, truncated: false }
  });

  it("bounds an attention summary and its gate tail together", () => {
    // attention-raised overflows on BOTH fields. Measuring either one against
    // the other's full size finds no fitting length for either, so neither was
    // shrunk and the record stayed over budget.
    const bounded = boundEventsForAtomicAppend(
      attentionRaised("GATE FAILED on lane-a", `${"noise ".repeat(2_000)}LAST_LINE`)
    );
    expect(allWithinBound(bounded)).toBe(true);
    expect((bounded[0] as { summary: string }).summary).toBe("GATE FAILED on lane-a");
    // The tail keeps its END even while prose keeps its start.
    expect((bounded[0] as { outputTail?: { text: string } }).outputTail?.text.endsWith("LAST_LINE")).toBe(true);
  });

  it("spends the budget on the human-readable summary before the supporting tail", () => {
    // When the summary alone exceeds the budget there is nothing left for the
    // tail. Prose is the line an operator reads first, so it wins and the tail
    // is dropped outright rather than kept as a misleading fragment.
    const bounded = boundEventsForAtomicAppend(
      attentionRaised(`GATE FAILED ${"detail ".repeat(2_000)}`, `${"noise ".repeat(2_000)}LAST_LINE`)
    );
    expect(allWithinBound(bounded)).toBe(true);
    expect((bounded[0] as { summary: string }).summary.startsWith("GATE FAILED ")).toBe(true);
    expect((bounded[0] as { outputTail?: unknown }).outputTail).toBeUndefined();
  });

  it("replaces an oversized completion safeResult with a truncation marker", () => {
    const bounded = boundEventsForAtomicAppend({
      kind: "completion",
      at: T1,
      taskId: "task-a",
      runStatus: "succeeded",
      safeResult: { report: "z".repeat(GATE_OUTPUT_TAIL_MAX_BYTES) }
    });
    expect(allWithinBound(bounded)).toBe(true);
    // Half an object is not evidence, so it is replaced wholesale and says so.
    expect((bounded[0] as { safeResult?: Record<string, unknown> }).safeResult).toMatchObject({ truncated: true });
    expect(bounded[0]).toMatchObject({ kind: "completion", taskId: "task-a", runStatus: "succeeded" });
  });

  it("bounds the delegate question body the daemon actually journals", async () => {
    const manifestPath = join(root, "question-body-bound", "manifest.json");
    writeManifest(manifestPath);
    const paths = conductorPathsForManifest(manifestPath);
    const store = new FakeConductorStore(datasetWithFleet({
      messages: [questionRow("q-big", "task-a", "run-a", `DECIDE: ${"rationale ".repeat(1_000)}`)]
    }));

    const daemon = startDaemon({ manifestPath, store, spawnLane: makeSpawnLane([]) });
    await flushDaemonMicrotasks();
    await vi.advanceTimersByTimeAsync(200);
    await flushDaemonMicrotasks();

    for (const line of readConductorJournalLines(paths.journalPath)) {
      const writtenBytes = line.length === 0 ? 0 : Buffer.byteLength(line, "utf8") + 1;
      expect(writtenBytes).toBeLessThanOrEqual(CONDUCTOR_JOURNAL_ATOMIC_APPEND_MAX_BYTES);
    }
    const questionEntry = journalEntries(paths.journalPath).find(
      (entry) => entry.kind === "event" && entry.event.kind === "question"
    );
    expect(questionEntry).toBeDefined();
    expect((questionEntry as { event: { body: string } }).event.body.startsWith("DECIDE: ")).toBe(true);
    await stopDaemon(daemon);
  });

  it("bounds the tail the daemon actually journals for a failing gate", async () => {
    const manifestPath = join(root, "gate-tail-bound", "manifest.json");
    writeManifest(manifestPath);
    const store = new FakeConductorStore(datasetWithFleet({
      tasks: [
        taskRow("task-a", "run-a", { status: "succeeded", completedAt: T1, updatedAt: T1 }),
        taskRow("task-b", "run-b", { status: "succeeded", completedAt: T1, updatedAt: T1 })
      ]
    }));
    await expect(startDaemon({
      manifestPath,
      store,
      spawnLane: makeSpawnLane([]),
      runGate: vi.fn(async () => ({
        exitCode: 7,
        outputTail: { text: `${"noise ".repeat(4_000)}LAST_LINE`, truncated: false }
      })),
      policy: basePolicy({ gates: { "lane-a": { command: "pnpm test:lane" } } })
    })).resolves.toMatchObject({ outcome: "halted" });

    const paths = conductorPathsForManifest(manifestPath);
    for (const line of readConductorJournalLines(paths.journalPath)) {
      // +1 for the newline the append writes with every record. The written
      // payload is what has to fit, not the line the reader splits back out.
      const writtenBytes = line.length === 0 ? 0 : Buffer.byteLength(line, "utf8") + 1;
      expect(writtenBytes).toBeLessThanOrEqual(CONDUCTOR_JOURNAL_ATOMIC_APPEND_MAX_BYTES);
    }
    // The reducer folded exactly the bytes the journal holds — a replay can
    // never rebuild a wider attention item than the operator can read back.
    const snapshot = readConductorAttentionSnapshot(paths.journalPath);
    const laneTail = snapshot.state?.lanes["lane-a"]?.gate?.outputTail;
    expect(laneTail?.truncated).toBe(true);
    expect(laneTail?.text.endsWith("LAST_LINE")).toBe(true);
    expect(snapshot.openAttention).toContainEqual(
      expect.objectContaining({ kind: "gate-failed", laneId: "lane-a", outputTail: laneTail })
    );
  });

  it("chunks the lane registration of a wide fleet and still registers every lane", async () => {
    const manifestPath = join(root, "wide-fleet-registration", "manifest.json");
    // Past ~18 lanes the very first journal record a conductor writes exceeds
    // the budget. Every lane must still reach the folded state.
    const laneCount = 40;
    const laneId = (index: number): string => `lane-${String(index).padStart(3, "0")}`;
    const taskId = (index: number): string => `task-${String(index).padStart(3, "0")}`;
    const runId = (index: number): string => `run-${String(index).padStart(3, "0")}`;
    writeManifest(manifestPath, Array.from({ length: laneCount }, (_unused, index) => ({
      laneId: laneId(index),
      taskId: taskId(index),
      runId: runId(index),
      worktreePath: join(root, "wide", laneId(index)),
      status: "planned" as const
    })));
    const paths = conductorPathsForManifest(manifestPath);
    const tasks = Array.from({ length: laneCount }, (_unused, index) => taskRow(taskId(index), runId(index)));
    const store = new FakeConductorStore(datasetWithFleet({ tasks }));

    const daemon = startDaemon({
      manifestPath,
      store,
      spawnLane: makeSpawnLane([]),
      policy: basePolicy({ maxConcurrentLanes: 1, pollFallbackSeconds: 600 })
    });
    await flushDaemonMicrotasks();
    await vi.advanceTimersByTimeAsync(200);
    await flushDaemonMicrotasks();

    for (const line of readConductorJournalLines(paths.journalPath)) {
      const writtenBytes = line.length === 0 ? 0 : Buffer.byteLength(line, "utf8") + 1;
      expect(writtenBytes).toBeLessThanOrEqual(CONDUCTOR_JOURNAL_ATOMIC_APPEND_MAX_BYTES);
    }
    const registrationEvents = journalEntries(paths.journalPath).filter(
      (entry) => entry.kind === "event" && (entry.event.kind === "lanes-registered" || entry.event.kind === "lanes-added")
    );
    expect(registrationEvents.length).toBeGreaterThan(1);
    const state = readConductorAttentionSnapshot(paths.journalPath).state!;
    // Chunking is a transport detail — the folded state is still the whole fleet.
    expect(Object.keys(state.lanes)).toHaveLength(laneCount);
    expect(state.phase).not.toBe("boot");
    // ...and so is the start receipt the operator actually reads. Reporting the
    // head chunk's count would tell them a 40-lane fleet started with 15.
    const startCheckpoint = store.snapshot().runEvents.find(
      (event) => event.eventType === "CheckpointWritten" && event.title === "fleet-conductor started"
    );
    expect(startCheckpoint?.safePayload).toMatchObject({ lanes: laneCount });
    await stopDaemon(daemon);
  });

  it("recovers a lane registration torn mid-chunk: resume registers and drives every manifest lane", async () => {
    const manifestPath = join(root, "torn-registration", "manifest.json");
    const laneCount = 40;
    const laneId = (index: number): string => `lane-${String(index).padStart(3, "0")}`;
    const taskId = (index: number): string => `task-${String(index).padStart(3, "0")}`;
    const runId = (index: number): string => `run-${String(index).padStart(3, "0")}`;
    writeManifest(manifestPath, Array.from({ length: laneCount }, (_unused, index) => ({
      laneId: laneId(index),
      taskId: taskId(index),
      runId: runId(index),
      worktreePath: join(root, "torn", laneId(index)),
      status: "planned" as const
    })));
    const paths = conductorPathsForManifest(manifestPath);
    const tasks = Array.from({ length: laneCount }, (_unused, index) => taskRow(taskId(index), runId(index)));

    // Simulate a HARD crash between chunks: write only the head chunk's
    // registration into the journal, exactly what a torn multi-record append
    // leaves behind. lanes-registered is fresh-start-only, so without resume
    // reconciliation lanes 15..39 could never be registered again.
    const headChunk = Array.from({ length: 15 }, (_unused, index) => ({
      laneId: laneId(index),
      taskId: taskId(index)
    }));
    appendConductorJournalEntry(paths.journalPath, {
      v: 1,
      kind: "meta",
      at: T0,
      group: { fanOutGroupId: FANOUT, workspaceId: WS, projectId: PROJECT, actorId: ACTOR, surface: SURFACE },
      policy: basePolicy({ maxConcurrentLanes: 1, pollFallbackSeconds: 600 }),
      manifestPath: paths.manifestPath
    });
    appendConductorJournalEntry(paths.journalPath, {
      v: 1,
      kind: "event",
      at: T0,
      event: { kind: "lanes-registered", at: T0, lanes: headChunk }
    });
    // Precondition: the torn journal really does hold only the head chunk.
    expect(Object.keys(readConductorAttentionSnapshot(paths.journalPath).state!.lanes)).toHaveLength(15);

    const spawnCalls: string[] = [];
    const resumed = startDaemon({
      manifestPath,
      store: new FakeConductorStore(datasetWithFleet({ tasks })),
      resume: true,
      spawnLane: makeSpawnLane(spawnCalls),
      policy: basePolicy({ maxConcurrentLanes: 1, pollFallbackSeconds: 600 })
    });
    await flushDaemonMicrotasks();
    await vi.advanceTimersByTimeAsync(500);
    await flushDaemonMicrotasks();

    const state = readConductorAttentionSnapshot(paths.journalPath).state!;
    // 1. Every manifest lane is registered — none was silently dropped.
    expect(Object.keys(state.lanes)).toHaveLength(laneCount);
    for (let index = 0; index < laneCount; index += 1) {
      expect(state.lanes[laneId(index)]).toBeDefined();
    }
    // 2. The recovery used the additive vocabulary, not a second registration.
    expect(journalEntries(paths.journalPath).filter(
      (entry) => entry.kind === "event" && entry.event.kind === "lanes-registered"
    )).toHaveLength(1);
    expect(journalEntries(paths.journalPath).some(
      (entry) => entry.kind === "event" && entry.event.kind === "lanes-added"
    )).toBe(true);
    // 3. The recovered lanes are drivable, not inert bookkeeping: a previously
    //    missing lane reaches a spawnable status and the cap still governs.
    expect(state.lanes[laneId(39)]?.status).toBe("delegated");
    expect(spawnCalls.length).toBeGreaterThan(0);
    // 4. The fleet did NOT finish on the 15-lane subset.
    expect(state.phase).not.toBe("finished");
    expect(state.outcome).toBeUndefined();
    await stopDaemon(resumed);
  });
});

describe("boundJournalEntryForAtomicAppend", () => {
  const appendedBytes = (entry: ConductorJournalEntry): number =>
    Buffer.byteLength(encodeConductorJournalEntry(entry), "utf8") + 2;

  it("bounds effect-result detail and program-call error at the start of their evidence", () => {
    const effectResult: ConductorJournalEntry = {
      v: 1,
      kind: "effect-result",
      at: T1,
      effectKind: "record-checkpoint",
      ok: false,
      detail: `EFFECT_FAILED ${"d".repeat(GATE_OUTPUT_TAIL_MAX_BYTES)}`
    };
    const programCall: ConductorJournalEntry = {
      v: 1,
      kind: "program-call",
      at: T1,
      callIndex: 3,
      callKind: "gate",
      specHash: "a".repeat(64),
      status: "finished",
      error: `PROGRAM_FAILED ${"e".repeat(GATE_OUTPUT_TAIL_MAX_BYTES)}`
    };

    const boundedEffect = boundJournalEntryForAtomicAppend(effectResult);
    const boundedProgram = boundJournalEntryForAtomicAppend(programCall);

    expect(appendedBytes(boundedEffect)).toBeLessThanOrEqual(CONDUCTOR_JOURNAL_ATOMIC_APPEND_MAX_BYTES);
    expect(appendedBytes(boundedProgram)).toBeLessThanOrEqual(CONDUCTOR_JOURNAL_ATOMIC_APPEND_MAX_BYTES);
    expect((boundedEffect as Extract<ConductorJournalEntry, { kind: "effect-result" }>).detail)
      .toMatch(/^EFFECT_FAILED /);
    expect((boundedProgram as Extract<ConductorJournalEntry, { kind: "program-call" }>).error)
      .toMatch(/^PROGRAM_FAILED /);
  });

  it("turns an oversized structured program result into an explicit fail-closed cache error", () => {
    // The overflow lives in the PIN, not in prose: 256 pinned SHAs cannot be
    // shrunk without lying about what the lane produced, so the whole result
    // has to go. (An oversized `summary` is a different case — the sibling test
    // below proves the pin survives that one.)
    const bounded = boundJournalEntryForAtomicAppend({
      v: 1,
      kind: "program-call",
      at: T1,
      callIndex: 4,
      callKind: "lane",
      specHash: "b".repeat(64),
      status: "finished",
      result: {
        laneId: "lane-a",
        headSha: "9".repeat(40),
        commits: Array.from({ length: 256 }, (_item, index) => String(index).padStart(40, "0"))
      }
    });

    expect(appendedBytes(bounded)).toBeLessThanOrEqual(CONDUCTOR_JOURNAL_ATOMIC_APPEND_MAX_BYTES);
    expect(bounded).not.toHaveProperty("result");
    expect(bounded).toMatchObject({
      kind: "program-call",
      status: "finished",
      error: expect.stringMatching(/durable resume cache is unavailable/)
    });
  });

  it("shrinks delegate prose inside an oversized lane result instead of destroying the settlement pin", () => {
    // A torn FINISHED lane record was already benign — resume re-attaches through
    // the `started` record and repeats no side effect — so replacing the result
    // converts a recoverable crash into a hard escalate. Oversized lane results
    // are routine (uncapped summary), which is why prose shrinks first.
    const commits = ["a".repeat(40), "b".repeat(40)];
    const bounded = boundJournalEntryForAtomicAppend({
      v: 1,
      kind: "program-call",
      at: T1,
      callIndex: 6,
      callKind: "lane",
      specHash: "d".repeat(64),
      status: "finished",
      laneId: "lane-a",
      taskId: "task-a",
      result: {
        laneId: "lane-a",
        taskId: "task-a",
        claims: ["src/**"],
        laneStatus: "settled",
        runStatus: "succeeded",
        respawnCount: 0,
        headSha: "c".repeat(40),
        commits,
        quarantineReason: `QUARANTINE_HEAD ${"q".repeat(GATE_OUTPUT_TAIL_MAX_BYTES)}`,
        summary: `SUMMARY_HEAD ${"s".repeat(GATE_OUTPUT_TAIL_MAX_BYTES)}`
      }
    });

    expect(appendedBytes(bounded)).toBeLessThanOrEqual(CONDUCTOR_JOURNAL_ATOMIC_APPEND_MAX_BYTES);
    expect(bounded).not.toHaveProperty("error");
    const result = (bounded as Extract<ConductorJournalEntry, { kind: "program-call" }>).result as Record<string, unknown>;
    // The load-bearing identity + pin survive byte-for-byte.
    expect(result).toMatchObject({
      laneId: "lane-a",
      taskId: "task-a",
      claims: ["src/**"],
      laneStatus: "settled",
      runStatus: "succeeded",
      headSha: "c".repeat(40),
      commits
    });
    // The diagnosis re-grows before the delegate's prose, and both keep their head.
    expect(result.quarantineReason).toMatch(/^QUARANTINE_HEAD /);
    expect(String(result.quarantineReason).length)
      .toBeLessThan(`QUARANTINE_HEAD ${"q".repeat(GATE_OUTPUT_TAIL_MAX_BYTES)}`.length);
    // Whatever prose could not re-grow is ABSENT, never an empty string that
    // reads as "the delegate wrote nothing".
    expect(result.summary === undefined || String(result.summary).startsWith("SUMMARY_HEAD")).toBe(true);
    expect(Object.values(result)).not.toContain("");
  });

  it("never settles a bounded program-call on an empty error, which would replay as silent success", () => {
    // Reproduced by the reviewer at exactly this laneId length: nothing caps
    // laneId, so the fixed identity can fill the budget on its own and the
    // binary search settles on "". `cachedCall` tests `record.error` by
    // truthiness, so "" plus a dropped result is a FINISHED call with an
    // undefined result — the silent success the fail-closed design prevents.
    for (const laneIdLength of [3879, 3880, 3881]) {
      const bounded = boundJournalEntryForAtomicAppend({
        v: 1,
        kind: "program-call",
        at: T1,
        callIndex: 7,
        callKind: "lane",
        specHash: "e".repeat(64),
        status: "finished",
        laneId: "L".repeat(laneIdLength),
        result: { commits: ["f".repeat(40)] }
      }) as Extract<ConductorJournalEntry, { kind: "program-call" }>;

      // Either it fits with a message that still says something, or it is
      // returned unchanged and oversized — never "finished, error: '', no result".
      expect(bounded.error).not.toBe("");
      const droppedResultWithoutError = bounded.result === undefined && !bounded.error;
      expect(droppedResultWithoutError).toBe(false);
      if (appendedBytes(bounded) <= CONDUCTOR_JOURNAL_ATOMIC_APPEND_MAX_BYTES) {
        expect(String(bounded.error).length).toBeGreaterThan(0);
      } else {
        // The unchanged fallback keeps the caller's real result intact.
        expect(bounded.result).toEqual({ commits: ["f".repeat(40)] });
      }
    }
  });

  it("repairs a torn tail before appending bounded effect-result and program-call records", () => {
    const directory = join(root, "bounded-torn-tail");
    const journalPath = join(directory, "conductor.journal.jsonl");
    mkdirSync(directory);
    const torn = '{"v":1,"kind":"event","at":"torn"';
    writeFileSync(journalPath, torn, "utf8");

    appendBoundedConductorJournalEntry(journalPath, {
      v: 1,
      kind: "effect-result",
      at: T1,
      effectKind: "record-checkpoint",
      ok: false,
      detail: "d".repeat(GATE_OUTPUT_TAIL_MAX_BYTES)
    });
    appendBoundedConductorJournalEntry(journalPath, {
      v: 1,
      kind: "program-call",
      at: T2,
      callIndex: 5,
      callKind: "integrate",
      specHash: "c".repeat(64),
      status: "finished",
      result: { picked: ["p".repeat(GATE_OUTPUT_TAIL_MAX_BYTES)] }
    });

    const lines = readFileSync(journalPath, "utf8").split("\n");
    expect(lines[0]).toBe(torn);
    const appended = lines.slice(1).filter(Boolean);
    expect(appended.map(decodeConductorJournalLine)).toEqual([
      expect.objectContaining({ kind: "effect-result" }),
      expect.objectContaining({ kind: "program-call", error: expect.stringMatching(/resume cache is unavailable/) })
    ]);
    expect(appended.every(
      (line) => Buffer.byteLength(line, "utf8") + 1 <= CONDUCTOR_JOURNAL_ATOMIC_APPEND_MAX_BYTES
    )).toBe(true);
  });
});

describe("laneRunIdsRequiringResync", () => {
  const manifestWithLaneRuns = (runIds: Array<string | undefined>): Pick<FleetManifest, "lanes"> => ({
    lanes: runIds.map((runId, index) => ({
      index,
      laneId: `lane-${index}`,
      ...(runId ? { runId } : {}),
      baseCommit: "abc123",
      worktreePath: `/tmp/lane-${index}`,
      setupCommands: [],
      spawnCommand: "node noop.js",
      prompt: "p",
      model: "m",
      tier: "t",
      staggerOffsetMs: 0,
      title: `Lane ${index}`,
      laneRole: "executor",
      laneClaims: [],
      env: {},
      status: "planned",
      respawnCount: 0
    })) as FleetManifest["lanes"]
  });
  const bounds = (resyncRequired: boolean) => ({
    earliestAvailableSequence: 3,
    maxPresentSequence: 3,
    lastSequence: resyncRequired ? 9 : 3,
    sinceSequence: 2,
    truncated: resyncRequired,
    resyncRequired
  });

  it("returns nothing when the signal carried no per-run bounds", () => {
    expect(laneRunIdsRequiringResync(undefined, manifestWithLaneRuns(["run-a"]))).toEqual([]);
  });

  it("returns only the lane runs whose bounds prove a gap, sorted", () => {
    const result = laneRunIdsRequiringResync(
      { "run-b": bounds(true), "run-a": bounds(true), "run-c": bounds(false) },
      manifestWithLaneRuns(["run-a", "run-b", "run-c"])
    );
    expect(result).toEqual(["run-a", "run-b"]);
  });

  it("never re-derives a foreign run that happens to share the tick delta", () => {
    expect(laneRunIdsRequiringResync(
      { "run-foreign": bounds(true), "run-a": bounds(false) },
      manifestWithLaneRuns(["run-a"])
    )).toEqual([]);
  });

  it("ignores lanes that carry no runId at all", () => {
    expect(laneRunIdsRequiringResync({ "run-a": bounds(true) }, manifestWithLaneRuns([undefined]))).toEqual([]);
  });

  it("deduplicates lanes that share one run", () => {
    expect(laneRunIdsRequiringResync(
      { "run-a": bounds(true) },
      manifestWithLaneRuns(["run-a", "run-a"])
    )).toEqual(["run-a"]);
  });
});

describe("lane-run window continuity", () => {
  function gappedDataset(): HubDataset {
    const dataset = datasetWithFleet({
      // Durable truth says run-a reached sequence 9; the hydrated window holds
      // only sequence 3, so events 4..9 can never appear in this tick's delta.
      runEvents: [{
        ...delegateRunEvent({ id: "evt-a3", runId: "run-a", eventType: "DelegationProgressNoted", occurredAt: T1 }),
        sequence: 3
      }]
    });
    dataset.runs = dataset.runs.map((run) => run.id === "run-a" ? { ...run, lastSequence: 9 } : run);
    return dataset;
  }

  it("re-hydrates a lane run whose bounds prove lost events, once per run", async () => {
    const manifestPath = join(root, "lane-run-resync", "manifest.json");
    writeManifest(manifestPath);
    const store = new FakeConductorStore(gappedDataset());
    const stderrWrites: string[] = [];
    const stderrSpy = vi.spyOn(process.stderr, "write").mockImplementation(((chunk: unknown) => {
      stderrWrites.push(String(chunk));
      return true;
    }) as typeof process.stderr.write);
    try {
      const daemon = startDaemon({ manifestPath, store, spawnLane: makeSpawnLane([]) });
      await flushDaemonMicrotasks();
      await vi.advanceTimersByTimeAsync(2_500);
      await flushDaemonMicrotasks();

      // The delta's earliest observable sequence for run-a is 3, so the
      // conservative caller cursor is 2 — the unseen interval starts at 3.
      const scoped = store.refreshCalls.filter((call) => call.runId !== undefined);
      // Exactly one: the gap is proven on every tick in this window, so a loose
      // `>= 1` would pass even if the backoff had failed completely.
      expect(scoped).toEqual([{ workspaceId: WS, projectId: PROJECT, runId: "run-a", sinceSequence: 2 }]);
      // run-b's window is intact, so it is never re-hydrated run-scoped.
      expect(scoped.some((call) => call.runId === "run-b")).toBe(false);
      // The notice is once per run, however many ticks keep proving the gap.
      expect(stderrWrites.join("").match(/\[resync\] fleet lane run run-a:/g)).toHaveLength(1);
      await stopDaemon(daemon);
    } finally {
      stderrSpy.mockRestore();
    }
  });

  it("leaves an intact window alone — no run-scoped refresh and no notice", async () => {
    const manifestPath = join(root, "lane-run-intact", "manifest.json");
    writeManifest(manifestPath);
    const dataset = datasetWithFleet({
      runEvents: [delegateRunEvent({ id: "evt-a1", runId: "run-a", eventType: "DelegationProgressNoted", occurredAt: T1 })]
    });
    dataset.runs = dataset.runs.map((run) => run.id === "run-a" ? { ...run, lastSequence: 1 } : run);
    const store = new FakeConductorStore(dataset);
    const stderrWrites: string[] = [];
    const stderrSpy = vi.spyOn(process.stderr, "write").mockImplementation(((chunk: unknown) => {
      stderrWrites.push(String(chunk));
      return true;
    }) as typeof process.stderr.write);
    try {
      const daemon = startDaemon({ manifestPath, store, spawnLane: makeSpawnLane([]) });
      await flushDaemonMicrotasks();
      await vi.advanceTimersByTimeAsync(2_500);
      await flushDaemonMicrotasks();

      expect(store.refreshCalls.some((call) => call.runId !== undefined)).toBe(false);
      expect(stderrWrites.join("")).not.toMatch(/\[resync\] fleet lane run/);
      await stopDaemon(daemon);
    } finally {
      stderrSpy.mockRestore();
    }
  });

  it("repairs every gapped lane run in a tick — iteration N keeps iteration N-1", async () => {
    const manifestPath = join(root, "lane-run-multi", "manifest.json");
    writeManifest(manifestPath);
    // Both lane runs are gapped. Under the old replace-the-facet refresh the
    // second run's read wiped the first run's repair; the merge must not.
    const dataset = datasetWithFleet({
      runEvents: [
        { ...delegateRunEvent({ id: "evt-a3", runId: "run-a", eventType: "DelegationProgressNoted", occurredAt: T1 }), sequence: 3 },
        { ...delegateRunEvent({ id: "evt-b3", runId: "run-b", eventType: "DelegationProgressNoted", occurredAt: T1 }), sequence: 3 }
      ]
    });
    dataset.runs = dataset.runs.map((run) =>
      run.id === "run-a" || run.id === "run-b" ? { ...run, lastSequence: 9 } : run);
    const store = new FakeConductorStore(dataset);
    store.durableOnlyRunEvents = [
      { ...delegateRunEvent({ id: "evt-a9", runId: "run-a", eventType: "DelegationProgressNoted", occurredAt: T2 }), sequence: 9 },
      { ...delegateRunEvent({ id: "evt-b9", runId: "run-b", eventType: "DelegationProgressNoted", occurredAt: T2 }), sequence: 9 }
    ];

    const daemon = startDaemon({ manifestPath, store, spawnLane: makeSpawnLane([]) });
    await flushDaemonMicrotasks();
    await vi.advanceTimersByTimeAsync(2_500);
    await flushDaemonMicrotasks();

    const scopedRuns = store.refreshCalls.filter((call) => call.runId !== undefined).map((call) => call.runId);
    expect(new Set(scopedRuns)).toEqual(new Set(["run-a", "run-b"]));
    // BOTH repairs survive in the snapshot, and so do the rows below the cursor.
    const ids = store.snapshot().runEvents.map((event) => event.id);
    expect(ids).toEqual(expect.arrayContaining(["evt-a3", "evt-a9", "evt-b3", "evt-b9"]));
    await stopDaemon(daemon);
  });

  it("does not starve the tick when one lane run's re-hydration throws", async () => {
    const manifestPath = join(root, "lane-run-partial-failure", "manifest.json");
    writeManifest(manifestPath);
    const dataset = datasetWithFleet({
      tasks: [taskRow("task-a", "run-a"), taskRow("task-b", "run-b")],
      messages: [questionRow("q-1", "task-a", "run-a", "ship it?")],
      runEvents: [
        { ...delegateRunEvent({ id: "evt-a3", runId: "run-a", eventType: "DelegationProgressNoted", occurredAt: T1 }), sequence: 3 },
        { ...delegateRunEvent({ id: "evt-b3", runId: "run-b", eventType: "DelegationProgressNoted", occurredAt: T1 }), sequence: 3 }
      ]
    });
    dataset.runs = dataset.runs.map((run) =>
      run.id === "run-a" || run.id === "run-b" ? { ...run, lastSequence: 9 } : run);
    const store = new FakeConductorStore(dataset);
    store.failRunScopedRefreshFor.add("run-a");
    store.durableOnlyRunEvents = [
      { ...delegateRunEvent({ id: "evt-b9", runId: "run-b", eventType: "DelegationProgressNoted", occurredAt: T2 }), sequence: 9 }
    ];

    const stderrWrites: string[] = [];
    const stderrSpy = vi.spyOn(process.stderr, "write").mockImplementation(((chunk: unknown) => {
      stderrWrites.push(String(chunk));
      return true;
    }) as typeof process.stderr.write);
    try {
      const daemon = startDaemon({ manifestPath, store, spawnLane: makeSpawnLane([]) });
      await flushDaemonMicrotasks();
      await vi.advanceTimersByTimeAsync(2_500);
      await flushDaemonMicrotasks();

      // run-a threw, run-b still repaired...
      expect(store.snapshot().runEvents.map((event) => event.id)).toContain("evt-b9");
      // ...and the rest of the tick still ran past the failure: the pending
      // question reached the journal and the cursor advanced. Both happen AFTER
      // the resync block, so a thrown repair would have skipped them.
      const entries = journalEntries(conductorPathsForManifest(manifestPath).journalPath);
      expect(entries).toContainEqual(
        expect.objectContaining({ kind: "event", event: expect.objectContaining({ kind: "question", messageId: "q-1" }) })
      );
      expect(entries).toContainEqual(
        expect.objectContaining({ kind: "event", event: expect.objectContaining({ kind: "cursor-advanced" }) })
      );
      const written = stderrWrites.join("");
      // The failure is reported, and it does NOT burn the success notice —
      // announcing "re-derived from task-status" for a repair that threw is
      // both untrue and steals the one notice the real repair would get.
      expect(written).toMatch(/lane-run resync failed for run-a/);
      expect(written).not.toMatch(/\[resync\] fleet lane run run-a:/);
      expect(written).toMatch(/\[resync\] fleet lane run run-b:/);
      await stopDaemon(daemon);
    } finally {
      stderrSpy.mockRestore();
    }
  });

  it("backs off a persistently gapped run instead of re-reading it every tick", async () => {
    const manifestPath = join(root, "lane-run-backoff", "manifest.json");
    writeManifest(manifestPath);
    // A live lane run: it keeps emitting progress (so every tick has a delta for
    // it) while the run row's lastSequence stays ahead of the hydrated window.
    // That is the routine read-skew shape — two queries, no snapshot isolation —
    // so the resync predicate fires on EVERY tick and the backoff is what stops
    // it from becoming one hub read per tick, forever.
    const dataset = gappedDataset();
    // Far enough ahead that the skew cannot close during the test: the point is
    // to measure the throttle, not fixture arithmetic.
    dataset.runs = dataset.runs.map((run) => run.id === "run-a" ? { ...run, lastSequence: 900 } : run);
    const store = new FakeConductorStore(dataset);
    let emitted = 0;
    store.beforeRefresh = (input) => {
      if (input.runId !== undefined) return;
      emitted += 1;
      store.snapshot().runEvents.push({
        ...delegateRunEvent({
          id: `evt-live-${emitted}`,
          runId: "run-a",
          eventType: "DelegationProgressNoted",
          occurredAt: new Date().toISOString()
        }),
        sequence: 3 + emitted
      });
    };

    const daemon = startDaemon({
      manifestPath,
      store,
      spawnLane: makeSpawnLane([]),
      policy: basePolicy({ pollFallbackSeconds: 1 })
    });
    await flushDaemonMicrotasks();
    await vi.advanceTimersByTimeAsync(4_000);
    await flushDaemonMicrotasks();
    const unscopedTicks = store.refreshCalls.filter((call) => call.runId === undefined).length;
    const afterFourSeconds = store.refreshCalls.filter((call) => call.runId === "run-a").length;
    // Sanity: the tick loop really did run many times in that window.
    expect(unscopedTicks).toBeGreaterThan(2);

    // Many poll ticks elapsed inside the first backoff window, but the repair
    // fired once. Unthrottled this would be one hub read per tick, forever.
    expect(afterFourSeconds).toBe(1);

    await vi.advanceTimersByTimeAsync(10_000);
    await flushDaemonMicrotasks();
    const afterBackoff = store.refreshCalls.filter((call) => call.runId === "run-a").length;
    expect(afterBackoff).toBeGreaterThan(afterFourSeconds);
    // Still throttled — nowhere near one per poll tick.
    expect(afterBackoff).toBeLessThan(5);
    await stopDaemon(daemon);
  });

  it("re-derives lane state after the repair without misclassifying a sibling lane", async () => {
    const manifestPath = join(root, "lane-run-outcome", "manifest.json");
    writeManifest(manifestPath, [
      { status: "spawned", pid: 90_101, spawnedAt: T1 },
      { status: "spawned", pid: 90_102, spawnedAt: T1 }
    ]);
    // run-a is gapped AND its task already succeeded durably — the completion
    // fell into the lost window. The repair must journal it from task-status.
    const dataset = datasetWithFleet({
      tasks: [
        taskRow("task-a", "run-a", { status: "succeeded", completedAt: T1, updatedAt: T1 }),
        taskRow("task-b", "run-b")
      ],
      runEvents: [
        { ...delegateRunEvent({ id: "evt-a3", runId: "run-a", eventType: "DelegationProgressNoted", occurredAt: T1 }), sequence: 3 }
      ]
    });
    dataset.runs = dataset.runs.map((run) => run.id === "run-a" ? { ...run, lastSequence: 9 } : run);
    const store = new FakeConductorStore(dataset);
    const paths = conductorPathsForManifest(manifestPath);

    const daemon = startDaemon({
      manifestPath,
      store,
      spawnLane: makeSpawnLane([]),
      inspectLaneProcess: () => processInspection("owned"),
      policy: basePolicy({ checkinTimeoutMinutes: 120, pollFallbackSeconds: 600 }),
      // The local liveness pass is parked so any stall below can only have come
      // from the hub watch — the path a run-scoped refresh could corrupt.
      intervals: { controlPollMs: 50, livenessMs: 600_000 }
    });
    await flushDaemonMicrotasks();
    await vi.advanceTimersByTimeAsync(2_500);
    await flushDaemonMicrotasks();

    const snapshot = readConductorAttentionSnapshot(paths.journalPath);
    // The repaired lane reached its real terminal state...
    expect(snapshot.state?.lanes["lane-a"]?.status).toBe("settled");
    expect(snapshot.state?.lanes["lane-a"]?.runStatus).toBe("succeeded");
    // ...and the SIBLING lane, whose run was never gapped, was not swept up:
    // no stall, no quarantine, no respawn triggered by the run-scoped refresh.
    expect(snapshot.state?.lanes["lane-b"]?.status).not.toBe("quarantined");
    expect(snapshot.state?.lanes["lane-b"]?.status).not.toBe("settled");
    expect(journalEntries(paths.journalPath)).not.toContainEqual(expect.objectContaining({
      kind: "event",
      event: expect.objectContaining({ kind: "stall", taskId: "task-b" })
    }));
    await stopDaemon(daemon);
  });
});

describe("program-mode shell executor wiring", () => {
  const BASE_COMMIT = "a".repeat(40);

  function writeProgramManifest(manifestPath: string): void {
    const manifest = fleetManifest(manifestPath);
    const { parentRunId: _parentRunId, ...rest } = manifest;
    writeFleetManifest(manifestPath, { ...rest, lanes: [] });
  }

  function startProgramDaemon(input: {
    manifestPath: string;
    store: FakeConductorStore;
    module: FleetProgramModule;
    runShellCommand?: (command: string, opts: { cwd?: string; timeoutMs: number }) => Promise<{
      exitCode: number;
      stdout: string;
      stderr: string;
    }>;
  }): Promise<FleetConductorResult> {
    return runFleetConductor({
      manifestPath: input.manifestPath,
      policy: basePolicy(),
      store: input.store,
      refreshForPoll: async () => {
        await input.store.refresh({ workspaceId: WS, projectId: PROJECT });
      },
      realtimeClient: quietRealtimeClient(),
      inspectLaneProcess: () => processInspection("dead"),
      laneWorktreeMissing: () => false,
      sampleResources: () => ({ cpuCount: 4, freeMemoryBytes: 100 * 1024 ** 3, loadAverage1m: 0, existingCodexProcesses: 0 }),
      intervals: { controlPollMs: 50, livenessMs: 1_000, heartbeatMs: 1_000, debounceMs: 100 },
      now: () => new Date().toISOString(),
      ...(input.runShellCommand ? { runShellCommand: input.runShellCommand } : {}),
      program: {
        run: { programPath: join(root, "program.mjs"), baseCommit: BASE_COMMIT, repoRoot: root },
        module: input.module,
        budget: { recommendedMaxConcurrent: 2, profile: "manual" }
      }
    });
  }

  it("routes program shell commands to the injected executor", async () => {
    const manifestPath = join(root, "program-injected", "manifest.json");
    writeProgramManifest(manifestPath);
    const calls: Array<{ command: string; cwd?: string }> = [];
    const daemon = startProgramDaemon({
      manifestPath,
      store: new FakeConductorStore(datasetWithFleet({ tasks: [] })),
      runShellCommand: async (command, opts) => {
        calls.push({ command, ...(opts.cwd ? { cwd: opts.cwd } : {}) });
        return { exitCode: 0, stdout: "", stderr: "" };
      },
      module: {
        meta: { name: "shell-probe" },
        default: async (ctx) => {
          await ctx.gate("echo governed", { cwd: root });
          return undefined;
        }
      }
    });

    await expect(daemon).resolves.toMatchObject({ outcome: "completed" });
    expect(calls).toEqual([{ command: "echo governed", cwd: root }]);
  });

  it("bounds the program-call record a RUNNING program daemon appends", async () => {
    // Sibling wiring regression to the effect-result one above: this pins the
    // conductor's program journal hook, the second and last production call
    // site where the bound is applied. Reverting it to the unbounded appender
    // leaves the pure-bounder tests green, so only this fails.
    const manifestPath = join(root, "bounded-program-call-wiring", "manifest.json");
    writeProgramManifest(manifestPath);
    const marker = "PROGRAM_GATE_EXPLODED";
    const daemon = startProgramDaemon({
      manifestPath,
      store: new FakeConductorStore(datasetWithFleet({ tasks: [] })),
      runShellCommand: async () => {
        throw new Error(`${marker} ${"y".repeat(4 * CONDUCTOR_JOURNAL_ATOMIC_APPEND_MAX_BYTES)}`);
      },
      module: {
        meta: { name: "oversized-gate-error" },
        default: async (ctx) => {
          await ctx.gate("echo boom", { cwd: root });
          return undefined;
        }
      }
    });

    await daemon.catch(() => undefined);
    await flushDaemonMicrotasks();

    const journalPath = conductorPathsForManifest(manifestPath).journalPath;
    const rawLines = readFileSync(journalPath, "utf8").split("\n").filter((line) => line.length > 0);
    const programCallLines = rawLines.filter((line) => decodeConductorJournalLine(line)?.kind === "program-call");

    // The oversized failure really reached the journal through the program hook.
    expect(programCallLines.length).toBeGreaterThan(0);
    expect(programCallLines.map((line) => decodeConductorJournalLine(line))).toContainEqual(
      expect.objectContaining({
        kind: "program-call",
        callKind: "gate",
        status: "finished",
        error: expect.stringMatching(new RegExp(`^${marker} `))
      })
    );
    for (const line of programCallLines) {
      expect(Buffer.byteLength(line, "utf8") + 1).toBeLessThanOrEqual(CONDUCTOR_JOURNAL_ATOMIC_APPEND_MAX_BYTES);
    }
  });

  it("refuses a program shell command when conductor ownership was lost", async () => {
    const manifestPath = join(root, "program-ownership", "manifest.json");
    writeProgramManifest(manifestPath);
    const paths = conductorPathsForManifest(manifestPath);
    const calls: string[] = [];
    const daemon = startProgramDaemon({
      manifestPath,
      store: new FakeConductorStore(datasetWithFleet({ tasks: [] })),
      runShellCommand: async (command) => {
        calls.push(command);
        return { exitCode: 0, stdout: "", stderr: "" };
      },
      module: {
        meta: { name: "shell-probe" },
        default: async (ctx) => {
          // A live newcomer owns the pidfile before the command is dispatched.
          writeFileSync(paths.pidPath, JSON.stringify({ pid: foreignHolder.pid, startedAt: T3, heartbeatAt: T3 }), "utf8");
          await ctx.gate("echo ungoverned", { cwd: root });
          return undefined;
        }
      }
    });

    const result = await daemon.catch(() => undefined);
    // The guard fired (the daemon yielded the group) and nothing executed: the
    // injected executor stays behind the ownership check, and the conductor
    // never substitutes a shell executor of its own when the guard refuses.
    expect(result).toMatchObject({ interrupted: true });
    expect(result).not.toMatchObject({ outcome: "completed" });
    expect(calls).toEqual([]);
  });

  it("guards the UNINJECTED production path too — the host default runs behind the ownership check", async () => {
    const manifestPath = join(root, "program-uninjected-guard", "manifest.json");
    writeProgramManifest(manifestPath);
    const paths = conductorPathsForManifest(manifestPath);
    let gateError: string | undefined;
    // No runShellCommand injected — this is the real production shape, where
    // the program host falls back to its own defaultRunCommand. A conditional
    // wrapper left exactly this path with no at-effect-time ownership check.
    const daemon = startProgramDaemon({
      manifestPath,
      store: new FakeConductorStore(datasetWithFleet({ tasks: [] })),
      module: {
        meta: { name: "uninjected-probe" },
        default: async (ctx) => {
          writeFileSync(paths.pidPath, JSON.stringify({ pid: foreignHolder.pid, startedAt: T3, heartbeatAt: T3 }), "utf8");
          try {
            // `true` would exit 0 in any shell; the guard must refuse before it.
            await ctx.gate("true", { cwd: root });
          } catch (error) {
            gateError = error instanceof Error ? error.message : String(error);
          }
          return undefined;
        }
      }
    });

    await daemon.catch(() => undefined);
    await flushDaemonMicrotasks();

    // The program-call journal is now the earlier durable-effect barrier. A
    // takeover before ctx.gate may be refused there; the shell guard remains the
    // fallback for ownership lost after a call was journaled but before execution.
    expect(gateError).toMatch(/conductor ownership lost before (?:program-journal program-call|program shell effect)/);
  });

  it("aborts before delegation when ownership is lost after the call journal barrier", async () => {
    const manifestPath = join(root, "program-journal-ownership", "manifest.json");
    writeProgramManifest(manifestPath);
    const paths = conductorPathsForManifest(manifestPath);
    const store = new FakeConductorStore(datasetWithFleet({ tasks: [] }));
    const delegateBatch = vi.spyOn(store, "delegateBatch");
    let laneError: string | undefined;
    let startedCallWasDurableAtTakeover = false;
    const daemon = startProgramDaemon({
      manifestPath,
      store,
      module: {
        meta: { name: "journal-ownership-probe" },
        default: async (ctx) => {
          // lane() writes its first durable program-call synchronously, then
          // schedules delegateLanes in a microtask. Take over in that exact gap.
          const lane = ctx.lane({ laneId: "lane-after-takeover", brief: "must not delegate", claims: ["src/**"] });
          startedCallWasDurableAtTakeover = journalEntries(paths.journalPath).some((entry) =>
            entry.kind === "program-call" && entry.status === "started" && entry.laneId === "lane-after-takeover"
          );
          writeFileSync(paths.pidPath, JSON.stringify({ pid: foreignHolder.pid, startedAt: T3, heartbeatAt: T3 }), "utf8");
          try {
            await lane;
          } catch (error) {
            laneError = error instanceof Error ? error.message : String(error);
          }
          return undefined;
        }
      }
    });

    await expect(daemon).resolves.toMatchObject({ interrupted: true });
    await flushDaemonMicrotasks();

    expect(startedCallWasDurableAtTakeover).toBe(true);
    // failCall tries to journal the failed call after the effect-time assertion;
    // that second ownership error may become the surfaced one. Either way the
    // delegate spy below proves the original effect barrier fired first.
    expect(laneError).toMatch(/ownership lost before program-(?:delegation|journal program-call)/);
    expect(delegateBatch).not.toHaveBeenCalled();
    expect(store.snapshot().workflowTasks).toEqual([]);
    expect(readFleetManifest(manifestPath).lanes).toEqual([]);
    expect(journalEntries(paths.journalPath).filter((entry) => entry.kind === "program-call")).toEqual([
      expect.objectContaining({ status: "started", laneId: "lane-after-takeover" })
    ]);
  });

  it("rechecks ownership after async receipt hydration and before delegation", async () => {
    const manifestPath = join(root, "program-receipt-hydration-ownership", "manifest.json");
    writeProgramManifest(manifestPath);
    const paths = conductorPathsForManifest(manifestPath);
    const store = Object.assign(new FakeConductorStore(datasetWithFleet({ tasks: [] })), {
      async ensureReceiptLoadedByIdempotencyKey() {
        writeFileSync(paths.pidPath, JSON.stringify({ pid: foreignHolder.pid, startedAt: T3, heartbeatAt: T3 }), "utf8");
        return undefined;
      }
    });
    const delegateBatch = vi.spyOn(store, "delegateBatch");
    let laneError: string | undefined;
    const daemon = startProgramDaemon({
      manifestPath,
      store,
      module: {
        meta: { name: "receipt-hydration-ownership-probe" },
        default: async (ctx) => {
          try {
            await ctx.lane({
              laneId: "lane-after-receipt-hydration",
              brief: "must not delegate after takeover",
              claims: ["src/**"]
            });
          } catch (error) {
            laneError = error instanceof Error ? error.message : String(error);
          }
          return undefined;
        }
      }
    });

    await expect(daemon).resolves.toMatchObject({ interrupted: true });
    await flushDaemonMicrotasks();

    expect(laneError).toMatch(/ownership lost before program-(?:delegation-commit|journal program-call)/);
    expect(delegateBatch).not.toHaveBeenCalled();
    expect(store.snapshot().workflowTasks).toEqual([]);
    expect(readFleetManifest(manifestPath).lanes).toEqual([]);
  });

  it("surfaces a WITHHELD escalation append as a rejection so the program retries it", async () => {
    const manifestPath = join(root, "program-withheld-escalation", "manifest.json");
    writeProgramManifest(manifestPath);
    const paths = conductorPathsForManifest(manifestPath);
    const stderrWrites: string[] = [];
    const stderrSpy = vi.spyOn(process.stderr, "write").mockImplementation(((chunk: unknown) => {
      stderrWrites.push(String(chunk));
      return true;
    }) as typeof process.stderr.write);
    try {
      const daemon = startProgramDaemon({
        manifestPath,
        store: new FakeConductorStore(datasetWithFleet({ tasks: [] })),
        module: {
          meta: { name: "escalation-probe" },
          default: async (ctx) => {
            // A live newcomer owns the pidfile, so the journal append is
            // WITHHELD — it neither writes nor throws on its own.
            writeFileSync(paths.pidPath, JSON.stringify({ pid: foreignHolder.pid, startedAt: T3, heartbeatAt: T3 }), "utf8");
            ctx.escalate("hub said no");
            return undefined;
          }
        }
      });
      await daemon.catch(() => undefined);
      // The program runner is detached from the daemon promise; let its
      // escalation write settle (and any lifecycle retry backoff elapse).
      await flushDaemonMicrotasks();
      await vi.advanceTimersByTimeAsync(10_000);
      await flushDaemonMicrotasks();

      const written = stderrWrites.join("");
      // The withheld append became a rejection, so escalationDelivered stayed
      // false. Resolving instead marks a never-written escalation as delivered,
      // programDone is never set, and the fleet becomes un-finishable for the
      // takeover generation.
      expect(written).toMatch(/program-escalated event failed/);
      // The retry then rejected too and propagated to the daemon's containment
      // rather than reporting a clean escalated outcome over a lost write.
      expect(written).not.toMatch(/fleet-program finished .*escalated/);
      expect(journalEntries(paths.journalPath)).not.toContainEqual(expect.objectContaining({
        kind: "event",
        event: expect.objectContaining({ kind: "program-escalated" })
      }));
      expect(journalEntries(paths.journalPath)).not.toContainEqual(expect.objectContaining({
        kind: "event",
        event: expect.objectContaining({ kind: "program-finished" })
      }));
    } finally {
      stderrSpy.mockRestore();
    }
  });
});
