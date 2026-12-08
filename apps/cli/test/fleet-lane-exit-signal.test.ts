import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  fleetLaneLogGrowthDeltaBytes,
  fleetLaneLogGrowthVetoesKill,
  type FleetLaneLogWatchdogObservation
} from "../src/fleet-conductor.js";
import { readFleetLaneExitStatus } from "../src/fleet-supervisor.js";

// BL-1743 units: the kill veto must read a DELTA, and a lane's `.exit` file must
// be process-terminal proof that outranks any log-size heuristic.

const T0 = "2026-08-15T10:00:00.000Z";

function observation(logBytes: number): FleetLaneLogWatchdogObservation {
  return { episodeKey: T0, logBytes, unchangedSince: T0, stallEmitted: false };
}

let root: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "serai-lane-exit-"));
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

describe("fleetLaneLogGrowthDeltaBytes", () => {
  it.each([
    ["growth", 4_096, observation(10), 4_086],
    ["frozen", 4_096, observation(4_096), 0],
    ["truncated log", 10, observation(4_096), -4_086]
  ])("measures %s against the previous observation", (_label, logBytes, previous, expected) => {
    expect(fleetLaneLogGrowthDeltaBytes({ logBytes, previous })).toBe(expected);
  });

  it.each([
    ["no previous observation", 4_096, undefined],
    ["unreadable current size", undefined, observation(10)],
    ["non-finite current size", Number.NaN, observation(10)],
    ["negative current size", -1, observation(10)]
  ])("reports no evidence for %s", (_label, logBytes, previous) => {
    expect(fleetLaneLogGrowthDeltaBytes({ logBytes, previous })).toBeUndefined();
  });
});

describe("fleetLaneLogGrowthVetoesKill", () => {
  it("vetoes only on a positive delta", () => {
    expect(fleetLaneLogGrowthVetoesKill({ logBytes: 4_096, previous: observation(10) })).toBe(true);
  });

  it("does not veto on a zero delta — a frozen log is not proof of life", () => {
    expect(fleetLaneLogGrowthVetoesKill({ logBytes: 4_096, previous: observation(4_096) })).toBe(false);
  });

  it("does not veto on a negative delta", () => {
    expect(fleetLaneLogGrowthVetoesKill({ logBytes: 10, previous: observation(4_096) })).toBe(false);
  });

  it("does not veto without a previous observation or a readable size", () => {
    expect(fleetLaneLogGrowthVetoesKill({ logBytes: 4_096 })).toBe(false);
    expect(fleetLaneLogGrowthVetoesKill({ previous: observation(10) })).toBe(false);
  });

  it("never vetoes for a lane whose wrapper already exited, however large the growth", () => {
    expect(fleetLaneLogGrowthVetoesKill({
      logBytes: 4_096_000,
      previous: observation(10),
      processExited: true
    })).toBe(false);
  });

  it("still vetoes a growing log when the process has not exited", () => {
    expect(fleetLaneLogGrowthVetoesKill({
      logBytes: 4_096,
      previous: observation(10),
      processExited: false
    })).toBe(true);
  });
});

describe("readFleetLaneExitStatus", () => {
  function exitPath(name: string, contents?: string): string {
    const dir = join(root, name, ".serai", "fleet");
    mkdirSync(dir, { recursive: true });
    const path = join(dir, "lane.exit");
    if (contents !== undefined) writeFileSync(path, contents);
    return path;
  }

  it("reports absent when the manifest row declares no exit path", () => {
    expect(readFleetLaneExitStatus({})).toEqual({ present: false });
  });

  it("reports absent, keeping the declared path, when the file does not exist", () => {
    const path = exitPath("missing");
    expect(readFleetLaneExitStatus({ exitStatusPath: path })).toEqual({ present: false, path });
  });

  it.each([
    ["clean success", "0\n", 0],
    ["non-zero status", "137\n", 137],
    ["unpadded status", "1", 1]
  ])("parses a %s wrapper record", (_label, contents, status) => {
    const path = exitPath(`status-${status}`, contents);
    expect(readFleetLaneExitStatus({ exitStatusPath: path })).toEqual({ present: true, path, status });
  });

  it("treats a garbled record as present with a diagnostic raw value", () => {
    const path = exitPath("garbled", "killed by the host\n");
    expect(readFleetLaneExitStatus({ exitStatusPath: path })).toEqual({
      present: true,
      path,
      raw: "killed by the host"
    });
  });

  it("treats an empty record as present without a status", () => {
    const path = exitPath("empty", "");
    expect(readFleetLaneExitStatus({ exitStatusPath: path })).toEqual({ present: true, path });
  });

  it("bounds a pathological record instead of reading it whole", () => {
    const path = exitPath("huge", "9".repeat(4_096));
    const signal = readFleetLaneExitStatus({ exitStatusPath: path });
    expect(signal.present).toBe(true);
    expect(signal.status).toBeUndefined();
    expect(signal.raw).toHaveLength(64);
  });

  it("reports absent — never death — when the path is unreadable", () => {
    const dir = join(root, "directory", ".serai", "fleet", "lane.exit");
    mkdirSync(dir, { recursive: true });
    expect(readFleetLaneExitStatus({ exitStatusPath: dir })).toEqual({ present: false, path: dir });
  });
});
