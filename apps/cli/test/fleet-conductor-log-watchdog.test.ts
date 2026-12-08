import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createLaneLogWatchdog } from "../src/fleet-conductor-log-watchdog.js";
import {
  fleetLaneLogGrowthDeltaBytes,
  fleetLaneLogGrowthVetoesKill,
  observeFleetLaneLogWatchdog,
  type FleetLaneLogWatchdogObservation
} from "../src/fleet-conductor.js";
import { readFleetManifest, writeFleetManifest, type FleetManifest } from "../src/fleet-supervisor.js";

const T0 = "2026-07-04T10:00:00.000Z";
const T1 = "2026-07-04T10:01:00.000Z";

describe("lane log watchdog public behavior", () => {
  const previous: FleetLaneLogWatchdogObservation = {
    episodeKey: T0, logBytes: 10, unchangedSince: T0, stallEmitted: false
  };

  it.each([
    [undefined, undefined, false],
    [Number.NaN, undefined, false],
    [-1, undefined, false],
    [5, -5, false],
    [10, 0, false],
    [11, 1, true]
  ])("treats %s bytes as delta %s and growth %s", (logBytes, delta, growing) => {
    expect(fleetLaneLogGrowthDeltaBytes({ logBytes, previous })).toBe(delta);
    expect(fleetLaneLogGrowthVetoesKill({ logBytes, previous })).toBe(growing);
    expect(fleetLaneLogGrowthVetoesKill({ logBytes, previous, processExited: true })).toBe(false);
  });

  it("requires a previous observation to prove growth", () => {
    expect(fleetLaneLogGrowthDeltaBytes({ logBytes: 100 })).toBeUndefined();
    expect(fleetLaneLogGrowthVetoesKill({ logBytes: 100 })).toBe(false);
  });

  it("emits a stall at the exact threshold once, then resets on growth", () => {
    const before = observeFleetLaneLogWatchdog({
      checkedAt: "2026-07-04T10:00:59.999Z", spawnedAt: T0, logBytes: 10, logStallMinutes: 1, previous
    });
    expect(before).toEqual({ observation: previous, stalled: false });
    const stalled = observeFleetLaneLogWatchdog({ checkedAt: T1, spawnedAt: T0, logBytes: 10, logStallMinutes: 1, previous });
    expect(stalled).toEqual({ observation: { ...previous, stallEmitted: true }, stalled: true });
    expect(observeFleetLaneLogWatchdog({
      checkedAt: T1, spawnedAt: T0, logBytes: 10, logStallMinutes: 1, previous: stalled.observation
    }).stalled).toBe(false);
    expect(observeFleetLaneLogWatchdog({
      checkedAt: T1, spawnedAt: T0, logBytes: 11, logStallMinutes: 1, previous: stalled.observation
    })).toEqual({ observation: { ...previous, logBytes: 11, unchangedSince: T1 }, stalled: false });
  });

  it("preserves the quiet interval through truncation", () => {
    expect(observeFleetLaneLogWatchdog({ checkedAt: T1, spawnedAt: T0, logBytes: 5, logStallMinutes: 1, previous }))
      .toEqual({ observation: { ...previous, logBytes: 5, stallEmitted: true }, stalled: true });
  });

  it.each([{ rebaseline: true }, { spawnedAt: T1 }])("starts a fresh quiet interval for %j", (extra) => {
    expect(observeFleetLaneLogWatchdog({
      checkedAt: T1, spawnedAt: T0, logBytes: 10, logStallMinutes: 1, previous, ...extra
    })).toEqual({ observation: { ...previous, episodeKey: extra.spawnedAt ?? T0, unchangedSince: T1 }, stalled: false });
  });

  it.each([{ terminal: true }, { checkedAt: "invalid" }, { logBytes: undefined }])
    ("does not emit stalls for %j", (extra) => {
      expect(observeFleetLaneLogWatchdog({
        checkedAt: T1, spawnedAt: T0, logBytes: 10, logStallMinutes: 1, previous, ...extra
      })).toEqual({ observation: previous, stalled: false });
    });
});

function manifest(root: string, overrides: Partial<FleetManifest["lanes"][number]> = {}): FleetManifest {
  return {
    schemaVersion: 1,
    kind: "serai-fleet-manifest",
    createdAt: T0,
    updatedAt: T0,
    workspaceId: "ws_demo",
    projectId: "proj_serai",
    actorId: "agent_codex",
    surface: "codex",
    profile: "manual",
    operatorAttestation: { by: "test@example.invalid", reason: "test" },
    parentRunId: "run-parent",
    fanOutGroupId: "fog-watchdog",
    resourceBudget: {
      profile: "manual",
      requestedLanes: 1,
      recommendedMaxConcurrent: 1,
      blocked: false,
      launchStaggerMs: 0,
      checkinTimeoutMinutes: 5,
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
      baseCommit: "abc123",
      worktreePath: join(root, "lane-a"),
      setupCommands: [],
      spawnCommand: "node noop.js",
      prompt: "lane a",
      model: "test-model",
      tier: "test",
      staggerOffsetMs: 0,
      title: "Lane A",
      laneRole: "executor",
      laneClaims: [],
      env: {},
      status: "spawned",
      respawnCount: 0,
      spawnedAt: T0,
      ...overrides
    }]
  };
}

describe("createLaneLogWatchdog", () => {
  let root: string;
  let manifestPath: string;
  let current: FleetManifest;
  let logBytes: number | undefined;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(T1);
    root = mkdtempSync(join(tmpdir(), "serai-log-watchdog-"));
    manifestPath = join(root, "manifest.json");
    current = manifest(root, { lastObservedLogBytes: 10, lastObservedAt: T0 });
    writeFleetManifest(manifestPath, current);
    logBytes = 10;
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
    rmSync(root, { recursive: true, force: true });
  });

  function tracker(resume = false, path = manifestPath, logStallMinutes = 1) {
    return createLaneLogWatchdog({
      readLaneLogBytes: () => logBytes,
      now: () => new Date().toISOString(),
      logStallMinutes,
      resume,
      manifestPath: path,
      getManifest: () => current,
      setManifest: (next) => { current = next; }
    });
  }

  it("uses the matching session observation, then the manifest baseline, while resume only suppresses previous()", () => {
    const fresh = tracker();
    expect(fresh.previous(current.lanes[0]!, T0)?.logBytes).toBe(10);
    expect(fresh.previous(current.lanes[0]!, "new-episode")?.logBytes).toBe(10);

    logBytes = 20;
    fresh.sampleForLiveness(current.lanes[0]!, "lane-a", T0, T1, false, false);
    expect(fresh.previous(current.lanes[0]!, T0)?.logBytes).toBe(20);

    const resumed = tracker(true);
    expect(resumed.previous(current.lanes[0]!, T0)).toBeUndefined();
    expect(resumed.vetoPrevious(current.lanes[0]!, T0)?.logBytes).toBe(10);
  });

  it("lets one growth observation veto exactly one stall and clears notice state after quiescence", () => {
    const watchdog = tracker();
    logBytes = 20;
    const sample = watchdog.sampleForLiveness(current.lanes[0]!, "lane-a", T0, T1, false, false);
    expect(sample.sampled).toEqual({ logBytes: 20, observedAt: T1 });
    expect(watchdog.growthVetoesStall("lane-a")).toBe(true);
    expect(watchdog.growthVetoesStall("lane-a")).toBe(false);
    expect(watchdog.noteVetoOnce("lane-a")).toBe(true);
    expect(watchdog.noteVetoOnce("lane-a")).toBe(false);

    watchdog.sampleForLiveness(current.lanes[0]!, "lane-a", T0, T1, false, false);
    expect(watchdog.noteVetoOnce("lane-a")).toBe(true);
  });

  it("never vetoes an exited lane and clears its pending growth credit", () => {
    const exitStatusPath = join(root, "lane.exit");
    current = manifest(root, { lastObservedLogBytes: 10, lastObservedAt: T0, exitStatusPath });
    const watchdog = tracker();
    logBytes = 20;
    watchdog.sampleForLiveness(current.lanes[0]!, "lane-a", T0, T1, false, false);
    writeFileSync(exitStatusPath, "0\n");
    expect(watchdog.growthVetoesStall("lane-a")).toBe(false);
    rmSync(exitStatusPath);
    expect(watchdog.growthVetoesStall("lane-a")).toBe(false);
  });

  it("persists memory and disk, skips unchanged samples, and contains disk failures", () => {
    const watchdog = tracker();
    watchdog.persist(new Map([["lane-a", { logBytes: 20, observedAt: T1 }]]));
    expect(current.lanes[0]).toMatchObject({ lastObservedLogBytes: 20, lastObservedAt: T1 });
    expect(readFleetManifest(manifestPath).lanes[0]).toMatchObject({ lastObservedLogBytes: 20, lastObservedAt: T1 });

    const before = readFileSync(manifestPath, "utf8");
    watchdog.persist(new Map([["lane-a", { logBytes: 20, observedAt: T1 }]]));
    expect(readFileSync(manifestPath, "utf8")).toBe(before);

    const stderr = vi.spyOn(globalThis.process["stderr"], "write").mockImplementation(() => true);
    tracker(false, join(root, "missing", "manifest.json")).persist(
      new Map([["lane-a", { logBytes: 21, observedAt: T1 }]])
    );
    expect(current.lanes[0]).toMatchObject({ lastObservedLogBytes: 21, lastObservedAt: T1 });
    expect(stderr).toHaveBeenCalledWith(expect.stringContaining("could not persist lane log observations"));
  });

  it("forgets all episode state explicitly and for read-only lanes", () => {
    const watchdog = tracker();
    logBytes = 20;
    watchdog.sampleForLiveness(current.lanes[0]!, "lane-a", T0, T1, false, false);
    watchdog.forget("lane-a");
    expect(watchdog.previous(current.lanes[0]!, T0)?.logBytes).toBe(10);
    watchdog.sampleForLiveness(current.lanes[0]!, "lane-a", T0, T1, false, false);
    expect(watchdog.sampleForLiveness(current.lanes[0]!, "lane-a", T0, T1, false, true)).toEqual({ stalled: false });
    expect(watchdog.previous(current.lanes[0]!, T0)?.logBytes).toBe(10);
    expect(watchdog.growthVetoesStall("lane-a")).toBe(true);
  });

  it("drops a previous episode sample and handles missing manifest baselines", () => {
    const watchdog = tracker();
    logBytes = 20;
    watchdog.sampleForLiveness(current.lanes[0]!, "lane-a", T0, T1, false, false);
    expect(watchdog.previous(current.lanes[0]!, T1)).toEqual({
      episodeKey: T1, logBytes: 10, unchangedSince: T0, stallEmitted: false
    });
    current = manifest(root);
    expect(watchdog.previous(current.lanes[0]!, T1)).toBeUndefined();
    expect(watchdog.vetoPrevious(current.lanes[0]!, T1)).toBeUndefined();
    expect(watchdog.growthVetoesStall("absent-lane")).toBe(false);
  });

  it("re-baselines once on resume while retaining growth evidence for one veto", () => {
    const watchdog = tracker(true);
    logBytes = 20;
    expect(watchdog.sampleForLiveness(current.lanes[0]!, "lane-a", T0, T1, false, false)).toEqual({
      stalled: false, unchangedSince: T1, sampled: { logBytes: 20, observedAt: T1 }
    });
    expect(watchdog.previous(current.lanes[0]!, T0)).toEqual({
      episodeKey: T0, logBytes: 20, unchangedSince: T1, stallEmitted: false
    });
    expect(watchdog.growthVetoesStall("lane-a")).toBe(true);
    expect(watchdog.growthVetoesStall("lane-a")).toBe(false);
    const checkedAt = "2026-07-04T10:02:00.000Z";
    expect(watchdog.sampleForLiveness(current.lanes[0]!, "lane-a", T0, checkedAt, false, false)).toEqual({
      stalled: true, unchangedSince: T1, sampled: { logBytes: 20, observedAt: checkedAt }
    });
  });

  it.each([1, 5])("honors a %s-minute policy without renewing frozen log growth", (minutes) => {
    const watchdog = tracker(false, manifestPath, minutes);
    const checkedAt = new Date(Date.parse(T0) + minutes * 60_000).toISOString();
    const sample = watchdog.sampleForLiveness(current.lanes[0]!, "lane-a", T0, checkedAt, false, false);
    expect(sample).toEqual({ stalled: true, unchangedSince: T0, sampled: { logBytes: 10, observedAt: checkedAt } });
    expect(watchdog.growthVetoesStall("lane-a")).toBe(false);
    expect(watchdog.sampleForLiveness(current.lanes[0]!, "lane-a", T0, checkedAt, false, false).stalled).toBe(false);
  });

  it("samples between liveness passes and persists the advancing veto baseline", () => {
    const watchdog = tracker();
    logBytes = 20;
    expect(watchdog.growthVetoesStall("lane-a")).toBe(true);
    expect(current.lanes[0]).toMatchObject({ lastObservedLogBytes: 20, lastObservedAt: T1 });
    expect(readFleetManifest(manifestPath).lanes[0]).toMatchObject({ lastObservedLogBytes: 20, lastObservedAt: T1 });
    expect(watchdog.growthVetoesStall("lane-a")).toBe(false);
  });

  it("uses the current manifest after replacement and preserves concurrent disk lane state", () => {
    const watchdog = tracker();
    current = manifest(root, { lastObservedLogBytes: 30, lastObservedAt: T1, status: "planned" });
    logBytes = 20;
    expect(watchdog.growthVetoesStall("lane-a")).toBe(false);
    const disk = readFleetManifest(manifestPath);
    disk.lanes[0]!.status = "settled";
    writeFleetManifest(manifestPath, disk);
    watchdog.persist(new Map([["lane-a", { logBytes: 40, observedAt: T1 }]]));
    expect(current.lanes[0]).toMatchObject({ lastObservedLogBytes: 40, status: "planned" });
    expect(readFleetManifest(manifestPath).lanes[0]).toMatchObject({ lastObservedLogBytes: 40, status: "settled" });
  });

  it("does not touch memory or disk for empty, unknown, or unchanged observations", () => {
    const watchdog = tracker(false, join(root, "missing", "manifest.json"));
    const stderr = vi.spyOn(globalThis.process["stderr"], "write").mockImplementation(() => true);
    const before = current;
    watchdog.persist(new Map());
    watchdog.persist(new Map([["absent-lane", { logBytes: 20, observedAt: T1 }]]));
    watchdog.persist(new Map([["lane-a", { logBytes: 10, observedAt: T0 }]]));
    expect(current).toBe(before);
    expect(stderr).not.toHaveBeenCalled();
  });

  it("forgets growth credit and notice state without reading logs for read-only lanes", () => {
    const readLaneLogBytes = vi.fn(() => logBytes);
    const watchdog = createLaneLogWatchdog({
      readLaneLogBytes, now: () => T1, logStallMinutes: 1, resume: false, manifestPath,
      getManifest: () => current, setManifest: (next) => { current = next; }
    });
    logBytes = 20;
    watchdog.sampleForLiveness(current.lanes[0]!, "lane-a", T0, T1, false, false);
    expect(watchdog.noteVetoOnce("lane-a")).toBe(true);
    readLaneLogBytes.mockClear();
    watchdog.sampleForLiveness(current.lanes[0]!, "lane-a", T0, T1, false, true);
    expect(readLaneLogBytes).not.toHaveBeenCalled();
    expect(watchdog.noteVetoOnce("lane-a")).toBe(true);
    logBytes = 10;
    expect(watchdog.growthVetoesStall("lane-a")).toBe(false);
  });
});
