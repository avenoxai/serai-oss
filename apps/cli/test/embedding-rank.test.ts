import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  DeterministicEmbeddingProvider,
  buildRetrievalDocumentEmbeddingRequest,
  cosineSimilarity,
  retrievalEmbeddingInputHash,
  writeEmbeddingCache,
  type EmbeddingProvider,
  type EmbeddingResult,
  type SearchableRecord
} from "@serai/core";
import {
  DEFAULT_EMBEDDING_CACHE_MAX_AGE_MS,
  buildLocalVectorScorerFactory,
  embeddingCacheMaxAgeMsFromEnv,
  inspectLocalVectorCache,
  localVectorRankingEnabled
} from "../src/embedding-rank.js";
import { embeddingCacheHeaderForProvider } from "../src/embedding-sync.js";

// P3 local vector cache READ path (ADR adr-local-first-hook-sync-v1 §4.3). These tests pin the one
// invariant the whole feature rests on: a vector mirrored under the server's content-addressed
// embeddingInputHash is FOUND when the host scorer recomputes that hash from the engine's record —
// otherwise every lookup misses and P3 silently degrades to lexical forever. The deterministic
// provider keeps the cosine reproducible (pure function of text); production uses Gemini.

const NOW = new Date("2026-06-16T12:00:00.000Z");
let cacheDir: string;

beforeEach(() => {
  cacheDir = mkdtempSync(join(tmpdir(), "serai-embedding-rank-"));
});

afterEach(() => {
  rmSync(cacheDir, { recursive: true, force: true });
});

function record(id: string, title: string, content: string): SearchableRecord {
  return {
    workspaceId: "ws_test",
    scope: "project",
    projectId: "proj_test",
    id,
    sourceKind: "memories",
    sourceId: `src_${id}`,
    title,
    content,
    scopePath: `facts/${id}`,
    semanticPath: title
  };
}

// Embed a record's document text exactly as the server write path would, so the cached vector is
// the one the daemon would mirror. The KEY it is stored under is the SAME hash the scorer recomputes.
async function mirrorVector(provider: EmbeddingProvider, rec: SearchableRecord): Promise<{ hash: string; vector: number[] }> {
  const request = buildRetrievalDocumentEmbeddingRequest(rec);
  const hash = retrievalEmbeddingInputHash(request, provider.name, provider.defaultModel);
  const embedded = await provider.embed(request);
  return { hash, vector: embedded.vector };
}

describe("buildLocalVectorScorerFactory", () => {
  it("finds a mirrored vector by recomputed hash and returns its query cosine; misses return undefined", async () => {
    const provider = new DeterministicEmbeddingProvider(8);
    const header = embeddingCacheHeaderForProvider(provider);
    const hit = record("a", "alpha launch plan", "the alpha launch plan covers staged rollout");
    const miss = record("b", "beta telemetry", "beta telemetry dashboards and alerting");
    const mirrored = await mirrorVector(provider, hit);
    writeEmbeddingCache(cacheDir, { ...header, syncedAt: NOW.toISOString(), vectors: { [mirrored.hash]: mirrored.vector } });

    const factory = buildLocalVectorScorerFactory({ cacheDir, provider, now: NOW, maxAgeMs: DEFAULT_EMBEDDING_CACHE_MAX_AGE_MS });
    const scorer = await factory({ text: "alpha rollout", task: "retrieval_query" });
    expect(scorer).toBeDefined();

    const queryVector = (await provider.embed({ text: "alpha rollout", task: "retrieval_query", dimensions: header.dimensions })).vector;
    // The cache stores float32 (pgvector's own float4 precision, so lossless for mirrored rows):
    // the scorer is exactly the cosine of the stored vector, and within float32 rounding of the
    // double-precision fixture.
    const stored = Array.from(Float32Array.from(mirrored.vector));
    expect(scorer!(hit)).toBeCloseTo(cosineSimilarity(queryVector, stored), 12);
    expect(scorer!(hit)).toBeCloseTo(cosineSimilarity(queryVector, mirrored.vector), 6);
    // A record with no mirrored vector yields undefined so the engine falls back to lexical per-record.
    expect(scorer!(miss)).toBeUndefined();
  });

  it("recomputes the SAME hash the write path stored under (round-trip parity, not a fresh embed)", async () => {
    const provider = new DeterministicEmbeddingProvider(8);
    const rec = record("c", "gamma incident", "gamma incident postmortem and remediation steps");
    const mirrored = await mirrorVector(provider, rec);
    // The scorer's internal key derivation is the exact recipe the daemon mirrored under: prove a
    // cache keyed ONLY by that hash is hit, i.e. read-side and write-side keys are identical.
    const header = embeddingCacheHeaderForProvider(provider);
    writeEmbeddingCache(cacheDir, { ...header, syncedAt: NOW.toISOString(), vectors: { [mirrored.hash]: mirrored.vector } });
    const scorer = await buildLocalVectorScorerFactory({ cacheDir, provider, now: NOW, maxAgeMs: DEFAULT_EMBEDDING_CACHE_MAX_AGE_MS })({
      text: "gamma",
      task: "retrieval_query"
    });
    expect(typeof scorer!(rec)).toBe("number");
  });

  it("discards a cache written under a different provider header (no cross-space cosine)", async () => {
    const provider = new DeterministicEmbeddingProvider(8);
    const header = embeddingCacheHeaderForProvider(provider);
    const rec = record("a", "alpha", "alpha body");
    const mirrored = await mirrorVector(provider, rec);
    // Header model differs from the current provider's → loaded as a mismatch → no scorer.
    writeEmbeddingCache(cacheDir, { ...header, model: "stale-model", syncedAt: NOW.toISOString(), vectors: { [mirrored.hash]: mirrored.vector } });
    const factory = buildLocalVectorScorerFactory({ cacheDir, provider, now: NOW, maxAgeMs: DEFAULT_EMBEDDING_CACHE_MAX_AGE_MS });
    expect(await factory({ text: "alpha", task: "retrieval_query" })).toBeUndefined();
    expect(factory.unavailableReason?.()).toBe("local vector cache header mismatch");
  });

  it("skips a stale cache (older than maxAge) so a frame never ranks on outdated vectors", async () => {
    const provider = new DeterministicEmbeddingProvider(8);
    const header = embeddingCacheHeaderForProvider(provider);
    const rec = record("a", "alpha", "alpha body");
    const mirrored = await mirrorVector(provider, rec);
    const syncedAt = new Date(NOW.getTime() - 2 * 60 * 60 * 1000).toISOString(); // 2h old
    writeEmbeddingCache(cacheDir, { ...header, syncedAt, vectors: { [mirrored.hash]: mirrored.vector } });
    const factory = buildLocalVectorScorerFactory({ cacheDir, provider, now: NOW, maxAgeMs: 60 * 60 * 1000 }); // 1h ceiling
    expect(await factory({ text: "alpha", task: "retrieval_query" })).toBeUndefined();
    expect(factory.unavailableReason?.()).toBe("local vector cache stale");
  });

  it("returns no scorer for an empty cache (nothing to rank against)", async () => {
    const provider = new DeterministicEmbeddingProvider(8);
    const header = embeddingCacheHeaderForProvider(provider);
    writeEmbeddingCache(cacheDir, { ...header, syncedAt: NOW.toISOString(), vectors: {} });
    const factory = buildLocalVectorScorerFactory({ cacheDir, provider, now: NOW, maxAgeMs: DEFAULT_EMBEDDING_CACHE_MAX_AGE_MS });
    expect(await factory({ text: "alpha", task: "retrieval_query" })).toBeUndefined();
    expect(factory.unavailableReason?.()).toBe("local vector cache empty");
  });

  it("returns no scorer for a missing cache (cold start ⇒ lexical frame)", async () => {
    const provider = new DeterministicEmbeddingProvider(8);
    const factory = buildLocalVectorScorerFactory({ cacheDir, provider, now: NOW, maxAgeMs: DEFAULT_EMBEDDING_CACHE_MAX_AGE_MS });
    expect(await factory({ text: "alpha", task: "retrieval_query" })).toBeUndefined();
    expect(factory.unavailableReason?.()).toBe("local vector cache missing");
  });

  it("retries a transient query embed failure once before falling back to lexical", async () => {
    const real = new DeterministicEmbeddingProvider(8);
    const header = embeddingCacheHeaderForProvider(real);
    const rec = record("a", "alpha", "alpha body");
    const mirrored = await mirrorVector(real, rec);
    writeEmbeddingCache(cacheDir, { ...header, syncedAt: NOW.toISOString(), vectors: { [mirrored.hash]: mirrored.vector } });
    let calls = 0;
    const flaky: EmbeddingProvider = {
      name: real.name,
      defaultModel: real.defaultModel,
      embed: async (request): Promise<EmbeddingResult> => {
        calls += 1;
        if (calls === 1) throw new Error("TimeoutError: transient query embed timeout");
        return real.embed(request);
      }
    };
    const factory = buildLocalVectorScorerFactory({ cacheDir, provider: flaky, now: NOW, maxAgeMs: DEFAULT_EMBEDDING_CACHE_MAX_AGE_MS });
    const scorer = await factory({ text: "alpha", task: "retrieval_query" });
    expect(scorer).toBeDefined();
    expect(calls).toBe(2);
    expect(factory.unavailableReason?.()).toBeUndefined();
    expect(typeof scorer!(rec)).toBe("number");
  });

  it("degrades to lexical when the query embed throws (e.g. no Gemini quota) — never propagates", async () => {
    const real = new DeterministicEmbeddingProvider(8);
    const header = embeddingCacheHeaderForProvider(real);
    const rec = record("a", "alpha", "alpha body");
    const mirrored = await mirrorVector(real, rec);
    writeEmbeddingCache(cacheDir, { ...header, syncedAt: NOW.toISOString(), vectors: { [mirrored.hash]: mirrored.vector } });
    // Same header (name/model) so the cache loads, but the query embed fails.
    const throwing: EmbeddingProvider = {
      name: real.name,
      defaultModel: real.defaultModel,
      embed: async (): Promise<EmbeddingResult> => {
        throw new Error("query embed unavailable");
      }
    };
    const factory = buildLocalVectorScorerFactory({ cacheDir, provider: throwing, now: NOW, maxAgeMs: DEFAULT_EMBEDDING_CACHE_MAX_AGE_MS });
    await expect(factory({ text: "alpha", task: "retrieval_query" })).resolves.toBeUndefined();
    expect(factory.unavailableReason?.()).toBe("local vector query embedding failed");
  });
});

describe("inspectLocalVectorCache", () => {
  it("reports cache age, vector count, and stale degradation reason", async () => {
    const provider = new DeterministicEmbeddingProvider(8);
    const header = embeddingCacheHeaderForProvider(provider);
    const rec = record("stale", "stale cache", "stale cache body");
    const mirrored = await mirrorVector(provider, rec);
    const syncedAt = new Date(NOW.getTime() - 2 * 60 * 60 * 1000).toISOString();
    writeEmbeddingCache(cacheDir, { ...header, syncedAt, vectors: { [mirrored.hash]: mirrored.vector } });

    expect(inspectLocalVectorCache({ cacheDir, provider, now: NOW, maxAgeMs: 60 * 60 * 1000 })).toMatchObject({
      enabled: true,
      status: "degraded",
      reason: "local vector cache stale",
      syncedAt,
      ageMs: 2 * 60 * 60 * 1000,
      maxAgeMs: 60 * 60 * 1000,
      vectorCount: 1,
      header: {
        provider: provider.name,
        model: provider.defaultModel
      }
    });
  });
});

describe("localVectorRankingEnabled", () => {
  it.each([
    [undefined, true],
    ["", true],
    ["1", true],
    ["on", true],
    ["0", false],
    ["false", false],
    ["FALSE", false],
    ["off", false],
    ["  Off  ", false]
  ])("SERAI_RETRIEVAL_LOCAL_VECTOR=%j ⇒ %s", (value, expected) => {
    expect(localVectorRankingEnabled(value === undefined ? {} : { SERAI_RETRIEVAL_LOCAL_VECTOR: value })).toBe(expected);
  });
});

describe("embeddingCacheMaxAgeMsFromEnv", () => {
  it("defaults when unset, honors a positive override, and rejects junk/non-positive values", () => {
    expect(embeddingCacheMaxAgeMsFromEnv({})).toBe(DEFAULT_EMBEDDING_CACHE_MAX_AGE_MS);
    expect(embeddingCacheMaxAgeMsFromEnv({ SERAI_EMBEDDING_CACHE_MAX_AGE_MS: "5000" })).toBe(5000);
    expect(embeddingCacheMaxAgeMsFromEnv({ SERAI_EMBEDDING_CACHE_MAX_AGE_MS: "not-a-number" })).toBe(DEFAULT_EMBEDDING_CACHE_MAX_AGE_MS);
    expect(embeddingCacheMaxAgeMsFromEnv({ SERAI_EMBEDDING_CACHE_MAX_AGE_MS: "0" })).toBe(DEFAULT_EMBEDDING_CACHE_MAX_AGE_MS);
    expect(embeddingCacheMaxAgeMsFromEnv({ SERAI_EMBEDDING_CACHE_MAX_AGE_MS: "-10" })).toBe(DEFAULT_EMBEDDING_CACHE_MAX_AGE_MS);
  });
});
