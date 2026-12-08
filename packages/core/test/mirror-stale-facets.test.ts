import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createDemoDataset } from "../src/fixtures.js";
import { createEmptyDataset } from "../src/store.js";
import {
  loadMirrorSnapshot,
  MIRROR_PROJECTION_VERSION,
  MIRROR_SCHEMA_VERSION,
  MirrorSnapshotStore,
  mirrorSnapshotContractHash,
  persistMirrorSnapshot,
  readMirrorSnapshotStaleFacets,
  readMirrorSnapshotSyncedAt
} from "../src/store/mirror.js";

// REFRESH-TIMEOUT-0925. When the sync daemon carries a degraded facet forward from the previous
// snapshot, the new snapshot says so in its header: `staleFacets` names each carried facet and when
// its rows were last read. The marker is additive, so a snapshot without it (every snapshot published
// before this change) keeps loading. A marker that is present but malformed is not the same as no
// marker: the snapshot carried something and no longer says what or since when, so it is a cold cache
// to the full load and to the header probe alike.

const SCOPE = { workspaceId: "ws_demo", projectId: "proj_serai" };
const SYNCED_AT = "2026-09-25T15:00:00.000Z";
const STALE_SINCE = "2026-09-25T14:47:52.000Z";

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "serai-stale-facets-"));
  vi.useFakeTimers();
  vi.setSystemTime(new Date(SYNCED_AT));
});

afterEach(() => {
  vi.useRealTimers();
  rmSync(dir, { recursive: true, force: true });
});

function rawSnapshot(): string {
  return readFileSync(join(dir, "snapshot.json"), "utf8");
}

// Values a lenient date parser accepts but that are not a strict, zoned, calendar-possible instant.
// The only writer emits `toISOString()`, so one of these in a marker means the file was damaged or
// edited by hand, and a carried facet's age must not be taken from it.
const LOOSE_SINCE_VALUES: ReadonlyArray<readonly [string, string]> = [
  ["a month phrase", "Dec 2026"],
  ["a time with no zone", "2026-09-25T14:47:52.000"],
  ["a date with no time", "2026-09-25"],
  ["a day the calendar does not have", "2026-02-30T00:00:00Z"],
  ["a space instead of the T", "2026-09-25 14:47:52Z"]
];

// Strict instants in spellings other than the writer's own: all still load.
const STRICT_SINCE_VALUES: ReadonlyArray<readonly [string, string]> = [
  ["a Z time without a fraction", "2026-09-25T14:47:52Z"],
  ["a +00:00 offset", "2026-09-25T14:47:52.000+00:00"],
  ["an offset that puts the wall clock after the publication", "2026-09-25T17:47:52+03:00"]
];

const MALFORMED_MARKERS: ReadonlyArray<readonly [string, unknown]> = [
  ["a non-array marker", { facet: "documents", since: STALE_SINCE }],
  ["a null marker", null],
  ["a string marker", "documents"],
  ["a number marker", 0],
  ["an entry that is not an object", ["documents"]],
  ["an entry that is a list", [[{ facet: "documents", since: STALE_SINCE }]]],
  ["an empty facet name", [{ facet: "", since: STALE_SINCE }]],
  ["a since that is not a time", [{ facet: "documents", since: "yesterday" }]],
  ["a since that is missing", [{ facet: "documents" }]],
  ["one bad entry among good ones", [{ facet: "documents", since: STALE_SINCE }, { facet: "retrieval" }]],
  ...LOOSE_SINCE_VALUES.map(([name, since]) => [`a since that is ${name}`, [{ facet: "documents", since }]] as const)
];

/** A current-format snapshot written by hand, with `staleFacets` exactly as given (omitted when undefined). */
function writeSnapshotWithMarker(staleFacets: unknown): void {
  const tuningVersion = "knobs.v1+ws.7";
  const header = {
    schemaVersion: MIRROR_SCHEMA_VERSION,
    projectionVersion: MIRROR_PROJECTION_VERSION,
    tuningVersion,
    syncedAt: SYNCED_AT,
    scope: SCOPE,
    contractHash: mirrorSnapshotContractHash({ projectionVersion: MIRROR_PROJECTION_VERSION, tuningVersion }),
    ...(staleFacets === undefined ? {} : { staleFacets })
  };
  writeFileSync(join(dir, "snapshot.json"), JSON.stringify({ ...header, dataset: createDemoDataset() }));
}

describe("mirror snapshot staleFacets header", () => {
  it("publishes carried facets in the header, after syncedAt and before the dataset", () => {
    const header = persistMirrorSnapshot(dir, createDemoDataset(), SCOPE, {
      staleFacets: [{ facet: "skillForgeObservationWindow", since: STALE_SINCE }]
    });

    expect(header.staleFacets).toEqual([{ facet: "skillForgeObservationWindow", since: STALE_SINCE }]);
    const raw = rawSnapshot();
    expect(raw.indexOf('"syncedAt"')).toBeLessThan(raw.indexOf('"staleFacets"'));
    expect(raw.indexOf('"staleFacets"')).toBeLessThan(raw.indexOf('"dataset"'));
    const loaded = loadMirrorSnapshot(dir, { expectedScope: SCOPE });
    expect(loaded?.syncedAt).toBe(SYNCED_AT);
    expect(loaded?.staleFacets).toEqual([{ facet: "skillForgeObservationWindow", since: STALE_SINCE }]);
    // The fixed-size header probe still answers with the snapshot's own time, not a stale facet's.
    expect(readMirrorSnapshotSyncedAt(dir)).toBe(SYNCED_AT);
  });

  it.each([
    ["no option", undefined],
    ["an empty list", []]
  ] as const)("writes no marker at all for %s, so the header shape is unchanged", (_name, staleFacets) => {
    const header = persistMirrorSnapshot(dir, createDemoDataset(), SCOPE, staleFacets ? { staleFacets } : {});

    expect(Object.keys(header)).toEqual(["schemaVersion", "projectionVersion", "tuningVersion", "syncedAt", "scope", "contractHash"]);
    expect(rawSnapshot()).not.toContain("staleFacets");
    expect(loadMirrorSnapshot(dir)).not.toHaveProperty("staleFacets");
  });

  it.each(MALFORMED_MARKERS)("reads a snapshot whose marker is malformed (%s) as a cold cache", (_name, staleFacets) => {
    writeSnapshotWithMarker(staleFacets);

    expect(loadMirrorSnapshot(dir, { expectedScope: SCOPE })).toBeUndefined();
    expect(loadMirrorSnapshot(dir)).toBeUndefined();
  });

  it.each(MALFORMED_MARKERS)("gives the header probe the same verdict for a malformed marker (%s)", (_name, staleFacets) => {
    writeSnapshotWithMarker(staleFacets);

    expect(readMirrorSnapshotStaleFacets(dir)).toEqual([]);
    expect(readMirrorSnapshotSyncedAt(dir)).toBeUndefined();
  });

  it.each([
    ["an empty list, which is no marker", [], undefined],
    ["one entry", [{ facet: "documents", since: STALE_SINCE }], [{ facet: "documents", since: STALE_SINCE }]],
    ["an entry with an extra field holding a list", [{ facet: "documents", since: STALE_SINCE, note: ["x", { y: [1] }] }], [{ facet: "documents", since: STALE_SINCE }]],
    ["a facet name with brackets, braces and quotes", [{ facet: 'odd]}"[{\\name', since: STALE_SINCE }], [{ facet: 'odd]}"[{\\name', since: STALE_SINCE }]]
  ])("loads a well-formed marker (%s), and the header probe agrees", (_name, staleFacets, expected) => {
    writeSnapshotWithMarker(staleFacets);

    const loaded = loadMirrorSnapshot(dir, { expectedScope: SCOPE });
    expect(loaded?.syncedAt).toBe(SYNCED_AT);
    expect(loaded?.dataset.workspaces.length).toBeGreaterThan(0);
    if (expected) expect(loaded?.staleFacets).toEqual(expected);
    else expect(loaded).not.toHaveProperty("staleFacets");
    expect(readMirrorSnapshotStaleFacets(dir)).toEqual(expected ?? []);
    expect(readMirrorSnapshotSyncedAt(dir)).toBe(SYNCED_AT);
  });

  it.each(STRICT_SINCE_VALUES)("still loads a marker whose since is %s, on the full load and the probe", (_name, since) => {
    writeSnapshotWithMarker([{ facet: "documents", since }]);

    expect(loadMirrorSnapshot(dir, { expectedScope: SCOPE })?.staleFacets).toEqual([{ facet: "documents", since }]);
    expect(readMirrorSnapshotStaleFacets(dir)).toEqual([{ facet: "documents", since }]);
    expect(readMirrorSnapshotSyncedAt(dir)).toBe(SYNCED_AT);
  });

  it("is not fooled by a marker-shaped string inside another header field", () => {
    const tuningVersion = 'knobs "staleFacets": nope';
    writeFileSync(join(dir, "snapshot.json"), JSON.stringify({
      schemaVersion: MIRROR_SCHEMA_VERSION,
      projectionVersion: MIRROR_PROJECTION_VERSION,
      tuningVersion,
      syncedAt: SYNCED_AT,
      scope: SCOPE,
      contractHash: mirrorSnapshotContractHash({ projectionVersion: MIRROR_PROJECTION_VERSION, tuningVersion }),
      dataset: createDemoDataset()
    }));

    expect(loadMirrorSnapshot(dir, { expectedScope: SCOPE })?.syncedAt).toBe(SYNCED_AT);
    expect(readMirrorSnapshotStaleFacets(dir)).toEqual([]);
  });
});

// The store ages adopted approval rows by the marker when the approvals facet was carried. A marker it
// cannot read must never fall back to the publication time: nothing is adopted at all.
describe("adopted approvals and the staleFacets marker", () => {
  function adopt() {
    const store = new MirrorSnapshotStore(createEmptyDataset(), dir, { expectedScope: SCOPE });
    return { store, adopted: store.adoptedMirrorApprovals(SCOPE) };
  }

  it("ages adopted approvals by the publication time when there is no marker", () => {
    writeSnapshotWithMarker(undefined);
    const { store, adopted } = adopt();

    expect(store.mirrorSyncedAt).toBe(SYNCED_AT);
    expect(adopted?.syncedAt).toBe(SYNCED_AT);
    expect(adopted?.approvals.length).toBeGreaterThan(0);
  });

  it("ages adopted approvals by a valid marker for the approvals facet", () => {
    writeSnapshotWithMarker([{ facet: "approvals", since: STALE_SINCE }]);
    const { store, adopted } = adopt();

    expect(store.mirrorStaleFacets).toEqual([{ facet: "approvals", since: STALE_SINCE }]);
    expect(adopted?.syncedAt).toBe(STALE_SINCE);
  });

  it.each([
    ["a since that is not a time", [{ facet: "approvals", since: "yesterday" }]],
    ["a since that is missing", [{ facet: "approvals" }]],
    ["a since that is a number", [{ facet: "approvals", since: 1_758_811_672_000 }]],
    ["a good approvals entry beside a bad one", [{ facet: "approvals", since: STALE_SINCE }, { facet: "documents", since: "" }]],
    ["a marker that is not a list", { facet: "approvals", since: STALE_SINCE }],
    ["a null marker", null]
  ])("adopts nothing from a snapshot whose marker has %s", (_name, staleFacets) => {
    writeSnapshotWithMarker(staleFacets);
    const { store, adopted } = adopt();

    expect(adopted).toBeUndefined();
    expect(store.mirrorSyncedAt).toBeUndefined();
    expect(store.mirrorStaleFacets).toBeUndefined();
    expect(store.snapshot().approvals).toEqual([]);
  });

  it.each(LOOSE_SINCE_VALUES)("adopts nothing, and never returns the value as an age, for a since that is %s", (_name, since) => {
    writeSnapshotWithMarker([{ facet: "approvals", since }]);
    const { store, adopted } = adopt();

    expect(adopted).toBeUndefined();
    expect(store.mirrorSyncedAt).toBeUndefined();
    expect(store.mirrorStaleFacets).toBeUndefined();
    expect(store.snapshot().approvals).toEqual([]);

    const handed = JSON.parse(readFileSync(join(dir, "snapshot.json"), "utf8"));
    const preloaded = new MirrorSnapshotStore(createEmptyDataset(), dir, { expectedScope: SCOPE, preloaded: handed });
    expect(preloaded.adoptedMirrorApprovals(SCOPE)).toBeUndefined();
    expect(preloaded.mirrorSyncedAt).toBeUndefined();
  });

  it.each(STRICT_SINCE_VALUES)("ages adopted approvals by a since that is %s, read as an instant", (_name, since) => {
    writeSnapshotWithMarker([{ facet: "approvals", since }]);
    const { store, adopted } = adopt();

    // Every row is 14:47:52Z, earlier than the 15:00Z publication, so the marker is the age.
    expect(store.mirrorStaleFacets).toEqual([{ facet: "approvals", since }]);
    expect(adopted?.syncedAt).toBe(since);
    expect(adopted?.approvals.length).toBeGreaterThan(0);
  });

  it.each([
    ["Z", "2026-09-25T15:00:00.001Z"],
    ["an offset whose wall clock reads earlier", "2026-09-25T14:30:00.000-01:00"]
  ])("keeps the publication time when the marker (%s) is later than its own snapshot", (_name, since) => {
    writeSnapshotWithMarker([{ facet: "approvals", since }]);

    expect(adopt().adopted?.syncedAt).toBe(SYNCED_AT);
  });

  it("refuses a handed-off parse whose marker is malformed, like its own load", () => {
    writeSnapshotWithMarker([{ facet: "approvals", since: "yesterday" }]);
    const handed = JSON.parse(readFileSync(join(dir, "snapshot.json"), "utf8"));
    const store = new MirrorSnapshotStore(createEmptyDataset(), dir, { expectedScope: SCOPE, preloaded: handed });

    expect(store.adoptedMirrorApprovals(SCOPE)).toBeUndefined();
    expect(store.mirrorSyncedAt).toBeUndefined();
    expect(store.snapshot().approvals).toEqual([]);
  });
});

// Review F1: the daemon decides from the fixed header probe whether a cycle must keep carrying a
// facet, so the 62 MB snapshot is parsed only when something is actually carried.
describe("readMirrorSnapshotStaleFacets", () => {
  it("reads the marker from the header probe of a published snapshot", () => {
    persistMirrorSnapshot(dir, createDemoDataset(), SCOPE, {
      staleFacets: [
        { facet: "retrieval", since: "2026-09-25T14:40:00.000Z" },
        { facet: "skillForgeObservationWindow", since: STALE_SINCE }
      ]
    });

    expect(readMirrorSnapshotStaleFacets(dir)).toEqual([
      { facet: "retrieval", since: "2026-09-25T14:40:00.000Z" },
      { facet: "skillForgeObservationWindow", since: STALE_SINCE }
    ]);
  });

  it("returns nothing for a snapshot without a marker, and for no snapshot at all", () => {
    expect(readMirrorSnapshotStaleFacets(dir)).toEqual([]);
    persistMirrorSnapshot(dir, createDemoDataset(), SCOPE);
    expect(readMirrorSnapshotStaleFacets(dir)).toEqual([]);
  });

  it.each([
    ["a foreign projection version", { projectionVersion: MIRROR_PROJECTION_VERSION - 1 }],
    ["a contract hash that does not match the header", { contractHash: "not-the-contract" }],
    ["a malformed marker", { staleFacets: [{ facet: "documents", since: "yesterday" }] }]
  ])("returns nothing for %s, like the syncedAt probe", (_name, overrides) => {
    const tuningVersion = "knobs.v1+ws.7";
    const header = {
      schemaVersion: MIRROR_SCHEMA_VERSION,
      projectionVersion: MIRROR_PROJECTION_VERSION,
      tuningVersion,
      syncedAt: SYNCED_AT,
      scope: SCOPE,
      contractHash: mirrorSnapshotContractHash({ projectionVersion: MIRROR_PROJECTION_VERSION, tuningVersion }),
      staleFacets: [{ facet: "documents", since: STALE_SINCE }],
      ...overrides
    };
    writeFileSync(join(dir, "snapshot.json"), JSON.stringify({ ...header, dataset: createDemoDataset() }));

    expect(readMirrorSnapshotStaleFacets(dir)).toEqual([]);
  });
});
