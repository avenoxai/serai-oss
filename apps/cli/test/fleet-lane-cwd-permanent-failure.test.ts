import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  FLEET_LANE_CWD_READ_ATTEMPTS,
  FLEET_LANE_CWD_RETRY_DELAY_MS,
  inspectFleetLaneProcess,
  type FleetManifest
} from "../src/fleet-supervisor.js";

/**
 * The cwd retry exists for a TRANSIENT unreadable answer. Only one failure is classified as
 * permanent: the default reader on win32, where neither procfs nor lsof exists. Everything else —
 * any injected reader on any platform, and the default reader on POSIX — keeps the full budget.
 *
 * The lane leader here is this test process: alive, inspectable, and never in the lane worktree.
 * No lane is spawned and no clock is read: the pause is the injected `sleep`, so a retry shows up
 * as a recorded call instead of as wall time.
 */
describe("fleet lane cwd read: permanent versus transient failure", () => {
  let worktree: string;

  beforeEach(() => {
    worktree = mkdtempSync(join(tmpdir(), "serai-fleet-cwd-permanent-"));
  });

  afterEach(() => {
    rmSync(worktree, { recursive: true, force: true });
  });

  function lane(): FleetManifest["lanes"][number] {
    return {
      index: 0,
      laneId: "lane-cwd",
      baseCommit: "abc123",
      worktreePath: worktree,
      setupCommands: [],
      spawnCommand: "true",
      prompt: "prompt",
      model: "model",
      tier: "high",
      staggerOffsetMs: 0,
      title: "Lane",
      closeoutMode: "sessionless",
      laneClaims: [],
      env: {},
      status: "spawned",
      respawnCount: 0,
      pid: process.pid
    };
  }

  it("answers unknown on win32 with the default reader without pausing once", () => {
    const sleeps: number[] = [];
    const inspection = inspectFleetLaneProcess(lane(), { platform: "win32", sleep: (ms) => { sleeps.push(ms); } });
    // Fail-closed verdict, identical to the one the exhausted retry gave: never owned, never foreign.
    expect(inspection).toEqual({ state: "unknown", detail: "live process cwd is unreadable" });
    expect(sleeps).toEqual([]);
  });

  it.each(["win32", "linux", "darwin"] as const)(
    "keeps the full retry budget for an injected reader that stays unreadable on %s",
    (platform) => {
      const reads: number[] = [];
      const sleeps: number[] = [];
      const inspection = inspectFleetLaneProcess(lane(), {
        platform,
        readCwd: (pid) => { reads.push(pid); return undefined; },
        sleep: (ms) => { sleeps.push(ms); }
      });
      expect(inspection).toEqual({ state: "unknown", detail: "live process cwd is unreadable" });
      expect(reads).toEqual(Array.from({ length: FLEET_LANE_CWD_READ_ATTEMPTS }, () => process.pid));
      expect(sleeps).toEqual(Array.from({ length: FLEET_LANE_CWD_READ_ATTEMPTS - 1 }, () => FLEET_LANE_CWD_RETRY_DELAY_MS));
    }
  );

  it.each(["win32", "linux", "darwin"] as const)(
    "recovers from a transient unreadable answer through an injected reader on %s",
    (platform) => {
      let reads = 0;
      const sleeps: number[] = [];
      const inspection = inspectFleetLaneProcess(lane(), {
        platform,
        // Unreadable twice (the ENOENT/EBUSY race the retry is for), then the lane worktree.
        readCwd: () => { reads += 1; return reads < FLEET_LANE_CWD_READ_ATTEMPTS ? undefined : worktree; },
        sleep: (ms) => { sleeps.push(ms); }
      });
      // Past the cwd check: the next proof (the pidfile) is what is missing, not the cwd.
      expect(inspection).toEqual({ state: "unknown", detail: "lane pidfile is missing" });
      expect(reads).toBe(FLEET_LANE_CWD_READ_ATTEMPTS);
      expect(sleeps).toHaveLength(FLEET_LANE_CWD_READ_ATTEMPTS - 1);
    }
  );

  it.skipIf(process.platform === "win32").each(["linux", "darwin"] as const)(
    "still asks the default reader when the platform is %s",
    (platform) => {
      const sleeps: number[] = [];
      const inspection = inspectFleetLaneProcess(lane(), { platform, sleep: (ms) => { sleeps.push(ms); } });
      // The host reader really ran: it found this process somewhere other than the lane worktree.
      // (Under heavy load it may stay unreadable; then the retry budget, not a short-circuit, was spent.)
      if (inspection.state === "unknown") {
        expect(inspection.detail).toBe("live process cwd is unreadable");
        expect(sleeps).toHaveLength(FLEET_LANE_CWD_READ_ATTEMPTS - 1);
      } else {
        expect(inspection).toEqual({ state: "foreign", detail: "live process cwd does not match the lane worktree" });
      }
    }
  );
});
