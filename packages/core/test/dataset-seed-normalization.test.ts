import type { SupabaseClient } from "@supabase/supabase-js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createDemoDataset } from "../src/fixtures.js";
import { resolveHarnessProfiles } from "../src/harness.js";
import { retainedReceiptSlice } from "../src/receipt-slice.js";
import { malformedHubDatasetCollection } from "../src/store/empty-dataset.js";
import { loadMirrorSnapshot, MirrorSnapshotStore, persistMirrorSnapshot } from "../src/store/mirror.js";
import {
  createEmptyDataset,
  InMemoryHubStore,
  normalizeHubDatasetSeed,
  type HubDatasetSeed
} from "../src/store.js";
import { SupabaseHubStore } from "../src/supabase-store.js";

function expectCompleteDataset(dataset: HubDatasetSeed): void {
  const expectedKeys = Object.keys(createEmptyDataset()).sort();
  expect(Object.keys(dataset).sort()).toEqual(expectedKeys);
  for (const key of expectedKeys) {
    expect(Array.isArray(dataset[key as keyof HubDatasetSeed]), `${key} should be an array`).toBe(true);
  }
}

function fakeSupabaseClient(): SupabaseClient {
  return {} as SupabaseClient;
}

describe("normalizeHubDatasetSeed", () => {
  it("creates a complete detached dataset when the seed is undefined", () => {
    const first = normalizeHubDatasetSeed();
    const second = normalizeHubDatasetSeed();

    expectCompleteDataset(first);
    expect(first).not.toBe(second);
    for (const key of Object.keys(first) as Array<keyof typeof first>) {
      expect(first[key], `${String(key)} should be independently allocated`).not.toBe(second[key]);
    }
  });

  it("normalizes an empty legacy seed without mutating its source", () => {
    const seed: HubDatasetSeed = {};
    const normalized = normalizeHubDatasetSeed(seed);

    expectCompleteDataset(normalized);
    expect(normalized).not.toBe(seed);
    expect(seed).toEqual({});
  });

  it("fills a partial seed while cloning every supplied array", () => {
    const workspaces = [{
      id: "ws_partial",
      slug: "partial",
      name: "Partial",
      ownerId: "member_partial",
      createdAt: "2026-07-30T00:00:00.000Z"
    }];
    const receipts: HubDatasetSeed["receipts"] = [];
    const seed: HubDatasetSeed = { workspaces, receipts };

    const normalized = normalizeHubDatasetSeed(seed);

    expectCompleteDataset(normalized);
    expect(normalized.workspaces).toEqual(workspaces);
    expect(normalized.workspaces).not.toBe(workspaces);
    expect(normalized.workspaces[0]).not.toBe(workspaces[0]);
    expect(normalized.receipts).not.toBe(receipts);
    expect(seed).toEqual({ workspaces, receipts });
  });

  it("treats explicitly undefined collections as missing without rewriting the source", () => {
    const seed: HubDatasetSeed = {
      agentHeartbeats: undefined,
      toolInvocationOutbox: undefined
    };

    const normalized = normalizeHubDatasetSeed(seed);

    expectCompleteDataset(normalized);
    expect(normalized.agentHeartbeats).toEqual([]);
    expect(normalized.toolInvocationOutbox).toEqual([]);
    expect(Object.hasOwn(seed, "agentHeartbeats")).toBe(true);
    expect(Object.hasOwn(seed, "toolInvocationOutbox")).toBe(true);
    expect(seed.agentHeartbeats).toBeUndefined();
    expect(seed.toolInvocationOutbox).toBeUndefined();
  });

  it("deep-clones a full seed and preserves the exhaustive collection key set", () => {
    const seed = createDemoDataset();
    const before = structuredClone(seed);

    const normalized = normalizeHubDatasetSeed(seed);

    expectCompleteDataset(normalized);
    expect(normalized).toEqual(seed);
    expect(seed).toEqual(before);
    expect(normalized).not.toBe(seed);
    for (const key of Object.keys(seed) as Array<keyof typeof seed>) {
      expect(normalized[key], `${String(key)} should not share its source array`).not.toBe(seed[key]);
    }
    expect(normalized.workspaces[0]).not.toBe(seed.workspaces[0]);
  });

  it("normalizes in place with clone false and retains every supplied identity", () => {
    const workspaces: NonNullable<HubDatasetSeed["workspaces"]> = [];
    const receipts: NonNullable<HubDatasetSeed["receipts"]> = [];
    const source: HubDatasetSeed = {
      workspaces,
      receipts,
      agentHeartbeats: undefined
    };

    const normalized = normalizeHubDatasetSeed(source, { clone: false });

    expectCompleteDataset(normalized);
    expect(normalized).toBe(source);
    expect(normalized.workspaces).toBe(workspaces);
    expect(normalized.receipts).toBe(receipts);
    expect(normalized.agentHeartbeats).toEqual([]);

    const fullSeed = createDemoDataset();
    const normalizedFullSeed = normalizeHubDatasetSeed(fullSeed, { clone: false });
    expect(normalizedFullSeed).toBe(fullSeed);
    for (const key of Object.keys(fullSeed) as Array<keyof typeof fullSeed>) {
      expect(normalizedFullSeed[key], `${String(key)} should retain its source array`).toBe(fullSeed[key]);
    }
  });

  it("gives both in-memory and Supabase construction the same complete seed semantics", () => {
    const inMemorySeed: HubDatasetSeed = { receipts: [] };
    const supabaseSeed: HubDatasetSeed = { receipts: [] };

    const inMemory = new InMemoryHubStore(inMemorySeed, { clone: false });
    const supabase = new SupabaseHubStore(supabaseSeed, {
      clone: false,
      client: fakeSupabaseClient(),
      url: "https://example.invalid",
      serviceRoleKey: "sk-FAKE_TEST_TOKEN_xxxxxxxxxxxxxxxxxxxxx"
    });

    expect(inMemory.snapshot()).toBe(inMemorySeed);
    expect(supabase.snapshot()).toBe(supabaseSeed);
    expectCompleteDataset(inMemory.snapshot());
    expectCompleteDataset(supabase.snapshot());

    const clonedInMemorySeed: HubDatasetSeed = { receipts: [] };
    const clonedSupabaseSeed: HubDatasetSeed = { receipts: [] };
    const clonedInMemory = new InMemoryHubStore(clonedInMemorySeed);
    const clonedSupabase = new SupabaseHubStore(clonedSupabaseSeed, {
      client: fakeSupabaseClient(),
      url: "https://example.invalid",
      serviceRoleKey: "sk-FAKE_TEST_TOKEN_xxxxxxxxxxxxxxxxxxxxx"
    });

    expect(clonedInMemory.snapshot()).not.toBe(clonedInMemorySeed);
    expect(clonedInMemory.snapshot().receipts).not.toBe(clonedInMemorySeed.receipts);
    expect(clonedSupabase.snapshot()).not.toBe(clonedSupabaseSeed);
    expect(clonedSupabase.snapshot().receipts).not.toBe(clonedSupabaseSeed.receipts);
    expect(clonedInMemorySeed).toEqual({ receipts: [] });
    expect(clonedSupabaseSeed).toEqual({ receipts: [] });

    const undefinedInMemory = new InMemoryHubStore(undefined);
    const undefinedSupabase = new SupabaseHubStore(undefined, {
      client: fakeSupabaseClient(),
      url: "https://example.invalid",
      serviceRoleKey: "sk-FAKE_TEST_TOKEN_xxxxxxxxxxxxxxxxxxxxx"
    });
    expectCompleteDataset(undefinedInMemory.snapshot());
    expectCompleteDataset(undefinedSupabase.snapshot());
  });
});

// Issue #702: readers such as retainedReceiptSlice and resolveHarnessProfiles take the dataset's
// collections as arrays. That holds because every store builds its dataset through
// normalizeHubDatasetSeed, so the boundary is what these tests pin: absent collections are
// filled, and a collection that is present but not an array is refused by name rather than
// papered over with an empty one.
const READER_SCOPE = { workspaceId: "ws_demo", projectId: "proj_serai" };

const MALFORMED_VALUES: Array<[label: string, value: unknown, described: string]> = [
  ["null", null, "null"],
  ["a string", "receipts", "string"],
  ["a plain object", { 0: "row" }, "object"],
  ["a number", 0, "number"],
  ["false", false, "boolean"]
];

function malformedSeed(collection: string, value: unknown): HubDatasetSeed {
  return { workspaces: [], [collection]: value } as unknown as HubDatasetSeed;
}

describe("malformedHubDatasetCollection", () => {
  it.each([
    ["an empty object", {}],
    ["a complete dataset", createDemoDataset()],
    ["explicitly undefined collections", { receipts: undefined, harnessProfiles: undefined }],
    ["a non-collection key of any shape", { notACollection: null, receipts: [] }]
  ])("accepts %s", (_label, candidate) => {
    expect(malformedHubDatasetCollection(candidate)).toBeUndefined();
  });

  it.each(MALFORMED_VALUES)("names a collection holding %s", (_label, value) => {
    expect(malformedHubDatasetCollection(malformedSeed("receipts", value))).toBe("receipts");
    expect(malformedHubDatasetCollection(malformedSeed("harnessProfiles", value))).toBe("harnessProfiles");
  });

  it("covers every collection of the dataset, not a hand-picked few", () => {
    for (const collection of Object.keys(createEmptyDataset())) {
      expect(malformedHubDatasetCollection(malformedSeed(collection, null)), collection).toBe(collection);
    }
  });
});

describe("dataset boundary for readers (issue #702)", () => {
  it.each([
    ["absent", {}],
    ["explicitly undefined", { receipts: undefined, harnessProfiles: undefined }]
  ])("gives readers empty collections when receipts and harnessProfiles are %s", (_label, seed) => {
    for (const clone of [true, false]) {
      const dataset = new InMemoryHubStore({ ...seed } as HubDatasetSeed, { clone }).snapshot();
      expect(retainedReceiptSlice(dataset, READER_SCOPE)).toEqual({
        receipts: [],
        coverage: { basis: "retained-records", complete: true }
      });
      expect(retainedReceiptSlice(dataset).receipts).toEqual([]);
      expect(resolveHarnessProfiles(dataset, READER_SCOPE)).toEqual([]);
    }
  });

  it.each(MALFORMED_VALUES)("refuses a seed whose collection is %s, by name", (_label, value, described) => {
    for (const collection of ["receipts", "harnessProfiles"]) {
      const expected = new RegExp(`^Hub dataset collection "${collection}" must be an array, got ${described}\\.$`);
      for (const clone of [true, false]) {
        const seed = malformedSeed(collection, value);
        expect(() => normalizeHubDatasetSeed(seed, { clone })).toThrow(expected);
        expect(() => normalizeHubDatasetSeed(seed, { clone })).toThrow(TypeError);
        // Refused before anything was filled in: an in-place normalization leaves no half-built seed.
        expect(Object.keys(seed).sort()).toEqual([collection, "workspaces"].sort());
        expect(() => new InMemoryHubStore(seed, { clone })).toThrow(expected);
        expect(() => new SupabaseHubStore(seed, {
          clone,
          client: fakeSupabaseClient(),
          url: "https://example.invalid",
          serviceRoleKey: ["sk", "FAKE_TEST_TOKEN_xxxxxxxxxxxxxxxxxxxxx"].join("-")
        })).toThrow(expected);
      }
    }
  });

  it("does not turn a malformed collection into an empty one", () => {
    // The shape the issue's `?? []` would have reported as "no receipts".
    const seed = malformedSeed("receipts", null);
    let normalized: HubDatasetSeed | undefined;
    try {
      normalized = normalizeHubDatasetSeed(seed);
    } catch {
      normalized = undefined;
    }
    expect(normalized).toBeUndefined();
    expect((seed as { receipts: unknown }).receipts).toBeNull();
  });
});

describe("MirrorSnapshotStore over a snapshot with a malformed collection (issue #702)", () => {
  const SYNCED_AT = "2026-10-06T01:00:00.000Z";
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "serai-dataset-boundary-"));
    vi.useFakeTimers();
    vi.setSystemTime(new Date(SYNCED_AT));
  });

  afterEach(() => {
    vi.useRealTimers();
    rmSync(dir, { recursive: true, force: true });
  });

  function publish(edit: (dataset: Record<string, unknown>) => void): void {
    persistMirrorSnapshot(dir, createDemoDataset(), READER_SCOPE);
    const path = join(dir, "snapshot.json");
    const file = JSON.parse(readFileSync(path, "utf8")) as { dataset: Record<string, unknown> };
    edit(file.dataset);
    writeFileSync(path, JSON.stringify(file));
  }

  it("adopts a snapshot that merely lacks collections and completes it", () => {
    publish((dataset) => {
      delete dataset.receipts;
      delete dataset.harnessProfiles;
    });
    const store = new MirrorSnapshotStore(createEmptyDataset(), dir, { expectedScope: READER_SCOPE });
    expect(store.mirrorSyncedAt).toBe(SYNCED_AT);
    expectCompleteDataset(store.snapshot());
    expect(store.snapshot().workspaces.length).toBeGreaterThan(0);
    expect(retainedReceiptSlice(store.snapshot(), READER_SCOPE).receipts).toEqual([]);
    expect(resolveHarnessProfiles(store.snapshot(), READER_SCOPE)).toEqual([]);
  });

  it.each([
    ["receipts", null],
    ["harnessProfiles", null],
    ["receipts", "torn"],
    ["harnessProfiles", {}]
  ])("boots cold instead of serving a snapshot whose %s is %j", (collection, value) => {
    publish((dataset) => { dataset[collection] = value; });
    // The loader still returns the file: the closeout-evidence paths read it defensively.
    const preloaded = loadMirrorSnapshot(dir, { expectedScope: READER_SCOPE });
    expect(preloaded?.syncedAt).toBe(SYNCED_AT);

    for (const options of [{ expectedScope: READER_SCOPE }, { expectedScope: READER_SCOPE, preloaded }]) {
      const store = new MirrorSnapshotStore(createEmptyDataset(), dir, options);
      // Undefined is what the CLI's mirror selectors compare against to fall back to the durable store.
      expect(store.mirrorSyncedAt).toBeUndefined();
      expectCompleteDataset(store.snapshot());
      expect(store.snapshot().workspaces).toEqual([]);
    }
  });
});
