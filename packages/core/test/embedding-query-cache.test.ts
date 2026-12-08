import { mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  GEMINI_EMBEDDING_INPUT_VERSION,
  GeminiEmbeddingProvider,
  type EmbeddingProvider,
  type EmbeddingRequest,
  type EmbeddingResult
} from "../src/embedding.js";
import {
  defaultQueryEmbeddingCacheDir,
  queryEmbeddingCacheDisabled,
  queryEmbeddingCacheKey,
  QueryEmbeddingCache,
  withQueryEmbeddingCache
} from "../src/embedding-query-cache.js";

function fakeProvider(name = "gemini", model = "google/gemini-embedding-2"): EmbeddingProvider & { calls: EmbeddingRequest[] } {
  const calls: EmbeddingRequest[] = [];
  return {
    name,
    defaultModel: model,
    calls,
    async embed(input: EmbeddingRequest): Promise<EmbeddingResult> {
      calls.push(input);
      return {
        model: input.model ?? model,
        dimensions: input.dimensions ?? 3,
        vector: [calls.length, 0.5, -0.25],
        usage: { tokenCount: 7 }
      };
    }
  };
}

const QUERY: EmbeddingRequest = { text: "what changed in retrieval", task: "retrieval_query", dimensions: 3 };

describe("queryEmbeddingCacheKey", () => {
  it("is stable for identical requests and distinct across text, task, model, and dimensions", () => {
    const provider = fakeProvider();
    const base = queryEmbeddingCacheKey(provider, QUERY);
    expect(queryEmbeddingCacheKey(provider, { ...QUERY })).toBe(base);
    expect(queryEmbeddingCacheKey(provider, { ...QUERY, text: "other" })).not.toBe(base);
    expect(queryEmbeddingCacheKey(provider, { ...QUERY, task: "code_retrieval_query" })).not.toBe(base);
    expect(queryEmbeddingCacheKey(provider, { ...QUERY, model: "google/gemini-embedding-001" })).not.toBe(base);
    expect(queryEmbeddingCacheKey(provider, { ...QUERY, dimensions: 768 })).not.toBe(base);
  });

  it("keys on the prepared text, so leading/trailing whitespace does not fragment the cache", () => {
    const provider = fakeProvider();
    expect(queryEmbeddingCacheKey(provider, { ...QUERY, text: `  ${QUERY.text}  ` })).toBe(
      queryEmbeddingCacheKey(provider, QUERY)
    );
  });
});

describe("QueryEmbeddingCache.embedThrough", () => {
  function abortAwareProvider() {
    const calls: EmbeddingRequest[] = [];
    const completions: Array<(result: EmbeddingResult) => void> = [];
    const provider: EmbeddingProvider = {
      name: "gemini",
      defaultModel: "google/gemini-embedding-2",
      embed(input) {
        calls.push(input);
        return new Promise((resolve, reject) => {
          completions.push(resolve);
          input.signal?.addEventListener("abort", () => reject(input.signal?.reason), { once: true });
        });
      }
    };
    return { provider, calls, completions };
  }

  it("serves the second identical query from memory without a provider call", async () => {
    const provider = fakeProvider();
    const cache = new QueryEmbeddingCache({ ttlMs: 60_000, maxEntries: 10, now: () => 1000 });
    const first = await cache.embedThrough(provider, QUERY);
    const second = await cache.embedThrough(provider, QUERY);
    expect(provider.calls).toHaveLength(1);
    expect(second.vector).toEqual(first.vector);
    expect(second.usage?.tokenCount).toBe(7);
    expect(cache.stats).toMatchObject({ hits: 1, misses: 1 });
  });

  it("does not cache document-task or task-less embeds", async () => {
    const provider = fakeProvider();
    const cache = new QueryEmbeddingCache({ ttlMs: 60_000, maxEntries: 10, now: () => 1000 });
    await cache.embedThrough(provider, { text: "doc", task: "retrieval_document" });
    await cache.embedThrough(provider, { text: "doc", task: "retrieval_document" });
    await cache.embedThrough(provider, { text: "raw" });
    await cache.embedThrough(provider, { text: "raw" });
    expect(provider.calls).toHaveLength(4);
    expect(cache.stats).toMatchObject({ hits: 0, misses: 0 });
  });

  it("expires entries past the TTL and re-embeds", async () => {
    const provider = fakeProvider();
    let clock = 1000;
    const cache = new QueryEmbeddingCache({ ttlMs: 500, maxEntries: 10, now: () => clock });
    await cache.embedThrough(provider, QUERY);
    clock += 501;
    await cache.embedThrough(provider, QUERY);
    expect(provider.calls).toHaveLength(2);
  });

  it("evicts the least-recently-used entry at capacity", async () => {
    const provider = fakeProvider();
    const cache = new QueryEmbeddingCache({ ttlMs: 60_000, maxEntries: 2, now: () => 1000 });
    const a: EmbeddingRequest = { ...QUERY, text: "a" };
    const b: EmbeddingRequest = { ...QUERY, text: "b" };
    const c: EmbeddingRequest = { ...QUERY, text: "c" };
    await cache.embedThrough(provider, a);
    await cache.embedThrough(provider, b);
    await cache.embedThrough(provider, a); // touch a — b becomes LRU
    await cache.embedThrough(provider, c); // evicts b
    await cache.embedThrough(provider, a);
    await cache.embedThrough(provider, b); // must re-embed
    expect(provider.calls.map((call) => call.text)).toEqual(["a", "b", "c", "b"]);
  });

  it("dedupes concurrent identical queries into one in-flight provider call", async () => {
    const calls: EmbeddingRequest[] = [];
    let release!: (value: EmbeddingResult) => void;
    const provider: EmbeddingProvider = {
      name: "gemini",
      defaultModel: "google/gemini-embedding-2",
      embed(input) {
        calls.push(input);
        return new Promise((resolve) => { release = resolve; });
      }
    };
    const cache = new QueryEmbeddingCache({ ttlMs: 60_000, maxEntries: 10, now: () => 1000 });
    const p1 = cache.embedThrough(provider, QUERY);
    const p2 = cache.embedThrough(provider, QUERY);
    release({ model: "google/gemini-embedding-2", dimensions: 1536, vector: [1] });
    const [r1, r2] = await Promise.all([p1, p2]);
    expect(calls).toHaveLength(1);
    expect(r1.vector).toEqual(r2.vector);
  });

  it("keeps a coalesced provider call alive when only one caller aborts", async () => {
    const { provider, calls, completions } = abortAwareProvider();
    const cache = new QueryEmbeddingCache({ ttlMs: 60_000, maxEntries: 10 });
    const firstController = new AbortController();
    const secondController = new AbortController();
    const first = cache.embedThrough(provider, { ...QUERY, signal: firstController.signal });
    const second = cache.embedThrough(provider, { ...QUERY, signal: secondController.signal });

    firstController.abort(new Error("first caller left"));
    await expect(first).rejects.toThrow("first caller left");
    expect(calls).toHaveLength(1);
    expect(calls[0]?.signal?.aborted).toBe(false);

    completions[0]?.({ model: provider.defaultModel, dimensions: 1536, vector: [1] });
    await expect(second).resolves.toMatchObject({ vector: [1] });
  });

  it("aborts and clears the shared call after every caller aborts", async () => {
    const { provider, calls, completions } = abortAwareProvider();
    const cache = new QueryEmbeddingCache({ ttlMs: 60_000, maxEntries: 10 });
    const firstController = new AbortController();
    const secondController = new AbortController();
    const first = cache.embedThrough(provider, { ...QUERY, signal: firstController.signal });
    const second = cache.embedThrough(provider, { ...QUERY, signal: secondController.signal });

    firstController.abort(new Error("first caller left"));
    secondController.abort(new Error("second caller left"));
    await expect(first).rejects.toThrow("first caller left");
    await expect(second).rejects.toThrow("second caller left");
    expect(calls[0]?.signal?.aborted).toBe(true);

    const retry = cache.embedThrough(provider, QUERY);
    expect(calls).toHaveLength(2);
    completions[1]?.({ model: provider.defaultModel, dimensions: 1536, vector: [2] });
    await expect(retry).resolves.toMatchObject({ vector: [2] });
  });

  it("starts a fresh call when an aborted provider ignores its signal", async () => {
    const calls: EmbeddingRequest[] = [];
    const completions: Array<(result: EmbeddingResult) => void> = [];
    const provider: EmbeddingProvider = {
      name: "gemini",
      defaultModel: "google/gemini-embedding-2",
      embed(input) {
        calls.push(input);
        return new Promise((resolve) => completions.push(resolve));
      }
    };
    const cache = new QueryEmbeddingCache({ ttlMs: 60_000, maxEntries: 10 });
    const firstController = new AbortController();
    const secondController = new AbortController();
    const first = cache.embedThrough(provider, { ...QUERY, signal: firstController.signal });
    const second = cache.embedThrough(provider, { ...QUERY, signal: secondController.signal });

    firstController.abort(new Error("first caller left"));
    secondController.abort(new Error("second caller left"));
    await expect(first).rejects.toThrow("first caller left");
    await expect(second).rejects.toThrow("second caller left");
    expect(calls[0]?.signal?.aborted).toBe(true);

    const third = cache.embedThrough(provider, QUERY);
    expect(calls).toHaveLength(2);
    completions[1]?.({ model: provider.defaultModel, dimensions: QUERY.dimensions!, vector: [3] });
    await expect(third).resolves.toMatchObject({ vector: [3] });

    completions[0]?.({ model: provider.defaultModel, dimensions: QUERY.dimensions!, vector: [1] });
    await Promise.resolve();
    await expect(cache.embedThrough(provider, QUERY)).resolves.toMatchObject({ vector: [3] });
  });

  it("never aborts a shared call that has a signal-free caller", async () => {
    const { provider, calls, completions } = abortAwareProvider();
    const cache = new QueryEmbeddingCache({ ttlMs: 60_000, maxEntries: 10 });
    const controller = new AbortController();
    const signalFree = cache.embedThrough(provider, QUERY);
    const cancelled = cache.embedThrough(provider, { ...QUERY, signal: controller.signal });

    controller.abort(new Error("signal caller left"));
    await expect(cancelled).rejects.toThrow("signal caller left");
    expect(calls).toHaveLength(1);
    expect(calls[0]?.signal?.aborted).toBe(false);

    completions[0]?.({ model: provider.defaultModel, dimensions: 1536, vector: [3] });
    await expect(signalFree).resolves.toMatchObject({ vector: [3] });
  });

  function result(vector: number[]): EmbeddingResult {
    return { model: "google/gemini-embedding-2", dimensions: QUERY.dimensions!, vector };
  }

  it("caches the result for the caller that stayed, so an abort poisons neither the call nor the cache", async () => {
    const { provider, calls, completions } = abortAwareProvider();
    const cache = new QueryEmbeddingCache({ ttlMs: 60_000, maxEntries: 10, now: () => 1000 });
    const leaving = new AbortController();
    const staying = new AbortController();
    const left = cache.embedThrough(provider, { ...QUERY, signal: leaving.signal });
    const stayed = cache.embedThrough(provider, { ...QUERY, signal: staying.signal });
    const leftReason = new Error("first caller left");

    leaving.abort(leftReason);
    await expect(left).rejects.toBe(leftReason);
    completions[0]?.(result([1, 2, 3]));

    await expect(stayed).resolves.toEqual(result([1, 2, 3]));
    // Served from the cache: no second provider call, and not the aborted caller's reason.
    await expect(cache.embedThrough(provider, QUERY)).resolves.toEqual(result([1, 2, 3]));
    await expect(cache.embedThrough(provider, { ...QUERY, signal: new AbortController().signal }))
      .resolves.toEqual(result([1, 2, 3]));
    expect(calls).toHaveLength(1);
    expect(cache.stats).toEqual({ hits: 2, misses: 1, diskHits: 0 });
  });

  it("delivers a provider failure, not another caller's abort reason, to the callers that stayed", async () => {
    const calls: EmbeddingRequest[] = [];
    const failures: Array<(error: Error) => void> = [];
    const provider: EmbeddingProvider = {
      name: "gemini",
      defaultModel: "google/gemini-embedding-2",
      embed(input) {
        calls.push(input);
        return new Promise((_resolve, reject) => failures.push(reject));
      }
    };
    const cache = new QueryEmbeddingCache({ ttlMs: 60_000, maxEntries: 10 });
    const leaving = new AbortController();
    const left = cache.embedThrough(provider, { ...QUERY, signal: leaving.signal });
    const stayedWithSignal = cache.embedThrough(provider, { ...QUERY, signal: new AbortController().signal });
    const stayedWithout = cache.embedThrough(provider, QUERY);

    leaving.abort(new Error("first caller left"));
    await expect(left).rejects.toThrow("first caller left");
    expect(calls[0]?.signal?.aborted).toBe(false);
    failures[0]?.(new Error("provider 503"));

    await expect(stayedWithSignal).rejects.toThrow("provider 503");
    await expect(stayedWithout).rejects.toThrow("provider 503");
    // The failure is not cached and the entry is gone: the next call reaches the provider again.
    void cache.embedThrough(provider, QUERY).catch(() => undefined);
    expect(calls).toHaveLength(2);
    failures[1]?.(new Error("provider 503 again"));
  });

  it("rejects an already-aborted caller without starting, joining or cancelling a provider call", async () => {
    const { provider, calls, completions } = abortAwareProvider();
    const cache = new QueryEmbeddingCache({ ttlMs: 60_000, maxEntries: 10 });
    const aborted = new AbortController();
    const reason = new Error("stopped before asking");
    aborted.abort(reason);

    // Cold: nothing is in flight and nothing is cached.
    await expect(cache.embedThrough(provider, { ...QUERY, signal: aborted.signal })).rejects.toBe(reason);
    expect(calls).toHaveLength(0);
    expect(cache.stats).toEqual({ hits: 0, misses: 0, diskHits: 0 });

    // In flight: the live caller's call is neither joined nor cancelled by the dead one.
    const live = new AbortController();
    const pending = cache.embedThrough(provider, { ...QUERY, signal: live.signal });
    await expect(cache.embedThrough(provider, { ...QUERY, signal: aborted.signal })).rejects.toBe(reason);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.signal?.aborted).toBe(false);
    completions[0]?.(result([4, 5, 6]));
    await expect(pending).resolves.toEqual(result([4, 5, 6]));
    expect(cache.stats).toEqual({ hits: 0, misses: 1, diskHits: 0 });
  });

  it("hands the provider a cache-owned signal, never a caller's", async () => {
    const { provider, calls, completions } = abortAwareProvider();
    const cache = new QueryEmbeddingCache({ ttlMs: 60_000, maxEntries: 10 });
    const caller = new AbortController();
    const pending = cache.embedThrough(provider, { ...QUERY, signal: caller.signal });

    expect(calls[0]?.signal).toBeInstanceOf(AbortSignal);
    expect(calls[0]?.signal).not.toBe(caller.signal);
    expect(calls[0]).toMatchObject({ text: QUERY.text, task: QUERY.task, dimensions: QUERY.dimensions });
    completions[0]?.(result([7, 8, 9]));
    await expect(pending).resolves.toEqual(result([7, 8, 9]));

    // Aborting after the result settled changes nothing for later callers.
    caller.abort(new Error("too late"));
    await expect(cache.embedThrough(provider, QUERY)).resolves.toEqual(result([7, 8, 9]));
    expect(calls).toHaveLength(1);
  });

  it("leaves no unhandled rejection behind when every caller aborts", async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => { unhandled.push(reason); };
    process.on("unhandledRejection", onUnhandled);
    try {
      const { provider, calls } = abortAwareProvider();
      const cache = new QueryEmbeddingCache({ ttlMs: 60_000, maxEntries: 10 });
      const first = new AbortController();
      const second = new AbortController();
      const one = cache.embedThrough(provider, { ...QUERY, signal: first.signal });
      const two = cache.embedThrough(provider, { ...QUERY, signal: second.signal });

      first.abort(new Error("first caller left"));
      second.abort(new Error("second caller left"));
      await expect(one).rejects.toThrow("first caller left");
      await expect(two).rejects.toThrow("second caller left");
      expect(calls[0]?.signal?.aborted).toBe(true);
      // Node reports an unhandled rejection after the microtask queue drains.
      await new Promise((resolve) => setImmediate(resolve));
      await new Promise((resolve) => setImmediate(resolve));

      expect(unhandled).toEqual([]);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });

  it("does not cache provider failures", async () => {
    let attempts = 0;
    const provider: EmbeddingProvider = {
      name: "gemini",
      defaultModel: "google/gemini-embedding-2",
      async embed() {
        attempts += 1;
        if (attempts === 1) throw new Error("embed http 500");
        return { model: "google/gemini-embedding-2", dimensions: 1536, vector: [2] };
      }
    };
    const cache = new QueryEmbeddingCache({ ttlMs: 60_000, maxEntries: 10, now: () => 1000 });
    await expect(cache.embedThrough(provider, QUERY)).rejects.toThrow(/embed http 500/);
    const retry = await cache.embedThrough(provider, QUERY);
    expect(retry.vector).toEqual([2]);
    expect(attempts).toBe(2);
  });
});

describe("disk persistence", () => {
  let dir: string;
  beforeEach(() => { dir = realpathSync(mkdtempSync(join(tmpdir(), "query-embed-cache-"))); });
  afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

  it("round-trips entries across cache instances (fresh process simulation)", async () => {
    const provider = fakeProvider();
    const first = new QueryEmbeddingCache({ ttlMs: 60_000, maxEntries: 10, dir, now: () => 1000 });
    const original = await first.embedThrough(provider, QUERY);

    const secondProcess = new QueryEmbeddingCache({ ttlMs: 60_000, maxEntries: 10, dir, now: () => 2000 });
    const revived = await secondProcess.embedThrough(provider, QUERY);
    expect(provider.calls).toHaveLength(1);
    expect(revived.vector).toEqual(original.vector);
    expect(secondProcess.stats.diskHits).toBeGreaterThan(0);
  });

  it("discards the file when the provider/model/input-version header mismatches", async () => {
    const provider = fakeProvider();
    const first = new QueryEmbeddingCache({ ttlMs: 60_000, maxEntries: 10, dir, now: () => 1000 });
    await first.embedThrough(provider, QUERY);

    const otherModel = fakeProvider("gemini", "google/gemini-embedding-001");
    const second = new QueryEmbeddingCache({ ttlMs: 60_000, maxEntries: 10, dir, now: () => 1000 });
    await second.embedThrough(otherModel, { ...QUERY });
    expect(otherModel.calls).toHaveLength(1);
    expect(second.stats.diskHits).toBe(0);
  });

  it("drops expired entries on load instead of reviving them", async () => {
    const provider = fakeProvider();
    const first = new QueryEmbeddingCache({ ttlMs: 500, maxEntries: 10, dir, now: () => 1000 });
    await first.embedThrough(provider, QUERY);

    const later = new QueryEmbeddingCache({ ttlMs: 500, maxEntries: 10, dir, now: () => 10_000 });
    await later.embedThrough(provider, QUERY);
    expect(provider.calls).toHaveLength(2);
  });

  it("rejects a malformed persisted vector instead of coercing it into an embedding", async () => {
    const provider = fakeProvider();
    const first = new QueryEmbeddingCache({ ttlMs: 60_000, maxEntries: 10, dir, now: () => 1000 });
    await first.embedThrough(provider, QUERY);

    const path = join(dir, "query-embeddings.json");
    const persisted = JSON.parse(readFileSync(path, "utf8")) as {
      entries: Record<string, { vector: unknown[] }>;
    };
    const entry = Object.values(persisted.entries)[0];
    expect(entry).toBeDefined();
    entry!.vector[1] = null;
    writeFileSync(path, JSON.stringify(persisted), "utf8");

    const secondProcess = new QueryEmbeddingCache({ ttlMs: 60_000, maxEntries: 10, dir, now: () => 2000 });
    const result = await secondProcess.embedThrough(provider, QUERY);
    expect(provider.calls).toHaveLength(2);
    expect(result.vector).toEqual([2, 0.5, -0.25]);
    expect(secondProcess.stats.diskHits).toBe(0);
  });

  type PersistedEntry = Record<string, unknown>;

  /** Persist one real entry for QUERY, let the test damage the file, then read it in a fresh cache. */
  async function reviveAfter(damage: (entries: Record<string, unknown>, key: string) => void) {
    const provider = fakeProvider();
    const first = new QueryEmbeddingCache({ ttlMs: 60_000, maxEntries: 10, dir, now: () => 1000 });
    await first.embedThrough(provider, QUERY);
    const path = join(dir, "query-embeddings.json");
    const persisted = JSON.parse(readFileSync(path, "utf8")) as { entries: Record<string, unknown> };
    const key = Object.keys(persisted.entries)[0]!;
    damage(persisted.entries, key);
    writeFileSync(path, JSON.stringify(persisted), "utf8");

    const secondProcess = new QueryEmbeddingCache({ ttlMs: 60_000, maxEntries: 10, dir, now: () => 2000 });
    const result = await secondProcess.embedThrough(provider, QUERY);
    return { provider, secondProcess, result, path, key };
  }

  const edit = (change: (entry: PersistedEntry) => void) => (entries: Record<string, unknown>, key: string) => {
    change(entries[key] as PersistedEntry);
  };

  it.each<[string, (entries: Record<string, unknown>, key: string) => void]>([
    ["a numeric string in the vector", edit((entry) => { (entry.vector as unknown[])[0] = "1"; })],
    ["a boolean in the vector", edit((entry) => { (entry.vector as unknown[])[2] = true; })],
    ["a nested array in the vector", edit((entry) => { (entry.vector as unknown[])[1] = [0.5]; })],
    ["a vector shorter than its dimensions", edit((entry) => { (entry.vector as unknown[]).pop(); })],
    ["a vector longer than its dimensions", edit((entry) => { (entry.vector as unknown[]).push(0.1); })],
    ["an empty vector with zero dimensions", edit((entry) => { entry.vector = []; entry.dimensions = 0; })],
    ["a vector that is not an array", edit((entry) => { entry.vector = { 0: 1, 1: 0.5, 2: -0.25, length: 3 }; })],
    ["dimensions stored as a string", edit((entry) => { entry.dimensions = "3"; })],
    ["fractional dimensions", edit((entry) => { entry.dimensions = 3.5; })],
    ["a missing model", edit((entry) => { delete entry.model; })],
    ["an empty model", edit((entry) => { entry.model = ""; })],
    ["a non-string model", edit((entry) => { entry.model = 7; })],
    ["a negative token count", edit((entry) => { entry.tokenCount = -1; })],
    ["a token count stored as a string", edit((entry) => { entry.tokenCount = "7"; })],
    ["storedAt stored as a string", edit((entry) => { entry.storedAt = "1000"; })],
    ["a null entry", (entries, key) => { entries[key] = null; }],
    ["a string entry", (entries, key) => { entries[key] = "not an entry"; }],
    ["an array entry", (entries, key) => { entries[key] = [1, 0.5, -0.25]; }]
  ])("ignores a persisted entry with %s and recomputes the embedding", async (_label, damage) => {
    const { provider, secondProcess, result, path, key } = await reviveAfter(damage);

    expect(provider.calls).toHaveLength(2);
    expect(result).toEqual({ model: "google/gemini-embedding-2", dimensions: 3, vector: [2, 0.5, -0.25], usage: { tokenCount: 7 } });
    expect(secondProcess.stats).toEqual({ hits: 0, misses: 1, diskHits: 0 });
    // The recomputed embedding replaces the damaged entry on disk.
    const rewritten = JSON.parse(readFileSync(path, "utf8")) as { entries: Record<string, PersistedEntry> };
    expect(rewritten.entries[key]).toMatchObject({ dimensions: 3, vector: [2, 0.5, -0.25] });
  });

  it("does not serve a self-consistent entry of another width under the requested dimensions", async () => {
    const { provider, secondProcess, result, path, key } = await reviveAfter(
      edit((entry) => { entry.dimensions = 2; entry.vector = [9, 9]; })
    );

    expect(provider.calls).toHaveLength(2);
    expect(result.dimensions).toBe(3);
    expect(result.vector).toEqual([2, 0.5, -0.25]);
    expect(secondProcess.stats).toMatchObject({ hits: 0, misses: 1 });
    const rewritten = JSON.parse(readFileSync(path, "utf8")) as { entries: Record<string, PersistedEntry> };
    expect(rewritten.entries[key]).toMatchObject({ dimensions: 3, vector: [2, 0.5, -0.25] });
    // The recomputed entry is then served normally.
    await secondProcess.embedThrough(provider, QUERY);
    expect(provider.calls).toHaveLength(2);
    expect(secondProcess.stats.hits).toBe(1);
  });

  it("keeps serving a valid entry stored beside a damaged one", async () => {
    const provider = fakeProvider();
    const other: EmbeddingRequest = { ...QUERY, text: "a second, undamaged query" };
    const first = new QueryEmbeddingCache({ ttlMs: 60_000, maxEntries: 10, dir, now: () => 1000 });
    await first.embedThrough(provider, QUERY);
    const kept = await first.embedThrough(provider, other);
    const path = join(dir, "query-embeddings.json");
    const persisted = JSON.parse(readFileSync(path, "utf8")) as { entries: Record<string, PersistedEntry> };
    const damagedKey = Object.keys(persisted.entries).find((key) => (persisted.entries[key]!.vector as number[])[0] === 1)!;
    (persisted.entries[damagedKey]!.vector as unknown[])[1] = null;
    writeFileSync(path, JSON.stringify(persisted), "utf8");

    const secondProcess = new QueryEmbeddingCache({ ttlMs: 60_000, maxEntries: 10, dir, now: () => 2000 });
    const revived = await secondProcess.embedThrough(provider, other);
    expect(provider.calls).toHaveLength(2);
    expect(revived.vector).toEqual(kept.vector);
    expect(secondProcess.stats).toEqual({ hits: 1, misses: 0, diskHits: 1 });

    await secondProcess.embedThrough(provider, QUERY);
    expect(provider.calls).toHaveLength(3);
  });

  it.each<[string, unknown]>([
    ["an array", [{ model: "google/gemini-embedding-2", dimensions: 3, vector: [1, 2, 3], storedAt: 1000 }]],
    ["a string", "entries"],
    ["a number", 3],
    ["null", null]
  ])("treats an entries table that is %s as empty", async (_label, entries) => {
    const provider = fakeProvider();
    writeFileSync(join(dir, "query-embeddings.json"), JSON.stringify({
      fileVersion: 1,
      provider: "gemini",
      model: "google/gemini-embedding-2",
      inputVersion: GEMINI_EMBEDDING_INPUT_VERSION,
      entries
    }), "utf8");
    const cache = new QueryEmbeddingCache({ ttlMs: 60_000, maxEntries: 10, dir, now: () => 1000 });

    const result = await cache.embedThrough(provider, QUERY);

    expect(provider.calls).toHaveLength(1);
    expect(result.vector).toEqual([1, 0.5, -0.25]);
    expect(cache.stats).toMatchObject({ hits: 0, misses: 1 });
  });

  it("tolerates a corrupt cache file and rewrites it on the next set", async () => {
    writeFileSync(join(dir, "query-embeddings.json"), "{ not json", "utf8");
    const provider = fakeProvider();
    const cache = new QueryEmbeddingCache({ ttlMs: 60_000, maxEntries: 10, dir, now: () => 1000 });
    await cache.embedThrough(provider, QUERY);
    expect(provider.calls).toHaveLength(1);
    const rewritten = JSON.parse(readFileSync(join(dir, "query-embeddings.json"), "utf8"));
    expect(rewritten.provider).toBe("gemini");
    expect(rewritten.inputVersion).toBe(GEMINI_EMBEDDING_INPUT_VERSION);
    expect(Object.keys(rewritten.entries)).toHaveLength(1);
  });

  it("stages the cache file under a name no other writer of this process id can share", async () => {
    // The name the cache used to stage under: one per process, so a leftover from an earlier
    // writer with the same process id was reopened, truncated and renamed into place.
    const pidOnlyStaging = join(dir, `query-embeddings.json.tmp-${process.pid}`);
    writeFileSync(pidOnlyStaging, "another writer's staging bytes", "utf8");
    const provider = fakeProvider();
    const cache = new QueryEmbeddingCache({ ttlMs: 60_000, maxEntries: 10, dir, now: () => 1000 });

    await cache.embedThrough(provider, QUERY);

    expect(readFileSync(pidOnlyStaging, "utf8")).toBe("another writer's staging bytes");
    expect(Object.keys(JSON.parse(readFileSync(join(dir, "query-embeddings.json"), "utf8")).entries)).toHaveLength(1);
    // Nothing of this write's own staging is left behind.
    expect(readdirSync(dir).sort()).toEqual(["query-embeddings.json", `query-embeddings.json.tmp-${process.pid}`]);
  });

  it("survives an unwritable directory without failing the embed", async () => {
    // A path nested under a regular FILE makes mkdirSync throw ENOTDIR for real.
    const blocker = join(dir, "blocker");
    writeFileSync(blocker, "not a directory", "utf8");
    const provider = fakeProvider();
    const cache = new QueryEmbeddingCache({
      ttlMs: 60_000,
      maxEntries: 10,
      dir: join(blocker, "nested"),
      now: () => 1000
    });
    const result = await cache.embedThrough(provider, QUERY);
    expect(result.vector).toHaveLength(3);
    // And the failure must not poison subsequent embeds either.
    await cache.embedThrough(provider, QUERY);
    expect(provider.calls).toHaveLength(1);
  });
});

describe("withQueryEmbeddingCache", () => {
  it("rejects an already-aborted warm query instead of fulfilling its cache hit", async () => {
    const fetch = vi.fn(async () => new Response(JSON.stringify({
      embedding: { values: [0.25, 0.5] },
      usageMetadata: { promptTokenCount: 3 }
    }), { status: 200 }));
    const provider = new GeminiEmbeddingProvider({
      apiKey: ["FAKE", "TEST", "KEY"].join("_"),
      fetch
    });
    const cache = new QueryEmbeddingCache({ ttlMs: 60_000, maxEntries: 10, now: () => 1000 });
    const wrapped = withQueryEmbeddingCache(provider, cache);

    await expect(wrapped.embed(QUERY)).resolves.toMatchObject({ vector: [0.25, 0.5] });
    const statsBeforeAbort = { ...cache.stats };
    const controller = new AbortController();
    const reason = new Error("query caller already stopped");
    controller.abort(reason);

    await expect(wrapped.embed({ ...QUERY, signal: controller.signal })).rejects.toBe(reason);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(cache.stats).toEqual(statsBeforeAbort);
  });

  it("preserves provider identity and delegates embedBatch unwrapped", async () => {
    const provider = fakeProvider();
    const batchCalls: EmbeddingRequest[][] = [];
    provider.embedBatch = async (inputs) => {
      batchCalls.push(inputs);
      return inputs.map(() => ({ model: provider.defaultModel, dimensions: 1536, vector: [9] }));
    };
    const wrapped = withQueryEmbeddingCache(provider, new QueryEmbeddingCache({ ttlMs: 60_000, maxEntries: 10, now: () => 1000 }));
    expect(wrapped.name).toBe(provider.name);
    expect(wrapped.defaultModel).toBe(provider.defaultModel);
    await wrapped.embed(QUERY);
    await wrapped.embed(QUERY);
    expect(provider.calls).toHaveLength(1);
    await wrapped.embedBatch?.([{ text: "doc", task: "retrieval_document" }]);
    expect(batchCalls).toHaveLength(1);
  });

  it("omits embedBatch when the inner provider has none", () => {
    const wrapped = withQueryEmbeddingCache(fakeProvider(), new QueryEmbeddingCache({ ttlMs: 1, maxEntries: 1, now: () => 0 }));
    expect(wrapped.embedBatch).toBeUndefined();
  });
});

describe("env configuration", () => {
  it("resolves the disable flag from SERAI_QUERY_EMBED_CACHE", () => {
    expect(queryEmbeddingCacheDisabled({ SERAI_QUERY_EMBED_CACHE: "0" } as NodeJS.ProcessEnv)).toBe(true);
    expect(queryEmbeddingCacheDisabled({ SERAI_QUERY_EMBED_CACHE: "off" } as NodeJS.ProcessEnv)).toBe(true);
    expect(queryEmbeddingCacheDisabled({ SERAI_QUERY_EMBED_CACHE: "false" } as NodeJS.ProcessEnv)).toBe(true);
    expect(queryEmbeddingCacheDisabled({ SERAI_QUERY_EMBED_CACHE: "1" } as NodeJS.ProcessEnv)).toBe(false);
    expect(queryEmbeddingCacheDisabled({} as NodeJS.ProcessEnv)).toBe(false);
  });

  it("prefers SERAI_QUERY_EMBED_CACHE_DIR over the homedir default", () => {
    expect(defaultQueryEmbeddingCacheDir({ SERAI_QUERY_EMBED_CACHE_DIR: "/tmp/custom" } as NodeJS.ProcessEnv)).toBe("/tmp/custom");
    expect(defaultQueryEmbeddingCacheDir({} as NodeJS.ProcessEnv)).toContain(".serai");
  });
});
