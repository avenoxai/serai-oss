import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, truncateSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_EMBEDDING_DIMENSIONS, type EmbeddingProvider } from "../src/embedding.js";
import {
  buildLocalVectorScorerFactory,
  DEFAULT_EMBEDDING_CACHE_MAX_AGE_MS,
  embeddingCacheHeaderForProvider,
  embeddingCacheMaxAgeMsFromEnv,
  inspectLocalVectorCache,
  localVectorRankingEnabled,
  resolveLocalVectorScorerFactory
} from "../src/retrieval/local-vector-scorer.js";
import { buildRetrievalDocumentEmbeddingRequest, retrievalEmbeddingInputHash } from "../src/retrieval/embedding-keys.js";
import type { SearchableRecord } from "../src/retrieval/records.js";
import {
  EMBEDDING_CACHE_SHARD_VECTORS,
  EmbeddingCacheWriter,
  embeddingCacheIoStats,
  embeddingCacheManifestPath,
  embeddingCacheShardDir,
  legacyEmbeddingCachePath,
  readEmbeddingCacheManifest,
  resetEmbeddingCacheIoStats,
  resetEmbeddingVectorStores,
  writeEmbeddingCache,
  writeEmbeddingCacheSyncState
} from "../src/store/embedding-cache.js";

const NOW = new Date("2026-06-18T12:00:00.000Z");
const ONE_MINUTE_MS = 60_000;

let root: string;

const provider: EmbeddingProvider = {
  name: "gemini",
  defaultModel: "google/gemini-embedding-2",
  embed: vi.fn(async (input) => ({
    model: "google/gemini-embedding-2",
    dimensions: input.dimensions ?? DEFAULT_EMBEDDING_DIMENSIONS,
    vector: [1, 0]
  }))
};

function makeRecord(overrides: Partial<SearchableRecord> = {}): SearchableRecord {
  const id = overrides.id ?? "record_target";
  return {
    id,
    workspaceId: "ws_demo",
    scope: "project",
    projectId: "proj_serai",
    sourceKind: "memories",
    sourceId: overrides.sourceId ?? id,
    title: "Deployment runbook",
    content: "blue deployment runbook for tunnel-only release checks",
    createdAt: "2026-06-18T11:00:00.000Z",
    scopePath: "workspace/ws_demo/project/proj_serai",
    semanticPath: `memories/${id}`,
    ...overrides
  };
}

function hashFor(record: SearchableRecord): string {
  return retrievalEmbeddingInputHash(
    buildRetrievalDocumentEmbeddingRequest(record),
    provider.name,
    provider.defaultModel
  );
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "serai-local-vector-scorer-"));
  vi.clearAllMocks();
  resetEmbeddingVectorStores();
  resetEmbeddingCacheIoStats();
});

afterEach(() => {
  vi.unstubAllEnvs();
  resetEmbeddingVectorStores();
  rmSync(root, { recursive: true, force: true });
});

describe("local vector scorer environment gates", () => {
  it.each([
    [{}, true],
    [{ SERAI_RETRIEVAL_LOCAL_VECTOR: "1" }, true],
    [{ SERAI_RETRIEVAL_LOCAL_VECTOR: "true" }, true],
    [{ SERAI_RETRIEVAL_LOCAL_VECTOR: "unexpected" }, true],
    [{ SERAI_RETRIEVAL_LOCAL_VECTOR: "0" }, false],
    [{ SERAI_RETRIEVAL_LOCAL_VECTOR: "FALSE" }, false],
    [{ SERAI_RETRIEVAL_LOCAL_VECTOR: " off " }, false]
  ] satisfies Array<[NodeJS.ProcessEnv, boolean]>)("parses SERAI_RETRIEVAL_LOCAL_VECTOR=%o", (env, expected) => {
    expect(localVectorRankingEnabled(env)).toBe(expected);
  });

  it.each([
    [{}, DEFAULT_EMBEDDING_CACHE_MAX_AGE_MS],
    [{ SERAI_EMBEDDING_CACHE_MAX_AGE_MS: "2500" }, 2500],
    [{ SERAI_EMBEDDING_CACHE_MAX_AGE_MS: "0" }, DEFAULT_EMBEDDING_CACHE_MAX_AGE_MS],
    [{ SERAI_EMBEDDING_CACHE_MAX_AGE_MS: "-1" }, DEFAULT_EMBEDDING_CACHE_MAX_AGE_MS],
    [{ SERAI_EMBEDDING_CACHE_MAX_AGE_MS: "not-a-number" }, DEFAULT_EMBEDDING_CACHE_MAX_AGE_MS],
    [{ SERAI_EMBEDDING_CACHE_MAX_AGE_MS: "Infinity" }, DEFAULT_EMBEDDING_CACHE_MAX_AGE_MS]
  ] satisfies Array<[NodeJS.ProcessEnv, number]>)("parses SERAI_EMBEDDING_CACHE_MAX_AGE_MS=%o", (env, expected) => {
    expect(embeddingCacheMaxAgeMsFromEnv(env)).toBe(expected);
  });
});

describe("inspectLocalVectorCache", () => {
  it("reports fresh, boundary-fresh, and stale cache age using the provider header", () => {
    const header = embeddingCacheHeaderForProvider(provider);
    writeEmbeddingCache(root, {
      ...header,
      syncedAt: new Date(NOW.getTime() - ONE_MINUTE_MS).toISOString(),
      vectors: { hash_target: [1, 0] }
    });

    expect(inspectLocalVectorCache({ cacheDir: root, provider, now: NOW, maxAgeMs: ONE_MINUTE_MS })).toMatchObject({
      enabled: true,
      status: "ready",
      cacheDir: root,
      syncedAt: "2026-06-18T11:59:00.000Z",
      ageMs: ONE_MINUTE_MS,
      maxAgeMs: ONE_MINUTE_MS,
      vectorCount: 1,
      header: {
        provider: "gemini",
        model: "google/gemini-embedding-2",
        dimensions: DEFAULT_EMBEDDING_DIMENSIONS
      }
    });

    expect(
      inspectLocalVectorCache({ cacheDir: root, provider, now: new Date(NOW.getTime() + 1), maxAgeMs: ONE_MINUTE_MS })
    ).toMatchObject({
      enabled: true,
      status: "degraded",
      reason: "local vector cache stale",
      ageMs: ONE_MINUTE_MS + 1
    });
  });

  it("degrades when the cache header no longer matches the provider", () => {
    writeEmbeddingCache(root, {
      ...embeddingCacheHeaderForProvider(provider),
      model: "google/old-embedding-model",
      syncedAt: NOW.toISOString(),
      vectors: { hash_target: [1, 0] }
    });

    expect(inspectLocalVectorCache({ cacheDir: root, provider, now: NOW, maxAgeMs: ONE_MINUTE_MS })).toMatchObject({
      enabled: true,
      status: "degraded",
      reason: "local vector cache header mismatch",
      vectorCount: 1,
      header: {
        provider: "gemini",
        model: "google/gemini-embedding-2"
      }
    });
  });
});

describe("buildLocalVectorScorerFactory", () => {
  it("builds a deterministic cosine scorer over cached record hashes", async () => {
    const target = makeRecord();
    const decoy = makeRecord({
      id: "record_decoy",
      sourceId: "memory_decoy",
      title: "Billing note",
      content: "invoice history and unrelated admin task",
      semanticPath: "memories/record_decoy"
    });
    writeEmbeddingCache(root, {
      ...embeddingCacheHeaderForProvider(provider),
      syncedAt: NOW.toISOString(),
      vectors: {
        [hashFor(target)]: [1, 0],
        [hashFor(decoy)]: [0, 1]
      }
    });

    const factory = buildLocalVectorScorerFactory({
      cacheDir: root,
      provider,
      now: NOW,
      maxAgeMs: ONE_MINUTE_MS
    });

    const scorer = await factory({ text: "blue deployment runbook", task: "retrieval_query" });

    expect(provider.embed).toHaveBeenCalledWith({
      text: "blue deployment runbook",
      task: "retrieval_query",
      dimensions: DEFAULT_EMBEDDING_DIMENSIONS
    });
    expect(factory.unavailableReason?.()).toBeUndefined();
    expect(scorer?.(target)).toBe(1);
    expect(scorer?.(target)).toBe(1);
    expect(scorer?.(decoy)).toBe(0);
    expect(scorer?.(makeRecord({ id: "record_missing", sourceId: "memory_missing" }))).toBeUndefined();
  });
});


describe("credential-free local retrieval", () => {
  it("passes cancellation into the query embed and does not turn abort into lexical fallback", async () => {
    const record = makeRecord();
    writeEmbeddingCache(root, {
      ...embeddingCacheHeaderForProvider(provider),
      syncedAt: NOW.toISOString(),
      vectors: { [hashFor(record)]: [1, 0] }
    });
    const controller = new AbortController();
    let receivedSignal: AbortSignal | undefined;
    const waitingProvider: EmbeddingProvider = {
      ...provider,
      embed: async (request) => {
        receivedSignal = request.signal;
        return new Promise((_resolve, reject) => request.signal?.addEventListener("abort", () => reject(request.signal?.reason), { once: true }));
      }
    };
    const factory = buildLocalVectorScorerFactory({ cacheDir: root, provider: waitingProvider, now: NOW, maxAgeMs: ONE_MINUTE_MS });
    const pending = factory({ text: "deployment", task: "retrieval_query", signal: controller.signal });
    controller.abort(new Error("bootstrap deadline"));

    await expect(pending).rejects.toThrow("bootstrap deadline");
    expect(receivedSignal).toBe(controller.signal);
  });

  it("falls back to lexical retrieval without an embedding key, even with a ready cache", async () => {
    const record = makeRecord();
    writeEmbeddingCache(root, {
      ...embeddingCacheHeaderForProvider(provider),
      syncedAt: NOW.toISOString(),
      vectors: { [hashFor(record)]: [1, 0] }
    });
    const scorer = resolveLocalVectorScorerFactory({ cacheDir: root, env: {}, now: NOW });
    expect(scorer).toBeDefined();
    expect(await scorer!({ text: "deployment", task: "retrieval_query" })).toBeUndefined();
    expect(scorer!.unavailableReason?.()).toBe("local vector query embedding failed");
  });
});


describe("bounded consumer reads (syncbloat-0923)", () => {
  function unitVector(axis: number): number[] {
    const vector = new Array<number>(DEFAULT_EMBEDDING_DIMENSIONS).fill(0);
    vector[axis] = 1;
    return vector;
  }

  function writeFresh(vectors: Record<string, number[]>, syncedAt = NOW.toISOString()): void {
    writeEmbeddingCache(root, { ...embeddingCacheHeaderForProvider(provider), syncedAt, vectors });
  }

  function corruptEveryShard(): void {
    for (const file of readdirSync(embeddingCacheShardDir(root))) {
      writeFileSync(join(embeddingCacheShardDir(root), file), "not a shard");
    }
  }

  it("rejects a stale cache from the manifest alone: no shard read, no query embed", async () => {
    const target = makeRecord();
    writeFresh({ [hashFor(target)]: unitVector(0) }, new Date(NOW.getTime() - 2 * ONE_MINUTE_MS).toISOString());
    corruptEveryShard();
    resetEmbeddingCacheIoStats();

    const factory = buildLocalVectorScorerFactory({ cacheDir: root, provider, now: NOW, maxAgeMs: ONE_MINUTE_MS });
    expect(await factory({ text: "deployment", task: "retrieval_query" })).toBeUndefined();
    expect(factory.unavailableReason?.()).toBe("local vector cache stale");
    expect(provider.embed).not.toHaveBeenCalled();
    expect(embeddingCacheIoStats()).toMatchObject({ shardIndexReads: 0, shardDataReads: 0, vectorReads: 0, storeOpens: 0 });
    // hub status (inspectLocalVectorCache) is equally shard-free.
    expect(inspectLocalVectorCache({ cacheDir: root, provider, now: NOW, maxAgeMs: ONE_MINUTE_MS })).toMatchObject({
      status: "degraded", reason: "local vector cache stale", vectorCount: 1
    });
    expect(embeddingCacheIoStats().shardIndexReads).toBe(0);
  });

  it("re-uses one loaded store across context builds while the cache is unchanged", async () => {
    const target = makeRecord();
    writeFresh({ [hashFor(target)]: unitVector(0) });
    resetEmbeddingCacheIoStats();

    const first = buildLocalVectorScorerFactory({ cacheDir: root, provider, now: NOW, maxAgeMs: ONE_MINUTE_MS });
    expect((await first({ text: "q", task: "retrieval_query" }))?.(target)).toBe(1);
    const afterFirst = embeddingCacheIoStats();
    expect(afterFirst).toMatchObject({ manifestParses: 1, storeOpens: 1, shardIndexReads: 1, shardDataReads: 0 });

    for (let call = 0; call < 3; call += 1) {
      const factory = buildLocalVectorScorerFactory({ cacheDir: root, provider, now: NOW, maxAgeMs: ONE_MINUTE_MS });
      expect((await factory({ text: "q", task: "retrieval_query" }))?.(target)).toBe(1);
    }
    const afterReuse = embeddingCacheIoStats();
    expect(afterReuse.manifestParses).toBe(afterFirst.manifestParses);
    expect(afterReuse.storeOpens).toBe(afterFirst.storeOpens);
    expect(afterReuse.shardIndexReads).toBe(afterFirst.shardIndexReads);
    expect(afterReuse.vectorReads).toBe(afterFirst.vectorReads + 3); // one positional read per scored record
  });

  it("picks up a new generation the daemon publishes, re-indexing only the new shard", async () => {
    const target = makeRecord();
    const late = makeRecord({ id: "record_late", sourceId: "memory_late", title: "Late note", content: "added after the first frame" });
    writeFresh({ [hashFor(target)]: unitVector(0) });
    const factory = buildLocalVectorScorerFactory({ cacheDir: root, provider, now: NOW, maxAgeMs: ONE_MINUTE_MS });
    expect((await factory({ text: "q", task: "retrieval_query" }))?.(late)).toBeUndefined();

    EmbeddingCacheWriter.open(root, embeddingCacheHeaderForProvider(provider)).append([{ hash: hashFor(late), vector: unitVector(0) }]);
    resetEmbeddingCacheIoStats();
    expect((await factory({ text: "q", task: "retrieval_query" }))?.(late)).toBe(1);
    expect(embeddingCacheIoStats()).toMatchObject({ manifestParses: 1, storeOpens: 1, shardIndexReads: 1 });
  });

  it("reports a legacy single-file cache as awaiting migration without parsing it", async () => {
    mkdirSync(join(root, "embeddings"), { recursive: true });
    writeFileSync(legacyEmbeddingCachePath(root), "{ never parsed by a reader");
    const factory = buildLocalVectorScorerFactory({ cacheDir: root, provider, now: NOW, maxAgeMs: ONE_MINUTE_MS });
    expect(await factory({ text: "q", task: "retrieval_query" })).toBeUndefined();
    expect(factory.unavailableReason?.()).toBe("local vector cache awaiting migration");
    expect(inspectLocalVectorCache({ cacheDir: root, provider, now: NOW, maxAgeMs: ONE_MINUTE_MS })).toMatchObject({
      status: "degraded", reason: "local vector cache awaiting migration"
    });
  });

  it("refuses to index a cache above its manifest byte ceiling", async () => {
    writeFresh({ a: unitVector(0), b: unitVector(1) });
    const path = embeddingCacheManifestPath(root);
    const manifest = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
    writeFileSync(path, JSON.stringify({ ...manifest, maxBytes: DEFAULT_EMBEDDING_DIMENSIONS * 4 }));
    const factory = buildLocalVectorScorerFactory({ cacheDir: root, provider, now: NOW, maxAgeMs: ONE_MINUTE_MS });
    expect(await factory({ text: "q", task: "retrieval_query" })).toBeUndefined();
    expect(factory.unavailableReason?.()).toBe("local vector cache over ceiling");
    expect(embeddingCacheIoStats().shardIndexReads).toBe(0);
  });

  it("uses the manifest byte ceiling rather than the reader process environment", async () => {
    writeFresh({ a: unitVector(0), b: unitVector(1) });
    vi.stubEnv("SERAI_EMBEDDING_CACHE_MAX_BYTES", String(DEFAULT_EMBEDDING_DIMENSIONS * 4));
    const factory = buildLocalVectorScorerFactory({ cacheDir: root, provider, now: NOW, maxAgeMs: ONE_MINUTE_MS });
    expect(await factory({ text: "q", task: "retrieval_query" })).toBeTypeOf("function");
    expect(factory.unavailableReason?.()).toBeUndefined();
    expect(readEmbeddingCacheManifest(root)?.maxBytes).toBe(Number.MAX_SAFE_INTEGER);
    expect(embeddingCacheIoStats().shardIndexReads).toBe(1);
  });

  it("degrades only the records of a truncated shard; an all-corrupt cache is unreadable", async () => {
    const records = Array.from({ length: EMBEDDING_CACHE_SHARD_VECTORS + 2 }, (_, i) =>
      makeRecord({ id: `record_${i}`, sourceId: `memory_${i}`, content: `content ${i}` }));
    writeFresh(Object.fromEntries(records.map((record) => [hashFor(record), unitVector(0)])));
    const tail = readEmbeddingCacheManifest(root)!.shards[1]!;
    const tailPath = join(embeddingCacheShardDir(root), tail.file);
    truncateSync(tailPath, statSync(tailPath).size - 8);

    const factory = buildLocalVectorScorerFactory({ cacheDir: root, provider, now: NOW, maxAgeMs: ONE_MINUTE_MS });
    const scorer = await factory({ text: "q", task: "retrieval_query" });
    expect(scorer?.(records[0]!)).toBe(1);
    expect(scorer?.(records[EMBEDDING_CACHE_SHARD_VECTORS + 1]!)).toBeUndefined();

    resetEmbeddingVectorStores();
    corruptEveryShard();
    expect(await factory({ text: "q", task: "retrieval_query" })).toBeUndefined();
    expect(factory.unavailableReason?.()).toBe("local vector cache unreadable");
  });

  it("names a cache frozen at the byte ceiling instead of calling it stale (hub status)", async () => {
    const target = makeRecord();
    writeFresh({ [hashFor(target)]: unitVector(0) }, new Date(NOW.getTime() - 2 * ONE_MINUTE_MS).toISOString());
    writeEmbeddingCacheSyncState(root, {
      schemaVersion: 1, lastAttemptAt: NOW.toISOString(), outcome: "ceiling", consecutiveFailures: 1,
      ceilingBytes: 24, lastError: "embedding cache ceiling (...)"
    });
    const expected = {
      status: "degraded",
      reason: "local vector cache frozen at ceiling",
      detail: "embedding cache frozen: ceiling 24 bytes reached; raise SERAI_EMBEDDING_CACHE_MAX_BYTES"
    };
    expect(inspectLocalVectorCache({ cacheDir: root, provider, now: NOW, maxAgeMs: ONE_MINUTE_MS })).toMatchObject(expected);
    // Frozen outranks fresh too: every pass refuses until the ceiling is raised.
    expect(inspectLocalVectorCache({ cacheDir: root, provider, now: NOW, maxAgeMs: 60 * ONE_MINUTE_MS })).toMatchObject(expected);
    const factory = buildLocalVectorScorerFactory({ cacheDir: root, provider, now: NOW, maxAgeMs: 60 * ONE_MINUTE_MS });
    expect(await factory({ text: "q", task: "retrieval_query" })).toBeUndefined();
    expect(factory.unavailableReason?.()).toBe("local vector cache frozen at ceiling");
    // A later complete pass unfreezes it.
    writeEmbeddingCacheSyncState(root, { schemaVersion: 1, lastAttemptAt: NOW.toISOString(), outcome: "complete", consecutiveFailures: 0 });
    expect(inspectLocalVectorCache({ cacheDir: root, provider, now: NOW, maxAgeMs: 60 * ONE_MINUTE_MS })).toMatchObject({ status: "ready" });
  });

  it("the kill switch still skips every cache read", () => {
    writeFresh({ a: unitVector(0) });
    resetEmbeddingVectorStores();
    resetEmbeddingCacheIoStats();
    expect(resolveLocalVectorScorerFactory({ cacheDir: root, env: { SERAI_RETRIEVAL_LOCAL_VECTOR: "0" }, now: NOW })).toBeUndefined();
    expect(embeddingCacheIoStats()).toEqual({ manifestParses: 0, shardIndexReads: 0, shardDataReads: 0, vectorReads: 0, storeOpens: 0 });
  });
});

describe("next-wave local vector validity boundaries", () => {
  it.each([
    ["zero", [0, 0]],
    ["NaN", [NaN, 1]],
    ["Infinity", [Infinity, 1]],
    ["negative Infinity", [-Infinity, 1]]
  ] satisfies Array<[string, number[]]>)("declines a %s query before opening the real vector store", async (_label, vector) => {
    const target = makeRecord();
    writeEmbeddingCache(root, {
      ...embeddingCacheHeaderForProvider(provider), syncedAt: NOW.toISOString(),
      vectors: { [hashFor(target)]: [1, 0] }
    });
    resetEmbeddingVectorStores();
    resetEmbeddingCacheIoStats();
    const queryProvider: EmbeddingProvider = {
      ...provider,
      embed: async () => ({ model: provider.defaultModel, dimensions: vector.length, vector })
    };
    const factory = buildLocalVectorScorerFactory({ cacheDir: root, provider: queryProvider, now: NOW, maxAgeMs: ONE_MINUTE_MS });

    expect(await factory({ text: "deployment", task: "retrieval_query" })).toBeUndefined();
    expect(factory.unavailableReason?.()).toBe("local vector query embedding failed");
    expect(embeddingCacheIoStats()).toMatchObject({ storeOpens: 0, shardIndexReads: 0, shardDataReads: 0, vectorReads: 0 });
  });

  it("retains the empty reason for an actual zero-length query without opening the store", async () => {
    const target = makeRecord();
    writeEmbeddingCache(root, {
      ...embeddingCacheHeaderForProvider(provider), syncedAt: NOW.toISOString(),
      vectors: { [hashFor(target)]: [1, 0] }
    });
    resetEmbeddingVectorStores();
    resetEmbeddingCacheIoStats();
    const queryProvider: EmbeddingProvider = {
      ...provider,
      embed: async () => ({ model: provider.defaultModel, dimensions: 0, vector: [] })
    };
    const factory = buildLocalVectorScorerFactory({ cacheDir: root, provider: queryProvider, now: NOW, maxAgeMs: ONE_MINUTE_MS });

    expect(await factory({ text: "deployment", task: "retrieval_query" })).toBeUndefined();
    expect(factory.unavailableReason?.()).toBe("local vector query embedding empty");
    expect(embeddingCacheIoStats()).toMatchObject({ storeOpens: 0, shardIndexReads: 0, shardDataReads: 0, vectorReads: 0 });
  });

  it.each([
    ["zero magnitude", [0, 0]],
    ["NaN outside the short query prefix", [1, 0, NaN]],
    ["Infinity outside the short query prefix", [1, 0, Infinity]],
    ["NaN inside the query prefix", [NaN, 1]]
  ] satisfies Array<[string, number[]]>)("withholds stored %s without losing another record's real score", async (_label, vector) => {
    const invalid = makeRecord({ id: "invalid_vector", sourceId: "invalid_vector" });
    const valid = makeRecord({ id: "valid_vector", sourceId: "valid_vector" });
    writeEmbeddingCache(root, {
      ...embeddingCacheHeaderForProvider(provider), syncedAt: NOW.toISOString(),
      vectors: { [hashFor(invalid)]: vector, [hashFor(valid)]: [1, 0] }
    });
    const factory = buildLocalVectorScorerFactory({ cacheDir: root, provider, now: NOW, maxAgeMs: ONE_MINUTE_MS });
    const scorer = await factory({ text: "deployment", task: "retrieval_query" });

    expect(scorer).toBeTypeOf("function");
    expect(scorer?.(invalid)).toBeUndefined();
    expect(scorer?.(valid)).toBe(1);
    expect(scorer?.(invalid)).toBeUndefined();
    expect(scorer?.(valid)).toBe(1);
  });

  it("preserves a short query, finite vector tails and genuine orthogonal zero scores", async () => {
    const aligned = makeRecord({ id: "aligned", sourceId: "aligned" });
    const orthogonal = makeRecord({ id: "orthogonal", sourceId: "orthogonal" });
    const finiteTail = makeRecord({ id: "finite_tail", sourceId: "finite_tail" });
    writeEmbeddingCache(root, {
      ...embeddingCacheHeaderForProvider(provider), syncedAt: NOW.toISOString(),
      vectors: {
        [hashFor(aligned)]: [1, 0],
        [hashFor(orthogonal)]: [0, 1],
        [hashFor(finiteTail)]: [1, 0, 7]
      }
    });
    const factory = buildLocalVectorScorerFactory({ cacheDir: root, provider, now: NOW, maxAgeMs: ONE_MINUTE_MS });
    const scorer = await factory({ text: "deployment", task: "retrieval_query" });
    expect(scorer?.(aligned)).toBe(1);
    expect(scorer?.(orthogonal)).toBe(0);
    expect(scorer?.(finiteTail)).toBe(1);
    expect(factory.unavailableReason?.()).toBeUndefined();
  });
});
