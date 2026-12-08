import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, truncateSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createDemoDataset, EMBEDDING_CACHE_SHARD_VECTORS, EmbeddingCacheCeilingError, embeddingCacheIoStats, embeddingCacheShardDir,
  InMemoryHubStore, legacyEmbeddingCachePath, loadEmbeddingCache, readEmbeddingCacheManifest, readEmbeddingCacheSyncState,
  embeddingCacheDir, resetEmbeddingCacheIoStats, resetEmbeddingVectorStores, tryWithPathLockAsync, upsertSyncScope, writeEmbeddingCache,
  type EmbeddingCacheHeader, type EmbeddingCacheSyncState
} from "@serai/core";
import {
  EMBEDDING_SYNC_LOCK_MAX_AGE_MS, EMBEDDING_SYNC_RETRY_BASE_MS, embeddingSyncDiagnosticSummary, embeddingSyncRetryDelayMs, parseEmbeddingVector, syncScopeEmbeddings,
  type EmbeddingAllRow, type EmbeddingRowFetcher, type EmbeddingSyncOutcome
} from "../src/embedding-sync.js";

import { buildEmbeddingScopeSync, createSyncDaemonController, type RealtimeClientLike } from "../src/sync-daemon.js";
import { handleSyncTickCommand } from "../src/handlers/sync.js";

const header: EmbeddingCacheHeader = {
  schemaVersion: 1, provider: "gemini", model: "test-model", dimensions: 2, inputVersion: "test-v1"
};
const NOW = new Date("2026-09-21T00:00:00.000Z");
const OLD = "2026-09-20T00:00:00.000Z";
function row(id: string, hash = id): EmbeddingAllRow {
  return { id, source_kind: "memories", source_metadata: {
    embeddingInputHash: hash, embeddingProvider: header.provider, embeddingModel: header.model,
    embeddingDimensions: header.dimensions, embeddingInputVersion: header.inputVersion
  }, embedding: [0.25, 0.75] };
}
const dirs: string[] = [];
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
async function fixture(run: (dir: string, original: string) => Promise<void>) {
  const dir = mkdtempSync(join(tmpdir(), "serai-embedding-completeness-"));
  dirs.push(dir);
  writeEmbeddingCache(dir, { ...header, syncedAt: OLD, vectors: { keep: [1, 0], old: [0, 1] } });
  await run(dir, bytes(dir));
}
function sync(dir: string, fetchRows: EmbeddingRowFetcher, vectorBatch = 200, now = NOW) {
  return syncScopeEmbeddings({ cacheDir: dir, scope: { workspaceId: "ws_demo", projectId: "proj_demo" },
    header, fetchRows, now, intervalMs: 600000, vectorBatch });
}
// The published generation: the manifest plus every shard it can reference, byte for byte. The
// attempt cursor (sync-state.json) is excluded on purpose: it advances on failed passes by design.
function bytes(dir: string) {
  const shardDir = join(dir, "embeddings/shards");
  const shards = existsSync(shardDir) ? readdirSync(shardDir).sort() : [];
  return JSON.stringify([
    readFileSync(join(dir, "embeddings/manifest.json"), "utf8"),
    ...shards.map((file) => [file, readFileSync(join(shardDir, file)).toString("base64")])
  ]);
}
const RETRY_AFTER_ONE_FAILURE_MS = 60_000;
const emptyDiagnostics = { gone: 0, unembeddable: 0, transportFailures: 0, goneIds: [], unembeddableIds: [], transportIds: [] };

describe("embedding sync publication completeness", () => {
  it("publishes a complete incremental pull, deduplicating content addresses", async () => fixture(async (dir) => {
    const calls: Parameters<EmbeddingRowFetcher>[0][] = [];
    const inventory = [row("keep"), row("new"), row("duplicate", "new")];
    const outcome = await sync(dir, async (query) => {
      calls.push(query);
      return query.withVectors ? [row("new"), row("new")] : inventory;
    });
    expect(outcome).toEqual({ skipped: false, remote: 2, pulled: 1, total: 2 });
    expect(calls[1]?.ids).toEqual(["new"]);
    expect(loadEmbeddingCache(dir)).toEqual({ ...header, syncedAt: NOW.toISOString(), vectors: { keep: [1, 0], new: [0.25, 0.75] } });
  }));

  it("publishes good batches on both sides of a transport failure and retries only the missing hash", async () => fixture(async (dir) => {
    const inventory = [row("keep"), row("new1"), row("new2"), row("new3")];
    const outcome = await sync(dir, async ({ withVectors, ids }) => {
      if (!withVectors) return inventory;
      if (ids?.[0] === "new2") throw new Error("second batch failed");
      return inventory.filter((item) => ids?.includes(item.id));
    }, 1);
    expect(outcome).toEqual({ skipped: false, remote: 4, pulled: 2, total: 3, diagnostics: {
      ...emptyDiagnostics, transportFailures: 1, transportIds: ["memories:new2"]
    } });
    expect(loadEmbeddingCache(dir)).toEqual({ ...header, syncedAt: OLD,
      vectors: { keep: [1, 0], new1: [0.25, 0.75], new3: [0.25, 0.75] } });
    // The partial pass advanced the attempt cursor: an immediate re-run backs off without
    // touching the network, instead of repeating the whole pass every daemon cycle.
    expect(await sync(dir, async () => { throw new Error("must not query during backoff"); })).toEqual({
      skipped: true, remote: 0, pulled: 0, total: 3, reason: "backoff"
    });
    const retryAt = new Date(NOW.getTime() + RETRY_AFTER_ONE_FAILURE_MS);
    const requested: string[][] = [];
    const retry = await sync(dir, async ({ withVectors, ids }) => {
      if (!withVectors) return inventory;
      requested.push([...(ids ?? [])]);
      return [row("new2")];
    }, 200, retryAt);
    expect(requested).toEqual([["new2"]]);
    expect(retry).toEqual({ skipped: false, remote: 4, pulled: 1, total: 4 });
    expect(loadEmbeddingCache(dir)?.syncedAt).toBe(retryAt.toISOString());
  }));

  it("preserves the old generation when inventory transport rejects an incomplete scan", async () => fixture(async (dir, original) => {
    await expect(sync(dir, async () => { throw new Error("inventory incomplete"); })).rejects.toThrow(/workspace "ws_demo", project "proj_demo".*inventory incomplete.*retry/);
    expect(bytes(dir)).toBe(original);
  }));

  const invalidRows: Array<[string, EmbeddingAllRow[], "gone" | "unembeddable"]> = [
    ["missing vector row", [], "gone"],
    ["null vector", [{ ...row("new"), embedding: null }], "unembeddable"],
    ["malformed vector", [{ ...row("new"), embedding: "not-json" }], "unembeddable"],
    ["empty vector", [{ ...row("new"), embedding: [] }], "unembeddable"],
    ["wrong dimensions", [{ ...row("new"), embedding: [0.5] }], "unembeddable"],
    ["non-finite vector", [{ ...row("new"), embedding: [NaN, 1] }], "unembeddable"],
    ["changed hash", [row("new", "replacement")], "unembeddable"],
    ["wrong row identity", [row("unrequested", "new")], "gone"],
    ["wrong union arm", [{ ...row("new"), source_kind: "docs" }], "gone"],
    ...["embeddingProvider", "embeddingModel", "embeddingDimensions", "embeddingInputVersion"].map((key): [string, EmbeddingAllRow[], "unembeddable"] => [
      `changed ${key}`, [{ ...row("new"), source_metadata: { ...row("new").source_metadata, [key]: "wrong-space" } }], "unembeddable"
    ])
  ];
  it.each(invalidRows)("publishes good vectors and reports %s", async (_name, returned, kind) => fixture(async (dir) => {
    const outcome = await sync(dir, async ({ withVectors }) => withVectors
      ? [...returned, row("good")] : [row("keep"), row("new"), row("good")]);
    expect(outcome).toEqual({ skipped: false, remote: kind === "gone" ? 2 : 3, pulled: 1, total: 2, diagnostics: {
      ...emptyDiagnostics, [kind]: 1, [`${kind}Ids`]: ["memories:new"]
    } });
    expect(loadEmbeddingCache(dir)).toEqual({ ...header, syncedAt: NOW.toISOString(),
      vectors: { keep: [1, 0], good: [0.25, 0.75] } });
  }));

  it("mirrors both hashes when union arms share an id", async () => fixture(async (dir) => {
    const rows = [row("same", "one"), { ...row("same", "two"), source_kind: "skills" }];
    const outcome = await sync(dir, async () => rows);
    expect(outcome).toEqual({ skipped: false, remote: 2, pulled: 2, total: 2 });
    expect(loadEmbeddingCache(dir)?.vectors).toEqual({ one: [0.25, 0.75], two: [0.25, 0.75] });
  }));

  it("publishes both union arms returned for one requested id across batch boundaries", async () => fixture(async (dir) => {
    const rows = [row("same", "one"), { ...row("same", "two"), source_kind: "skills" }];
    let requests = 0;
    const outcome = await sync(dir, async ({ withVectors }) => {
      if (!withVectors) return rows;
      requests += 1;
      if (requests > 1) throw new Error("a second request should be unnecessary");
      return rows;
    }, 1);
    expect(loadEmbeddingCache(dir)?.vectors).toEqual({ one: [0.25, 0.75], two: [0.25, 0.75] });
    expect(outcome).toEqual({ skipped: false, remote: 2, pulled: 2, total: 2 });
    expect(requests).toBe(1);
  }));

  it("rejects a duplicate composite identity before changing the cache", async () => fixture(async (dir, original) => {
    await expect(sync(dir, async () => [row("same", "one"), row("same", "two")])).rejects.toThrow(/workspace "ws_demo".*repeated a row identity memories:same.*retry/);
    expect(bytes(dir)).toBe(original);
  }));

  it("caps each diagnostic sample at five identities and counts transport requests", async () => fixture(async (dir) => {
    const gone = Array.from({ length: 7 }, (_, i) => row(`gone${i}`));
    const invalid = Array.from({ length: 7 }, (_, i) => ({ ...row(`bad${i}`), embedding: null }));
    const failed = Array.from({ length: 14 }, (_, i) => row(`transport${i}`));
    const inventory = [...gone, ...invalid, ...failed];
    const outcome = await sync(dir, async ({ withVectors, ids }) => {
      if (!withVectors) return inventory;
      if (ids?.[0]?.startsWith("transport")) throw new Error("offline");
      return invalid.filter((item) => ids?.includes(item.id));
    }, 7);
    expect(outcome.diagnostics).toEqual({ gone: 7, unembeddable: 7, transportFailures: 2,
      goneIds: gone.slice(0, 5).map((item) => `memories:${item.id}`),
      unembeddableIds: invalid.slice(0, 5).map((item) => `memories:${item.id}`),
      transportIds: failed.slice(0, 5).map((item) => `memories:${item.id}`) });
    expect(loadEmbeddingCache(dir)?.syncedAt).toBe(OLD);
  }));

  it("keeps a cold cache stale while publishing a successful batch after a failed request", async () => fixture(async (dir) => {
    rmSync(join(dir, "embeddings"), { recursive: true });
    const outcome = await sync(dir, async ({ withVectors, ids }) => {
      if (!withVectors) return [row("bad"), row("good")];
      if (ids?.[0] === "bad") throw new Error("offline");
      return [row("good")];
    }, 1);
    expect(outcome.pulled).toBe(1);
    expect(loadEmbeddingCache(dir)).toEqual({ ...header, syncedAt: "1970-01-01T00:00:00.000Z", vectors: { good: [0.25, 0.75] } });
  }));

  it("prunes only after a successfully completed empty inventory", async () => fixture(async (dir) => {
    expect(await sync(dir, async () => [])).toEqual({ skipped: false, remote: 0, pulled: 0, total: 0 });
    expect(loadEmbeddingCache(dir)?.vectors).toEqual({});
    expect(loadEmbeddingCache(dir)?.syncedAt).toBe(NOW.toISOString());
  }));

  it("rejects explicit space mismatches but remains compatible with legacy metadata", async () => fixture(async (dir) => {
    const legacy = row("new");
    delete legacy.source_metadata!.embeddingModel;
    delete legacy.source_metadata!.embeddingDimensions;
    const wrong = row("wrong");
    wrong.source_metadata!.embeddingModel = "another-model";
    const calls: Parameters<EmbeddingRowFetcher>[0][] = [];
    await sync(dir, async (query) => { calls.push(query); return query.withVectors ? [legacy] : [legacy, wrong]; });
    expect(calls[1]?.ids).toEqual(["new"]);
    expect(loadEmbeddingCache(dir)?.vectors).toEqual({ new: [0.25, 0.75] });
  }));

  it("keeps a fresh cache network-free", async () => fixture(async (dir) => {
    writeEmbeddingCache(dir, { ...header, syncedAt: NOW.toISOString(), vectors: { keep: [1, 0] } });
    expect(await sync(dir, async () => { throw new Error("must not query"); })).toEqual({
      skipped: true, remote: 0, pulled: 0, total: 1, reason: "fresh"
    });
  }));

  it.each([["[0.1,-0.2]"], [[0.1, -0.2]]])("accepts finite pgvector data %s", (value) => {
    expect(parseEmbeddingVector(value)).toEqual([0.1, -0.2]);
  });
  it.each([[], "[]", [Infinity], [NaN], ["1"], null, "{}", "invalid"].map((value) => [value]))("rejects empty or invalid arrays %s", (value) => {
    expect(parseEmbeddingVector(value)).toBeUndefined();
  });
});


describe("embedding sync diagnostic output", () => {
  beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(NOW); });
  const diagnostics = { gone: 1, unembeddable: 2, transportFailures: 1, probeFailures: 1,
    goneIds: ["memories:gone"], unembeddableIds: ["docs:null", "docs:empty"], transportIds: ["skills:offline"] };
  const outcome: EmbeddingSyncOutcome = { skipped: false, remote: 4, pulled: 1, total: 2, diagnostics };
  const summary = 'gone=1 ["memories:gone"]; unembeddable=2 ["docs:null","docs:empty"]; transportFailures=1 ["skills:offline"]; probeFailures=1 (full inventory fallback)';

  it("omits zero diagnostics from the summary", () => {
    expect(embeddingSyncDiagnosticSummary()).toBeUndefined();
    expect(embeddingSyncDiagnosticSummary({ ...outcome, diagnostics: emptyDiagnostics })).toBeUndefined();
    expect(embeddingSyncDiagnosticSummary(outcome)).toBe(summary);
    expect(embeddingSyncDiagnosticSummary({ ...outcome, diagnostics: { ...emptyDiagnostics, gone: 1, goneIds: ["docs:gone"] } })).toBe('gone=1 ["docs:gone"]');
  });

  it("prints scoped diagnostics in the daemon cycle log without marking gone rows as cycle errors", async () => fixture(async (dir) => {
    const registryPath = join(dir, "registry.json");
    upsertSyncScope(registryPath, { cacheDir: dir, workspaceId: "ws_demo", projectId: "proj_demo" }, NOW);
    const store = Object.assign(new InMemoryHubStore(createDemoDataset()), {
      refresh: async () => undefined, flush: async () => undefined
    });
    const logs: string[] = [];
    const controller = createSyncDaemonController({
      pidPath: join(dir, "daemon.pid"), registryPath, store, now: () => NOW,
      scopeMaxAgeMs: 600000, idleExitCycles: 3, log: (line) => logs.push(line),
      embeddingSync: async () => outcome
    });
    expect(controller.acquire()).toBe(true);
    try {
      await controller.cycle();
      const line = logs.find((line) => line.startsWith("cycle scopes="));
      expect(line).toContain(`embeddings["ws_demo","proj_demo"]: ${summary}`);
      expect(line).not.toContain("errors=");
    } finally { controller.release(); }
  }));

  it("includes diagnostic text and structured counts in sync-tick output", async () => fixture(async (dir) => {
    mkdirSync(join(dir, ".git"));
    mkdirSync(join(dir, ".serai"));
    writeFileSync(join(dir, ".serai/config.json"), JSON.stringify({ workspace: "ws_demo", project: "proj_demo", schemaVersion: 1 }));
    vi.stubEnv("SERAI_CACHE_DIR", dir);
    vi.stubEnv("SERAI_CONTEXT_CACHE_PATH", "");
    const result = await handleSyncTickCommand({
      runtimeStore: new InMemoryHubStore(createDemoDataset()), flushRuntimeStore: async () => undefined,
      workspaceId: "ws_demo", projectId: "proj_demo", cwd: dir, embeddingSync: async () => outcome
    });
    expect(result).toMatchObject({ synced: true, embeddings: outcome, embeddingDiagnostics: summary });
    expect(result).not.toHaveProperty("embeddingError");
  }));
});


describe("bounded-memory embedding sync (syncbloat-0923)", () => {
  const MINUTE = 60_000;
  const scope = { workspaceId: "ws_demo", projectId: "proj_demo" };
  function tempDir() {
    const dir = mkdtempSync(join(tmpdir(), "serai-embedding-bounded-"));
    dirs.push(dir);
    return dir;
  }
  function run(dir: string, fetchRows: EmbeddingRowFetcher, options: { now?: Date; vectorBatch?: number; maxBytes?: number } = {}) {
    return syncScopeEmbeddings({ cacheDir: dir, scope, header, fetchRows, now: options.now ?? NOW, intervalMs: 10 * MINUTE,
      vectorBatch: options.vectorBatch ?? 200, ...(options.maxBytes !== undefined ? { maxBytes: options.maxBytes } : {}) });
  }
  function vectorsFor(count: number): Record<string, number[]> {
    return Object.fromEntries(Array.from({ length: count }, (_, i) => [`h${i}`, [0.25, 0.75]]));
  }
  function shardFiles(dir: string) {
    return readdirSync(embeddingCacheShardDir(dir)).sort();
  }
  beforeEach(() => {
    resetEmbeddingVectorStores();
    resetEmbeddingCacheIoStats();
  });

  it("gates on the manifest before loading anything: a fresh cache reads no shard and makes no request", async () => {
    const dir = tempDir();
    writeEmbeddingCache(dir, { ...header, syncedAt: NOW.toISOString(), vectors: { keep: [1, 0] } });
    for (const file of shardFiles(dir)) writeFileSync(join(embeddingCacheShardDir(dir), file), "garbage");
    resetEmbeddingCacheIoStats();
    expect(await run(dir, async () => { throw new Error("must not query"); }, { now: new Date(NOW.getTime() + MINUTE) })).toEqual({
      skipped: true, remote: 0, pulled: 0, total: 1, reason: "fresh"
    });
    expect(embeddingCacheIoStats()).toMatchObject({ shardIndexReads: 0, shardDataReads: 0, vectorReads: 0 });
  });

  it("publishes each fetched page before requesting the next", async () => fixture(async (dir) => {
    const inventory = [row("keep"), row("new1"), row("new2")];
    let observedFirstPage: unknown;
    await run(dir, async ({ withVectors, ids }) => {
      if (!withVectors) return inventory;
      if (ids?.[0] === "new2") observedFirstPage = loadEmbeddingCache(dir)?.vectors.new1;
      return inventory.filter((item) => ids?.includes(item.id));
    }, { vectorBatch: 1 });
    expect(observedFirstPage).toEqual([0.25, 0.75]);
  }));

  it("keeps a partial pass's progress, advances the attempt cursor, and backs off exponentially", async () => fixture(async (dir) => {
    const inventory = [row("keep"), row("new1"), row("bad")];
    let calls = 0;
    let badFails = true;
    const fetchRows: EmbeddingRowFetcher = async ({ withVectors, ids }) => {
      calls += 1;
      if (!withVectors) return inventory;
      if (ids?.includes("bad") && badFails) throw new Error("vector page lost");
      return inventory.filter((item) => ids?.includes(item.id));
    };
    const first = await run(dir, fetchRows, { vectorBatch: 1 });
    expect(first).toMatchObject({ skipped: false, pulled: 1, total: 2, diagnostics: { transportFailures: 1 } });
    expect(readEmbeddingCacheSyncState(dir)).toMatchObject({ outcome: "partial", consecutiveFailures: 1, lastAttemptAt: NOW.toISOString() });
    expect(loadEmbeddingCache(dir)).toMatchObject({ syncedAt: OLD, vectors: { keep: [1, 0], new1: [0.25, 0.75] } });

    const at = (ms: number) => new Date(NOW.getTime() + ms);
    const before = calls;
    expect(await run(dir, fetchRows, { now: at(30_000) })).toMatchObject({ skipped: true, reason: "backoff", total: 2 });
    expect(calls).toBe(before);

    expect(await run(dir, fetchRows, { now: at(MINUTE), vectorBatch: 1 })).toMatchObject({ skipped: false, pulled: 0 });
    expect(readEmbeddingCacheSyncState(dir)).toMatchObject({ outcome: "partial", consecutiveFailures: 2 });
    expect(await run(dir, fetchRows, { now: at(MINUTE + 2 * MINUTE - 1) })).toMatchObject({ skipped: true, reason: "backoff" });

    badFails = false;
    const retryAt = at(3 * MINUTE);
    expect(await run(dir, fetchRows, { now: retryAt })).toEqual({ skipped: false, remote: 3, pulled: 1, total: 3 });
    expect(readEmbeddingCacheSyncState(dir)).toMatchObject({ outcome: "complete", consecutiveFailures: 0 });
    expect(loadEmbeddingCache(dir)?.syncedAt).toBe(retryAt.toISOString());
  }));

  it.each([
    [{ outcome: "complete", consecutiveFailures: 0 }, 0],
    [{ outcome: "partial", consecutiveFailures: 1 }, EMBEDDING_SYNC_RETRY_BASE_MS],
    [{ outcome: "failed", consecutiveFailures: 2 }, 2 * EMBEDDING_SYNC_RETRY_BASE_MS],
    [{ outcome: "partial", consecutiveFailures: 3 }, 4 * EMBEDDING_SYNC_RETRY_BASE_MS],
    [{ outcome: "failed", consecutiveFailures: 40 }, 10 * MINUTE],
    [{ outcome: "ceiling", consecutiveFailures: 1 }, 10 * MINUTE]
  ] as Array<[Pick<EmbeddingCacheSyncState, "outcome" | "consecutiveFailures">, number]>)("backs off %o for %i ms", (state, expected) => {
    expect(embeddingSyncRetryDelayMs({ schemaVersion: 1, lastAttemptAt: NOW.toISOString(), ...state }, 10 * MINUTE)).toBe(expected);
  });

  it("records an inventory failure and backs off instead of re-running every cycle", async () => fixture(async (dir, original) => {
    await expect(run(dir, async () => { throw new Error("scope unknown"); })).rejects.toThrow(/embedding inventory .*scope unknown/);
    expect(readEmbeddingCacheSyncState(dir)).toMatchObject({ outcome: "failed", consecutiveFailures: 1, lastError: expect.stringMatching(/scope unknown/) });
    expect(await run(dir, async () => { throw new Error("must not query during backoff"); }, { now: new Date(NOW.getTime() + EMBEDDING_SYNC_RETRY_BASE_MS - 1) }))
      .toMatchObject({ skipped: true, reason: "backoff", total: 2 });
    expect(bytes(dir)).toBe(original);
  }));

  it("refuses to pull past the byte ceiling: one clear error, then a full-TTL backoff, never a loop", async () => fixture(async (dir) => {
    const inventory = [row("keep"), row("n1"), row("n2"), row("n3"), row("n4")];
    const calls: Array<{ withVectors: boolean }> = [];
    const fetchRows: EmbeddingRowFetcher = async (query) => {
      calls.push({ withVectors: query.withVectors });
      return query.withVectors ? inventory.filter((item) => query.ids?.includes(item.id)) : inventory;
    };
    const maxBytes = 3 * header.dimensions * 4; // three 2-dim float32 vectors
    const ceiling = /embedding cache ceiling \(workspace "ws_demo", project "proj_demo"\): 1 held \+ 4 missing vectors exceed the 3-vector ceiling \(24 bytes of 2-dim float32\); not pulling until the next TTL\. Raise SERAI_EMBEDDING_CACHE_MAX_BYTES/;
    await expect(run(dir, fetchRows, { maxBytes })).rejects.toThrow(EmbeddingCacheCeilingError);
    expect(calls).toEqual([{ withVectors: false }]);
    // The prune is still published; nothing past the ceiling was fetched or allocated.
    expect(loadEmbeddingCache(dir)).toMatchObject({ syncedAt: OLD, vectors: { keep: [1, 0] } });
    expect(readEmbeddingCacheSyncState(dir)).toMatchObject({ outcome: "ceiling", lastError: expect.stringMatching(ceiling) });

    expect(await run(dir, fetchRows, { now: new Date(NOW.getTime() + 9 * MINUTE), maxBytes })).toMatchObject({ skipped: true, reason: "backoff" });
    expect(calls).toHaveLength(1);
    await expect(run(dir, fetchRows, { now: new Date(NOW.getTime() + 10 * MINUTE), maxBytes })).rejects.toThrow(ceiling);
    expect(calls).toEqual([{ withVectors: false }, { withVectors: false }]);
  }));

  it("logs the ceiling once per TTL in the daemon cycle line, not every cycle", async () => fixture(async (dir) => {
    const registryPath = join(dir, "registry.json");
    upsertSyncScope(registryPath, { cacheDir: dir, ...scope }, NOW);
    const store = Object.assign(new InMemoryHubStore(createDemoDataset()), { refresh: async () => undefined, flush: async () => undefined });
    const logs: string[] = [];
    let inventories = 0;
    const controller = createSyncDaemonController({
      pidPath: join(dir, "daemon.pid"), registryPath, store, now: () => NOW,
      scopeMaxAgeMs: 600000, idleExitCycles: 5, log: (line) => logs.push(line),
      embeddingSync: (cycleScope) => run(cycleScope.cacheDir, async ({ withVectors }) => {
        if (!withVectors) inventories += 1;
        return withVectors ? [] : [row("keep"), row("n1"), row("n2")];
      }, { maxBytes: 2 * header.dimensions * 4 })
    });
    expect(controller.acquire()).toBe(true);
    try {
      await controller.cycle();
      await controller.cycle();
      await controller.cycle();
    } finally { controller.release(); }
    const cycles = logs.filter((line) => line.startsWith("cycle scopes="));
    expect(cycles).toHaveLength(3);
    expect(cycles[0]).toMatch(/errors=1: .*embeddings: embedding cache ceiling/);
    expect(cycles.slice(1).every((line) => !line.includes("embedding cache ceiling"))).toBe(true);
    expect(inventories).toBe(1);
  }));

  it("re-pulls only a truncated shard's vectors, once", async () => {
    const dir = tempDir();
    const count = EMBEDDING_CACHE_SHARD_VECTORS + 6;
    writeEmbeddingCache(dir, { ...header, syncedAt: OLD, vectors: vectorsFor(count) });
    const tail = readEmbeddingCacheManifest(dir)!.shards[1]!;
    const tailPath = join(embeddingCacheShardDir(dir), tail.file);
    truncateSync(tailPath, statSync(tailPath).size - 3);
    const inventory = Array.from({ length: count }, (_, i) => row(`h${i}`));
    const requested: string[] = [];
    const fetchRows: EmbeddingRowFetcher = async ({ withVectors, ids }) => {
      if (!withVectors) return inventory;
      requested.push(...(ids ?? []));
      return inventory.filter((item) => ids?.includes(item.id));
    };

    const repaired = await run(dir, fetchRows);
    expect(requested.sort()).toEqual(Array.from({ length: 6 }, (_, i) => `h${EMBEDDING_CACHE_SHARD_VECTORS + i}`).sort());
    expect(repaired).toMatchObject({ pulled: 6, total: count, diagnostics: { corruptShards: 1, corruptShardFiles: [tail.file] } });
    expect(embeddingSyncDiagnosticSummary(repaired)).toContain(`corruptShards=1 ["${tail.file}"]`);
    expect(existsSync(tailPath)).toBe(false);

    requested.length = 0;
    expect(await run(dir, fetchRows, { now: new Date(NOW.getTime() + 10 * MINUTE) })).toEqual({ skipped: false, remote: count, pulled: 0, total: count });
    expect(requested).toEqual([]);
  });

  it("an incremental pass rewrites only the partial tail shard, never the full ones", async () => {
    const dir = tempDir();
    writeEmbeddingCache(dir, { ...header, syncedAt: OLD, vectors: vectorsFor(EMBEDDING_CACHE_SHARD_VECTORS + 3) });
    const [full, tail] = readEmbeddingCacheManifest(dir)!.shards;
    const fullBytes = readFileSync(join(embeddingCacheShardDir(dir), full!.file));
    const inventory = [...Array.from({ length: EMBEDDING_CACHE_SHARD_VECTORS + 3 }, (_, i) => row(`h${i}`)), row("new1"), row("new2")];
    resetEmbeddingCacheIoStats();

    expect(await run(dir, async ({ withVectors, ids }) => withVectors ? inventory.filter((item) => ids?.includes(item.id)) : inventory))
      .toEqual({ skipped: false, remote: EMBEDDING_CACHE_SHARD_VECTORS + 5, pulled: 2, total: EMBEDDING_CACHE_SHARD_VECTORS + 5 });
    const after = readEmbeddingCacheManifest(dir)!.shards;
    expect(after[0]).toEqual(full);
    expect(readFileSync(join(embeddingCacheShardDir(dir), full!.file)).equals(fullBytes)).toBe(true);
    expect(after[1]!.file).not.toBe(tail!.file);
    expect(after[1]!.count).toBe(5);
    expect(embeddingCacheIoStats().shardDataReads).toBe(1);
  });

  it("migrates a legacy vectors.json once, inside the pass, then stays network-free while fresh", async () => {
    const dir = tempDir();
    mkdirSync(join(dir, "embeddings"), { recursive: true });
    writeFileSync(legacyEmbeddingCachePath(dir), JSON.stringify({ ...header, syncedAt: new Date(NOW.getTime() - MINUTE).toISOString(), vectors: { a: [1, 0], b: [0, 1] } }));

    const outcome = await run(dir, async () => { throw new Error("must not query a fresh migrated cache"); });

    expect(outcome).toEqual({ skipped: true, remote: 0, pulled: 0, total: 2, reason: "fresh",
      migrated: { status: "migrated", vectors: 2, skipped: 0 } });
    expect(embeddingSyncDiagnosticSummary(outcome)).toBe("legacyMigration=migrated vectors=2 skipped=0");
    // Not the daemon: the legacy file stays for any pre-shard process still reading it (review H1).
    expect(existsSync(legacyEmbeddingCachePath(dir))).toBe(true);
    expect(loadEmbeddingCache(dir)?.vectors).toEqual({ a: [1, 0], b: [0, 1] });
    // Covered now: the next non-daemon pass neither re-converts nor reports it.
    const again = await run(dir, async () => { throw new Error("must not query a fresh migrated cache"); });
    expect(again).toMatchObject({ skipped: true, reason: "fresh", migrated: { status: "superseded", vectors: 0 } });
    expect(embeddingSyncDiagnosticSummary(again)).toBeUndefined();
  });

  it("only the daemon (legacyOwner) removes the legacy file, and only once the shards cover it", async () => {
    const dir = tempDir();
    mkdirSync(join(dir, "embeddings"), { recursive: true });
    writeFileSync(legacyEmbeddingCachePath(dir), JSON.stringify({ ...header, syncedAt: new Date(NOW.getTime() - MINUTE).toISOString(), vectors: { a: [1, 0] } }));
    const noNetwork = async () => { throw new Error("must not query a fresh migrated cache"); };
    await run(dir, noNetwork); // e.g. `hub sync-tick`: converts, keeps the file
    expect(existsSync(legacyEmbeddingCachePath(dir))).toBe(true);

    const daemonPass = await syncScopeEmbeddings({ cacheDir: dir, scope, header, fetchRows: noNetwork, now: NOW,
      intervalMs: 10 * MINUTE, legacyOwner: true });
    expect(daemonPass).toMatchObject({ skipped: true, reason: "fresh", migrated: { status: "superseded", vectors: 0, legacyRemoved: true } });
    expect(embeddingSyncDiagnosticSummary(daemonPass)).toBe("legacyMigration=superseded vectors=0 skipped=0 legacyRemoved");
    expect(existsSync(legacyEmbeddingCachePath(dir))).toBe(false);
    expect(loadEmbeddingCache(dir)?.vectors).toEqual({ a: [1, 0] });
  });

  it("wires legacy ownership through buildEmbeddingScopeSync, and only the daemon call site claims it", async () => {
    // A PostgREST stand-in that answers every inventory with an empty, exact-count page.
    const client = { from: () => ({ select: () => {
      const query: Record<string, unknown> = {};
      for (const method of ["eq", "is", "or", "in", "order", "limit"]) query[method] = () => query;
      query.then = (resolve: (value: unknown) => unknown) => Promise.resolve({ data: [], error: null, count: 0 }).then(resolve);
      return query;
    } }) } as unknown as RealtimeClientLike;
    const withLegacy = () => {
      const dir = tempDir();
      mkdirSync(join(dir, "embeddings"), { recursive: true });
      // Written under a foreign header, so the pass discards it: kept unless the caller owns it.
      writeFileSync(legacyEmbeddingCachePath(dir), JSON.stringify({ ...header, model: "retired-model", syncedAt: OLD, vectors: { a: [1, 0] } }));
      return dir;
    };
    const tickDir = withLegacy();
    await buildEmbeddingScopeSync(client, () => {})!({ cacheDir: tickDir, ...scope });
    expect(existsSync(legacyEmbeddingCachePath(tickDir))).toBe(true);
    const daemonDir = withLegacy();
    await buildEmbeddingScopeSync(client, () => {}, { legacyOwner: true })!({ cacheDir: daemonDir, ...scope });
    expect(existsSync(legacyEmbeddingCachePath(daemonDir))).toBe(false);

    const daemonSource = readFileSync(join(__dirname, "../src/sync-daemon.ts"), "utf8");
    const cliSource = readFileSync(join(__dirname, "../src/index.ts"), "utf8");
    expect(daemonSource).toContain("buildEmbeddingScopeSync(client, log, { legacyOwner: true })");
    expect(cliSource).toMatch(/buildEmbeddingScopeSync\(getRuntimeSupabaseClient\(\) as unknown as RealtimeClientLike, \(\) => \{\}\)/);
  });

  it("a stale legacy cache migrates, then pulls only the missing vectors", async () => {
    const dir = tempDir();
    mkdirSync(join(dir, "embeddings"), { recursive: true });
    writeFileSync(legacyEmbeddingCachePath(dir), JSON.stringify({ ...header, syncedAt: OLD, vectors: { keep: [1, 0], gone: [0, 1] } }));
    const requested: string[][] = [];
    const outcome = await run(dir, async ({ withVectors, ids }) => {
      if (!withVectors) return [row("keep"), row("new")];
      requested.push([...(ids ?? [])]);
      return [row("new")];
    });
    expect(requested).toEqual([["new"]]);
    expect(outcome).toEqual({ skipped: false, remote: 2, pulled: 1, total: 2, migrated: { status: "migrated", vectors: 2, skipped: 0 } });
    expect(loadEmbeddingCache(dir)).toEqual({ ...header, syncedAt: NOW.toISOString(), vectors: { keep: [1, 0], new: [0.25, 0.75] } });
  });

  const asRoot = typeof process.getuid === "function" && process.getuid() === 0;

  it.skipIf(asRoot)("records a shard-write failure after the inventory and backs off instead of re-inventorying every cycle", async () => fixture(async (dir) => {
    chmodSync(embeddingCacheShardDir(dir), 0o555); // any page write now fails, like ENOSPC/EACCES
    try {
      let inventories = 0;
      const fetchRows: EmbeddingRowFetcher = async ({ withVectors, ids }) => {
        if (!withVectors) {
          inventories += 1;
          return [row("keep"), row("n1")];
        }
        return [row("n1")].filter((item) => ids?.includes(item.id));
      };
      const errors: string[] = [];
      // Eight daemon cycles, 2.5 minutes apart (the live cadence).
      for (let cycle = 0; cycle < 8; cycle += 1) {
        try {
          const outcome = await run(dir, fetchRows, { now: new Date(NOW.getTime() + cycle * 150_000) });
          expect(outcome).toMatchObject({ skipped: true, reason: "backoff" });
        } catch (error) {
          errors.push((error as Error).message);
        }
      }
      // Attempts at 0, 150, 300 and 600 s (60/120/240/480 s backoff); every other cycle is skipped.
      expect(inventories).toBe(4);
      expect(errors).toHaveLength(4);
      expect(errors[0]).toMatch(/EACCES|permission denied/);
      expect(readEmbeddingCacheSyncState(dir)).toMatchObject({
        outcome: "failed", consecutiveFailures: 4, lastError: expect.stringMatching(/embedding cache write .*EACCES|permission/)
      });
    } finally {
      chmodSync(embeddingCacheShardDir(dir), 0o755);
    }
  }));

  it.skipIf(asRoot)("still backs off in-process when the cache dir itself (lock, manifest, sidecar) is unwritable", async () => fixture(async (dir) => {
    chmodSync(embeddingCacheDir(dir), 0o555); // lockfile, manifest AND sync-state writes all fail (a full disk)
    try {
      let inventories = 0;
      const fetchRows: EmbeddingRowFetcher = async ({ withVectors, ids }) => {
        if (!withVectors) {
          inventories += 1;
          return [row("keep"), row("n1")];
        }
        return [row("n1")].filter((item) => ids?.includes(item.id));
      };
      await expect(run(dir, fetchRows)).rejects.toThrow(/EACCES|permission denied/);
      expect(readEmbeddingCacheSyncState(dir)).toBeUndefined();
      expect(await run(dir, fetchRows, { now: new Date(NOW.getTime() + 30_000) })).toMatchObject({ skipped: true, reason: "backoff" });
      expect(inventories).toBe(0); // the lockfile write failed first; nothing reached the network
      chmodSync(embeddingCacheDir(dir), 0o755);
      expect(await run(dir, fetchRows, { now: new Date(NOW.getTime() + EMBEDDING_SYNC_RETRY_BASE_MS) })).toMatchObject({ skipped: false, pulled: 1 });
      expect(inventories).toBe(1);
    } finally {
      chmodSync(embeddingCacheDir(dir), 0o755);
    }
  }));

  it("pulls when held + missing lands exactly on the ceiling", async () => fixture(async (dir) => {
    const inventory = [row("keep"), row("n1"), row("n2"), row("n3"), row("n4")];
    const outcome = await run(dir, async ({ withVectors, ids }) => withVectors ? inventory.filter((item) => ids?.includes(item.id)) : inventory,
      { maxBytes: 5 * header.dimensions * 4 });
    expect(outcome).toEqual({ skipped: false, remote: 5, pulled: 4, total: 5 });
    expect(readEmbeddingCacheSyncState(dir)?.outcome).toBe("complete");
  }));

  it("reclaims a writer lock older than the max age even when its pid looks alive (pid reuse)", async () => fixture(async (dir) => {
    const lockPath = join(embeddingCacheDir(dir), "sync.lock");
    const plant = (ageMs: number) => {
      writeFileSync(lockPath, `${JSON.stringify({ pid: process.pid, createdAt: OLD })}\n`);
      const at = new Date(Date.now() - ageMs);
      utimesSync(lockPath, at, at);
    };
    const inventory = [row("keep"), row("old")];
    const fetchRows: EmbeddingRowFetcher = async () => inventory;
    plant(EMBEDDING_SYNC_LOCK_MAX_AGE_MS / 2);
    expect(await run(dir, fetchRows)).toMatchObject({ skipped: true, reason: "locked" });
    plant(EMBEDDING_SYNC_LOCK_MAX_AGE_MS + 60_000);
    expect(await run(dir, fetchRows)).toEqual({ skipped: false, remote: 2, pulled: 0, total: 2 });
    expect(existsSync(lockPath)).toBe(false);
  }));

  it("refreshes the writer lock before every page, so a long pass never looks idle past the max age", async () => fixture(async (dir) => {
    const lockPath = join(embeddingCacheDir(dir), "sync.lock");
    const inventory = [row("keep"), row("n1"), row("n2"), row("n3")];
    let vectorCall = 0;
    let lockAgeAtThirdPageMs = Number.NaN;
    const outcome = await run(dir, async ({ withVectors, ids }) => {
      if (!withVectors) return inventory;
      vectorCall += 1;
      if (vectorCall === 2) {
        const stale = new Date(Date.now() - 2 * EMBEDDING_SYNC_LOCK_MAX_AGE_MS);
        utimesSync(lockPath, stale, stale); // a slow page (or a sleep) ages the lock past the max age
      }
      if (vectorCall === 3) lockAgeAtThirdPageMs = Date.now() - statSync(lockPath).mtimeMs;
      return inventory.filter((item) => ids?.includes(item.id));
    }, { vectorBatch: 1 });
    expect(outcome).toEqual({ skipped: false, remote: 4, pulled: 3, total: 4 });
    expect(lockAgeAtThirdPageMs).toBeLessThan(60_000); // page 2's publish refreshed it
  }));

  it("stops publishing when another writer takes the lock over mid-pass, and leaves that writer's lock alone", async () => fixture(async (dir) => {
    const lockPath = join(embeddingCacheDir(dir), "sync.lock");
    const takeover = `${JSON.stringify({ pid: process.pid, createdAt: new Date().toISOString(), nonce: "writer-b" })}\n`;
    const inventory = [row("keep"), row("n1"), row("n2"), row("n3")];
    let vectorCall = 0;
    const outcome = await run(dir, async ({ withVectors, ids }) => {
      if (!withVectors) return inventory;
      vectorCall += 1;
      if (vectorCall === 2) writeFileSync(lockPath, takeover); // writer B reclaimed after max age
      return inventory.filter((item) => ids?.includes(item.id));
    }, { vectorBatch: 1 });
    expect(outcome).toMatchObject({ skipped: false, pulled: 1, total: 2, reason: "lock lost" }); // keep + n1 ("old" pruned)
    expect(vectorCall).toBe(2); // no further page was fetched or published
    expect(embeddingSyncDiagnosticSummary(outcome)).toMatch(/^lockLost \(another writer took the cache lock/);
    expect(loadEmbeddingCache(dir)).toMatchObject({ syncedAt: OLD, vectors: { keep: [1, 0], n1: [0.25, 0.75] } });
    expect(readFileSync(lockPath, "utf8")).toBe(takeover);
    expect(readEmbeddingCacheSyncState(dir)).toMatchObject({ outcome: "partial", lastError: expect.stringMatching(/taken over by another writer/) });
  }));

  it("locks out a concurrent writer instead of interleaving two passes", async () => fixture(async (dir, original) => {
    let outcome: EmbeddingSyncOutcome | undefined;
    await tryWithPathLockAsync(join(dir, "embeddings", "sync"), async () => {
      outcome = await run(dir, async () => { throw new Error("must not query while another writer holds the cache"); });
    });
    expect(outcome).toEqual({ skipped: true, remote: 0, pulled: 0, total: 2, reason: "locked" });
    expect(bytes(dir)).toBe(original);
  }));
});
