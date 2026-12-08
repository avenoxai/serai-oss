import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createDemoDataset } from "../src/fixtures.js";
import {
  loadMirrorSnapshot,
  MIRROR_PROJECTION_VERSION,
  MIRROR_SCHEMA_VERSION,
  mirrorSnapshotContractHash,
  persistMirrorSnapshot,
  readMirrorSnapshotSyncedAt
} from "../src/store/mirror.js";

// syncbloat-0923: the sync daemon's 30 s heartbeat parsed the whole 54.7 MB snapshot.json only to
// read `syncedAt`. readMirrorSnapshotSyncedAt answers from the fixed header probe instead, with the
// same acceptance loadMirrorSnapshot applies to a complete header.

const SCOPE = { workspaceId: "ws_demo", projectId: "proj_serai" };
const SYNCED_AT = "2026-09-23T15:20:00.000Z";

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "serai-snapshot-synced-at-"));
  vi.useFakeTimers();
  vi.setSystemTime(new Date(SYNCED_AT));
});

afterEach(() => {
  vi.useRealTimers();
  rmSync(dir, { recursive: true, force: true });
});

function writeHeader(header: Record<string, unknown>, datasetJson = "{}"): void {
  writeFileSync(join(dir, "snapshot.json"), `${JSON.stringify(header).slice(0, -1)},"dataset":${datasetJson}}`);
}

function header(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  const tuningVersion = "knobs.v1+ws.7";
  return {
    schemaVersion: MIRROR_SCHEMA_VERSION,
    projectionVersion: MIRROR_PROJECTION_VERSION,
    tuningVersion,
    syncedAt: SYNCED_AT,
    scope: SCOPE,
    contractHash: mirrorSnapshotContractHash({ projectionVersion: MIRROR_PROJECTION_VERSION, tuningVersion }),
    ...overrides
  };
}

describe("readMirrorSnapshotSyncedAt", () => {
  it("returns the same syncedAt loadMirrorSnapshot reports for a published snapshot", () => {
    persistMirrorSnapshot(dir, createDemoDataset(), SCOPE, { tuningVersion: "knobs.v1+ws.7" });

    expect(readMirrorSnapshotSyncedAt(dir)).toBe(SYNCED_AT);
    expect(loadMirrorSnapshot(dir)?.syncedAt).toBe(SYNCED_AT);
  });

  it("never parses the dataset: a torn body still yields the header's syncedAt", () => {
    persistMirrorSnapshot(dir, createDemoDataset(), SCOPE);
    const path = join(dir, "snapshot.json");
    const raw = readFileSync(path, "utf8");
    writeFileSync(path, raw.slice(0, raw.indexOf('"dataset"') + 24));

    expect(loadMirrorSnapshot(dir)).toBeUndefined();
    expect(readMirrorSnapshotSyncedAt(dir)).toBe(SYNCED_AT);
  });

  it("accepts a hand-written complete header in the published layout", () => {
    writeHeader(header());
    expect(readMirrorSnapshotSyncedAt(dir)).toBe(SYNCED_AT);
  });

  it.each([
    ["a different schema version", { schemaVersion: MIRROR_SCHEMA_VERSION + 1 }],
    ["a foreign projection version", {
      projectionVersion: MIRROR_PROJECTION_VERSION + 1,
      contractHash: mirrorSnapshotContractHash({ projectionVersion: MIRROR_PROJECTION_VERSION + 1, tuningVersion: "knobs.v1+ws.7" })
    }],
    ["a contract hash that does not match its own tuning version", { contractHash: "sha256:not-the-contract" }],
    ["a legacy header without projection fields", { projectionVersion: undefined, tuningVersion: undefined, contractHash: undefined }],
    ["a syncedAt that is not a date", { syncedAt: "not-a-timestamp" }]
  ] as const)("reads as absent for %s", (_label, overrides) => {
    writeHeader(header(overrides));
    expect(readMirrorSnapshotSyncedAt(dir)).toBeUndefined();
  });

  it("reads as absent for a missing file or a file without the dataset key in the probe window", () => {
    expect(readMirrorSnapshotSyncedAt(dir)).toBeUndefined();
    writeFileSync(join(dir, "snapshot.json"), JSON.stringify({ ...header(), padding: "x".repeat(16 * 1024) }));
    expect(readMirrorSnapshotSyncedAt(dir)).toBeUndefined();
  });
});
