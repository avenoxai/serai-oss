import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";

import {
  collectDoctorProcessCensus,
  fleetGroupNamesByRecency,
  type DoctorProcessRecord
} from "../src/doctor-census.js";

/**
 * DB31-8. The owned-fleet-process-group set is not decorative: `collectDoctorProcessCensus`
 * calls every `codex exec` process group that is NOT in it STALE. So a truncated scan does not
 * lose detail, it reports LIVE lanes as abandoned — and the operator kills them.
 *
 * Two defects were pinned here:
 *  1. the cap was 64 while a real machine carried 271 fleet group directories, and
 *  2. the truncation was unordered (raw dirent order), so which groups survived was decided by
 *     the filesystem's hash order rather than by which fleets are still running.
 *
 * The contract: the cap is large enough for an observed real machine, and once the cap does bite
 * the groups that survive are the most recently touched ones.
 */

/** Observed on the live machine when DB31-8 was filed; the cap must clear it with headroom. */
const OBSERVED_LIVE_FLEET_GROUP_DIRS = 271;

const STALE_THRESHOLD_MS = 60_000;

const roots: string[] = [];

function makeRoot(): string {
  const root = mkdtempSync(join(tmpdir(), "serai-doctor-census-recency-"));
  roots.push(root);
  return root;
}

afterAll(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

/**
 * Seed `count` fleet group directories under `<cacheRoot>/fleets`, each with a manifest naming a
 * single lane pid. Group i is stamped strictly newer than group i-1, so "newest" is unambiguous
 * regardless of the order the filesystem hands the entries back.
 */
function seedFleetGroups(cacheRoot: string, count: number): { pidOf: (index: number) => number } {
  const fleetRoot = join(cacheRoot, "fleets");
  mkdirSync(fleetRoot, { recursive: true });
  const pidOf = (index: number): number => 5_000 + index;
  const baseSeconds = Math.floor(Date.UTC(2026, 0, 1) / 1_000);
  for (let index = 0; index < count; index += 1) {
    // Scrambled names: a name-sorted implementation must not accidentally pass a recency test.
    const groupDir = join(fleetRoot, `group-${String((index * 37) % count).padStart(4, "0")}-${index}`);
    mkdirSync(groupDir, { recursive: true });
    writeFileSync(join(groupDir, "manifest.json"), JSON.stringify({ lanes: [{ pid: pidOf(index) }] }), "utf8");
  }
  // Stamp mtimes only after every file is written: writing into a directory bumps its mtime.
  for (let index = 0; index < count; index += 1) {
    const groupDir = join(fleetRoot, `group-${String((index * 37) % count).padStart(4, "0")}-${index}`);
    const seconds = baseSeconds + index;
    utimesSync(groupDir, seconds, seconds);
  }
  return { pidOf };
}

function codexRow(pgid: number): DoctorProcessRecord {
  return {
    pid: pgid,
    ppid: 1,
    pgid,
    elapsedMs: STALE_THRESHOLD_MS * 10,
    command: "/usr/local/bin/codex exec --sandbox workspace-write"
  };
}

function census(cacheRoot: string, homeRoot: string, processRows: DoctorProcessRecord[]) {
  return collectDoctorProcessCensus({
    homeDir: join(homeRoot, "home"),
    cwd: homeRoot,
    projectRoot: homeRoot,
    env: {},
    tempRoot: join(homeRoot, "tmp"),
    staleCodexThresholdMs: STALE_THRESHOLD_MS,
    dependencies: {
      listProcesses: () => processRows,
      resolveFleetCacheRoot: () => cacheRoot
    }
  });
}

/** The cap the implementation currently publishes, read from the census itself. */
function publishedCap(): number {
  const root = makeRoot();
  mkdirSync(join(root, "tmp"), { recursive: true });
  return census(join(root, "cache"), root, []).bounded.maxFleetManifests;
}

describe("doctor fleet-manifest census cap", () => {
  it("clears the fleet group directory count observed on a real machine", () => {
    expect(publishedCap()).toBeGreaterThanOrEqual(OBSERVED_LIVE_FLEET_GROUP_DIRS);
  });

  it("keeps every lane live when the machine carries more fleet groups than the old cap", () => {
    const root = makeRoot();
    const cacheRoot = join(root, "cache");
    mkdirSync(join(root, "tmp"), { recursive: true });
    const groups = 200;
    const { pidOf } = seedFleetGroups(cacheRoot, groups);
    const rows = Array.from({ length: groups }, (_value, index) => codexRow(pidOf(index)));

    const result = census(cacheRoot, root, rows);

    expect(result.censusUnavailable).toBeUndefined();
    expect(result.scanned.ownedFleetProcessGroups).toBe(groups);
    // Not one live lane may be reported stale: that readout is what gets lanes killed.
    expect(result.staleCodexExecGroups.map((group) => group.pgid)).toEqual([]);
  });
});

describe("doctor fleet-manifest truncation order", () => {
  it("keeps the most recently touched groups when the cap does bite", () => {
    const cap = publishedCap();
    const overflow = 24;
    const root = makeRoot();
    const cacheRoot = join(root, "cache");
    mkdirSync(join(root, "tmp"), { recursive: true });
    const total = cap + overflow;
    const { pidOf } = seedFleetGroups(cacheRoot, total);
    const newestIndexes = Array.from({ length: overflow }, (_value, offset) => total - 1 - offset);
    const oldestIndexes = Array.from({ length: overflow }, (_value, offset) => offset);
    const rows = [...newestIndexes, ...oldestIndexes].map((index) => codexRow(pidOf(index)));

    const result = census(cacheRoot, root, rows);
    const stalePgids = new Set(result.staleCodexExecGroups.map((group) => group.pgid));

    expect(result.censusUnavailable).toBeUndefined();
    // The cap still bounds the scan — it is a bound, not a promise to read everything.
    expect(result.scanned.ownedFleetProcessGroups).toBe(cap);
    // ...but what survives it is the newest groups, never an arbitrary dirent slice.
    expect(newestIndexes.filter((index) => stalePgids.has(pidOf(index)))).toEqual([]);
    // The evicted groups are the oldest ones, which is the whole point of ordering the truncation.
    expect(oldestIndexes.every((index) => stalePgids.has(pidOf(index)))).toBe(true);
  });

  it("never evicts an explicitly pinned manifest in favour of a newer group", () => {
    const cap = publishedCap();
    const root = makeRoot();
    const cacheRoot = join(root, "cache");
    mkdirSync(join(root, "tmp"), { recursive: true });
    seedFleetGroups(cacheRoot, cap + 8);
    const pinnedPid = 999_001;
    const pinned = join(root, "pinned-manifest.json");
    writeFileSync(pinned, JSON.stringify({ lanes: [{ pid: pinnedPid }] }), "utf8");

    const result = collectDoctorProcessCensus({
      homeDir: join(root, "home"),
      cwd: root,
      projectRoot: root,
      env: { SERAI_FLEET_MANIFEST: pinned },
      tempRoot: join(root, "tmp"),
      staleCodexThresholdMs: STALE_THRESHOLD_MS,
      dependencies: {
        listProcesses: () => [codexRow(pinnedPid)],
        resolveFleetCacheRoot: () => cacheRoot
      }
    });

    expect(result.scanned.ownedFleetProcessGroups).toBe(cap);
    expect(result.staleCodexExecGroups.map((group) => group.pgid)).toEqual([]);
  });
});

describe("fleetGroupNamesByRecency", () => {
  function seedNamed(entries: Array<{ name: string; seconds: number }>): string {
    const root = makeRoot();
    for (const entry of entries) {
      mkdirSync(join(root, entry.name), { recursive: true });
    }
    for (const entry of entries) {
      utimesSync(join(root, entry.name), entry.seconds, entry.seconds);
    }
    return root;
  }

  it("returns the newest entries first once the limit bites", () => {
    const root = seedNamed([
      { name: "alpha", seconds: 1_700_000_100 },
      { name: "bravo", seconds: 1_700_000_400 },
      { name: "charlie", seconds: 1_700_000_200 },
      { name: "delta", seconds: 1_700_000_300 }
    ]);

    expect(fleetGroupNamesByRecency(root, 2)).toEqual(["bravo", "delta"]);
  });

  it("returns every entry without stat work when the limit does not bite", () => {
    const root = seedNamed([
      { name: "alpha", seconds: 1_700_000_100 },
      { name: "bravo", seconds: 1_700_000_400 }
    ]);

    expect([...fleetGroupNamesByRecency(root, 8)].sort()).toEqual(["alpha", "bravo"]);
  });

  it("returns nothing for a non-positive limit instead of reading the directory", () => {
    expect(fleetGroupNamesByRecency(join(tmpdir(), "serai-doctor-census-does-not-exist"), 0)).toEqual([]);
  });

  it("orders ties by name rather than leaving them to the filesystem", () => {
    const root = seedNamed([
      { name: "aaa", seconds: 1_700_000_500 },
      { name: "bbb", seconds: 1_700_000_500 },
      { name: "ccc", seconds: 1_700_000_500 }
    ]);

    // Asserting the TIE-BREAK, not just determinism: `opendirSync` returns the same order for two
    // calls on an unchanged directory in one process, so `first === second` stays green with the
    // comparator's name clause deleted. The exact survivors are what the clause buys.
    expect(fleetGroupNamesByRecency(root, 2)).toEqual(["ccc", "bbb"]);
    // Stable across calls too: an unstable owned set reads as lanes appearing and disappearing.
    expect(fleetGroupNamesByRecency(root, 2)).toEqual(fleetGroupNamesByRecency(root, 2));
  });
});
