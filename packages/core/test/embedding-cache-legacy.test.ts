import { existsSync, mkdirSync, mkdtempSync, readFileSync, readSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  EMBEDDING_CACHE_SCHEMA_VERSION,
  EMBEDDING_CACHE_SHARD_VECTORS,
  EmbeddingCacheWriter,
  embeddingCacheCoversLegacyFile,
  embeddingCacheDir,
  legacyEmbeddingCachePath,
  loadEmbeddingCache,
  readEmbeddingCacheManifest,
  resetEmbeddingVectorStores,
  writeEmbeddingCache,
  type EmbeddingCacheHeader
} from "../src/store/embedding-cache.js";
import { migrateLegacyEmbeddingCache } from "../src/store/embedding-cache-legacy.js";

// Passthrough spies: the real primitives run, the test only observes HOW the legacy file is read.
vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  return { ...actual, readSync: vi.fn(actual.readSync), readFileSync: vi.fn(actual.readFileSync) };
});

const header: EmbeddingCacheHeader = {
  schemaVersion: EMBEDDING_CACHE_SCHEMA_VERSION,
  provider: "gemini",
  model: "google/gemini-embedding-2",
  dimensions: 3,
  inputVersion: "gemini-embedding-2-task-prefix-v1"
};
const SYNCED_AT = "2026-09-23T08:19:36.000Z";
const EPOCH = new Date(0).toISOString();
let root: string;

function float32(values: number[]): number[] {
  return Array.from(Float32Array.from(values));
}

// Shaped like pgvector's float4 text: ~9 significant digits, occasional exponents.
function legacyVector(seed: number, dims = header.dimensions): number[] {
  return Array.from({ length: dims }, (_, i) => {
    const raw = Math.sin(seed * 12.9898 + i * 78.233) * 0.1;
    return i % 11 === 5 ? raw * 1e-4 : Number(raw.toPrecision(9));
  });
}

function legacyVectors(count: number, dims = header.dimensions): Record<string, number[]> {
  return Object.fromEntries(Array.from({ length: count }, (_, i) => [`hash_${i.toString(16).padStart(6, "0")}`, legacyVector(i, dims)]));
}

// Exactly what the pre-shard writer produced: JSON.stringify({ ...header, syncedAt, vectors }).
function writeLegacy(dir: string, body: unknown | string): string {
  mkdirSync(embeddingCacheDir(dir), { recursive: true });
  const path = legacyEmbeddingCachePath(dir);
  writeFileSync(path, typeof body === "string" ? body : JSON.stringify(body));
  return path;
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "serai-embedding-legacy-"));
  resetEmbeddingVectorStores();
  vi.mocked(readSync).mockClear();
  vi.mocked(readFileSync).mockClear();
});

afterEach(() => {
  resetEmbeddingVectorStores();
  rmSync(root, { recursive: true, force: true });
});

describe("migrateLegacyEmbeddingCache", () => {
  it("converts vectors.json into shards, keeps its syncedAt, and (as the daemon) removes the legacy file", async () => {
    const vectors = legacyVectors(EMBEDDING_CACHE_SHARD_VECTORS * 2 + 17);
    const legacyPath = writeLegacy(root, { ...header, syncedAt: SYNCED_AT, vectors });
    const legacy = statSync(legacyPath);

    const result = await migrateLegacyEmbeddingCache(root, { expectedHeader: header, removeSource: true });

    expect(result).toEqual({
      status: "migrated", vectors: EMBEDDING_CACHE_SHARD_VECTORS * 2 + 17, alreadyHeld: 0, skipped: 0,
      bytesRead: legacy.size, legacyRemoved: true, syncedAt: SYNCED_AT
    });
    expect(existsSync(legacyPath)).toBe(false);
    // The manifest records which exact file it covers (what licenses a later daemon removal).
    expect(readEmbeddingCacheManifest(root)?.legacySource).toEqual({
      bytes: legacy.size, mtimeMs: Math.trunc(legacy.mtimeMs), status: "migrated", vectors: EMBEDDING_CACHE_SHARD_VECTORS * 2 + 17
    });
    const manifest = readEmbeddingCacheManifest(root)!;
    expect(manifest).toMatchObject({ ...header, syncedAt: SYNCED_AT, vectorCount: EMBEDDING_CACHE_SHARD_VECTORS * 2 + 17 });
    expect(manifest.shards.map((shard) => shard.count)).toEqual([EMBEDDING_CACHE_SHARD_VECTORS, EMBEDDING_CACHE_SHARD_VECTORS, 17]);
    const loaded = loadEmbeddingCache(root)!;
    expect(Object.keys(loaded.vectors)).toHaveLength(Object.keys(vectors).length);
    for (const [hash, vector] of Object.entries(vectors)) expect(loaded.vectors[hash], hash).toEqual(float32(vector));
  });

  it("streams the file in bounded reads and never reads it whole", async () => {
    // ~2.7 MB of JSON: several 1 MiB chunks, so tokens straddle chunk boundaries.
    const vectors = legacyVectors(1500, 160);
    const legacyPath = writeLegacy(root, { ...header, dimensions: 160, syncedAt: SYNCED_AT, vectors });
    expect(statSync(legacyPath).size).toBeGreaterThan(2.5 * 1024 * 1024);
    vi.mocked(readSync).mockClear();
    vi.mocked(readFileSync).mockClear();

    const result = await migrateLegacyEmbeddingCache(root, { yieldEvery: 100 });

    expect(result).toMatchObject({ status: "migrated", vectors: 1500 });
    const readCalls = vi.mocked(readSync).mock.calls as unknown as Array<unknown[]>;
    const requested = readCalls.map((call) => (typeof call[3] === "number" ? call[3] : 0));
    expect(requested.length).toBeGreaterThan(2);
    expect(Math.max(...requested)).toBeLessThanOrEqual(1024 * 1024 + 4096);
    const wholeFileReads = vi.mocked(readFileSync).mock.calls.filter(([path]) => String(path) === legacyPath);
    expect(wholeFileReads).toEqual([]);
    const loaded = loadEmbeddingCache(root)!;
    expect(loaded.vectors.hash_0005db).toEqual(float32(vectors.hash_0005db!)); // the last entry (1499)
  });

  it("parses every JSON number and string form exactly as JSON.parse does", async () => {
    const tricky = {
      "plain": [0.1, -0.2, 3],
      "exp\"quoted": [1e-7, -2.5e3, 6.02e23],
      "été\\slash": [-0, 0.30000000000000004, 123456789.123],
      "digits": [0.12345678901234567, -9.87654321e-12, 1]
    };
    // Pretty-printed with extra top-level keys of every JSON type before and after the vectors.
    const body = JSON.stringify({
      extra: { nested: [1, { deep: [true, false, null] }], note: "x" },
      ...header,
      syncedAt: SYNCED_AT,
      vectors: tricky,
      trailer: [null, "s", 1.5, { a: {} }]
    }, null, 2);
    writeLegacy(root, body);

    const result = await migrateLegacyEmbeddingCache(root, { expectedHeader: header });

    expect(result).toMatchObject({ status: "migrated", vectors: 4, skipped: 0 });
    const parsed = JSON.parse(body) as { vectors: Record<string, number[]> };
    const loaded = loadEmbeddingCache(root)!;
    expect(Object.keys(loaded.vectors).sort()).toEqual(Object.keys(parsed.vectors).sort());
    for (const [hash, vector] of Object.entries(parsed.vectors)) expect(loaded.vectors[hash], hash).toEqual(float32(vector));
  });

  it("keeps every complete vector of a truncated file and marks the cache stale (no full re-download)", async () => {
    const vectors = legacyVectors(EMBEDDING_CACHE_SHARD_VECTORS + 400);
    const full = JSON.stringify({ ...header, syncedAt: SYNCED_AT, vectors });
    writeLegacy(root, full.slice(0, Math.floor(full.length * 0.8)));

    const result = await migrateLegacyEmbeddingCache(root, { expectedHeader: header, removeSource: true });

    expect(result.status).toBe("partial");
    expect(result.reason).toMatch(/legacy vector cache .* at byte \d+/);
    expect(result.syncedAt).toBe(EPOCH);
    // A defective file is quarantined, not deleted, even by the daemon.
    expect(result).toMatchObject({ legacyRemoved: true, quarantinedAs: "vectors.json.corrupt" });
    expect(existsSync(`${legacyEmbeddingCachePath(root)}.corrupt`)).toBe(true);
    expect(readEmbeddingCacheManifest(root)?.legacySource?.status).toBe("corrupt");
    const loaded = loadEmbeddingCache(root)!;
    expect(loaded.syncedAt).toBe(EPOCH);
    const kept = Object.keys(loaded.vectors);
    expect(kept.length).toBe(result.vectors);
    expect(kept.length).toBeGreaterThan(EMBEDDING_CACHE_SHARD_VECTORS);
    expect(kept.length).toBeLessThan(Object.keys(vectors).length);
    for (const hash of kept) expect(loaded.vectors[hash], hash).toEqual(float32(vectors[hash]!));
  });

  it("skips malformed entries but converts the rest", async () => {
    writeLegacy(root, JSON.stringify({ ...header, syncedAt: SYNCED_AT, vectors: {
      good: [0.5, 0.25, -1],
      short: [1, 2],
      long: [1, 2, 3, 4],
      empty: [],
      nulls: [null, 1, 2],
      text: ["1", 2, 3],
      object: { a: 1 },
      huge: [1e39, 0, 0],
      "": [1, 2, 3]
    } }));

    const result = await migrateLegacyEmbeddingCache(root, { expectedHeader: header });

    expect(result).toMatchObject({ status: "migrated", vectors: 1, skipped: 8 });
    expect(loadEmbeddingCache(root)?.vectors).toEqual({ good: [0.5, 0.25, -1] });
  });

  it("discards a legacy cache written under another provider header (only the daemon deletes it)", async () => {
    const legacyPath = writeLegacy(root, { ...header, model: "retired-model", syncedAt: SYNCED_AT, vectors: legacyVectors(3) });
    const kept = await migrateLegacyEmbeddingCache(root, { expectedHeader: header });
    expect(kept).toMatchObject({ status: "discarded", vectors: 0, legacyRemoved: false });
    expect(existsSync(legacyPath)).toBe(true);
    const result = await migrateLegacyEmbeddingCache(root, { expectedHeader: header, removeSource: true });
    expect(result).toMatchObject({ status: "discarded", vectors: 0, legacyRemoved: true });
    expect(result.reason).toMatch(/different provider\/model\/dimensions\/version/);
    expect(existsSync(legacyPath)).toBe(false);
    expect(readEmbeddingCacheManifest(root)).toBeUndefined();
  });

  it("discards a file whose header does not precede its vectors", async () => {
    writeLegacy(root, `{"vectors":{"a":[1,2,3]},${JSON.stringify({ ...header, syncedAt: SYNCED_AT }).slice(1)}`);
    const result = await migrateLegacyEmbeddingCache(root);
    expect(result).toMatchObject({ status: "discarded", reason: "legacy header fields must precede its vectors" });
    expect(readEmbeddingCacheManifest(root)).toBeUndefined();
  });

  it.each([
    ["an empty file", ""],
    ["not an object", "[1,2,3]"],
    ["a torn header", "{\"schemaVersion\":1,\"provid"]
  ])("discards %s without creating a cache; the daemon quarantines it", async (_name, body) => {
    const legacyPath = writeLegacy(root, body);
    const result = await migrateLegacyEmbeddingCache(root);
    expect(result.status).toBe("discarded");
    expect(result.reason).toMatch(/legacy vector cache/);
    expect(existsSync(legacyPath)).toBe(true);
    expect(await migrateLegacyEmbeddingCache(root, { removeSource: true })).toMatchObject({
      status: "discarded", legacyRemoved: true, quarantinedAs: "vectors.json.corrupt"
    });
    expect(existsSync(legacyPath)).toBe(false);
    expect(readEmbeddingCacheManifest(root)).toBeUndefined();
  });

  it("a non-daemon conversion leaves the legacy file in place and never re-reads it once covered", async () => {
    const vectors = legacyVectors(20);
    const legacyPath = writeLegacy(root, { ...header, syncedAt: SYNCED_AT, vectors });
    const pinned = new Date("2026-09-23T00:00:00.000Z"); // whole second: restorable exactly below
    utimesSync(legacyPath, pinned, pinned);
    const original = readFileSync(legacyPath, "utf8");

    expect(await migrateLegacyEmbeddingCache(root, { expectedHeader: header })).toMatchObject({
      status: "migrated", vectors: 20, legacyRemoved: false
    });
    // A pre-shard daemon still reading vectors.json keeps diffing only its delta (review H1).
    expect(readFileSync(legacyPath, "utf8")).toBe(original);
    // Covered: a second pass must not parse it. Garble the bytes but keep size + mtime, the coverage
    // key; any attempt to read it would now fail instead of reporting superseded.
    writeFileSync(legacyPath, "#".repeat(original.length));
    utimesSync(legacyPath, pinned, pinned);
    expect(await migrateLegacyEmbeddingCache(root, { expectedHeader: header })).toEqual({
      status: "superseded", vectors: 0, alreadyHeld: 0, skipped: 0, bytesRead: 0, legacyRemoved: false
    });
    expect(existsSync(legacyPath)).toBe(true);
  });

  it("does not treat a same-size legacy file with a different mtime as covered (it converts again)", async () => {
    const legacyPath = writeLegacy(root, { ...header, syncedAt: "2026-09-20T00:00:00.000Z", vectors: { a: [1, 0, 0] } });
    utimesSync(legacyPath, new Date("2026-09-23T00:00:00.000Z"), new Date("2026-09-23T00:00:00.000Z"));
    await migrateLegacyEmbeddingCache(root, { expectedHeader: header });
    const size = statSync(legacyPath).size;
    // The old daemon rewrote only syncedAt: identical byte count, new content, new mtime.
    writeLegacy(root, { ...header, syncedAt: "2026-09-21T00:00:00.000Z", vectors: { a: [1, 0, 0] } });
    utimesSync(legacyPath, new Date("2026-09-23T00:00:01.000Z"), new Date("2026-09-23T00:00:01.000Z"));
    expect(statSync(legacyPath).size).toBe(size);
    expect(embeddingCacheCoversLegacyFile(readEmbeddingCacheManifest(root), statSync(legacyPath))).toBe(false);

    const result = await migrateLegacyEmbeddingCache(root, { expectedHeader: header, removeSource: true });

    expect(result).toMatchObject({ status: "migrated", vectors: 0, alreadyHeld: 1, syncedAt: "2026-09-21T00:00:00.000Z", legacyRemoved: true });
    expect(readEmbeddingCacheManifest(root)?.legacySource?.mtimeMs).toBe(Date.parse("2026-09-23T00:00:01.000Z"));
  });

  it("the daemon removes a covered legacy file without converting it again", async () => {
    const legacyPath = writeLegacy(root, { ...header, syncedAt: SYNCED_AT, vectors: legacyVectors(20) });
    const pinned = new Date("2026-09-23T00:00:00.000Z");
    utimesSync(legacyPath, pinned, pinned);
    await migrateLegacyEmbeddingCache(root, { expectedHeader: header });
    const manifestBefore = readEmbeddingCacheManifest(root);
    writeFileSync(legacyPath, "#".repeat(statSync(legacyPath).size));
    utimesSync(legacyPath, pinned, pinned);

    expect(await migrateLegacyEmbeddingCache(root, { expectedHeader: header, removeSource: true })).toEqual({
      status: "superseded", vectors: 0, alreadyHeld: 0, skipped: 0, bytesRead: 0, legacyRemoved: true
    });
    expect(existsSync(legacyPath)).toBe(false);
    expect(readEmbeddingCacheManifest(root)).toBe(manifestBefore);
  });

  it("the daemon converts a legacy file the manifest does not cover before removing it", async () => {
    writeEmbeddingCache(root, { ...header, syncedAt: SYNCED_AT, vectors: { current: [1, 0, 0] } });
    const legacyPath = writeLegacy(root, { ...header, syncedAt: SYNCED_AT, vectors: { legacy_a: [0, 1, 0] } });
    const result = await migrateLegacyEmbeddingCache(root, { expectedHeader: header, removeSource: true });
    expect(result).toMatchObject({ status: "migrated", vectors: 1, legacyRemoved: true });
    expect(existsSync(legacyPath)).toBe(false);
    expect(loadEmbeddingCache(root)?.vectors).toEqual({ current: [1, 0, 0], legacy_a: [0, 1, 0] });
  });

  it("resumes a killed conversion from the legacy file: only the remainder is written", async () => {
    const vectors = legacyVectors(EMBEDDING_CACHE_SHARD_VECTORS + 300);
    const legacyPath = writeLegacy(root, { ...header, syncedAt: SYNCED_AT, vectors });
    // What a SIGKILL mid-conversion leaves: published pages, epoch syncedAt, no coverage record.
    const entries = Object.entries(vectors);
    EmbeddingCacheWriter.open(root, header).append(entries.slice(0, EMBEDDING_CACHE_SHARD_VECTORS).map(([hash, vector]) => ({ hash, vector: Float32Array.from(vector) })));
    expect(readEmbeddingCacheManifest(root)).toMatchObject({ syncedAt: EPOCH, vectorCount: EMBEDDING_CACHE_SHARD_VECTORS });
    expect(readEmbeddingCacheManifest(root)?.legacySource).toBeUndefined();

    const result = await migrateLegacyEmbeddingCache(root, { expectedHeader: header });

    expect(result).toMatchObject({ status: "migrated", vectors: 300, alreadyHeld: EMBEDDING_CACHE_SHARD_VECTORS, syncedAt: SYNCED_AT });
    expect(existsSync(legacyPath)).toBe(true);
    const loaded = loadEmbeddingCache(root)!;
    expect(loaded.syncedAt).toBe(SYNCED_AT);
    expect(Object.keys(loaded.vectors)).toHaveLength(entries.length);
    for (const [hash, vector] of entries) expect(loaded.vectors[hash], hash).toEqual(float32(vector));
  });

  it("merges a legacy file the old daemon rewrote since, keeping the newer freshness", async () => {
    const legacyPath = writeLegacy(root, { ...header, syncedAt: "2026-09-20T00:00:00.000Z", vectors: { a: [1, 0, 0] } });
    await migrateLegacyEmbeddingCache(root, { expectedHeader: header });
    writeLegacy(root, { ...header, syncedAt: SYNCED_AT, vectors: { a: [1, 0, 0], b: [0, 1, 0] } });
    const later = new Date(statSync(legacyPath).mtimeMs + 5000);
    utimesSync(legacyPath, later, later);

    const result = await migrateLegacyEmbeddingCache(root, { expectedHeader: header });

    expect(result).toMatchObject({ status: "migrated", vectors: 1, alreadyHeld: 1, syncedAt: SYNCED_AT });
    expect(loadEmbeddingCache(root)?.vectors).toEqual({ a: [1, 0, 0], b: [0, 1, 0] });
  });

  it("treats a corrupt string escape as a corrupt file: keeps the prior vectors, records coverage, no re-parse loop", async () => {
    const good = JSON.stringify({ ...header, syncedAt: SYNCED_AT, vectors: { first: [1, 0, 0] } });
    const legacyPath = writeLegacy(root, `${good.slice(0, -2)},"bad\\qx":[0,1,0]}}`); // "\q" is not a JSON escape
    const result = await migrateLegacyEmbeddingCache(root, { expectedHeader: header });
    expect(result).toMatchObject({ status: "partial", vectors: 1, legacyRemoved: false });
    expect(result.reason).toMatch(/invalid string escape/);
    expect(readEmbeddingCacheManifest(root)?.legacySource?.status).toBe("corrupt");
    // Readers now see a (stale) sharded cache instead of "awaiting migration" forever.
    expect(loadEmbeddingCache(root)).toMatchObject({ syncedAt: EPOCH, vectors: { first: [1, 0, 0] } });
    expect(await migrateLegacyEmbeddingCache(root, { expectedHeader: header })).toMatchObject({ status: "superseded", legacyRemoved: false });
    expect(await migrateLegacyEmbeddingCache(root, { expectedHeader: header, removeSource: true })).toMatchObject({
      status: "superseded", legacyRemoved: true, quarantinedAs: "vectors.json.corrupt"
    });
    expect(existsSync(legacyPath)).toBe(false);
  });

  it("dry-runs from an explicit source into another directory without touching the source", async () => {
    const source = mkdtempSync(join(tmpdir(), "serai-embedding-legacy-source-"));
    try {
      const sourcePath = writeLegacy(source, { ...header, syncedAt: SYNCED_AT, vectors: legacyVectors(10) });
      const before = readFileSync(sourcePath, "utf8");
      const result = await migrateLegacyEmbeddingCache(root, { sourcePath, expectedHeader: header });
      expect(result).toMatchObject({ status: "migrated", vectors: 10, legacyRemoved: false });
      expect(readFileSync(sourcePath, "utf8")).toBe(before);
      expect(Object.keys(loadEmbeddingCache(root)!.vectors)).toHaveLength(10);
    } finally {
      rmSync(source, { recursive: true, force: true });
    }
  });

  it("stops at the byte ceiling instead of converting past it", async () => {
    writeLegacy(root, { ...header, syncedAt: SYNCED_AT, vectors: legacyVectors(EMBEDDING_CACHE_SHARD_VECTORS + 10) });
    const maxVectors = EMBEDDING_CACHE_SHARD_VECTORS + 5;
    const result = await migrateLegacyEmbeddingCache(root, { expectedHeader: header, maxBytes: maxVectors * header.dimensions * 4 });
    expect(result.status).toBe("partial");
    expect(result.reason).toMatch(/cache ceiling/);
    expect(result.syncedAt).toBe(EPOCH);
    expect(readEmbeddingCacheManifest(root)!.vectorCount).toBeLessThanOrEqual(maxVectors);
    expect(readEmbeddingCacheManifest(root)!.vectorCount).toBe(EMBEDDING_CACHE_SHARD_VECTORS);
  });

  it("reports absent when there is no legacy file", async () => {
    expect(await migrateLegacyEmbeddingCache(root)).toEqual({ status: "absent", vectors: 0, alreadyHeld: 0, skipped: 0, bytesRead: 0, legacyRemoved: false });
  });
});
