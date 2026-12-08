import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { acquireDaemonLock, releaseDaemonLock, type ConductorPolicy } from "@serai/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { defaultTerminateLaneProcesses, runTerminalConductorRequest } from "../src/fleet-conductor.js";
import { appendConductorJournalEntry, conductorPathsForManifest } from "../src/fleet-conductor-contract.js";
import { readFleetManifest, writeFleetManifest, type FleetManifest } from "../src/fleet-supervisor.js";

const T0 = "2026-10-17T10:00:00.000Z";
const T1 = "2026-10-17T10:01:00.000Z";
const WS = "ws_cleanup";
const PROJECT = "proj_cleanup";
const ACTOR = "agent_cleanup";
const SURFACE = "codex";
const FANOUT = "fog_cleanup";
const policy: ConductorPolicy = {
  respawn: { maxRespawns: 2 }, pollFallbackSeconds: 600,
  checkinTimeoutMinutes: 5, logStallMinutes: 15, answers: [], gates: {}
};
let root: string;
let manifestPath: string;

function fleetManifest( laneOverrides: Partial<FleetManifest["lanes"][number]>[] = []): FleetManifest {
  const suffixes = Array.from({ length: Math.max(2, laneOverrides.length) }, (_, index) => String.fromCharCode(97 + index));
  const lanes: FleetManifest["lanes"] = suffixes.map((suffix, index) => ({
    index,
    laneId: `lane-${suffix}`,
    taskId: `task-${suffix}`,
    runId: `run-${suffix}`,
    baseCommit: "a".repeat(40),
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

function ownerClaim(manifest: FleetManifest, renewedAt = T1): NonNullable<FleetManifest["ownerClaim"]> {
  return {
    sessionId: "ses_terminal_owner", generation: "11111111-1111-4111-8111-111111111111",
    renewedAt, ttlMinutes: 5,
    worktrees: manifest.lanes.map((lane) => ({
      worktreePath: lane.worktreePath, baseCommit: lane.baseCommit!, headCommit: "b".repeat(40)
    }))
  };
}
function cleanup(overrides: Partial<Parameters<typeof runTerminalConductorRequest>[0]> = {}) {
  return runTerminalConductorRequest({
    manifestPath, policy, cleanup: true, now: () => T1,
    inspectLaneProcess: () => ({ state: "owned", detail: "fixture owned PID" }),
    laneWorktreeDirty: () => false,
    terminateLaneProcesses: () => ({ termSignaled: 0, killSignaled: 0, survivors: 0 }),
    ...overrides
  });
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "serai-terminal-owner-"));
  manifestPath = join(root, "manifest.json");
  writeFleetManifest(manifestPath, fleetManifest([
    { status: "spawned", pid: 71_001, spawnedAt: T0 },
    { status: "spawned", pid: 71_002, spawnedAt: T0 }
  ]));
  appendTerminalJournal(manifestPath, policy);
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

describe("external terminal cleanup owner-claim guard", () => {
  it.each(["2026-10-17T10:02:00Z", "2026-10-17T10:01:00.000000001Z"])("withholds cleanup when renewedAt %s is ahead of its clock", (renewedAt) => {
    const manifest = readFleetManifest(manifestPath);
    writeFleetManifest(manifestPath, { ...manifest, ownerClaim: ownerClaim(manifest, renewedAt) });
    const paths = conductorPathsForManifest(manifestPath);
    const before = readFileSync(paths.journalPath, "utf8");
    const terminateLaneProcesses = vi.fn(() => ({ termSignaled: 1, killSignaled: 0, survivors: 0 }));
    expect(cleanup({ terminateLaneProcesses })).toMatchObject({ cleanup: "skipped", reason: expect.stringMatching(/clock|expiry/) });
    expect(terminateLaneProcesses).not.toHaveBeenCalled();
    expect(readFileSync(paths.journalPath, "utf8")).toBe(before);
    expect(existsSync(`${manifestPath}.mutation.lock`)).toBe(false);
  });

  it("skips fresh claims without a journal receipt or termination", () => {
    const manifest = readFleetManifest(manifestPath);
    writeFleetManifest(manifestPath, { ...manifest, ownerClaim: ownerClaim(manifest) });
    const paths = conductorPathsForManifest(manifestPath);
    const before = readFileSync(paths.journalPath, "utf8");
    const terminateLaneProcesses = vi.fn(() => ({ termSignaled: 0, killSignaled: 0, survivors: 0 }));
    expect(cleanup({ terminateLaneProcesses })).toMatchObject({ cleanup: "skipped", reason: expect.stringMatching(/fresh.*claim/) });
    expect(terminateLaneProcesses).not.toHaveBeenCalled();
    expect(readFileSync(paths.journalPath, "utf8")).toBe(before);
    expect(existsSync(paths.cleanupPidPath)).toBe(false);
    expect(existsSync(`${manifestPath}.mutation.lock`)).toBe(false);
  });

  it.each(["unclaimed", "expired"])("holds the manifest lock through the %s sweep", (state) => {
    const manifest = readFleetManifest(manifestPath);
    if (state === "expired") writeFleetManifest(manifestPath, { ...manifest, ownerClaim: ownerClaim(manifest, "2026-10-17T09:00:00.000Z") });
    const terminateLaneProcesses = vi.fn((lanes: FleetManifest["lanes"]) => {
      expect(existsSync(`${manifestPath}.mutation.lock`)).toBe(true);
      expect(lanes.map((lane) => lane.pid)).toEqual([71_001, 71_002]);
      return { termSignaled: 2, killSignaled: 0, survivors: 0 };
    });
    expect(cleanup({ terminateLaneProcesses })).toMatchObject({ cleanup: "completed" });
    expect(terminateLaneProcesses).toHaveBeenCalledOnce();
    expect(existsSync(`${manifestPath}.mutation.lock`)).toBe(false);
  });

  it("rereads a claim published after the initial report snapshot", () => {
    let published = false;
    const terminateLaneProcesses = vi.fn(() => ({ termSignaled: 0, killSignaled: 0, survivors: 0 }));
    const result = cleanup({
      inspectLaneProcess: () => {
        if (!published) {
          published = true;
          const manifest = readFleetManifest(manifestPath);
          writeFleetManifest(manifestPath, { ...manifest, ownerClaim: ownerClaim(manifest) });
        }
        return { state: "owned", detail: "fixture owned PID" };
      },
      terminateLaneProcesses
    });
    expect(result).toMatchObject({ cleanup: "skipped" });
    expect(terminateLaneProcesses).not.toHaveBeenCalled();
  });

  it("uses refreshed lane identities rather than the initial manifest", () => {
    let published = false;
    const terminateLaneProcesses = vi.fn((lanes: FleetManifest["lanes"]) => {
      expect(lanes.map((lane) => lane.pid)).toEqual([81_001, 81_002]);
      return { termSignaled: 2, killSignaled: 0, survivors: 0 };
    });
    expect(cleanup({
      inspectLaneProcess: () => {
        if (!published) {
          published = true;
          const manifest = readFleetManifest(manifestPath);
          writeFleetManifest(manifestPath, { ...manifest, lanes: manifest.lanes.map((lane, i) => ({ ...lane, pid: 81_001 + i })) });
        }
        return { state: "owned", detail: "fixture owned PID" };
      }, terminateLaneProcesses
    })).toMatchObject({ cleanup: "completed" });
    expect(terminateLaneProcesses).toHaveBeenCalledOnce();
  });

  it("rechecks a conductor that starts after the initial daemon check", () => {
    const paths = conductorPathsForManifest(manifestPath);
    let held: ReturnType<typeof acquireDaemonLock>;
    const terminateLaneProcesses = vi.fn(() => ({ termSignaled: 0, killSignaled: 0, survivors: 0 }));
    try {
      expect(cleanup({
        now: () => {
          if (!held && existsSync(`${manifestPath}.mutation.lock`)) {
            held = acquireDaemonLock(paths.pidPath, new Date(T1));
          }
          return T1;
        }, terminateLaneProcesses
      })).toMatchObject({ cleanup: "skipped", reason: expect.stringMatching(/conductor is still driving/) });
      expect(terminateLaneProcesses).not.toHaveBeenCalled();
    } finally {
      if (held) releaseDaemonLock(paths.pidPath, held.startedAt);
    }
  });

  it("retains the claim lock through bounded TERM/KILL identity rechecks", () => {
    const signals: Array<[number, NodeJS.Signals]> = [];
    const inspections = new Map<number, number>();
    expect(cleanup({
      terminateLaneProcesses: (lanes) => defaultTerminateLaneProcesses(lanes, {
        inspectLaneProcess: (lane) => {
          expect(existsSync(`${manifestPath}.mutation.lock`)).toBe(true);
          const count = (inspections.get(lane.pid!) ?? 0) + 1;
          inspections.set(lane.pid!, count);
          return { state: count === 1 ? "owned" : "foreign", detail: "fixture PID reused after TERM" };
        },
        isLaneProcessAlive: () => true,
        signalLaneProcessGroup: (pid, signal) => {
          expect(existsSync(`${manifestPath}.mutation.lock`)).toBe(true);
          signals.push([pid, signal]);
          return true;
        },
        graceMs: 25,
        wait: () => expect(existsSync(`${manifestPath}.mutation.lock`)).toBe(true)
      })
    })).toMatchObject({ cleanup: "pending", cleanupPendingSurvivors: 2 });
    expect(signals).toEqual([[71_001, "SIGTERM"], [71_002, "SIGTERM"]]);
    expect([...inspections.values()]).toEqual([2, 2]);
    expect(existsSync(`${manifestPath}.mutation.lock`)).toBe(false);
  });

  it("releases both locks when an injected sweep fails", () => {
    expect(() => cleanup({ terminateLaneProcesses: () => { throw new Error("fixture failure"); } })).toThrow("fixture failure");
    expect(existsSync(`${manifestPath}.mutation.lock`)).toBe(false);
    expect(existsSync(conductorPathsForManifest(manifestPath).cleanupPidPath)).toBe(false);
  });
});
