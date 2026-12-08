import fs, {
  chmodSync,
  closeSync,
  existsSync,
  fstatSync,
  fsyncSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  rmSync,
  statSync,
  truncateSync,
  utimesSync,
  writeFileSync
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  DEFAULT_EMBEDDING_CACHE_MAX_BYTES,
  diffMissingEmbeddingHashes,
  EMBEDDING_CACHE_FORMAT,
  EMBEDDING_CACHE_MANIFEST_TRUST_MAX_BYTES,
  EMBEDDING_CACHE_SCHEMA_VERSION,
  EMBEDDING_CACHE_SHARD_VECTORS,
  EmbeddingCacheCeilingError,
  EmbeddingCacheShardError,
  EmbeddingCacheWriter,
  acquireEmbeddingVectorStore,
  describeEmbeddingCacheSyncIssue,
  embeddingCacheDir,
  embeddingCacheIoStats,
  embeddingCacheManifestPath,
  embeddingCacheMaxBytesFromEnv,
  embeddingCacheMaxVectors,
  embeddingCacheReaderMaxBytes,
  embeddingCacheShardDir,
  hasLegacyEmbeddingCache,
  loadEmbeddingCache,
  loadEmbeddingCacheForHeader,
  openEmbeddingVectorStore,
  pruneEmbeddingVectors,
  readEmbeddingCacheManifest,
  readEmbeddingCacheSyncedAt,
  readEmbeddingCacheSyncState,
  resetEmbeddingCacheIoStats,
  resetEmbeddingVectorStores,
  setEmbeddingCacheFsOperationObserver,
  writeEmbeddingCache,
  writeEmbeddingCacheSyncState,
  type EmbeddingCacheHeader
} from "../src/store/embedding-cache.js";
import { LOCAL_VECTOR_CACHE_SHARDS_SDK_IMPACT } from "../src/sdk-evolution.js";

// Observe real fixture I/O; fault injection changes only the selected filesystem operation.
// The setup file loads core modules, so reload this fixture's graph under the passthrough seam.
vi.hoisted(() => vi.resetModules());
vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  return {
    ...actual,
    openSync: vi.fn(actual.openSync), closeSync: vi.fn(actual.closeSync), fstatSync: vi.fn(actual.fstatSync),
    fsyncSync: vi.fn(actual.fsyncSync), readSync: vi.fn(actual.readSync)
  };
});

let root: string;

const header: EmbeddingCacheHeader = {
  schemaVersion: EMBEDDING_CACHE_SCHEMA_VERSION,
  provider: "gemini",
  model: "google/gemini-embedding-2",
  dimensions: 2,
  inputVersion: "gemini-embedding-2-task-prefix-v1"
};
const SYNCED_AT = "2026-06-16T10:00:00.000Z";

// Exactly representable in float32, so round-trips compare with toEqual.
function vec(seed: number, dims = header.dimensions): number[] {
  return Array.from({ length: dims }, (_, i) => ((seed * 31 + i * 7) % 17) / 16 - 0.5);
}

function vectorsFor(count: number, prefix = "h"): Record<string, number[]> {
  return Object.fromEntries(Array.from({ length: count }, (_, i) => [`${prefix}${i}`, vec(i)]));
}

function shardFiles(dir = root): string[] {
  const shards = embeddingCacheShardDir(dir);
  return existsSync(shards) ? readdirSync(shards).sort() : [];
}

function shardBytes(file: string, dir = root): string {
  return readFileSync(join(embeddingCacheShardDir(dir), file)).toString("base64");
}

/** Advance only the observer clock so real inode ctimes are safely outside the racy window. */
function settleFileIdentities(): void {
  const now = Date.now();
  vi.spyOn(Date, "now").mockReturnValue(now + 1_000);
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "serai-embedding-cache-"));
  resetEmbeddingVectorStores();
  resetEmbeddingCacheIoStats();
  for (const operation of [openSync, closeSync, fstatSync, fsyncSync, readSync]) vi.mocked(operation).mockClear();
});

afterEach(() => {
  // settleFileIdentities advances Date.now by 1 s. Restore that spy before the
  // next fixture: on a coarse inode clock it otherwise makes a same-tick rewrite
  // look settled, allowing the checksum memo to hide the mutation under test.
  vi.restoreAllMocks();
  // The pre-fix source has no observer; keep red-before runs focused on the regression.
  setEmbeddingCacheFsOperationObserver?.();
  vi.mocked(fsyncSync).mockReset().mockImplementation(fs.fsyncSync);
  vi.mocked(fstatSync).mockReset().mockImplementation(fs.fstatSync);
  resetEmbeddingVectorStores();
  rmSync(root, { recursive: true, force: true });
});

describe("local embedding cache file", () => {
  it("loads only cache files written with the requested provider header", () => {
    writeEmbeddingCache(root, {
      ...header,
      syncedAt: SYNCED_AT,
      vectors: { hash_a: [1, 0] }
    });

    expect(embeddingCacheDir(root)).toBe(join(root, "embeddings"));
    expect(loadEmbeddingCache(root)?.vectors).toEqual({ hash_a: [1, 0] });
    expect(loadEmbeddingCacheForHeader(root, header).vectors).toEqual({ hash_a: [1, 0] });
    expect(loadEmbeddingCacheForHeader(root, { ...header, model: "other-model" })).toMatchObject({
      ...header,
      model: "other-model",
      syncedAt: new Date(0).toISOString(),
      vectors: {}
    });
  });

  it("diffs missing remote hashes and prunes vectors no longer advertised remotely", () => {
    expect(diffMissingEmbeddingHashes(new Set(["hash_a"]), ["hash_a", "hash_b", "hash_b", "hash_c"])).toEqual([
      "hash_b",
      "hash_c"
    ]);
    expect(pruneEmbeddingVectors({ hash_a: [1, 0], hash_stale: [0, 1] }, new Set(["hash_a"]))).toEqual({
      hash_a: [1, 0]
    });
  });
});

describe("sharded on-disk format", () => {
  it("rejects a same-length valid hash-block mutation and keeps another shard readable", () => {
    writeEmbeddingCache(root, { ...header, syncedAt: SYNCED_AT, vectors: vectorsFor(EMBEDDING_CACHE_SHARD_VECTORS + 1) });
    const [damaged, healthy] = readEmbeddingCacheManifest(root)!.shards;
    const path = join(embeddingCacheShardDir(root), damaged!.file);
    const bytes = readFileSync(path);
    // ["h0", ...] -> ["x0", ...] is still structurally valid JSON with the same length.
    bytes[22] = "x".charCodeAt(0);
    writeFileSync(path, bytes);
    const store = openEmbeddingVectorStore(root)!;
    expect(store.corruptShards).toEqual([damaged!.file]);
    expect(store.get("x0")).toBeUndefined();
    expect(Array.from(store.get(`h${EMBEDDING_CACHE_SHARD_VECTORS}`)!)).toEqual(vec(EMBEDDING_CACHE_SHARD_VECTORS));
    expect(store.corruptShards).not.toContain(healthy!.file);
    store.retire();
  });

  it("reads an explicit v1 shard and preserves its authoritative sync cursor", () => {
    mkdirSync(embeddingCacheShardDir(root), { recursive: true });
    const block = Buffer.from('["legacy"]  ');
    const bytes = Buffer.alloc(20 + block.length + 8);
    bytes.writeUInt32LE(0x43455653, 0);
    bytes.writeUInt32LE(1, 4);
    bytes.writeUInt32LE(2, 8);
    bytes.writeUInt32LE(1, 12);
    bytes.writeUInt32LE(block.length, 16);
    block.copy(bytes, 20);
    bytes.writeFloatLE(0.25, 20 + block.length);
    bytes.writeFloatLE(-0.5, 24 + block.length);
    const file = "legacy-000000000000.vec";
    writeFileSync(join(embeddingCacheShardDir(root), file), bytes);
    writeFileSync(embeddingCacheManifestPath(root), JSON.stringify({
      ...header, format: EMBEDDING_CACHE_FORMAT, syncedAt: SYNCED_AT, generation: 1,
      vectorCount: 1, shards: [{ file, count: 1, bytes: bytes.length }]
    }));
    expect(loadEmbeddingCache(root)?.vectors).toEqual({ legacy: [0.25, -0.5] });
    const writer = EmbeddingCacheWriter.open(root, header);
    writer.append([{ hash: "new", vector: vec(1) }]);
    expect(readEmbeddingCacheSyncedAt(root)).toBe(SYNCED_AT);
    expect(loadEmbeddingCache(root)?.vectors).toEqual({ legacy: [0.25, -0.5], new: vec(1) });
  });

  it("verifies shard bytes in bounded chunks and memoizes unchanged identities", () => {
    const wide = { ...header, dimensions: 32 };
    const vectors = Object.fromEntries(Array.from({ length: EMBEDDING_CACHE_SHARD_VECTORS }, (_, i) => [`h${i}`, vec(i, 32)]));
    writeEmbeddingCache(root, { ...wide, syncedAt: SYNCED_AT, vectors });
    settleFileIdentities();
    vi.mocked(readSync).mockClear();
    const first = openEmbeddingVectorStore(root)!;
    const firstReadCount = vi.mocked(readSync).mock.calls.length;
    expect(firstReadCount).toBeGreaterThan(3);
    const calls = vi.mocked(readSync).mock.calls as unknown as Array<unknown[]>;
    const requested = calls.map((call) => Number(call[3]));
    expect(Math.max(...requested)).toBeLessThanOrEqual(64 * 1024);
    expect(embeddingCacheIoStats().shardDataReads).toBe(0);
    vi.mocked(readSync).mockClear();
    const second = openEmbeddingVectorStore(root)!;
    expect(vi.mocked(readSync).mock.calls).toHaveLength(2); // header + hash block
    expect(Array.from(second.get("h1")!)).toEqual(vec(1, 32));
    first.retire();
    second.retire();
  });

  it("rejects a same-length payload mutation before serving any vector", () => {
    writeEmbeddingCache(root, { ...header, syncedAt: SYNCED_AT, vectors: { protected: vec(1) } });
    const shard = readEmbeddingCacheManifest(root)!.shards[0]!;
    const path = join(embeddingCacheShardDir(root), shard.file);
    const bytes = readFileSync(path);
    const payloadOffset = 20 + bytes.readUInt32LE(16);
    bytes[payloadOffset] = bytes[payloadOffset]! ^ 0xff;
    writeFileSync(path, bytes);

    resetEmbeddingVectorStores();
    const store = openEmbeddingVectorStore(root)!;
    expect(store.corruptShards).toEqual([shard.file]);
    expect(store.get("protected")).toBeUndefined();
  });

  it("syncs shard bytes before publication and the manifest before retiring old files", () => {
    const operations: string[] = [];
    setEmbeddingCacheFsOperationObserver((operation) => operations.push(operation));
    writeEmbeddingCache(root, { ...header, syncedAt: SYNCED_AT, vectors: { durable: vec(2) } });

    expect(operations).toEqual(expect.arrayContaining([
      "shard:file-sync",
      "shard:rename",
      "shard:directory-sync",
      "manifest:file-sync",
      "manifest:rename",
      "manifest:directory-sync"
    ]));
    expect(operations.indexOf("shard:file-sync")).toBeLessThan(operations.indexOf("shard:rename"));
    expect(operations.indexOf("shard:rename")).toBeLessThan(operations.indexOf("shard:directory-sync"));
    expect(operations.indexOf("shard:directory-sync")).toBeLessThan(operations.indexOf("manifest:file-sync"));
    expect(operations.indexOf("shard:rename")).toBeLessThan(operations.indexOf("manifest:rename"));
    expect(operations.indexOf("manifest:file-sync")).toBeLessThan(operations.indexOf("manifest:rename"));
    expect(operations.indexOf("manifest:rename")).toBeLessThan(operations.indexOf("manifest:directory-sync"));
  });

  it("publishes a small manifest plus binary shards, never a single vectors.json", () => {
    writeEmbeddingCache(root, { ...header, syncedAt: SYNCED_AT, vectors: vectorsFor(EMBEDDING_CACHE_SHARD_VECTORS + 5) });

    const manifest = readEmbeddingCacheManifest(root)!;
    expect(manifest).toMatchObject({ ...header, format: EMBEDDING_CACHE_FORMAT, syncedAt: SYNCED_AT, vectorCount: EMBEDDING_CACHE_SHARD_VECTORS + 5 });
    expect(manifest.shards.map((shard) => shard.count)).toEqual([EMBEDDING_CACHE_SHARD_VECTORS, 5]);
    expect(hasLegacyEmbeddingCache(root)).toBe(false);
    expect(shardFiles()).toEqual(manifest.shards.map((shard) => shard.file).sort());
    // Each shard is header + hash block + float32 payload: the vector bytes are 4 per float.
    const first = manifest.shards[0]!;
    expect(statSync(join(embeddingCacheShardDir(root), first.file)).size).toBe(first.bytes);
    expect(first.bytes).toBeGreaterThan(EMBEDDING_CACHE_SHARD_VECTORS * header.dimensions * 4);
    expect(statSync(embeddingCacheManifestPath(root)).size).toBeLessThan(1024);
    expect(readdirSync(embeddingCacheDir(root)).filter((file) => file.endsWith(".tmp"))).toEqual([]);
  });

  it("stores float32: a double round-trips to its nearest float32, as pgvector's float4 does", () => {
    writeEmbeddingCache(root, { ...header, syncedAt: SYNCED_AT, vectors: { a: [0.1, -1 / 3] } });
    expect(loadEmbeddingCache(root)?.vectors.a).toEqual(Array.from(Float32Array.from([0.1, -1 / 3])));
  });

  it("zero-pads fixture vectors shorter than the header and rejects longer ones", () => {
    writeEmbeddingCache(root, { ...header, dimensions: 4, syncedAt: SYNCED_AT, vectors: { short: [1, 0] } });
    expect(loadEmbeddingCache(root)?.vectors.short).toEqual([1, 0, 0, 0]);
    expect(() => writeEmbeddingCache(root, { ...header, syncedAt: SYNCED_AT, vectors: { long: [1, 0, 1] } }))
      .toThrow(/long has 3 dimensions, cache expects 2/);
  });

  it("reads syncedAt from a bounded manifest prefix, and nothing from a legacy or foreign file", () => {
    expect(readEmbeddingCacheSyncedAt(root)).toBeUndefined();
    writeEmbeddingCache(root, { ...header, syncedAt: SYNCED_AT, vectors: vectorsFor(3 * EMBEDDING_CACHE_SHARD_VECTORS) });
    expect(readEmbeddingCacheSyncedAt(root)).toBe(SYNCED_AT);
    writeFileSync(embeddingCacheManifestPath(root), JSON.stringify({ syncedAt: SYNCED_AT, vectors: {} }));
    expect(readEmbeddingCacheSyncedAt(root)).toBeUndefined();
  });

  it.each([
    ["an unknown format", { format: "other" }],
    ["a shard file outside the shard directory", { shards: [{ file: "../evil.vec", count: 1, bytes: 40 }] }],
    ["duplicate shard files", { shards: [{ file: "a-000000000000.vec", count: 1, bytes: 40 }, { file: "a-000000000000.vec", count: 1, bytes: 40 }] }],
    ["unsorted dead slots", { shards: [{ file: "a-000000000000.vec", count: 3, bytes: 40, dead: [2, 1] }] }],
    ["a dead slot past the shard", { shards: [{ file: "a-000000000000.vec", count: 3, bytes: 40, dead: [3] }] }],
    ["a non-positive byte ceiling", { maxBytes: 0 }],
    ["a negative byte ceiling", { maxBytes: -4096 }],
    ["a fractional byte ceiling", { maxBytes: 4096.5 }],
    ["a string byte ceiling", { maxBytes: "4096" }],
    ["a null byte ceiling", { maxBytes: null }],
    ["a byte ceiling past the safe integer range", { maxBytes: 2 ** 53 }],
    ["zero dimensions", { dimensions: 0 }]
  ])("rejects a manifest with %s", (_name, patch) => {
    const valid = { format: EMBEDDING_CACHE_FORMAT, ...header, syncedAt: SYNCED_AT, generation: 1, vectorCount: 0, shards: [] };
    mkdirSync(embeddingCacheDir(root), { recursive: true });
    writeFileSync(embeddingCacheManifestPath(root), JSON.stringify({ ...valid, ...patch }));
    expect(readEmbeddingCacheManifest(root)).toBeUndefined();
  });

  it("recomputes vectorCount from shard slots instead of trusting the stored figure", () => {
    writeEmbeddingCache(root, { ...header, syncedAt: SYNCED_AT, vectors: vectorsFor(3) });
    const stored = JSON.parse(readFileSync(embeddingCacheManifestPath(root), "utf8")) as Record<string, unknown>;
    writeFileSync(embeddingCacheManifestPath(root), JSON.stringify({ ...stored, vectorCount: 999 }));
    expect(readEmbeddingCacheManifest(root)?.vectorCount).toBe(3);
  });
});

describe("EmbeddingCacheWriter incremental writes", () => {
  it("appends a page by replacing only the partial tail shard; full shards are never rewritten", () => {
    writeEmbeddingCache(root, { ...header, syncedAt: SYNCED_AT, vectors: vectorsFor(2 * EMBEDDING_CACHE_SHARD_VECTORS + 500) });
    const before = readEmbeddingCacheManifest(root)!;
    const [fullA, fullB, tail] = before.shards;
    const fullBytes = [shardBytes(fullA!.file), shardBytes(fullB!.file)];
    resetEmbeddingCacheIoStats();

    const writer = EmbeddingCacheWriter.open(root, header);
    expect(writer.append(Array.from({ length: 10 }, (_, i) => ({ hash: `new${i}`, vector: vec(5000 + i) })))).toBe(10);

    const after = readEmbeddingCacheManifest(root)!;
    expect(after.generation).toBe(before.generation + 1);
    expect(after.shards.slice(0, 2)).toEqual([fullA, fullB]);
    expect([shardBytes(fullA!.file), shardBytes(fullB!.file)]).toEqual(fullBytes);
    expect(after.shards[2]!.file).not.toBe(tail!.file);
    expect(after.shards[2]!.count).toBe(510);
    expect(shardFiles()).not.toContain(tail!.file);
    // Only the tail's payload was read back; the full shards were indexed by hash block alone.
    expect(embeddingCacheIoStats().shardDataReads).toBe(1);
    expect(Object.keys(loadEmbeddingCache(root)!.vectors)).toHaveLength(2 * EMBEDDING_CACHE_SHARD_VECTORS + 510);
  });

  it("publishes every page durably before the pass commits (a crash keeps prior pages)", () => {
    const writer = EmbeddingCacheWriter.open(root, header);
    writer.append([{ hash: "page1", vector: vec(1) }]);
    // No commit: a fresh reader must already see page 1, with the epoch (incomplete) syncedAt.
    expect(loadEmbeddingCache(root)).toEqual({ ...header, syncedAt: new Date(0).toISOString(), vectors: { page1: vec(1) } });
    writer.append([{ hash: "page2", vector: vec(2) }, { hash: "page1", vector: vec(9) }]);
    expect(loadEmbeddingCache(root)?.vectors).toEqual({ page1: vec(1), page2: vec(2) });
  });

  it("rolls a full tail into a fresh shard", () => {
    writeEmbeddingCache(root, { ...header, syncedAt: SYNCED_AT, vectors: vectorsFor(EMBEDDING_CACHE_SHARD_VECTORS - 4) });
    const writer = EmbeddingCacheWriter.open(root, header);
    writer.append(Array.from({ length: 10 }, (_, i) => ({ hash: `roll${i}`, vector: vec(i + 7000) })));
    expect(readEmbeddingCacheManifest(root)!.shards.map((shard) => shard.count)).toEqual([EMBEDDING_CACHE_SHARD_VECTORS, 6]);
  });

  it("marks pruned slots dead in the manifest and repacks a shard only once it is at least half dead", () => {
    writeEmbeddingCache(root, { ...header, syncedAt: SYNCED_AT, vectors: vectorsFor(2 * EMBEDDING_CACHE_SHARD_VECTORS) });
    const [first, second] = readEmbeddingCacheManifest(root)!.shards;
    const keep = new Set(Object.keys(vectorsFor(2 * EMBEDDING_CACHE_SHARD_VECTORS)));
    for (let i = 0; i < 10; i += 1) keep.delete(`h${i}`); // 10 dead in the first shard
    for (let i = EMBEDDING_CACHE_SHARD_VECTORS; i < EMBEDDING_CACHE_SHARD_VECTORS + 600; i += 1) keep.delete(`h${i}`); // 600 in the second

    const writer = EmbeddingCacheWriter.open(root, header);
    expect(writer.prune(keep)).toBe(610);
    writer.commit({ syncedAt: "2026-06-17T00:00:00.000Z" });

    const manifest = readEmbeddingCacheManifest(root)!;
    expect(manifest.vectorCount).toBe(2 * EMBEDDING_CACHE_SHARD_VECTORS - 610);
    expect(manifest.shards[0]).toMatchObject({ file: first!.file, dead: Array.from({ length: 10 }, (_, i) => i) });
    expect(manifest.shards.map((shard) => shard.file)).not.toContain(second!.file);
    expect(manifest.shards[1]).toMatchObject({ count: EMBEDDING_CACHE_SHARD_VECTORS - 600 });
    expect(shardFiles()).toEqual(manifest.shards.map((shard) => shard.file).sort());
    const loaded = loadEmbeddingCache(root)!;
    expect(Object.keys(loaded.vectors).sort()).toEqual([...keep].sort());
    expect(loaded.vectors[`h${EMBEDDING_CACHE_SHARD_VECTORS + 700}`]).toEqual(vec(EMBEDDING_CACHE_SHARD_VECTORS + 700));
  });

  it("publishes an empty generation and deletes every shard when everything is pruned", () => {
    writeEmbeddingCache(root, { ...header, syncedAt: SYNCED_AT, vectors: vectorsFor(5) });
    const writer = EmbeddingCacheWriter.open(root, header);
    writer.prune(new Set());
    writer.commit({ syncedAt: "2026-06-17T00:00:00.000Z" });
    expect(readEmbeddingCacheManifest(root)).toMatchObject({ vectorCount: 0, shards: [], syncedAt: "2026-06-17T00:00:00.000Z" });
    expect(shardFiles()).toEqual([]);
  });

  it("starts empty under a new header and deletes the old generation on first publish", () => {
    writeEmbeddingCache(root, { ...header, syncedAt: SYNCED_AT, vectors: vectorsFor(3) });
    const oldFiles = shardFiles();
    const writer = EmbeddingCacheWriter.open(root, { ...header, model: "new-model" });
    expect(writer.size).toBe(0);
    expect(writer.currentSyncedAt).toBe(new Date(0).toISOString());
    writer.append([{ hash: "fresh", vector: vec(1) }]);
    expect(shardFiles().some((file) => oldFiles.includes(file))).toBe(false);
    expect(loadEmbeddingCache(root)).toMatchObject({ model: "new-model", vectors: { fresh: vec(1) } });
  });

  it.each([
    ["an empty hash", { hash: "", vector: [1, 0] }, /non-empty string/],
    ["an oversized hash", { hash: "x".repeat(513), vector: [1, 0] }, /at most 512/],
    ["a wrong-length vector", { hash: "h", vector: [1] }, /h has 1 dimensions, cache expects 2/]
  ])("refuses %s without publishing", (_name, entry, message) => {
    const writer = EmbeddingCacheWriter.open(root, header);
    expect(() => writer.append([entry])).toThrow(message);
    expect(readEmbeddingCacheManifest(root)).toBeUndefined();
  });
});

describe("crash ordering: superseded shards are deleted only after the manifest swap", () => {
  it("syncs the replacement manifest directory before deleting superseded shards", () => {
    writeEmbeddingCache(root, { ...header, syncedAt: SYNCED_AT, vectors: { old: vec(1) } });
    const oldPath = join(embeddingCacheShardDir(root), readEmbeddingCacheManifest(root)!.shards[0]!.file);
    let observed = false;
    setEmbeddingCacheFsOperationObserver((operation) => {
      expect(existsSync(oldPath)).toBe(true);
      if (operation === "manifest:directory-sync") {
        observed = true;
        const manifest = readEmbeddingCacheManifest(root)!;
        expect(manifest.shards.every((shard) => join(embeddingCacheShardDir(root), shard.file) !== oldPath)).toBe(true);
      }
    });
    EmbeddingCacheWriter.open(root, header).append([{ hash: "new", vector: vec(2) }]);
    expect(observed).toBe(true);
    expect(existsSync(oldPath)).toBe(false);
  });

  it.each(["EINVAL", "ENOTSUP", "EISDIR"])("tolerates a real directory fsync failure with %s", (code) => {
    vi.mocked(fsyncSync).mockImplementation((fd) => {
      if (fstatSync(fd).isDirectory()) throw Object.assign(new Error("unsupported directory sync"), { code });
      fs.fsyncSync(fd);
    });
    expect(() => writeEmbeddingCache(root, { ...header, syncedAt: SYNCED_AT, vectors: { durable: vec(3) } })).not.toThrow();
    expect(loadEmbeddingCache(root)?.vectors.durable).toEqual(vec(3));
  });

  // PR #243 proposed tolerating EPERM everywhere. On POSIX a directory fsync EPERM is a real
  // denial, so it stays fatal; only win32 (where the step is impossible) skips it.
  it.skipIf(process.platform === "win32")("does NOT tolerate a directory fsync EPERM on POSIX", () => {
    writeEmbeddingCache(root, { ...header, syncedAt: SYNCED_AT, vectors: { old: vec(1) } });
    vi.mocked(fsyncSync).mockImplementation((fd) => {
      if (fstatSync(fd).isDirectory()) throw Object.assign(new Error("denied directory sync EPERM"), { code: "EPERM" });
      fs.fsyncSync(fd);
    });
    expect(() => EmbeddingCacheWriter.open(root, header).append([{ hash: "new", vector: vec(2) }]))
      .toThrow(/denied directory sync EPERM/);
    expect(loadEmbeddingCache(root)?.vectors).toEqual({ old: vec(1) });
  });

  describe("on win32 (platform stubbed)", () => {
    const realPlatform = Object.getOwnPropertyDescriptor(process, "platform")!;
    beforeEach(() => Object.defineProperty(process, "platform", { ...realPlatform, value: "win32" }));
    afterEach(() => Object.defineProperty(process, "platform", realPlatform));

    it("skips every directory fsync, still publishes, and keeps the ordering seam firing in order", () => {
      writeEmbeddingCache(root, { ...header, syncedAt: SYNCED_AT, vectors: { old: vec(1) } });
      const oldPath = join(embeddingCacheShardDir(root), readEmbeddingCacheManifest(root)!.shards[0]!.file);
      let directoryFsyncs = 0;
      vi.mocked(fsyncSync).mockImplementation((fd) => {
        if (fstatSync(fd).isDirectory()) {
          directoryFsyncs += 1;
          throw Object.assign(new Error("EPERM: operation not permitted, fsync"), { code: "EPERM" });
        }
        fs.fsyncSync(fd);
      });
      const operations: string[] = [];
      setEmbeddingCacheFsOperationObserver((operation) => {
        operations.push(operation);
        // Superseded shards are still deleted only after the manifest step is observed.
        expect(existsSync(oldPath)).toBe(true);
      });
      EmbeddingCacheWriter.open(root, header).append([{ hash: "new", vector: vec(2) }]);
      expect(directoryFsyncs).toBe(0);
      expect(operations.filter((operation) => operation.endsWith(":directory-sync")))
        .toEqual(["shard:directory-sync", "manifest:directory-sync"]);
      expect(operations.indexOf("manifest:rename")).toBeLessThan(operations.indexOf("manifest:directory-sync"));
      expect(existsSync(oldPath)).toBe(false);
      expect(loadEmbeddingCache(root)?.vectors).toEqual({ old: vec(1), new: vec(2) });
    });
  });

  it.each(["EIO", "EBADF"])("propagates unexpected directory fsync %s and closes every descriptor", (code) => {
    writeEmbeddingCache(root, { ...header, syncedAt: SYNCED_AT, vectors: { old: vec(1) } });
    const before = readFileSync(embeddingCacheManifestPath(root), "utf8");
    vi.mocked(openSync).mockClear();
    vi.mocked(closeSync).mockClear();
    vi.mocked(fsyncSync).mockImplementation((fd) => {
      if (fstatSync(fd).isDirectory()) throw Object.assign(new Error(`unexpected directory sync ${code}`), { code });
      fs.fsyncSync(fd);
    });
    expect(() => EmbeddingCacheWriter.open(root, header).append([{ hash: "new", vector: vec(2) }]))
      .toThrow(new RegExp(`unexpected directory sync ${code}`));
    const opened = vi.mocked(openSync).mock.results.filter((result) => result.type === "return").map((result) => result.value);
    expect(vi.mocked(closeSync).mock.calls.map(([fd]) => fd).sort()).toEqual(opened.sort());
    expect(readFileSync(embeddingCacheManifestPath(root), "utf8")).toBe(before);
    expect(shardFiles().some((file) => file.endsWith(".tmp"))).toBe(false);
    expect(loadEmbeddingCache(root)?.vectors).toEqual({ old: vec(1) });
  });

  it("propagates a real file fsync failure, cleans temporary files and retains the previous generation", () => {
    writeEmbeddingCache(root, { ...header, syncedAt: SYNCED_AT, vectors: { old: vec(1) } });
    const before = readFileSync(embeddingCacheManifestPath(root), "utf8");
    vi.mocked(openSync).mockClear();
    vi.mocked(closeSync).mockClear();
    vi.mocked(fsyncSync).mockImplementationOnce(() => { throw new Error("fixture file sync failure"); });
    expect(() => EmbeddingCacheWriter.open(root, header).append([{ hash: "new", vector: vec(2) }]))
      .toThrow(/fixture file sync failure/);
    const opened = vi.mocked(openSync).mock.results.filter((result) => result.type === "return").map((result) => result.value);
    expect(vi.mocked(closeSync).mock.calls.map(([fd]) => fd).sort()).toEqual(opened.sort());
    expect(readdirSync(embeddingCacheShardDir(root)).some((file) => file.endsWith(".tmp"))).toBe(false);
    expect(readFileSync(embeddingCacheManifestPath(root), "utf8")).toBe(before);
    expect(loadEmbeddingCache(root)?.vectors).toEqual({ old: vec(1) });
  });

  it("retains superseded shards when the manifest directory sync fails after rename", () => {
    writeEmbeddingCache(root, { ...header, syncedAt: SYNCED_AT, vectors: { old: vec(1) } });
    const oldPath = join(embeddingCacheShardDir(root), readEmbeddingCacheManifest(root)!.shards[0]!.file);
    const previous = acquireEmbeddingVectorStore(root)!;
    vi.mocked(fsyncSync).mockImplementation((fd) => {
      if (fstatSync(fd).isDirectory() && statSync(embeddingCacheDir(root)).ino === fstatSync(fd).ino) {
        throw Object.assign(new Error("fixture manifest directory sync failure"), { code: "EIO" });
      }
      fs.fsyncSync(fd);
    });
    expect(() => EmbeddingCacheWriter.open(root, header).append([{ hash: "new", vector: vec(2) }]))
      .toThrow(/fixture manifest directory sync failure/);
    expect(existsSync(oldPath)).toBe(true);
    expect(Array.from(previous.get("old")!)).toEqual(vec(1));
    previous.retire();
  });

  it("propagates an unexpected shard-directory sync failure without replacing the readable generation", () => {
    writeEmbeddingCache(root, { ...header, syncedAt: SYNCED_AT, vectors: { old: vec(1) } });
    const before = readFileSync(embeddingCacheManifestPath(root), "utf8");
    setEmbeddingCacheFsOperationObserver((operation) => {
      if (operation === "shard:directory-sync") throw new Error("fixture directory sync failure");
    });

    expect(() => EmbeddingCacheWriter.open(root, header).append([{ hash: "new", vector: vec(2) }]))
      .toThrow(/fixture directory sync failure/);
    setEmbeddingCacheFsOperationObserver();
    expect(readFileSync(embeddingCacheManifestPath(root), "utf8")).toBe(before);
    resetEmbeddingVectorStores();
    expect(loadEmbeddingCache(root)?.vectors).toEqual({ old: vec(1) });
  });

  it("tolerates a platform-style unsupported directory sync result", () => {
    setEmbeddingCacheFsOperationObserver((operation) => {
      if (operation.endsWith("directory-sync")) {
        throw Object.assign(new Error("fixture unsupported directory sync"), { code: "EINVAL" });
      }
    });
    expect(() => writeEmbeddingCache(root, { ...header, syncedAt: SYNCED_AT, vectors: { durable: vec(3) } }))
      .not.toThrow();
    expect(loadEmbeddingCache(root)?.vectors.durable).toEqual(vec(3));
  });

  // Review M3: a mutant that unlinks the replaced tail BEFORE writing the manifest survived every
  // other test. Make the manifest write itself fail (read-only embeddings/, standing in for a crash
  // or ENOSPC at exactly that step): the previous generation must stay whole and readable.
  const asRoot = typeof process.getuid === "function" && process.getuid() === 0;
  it.skipIf(asRoot)("keeps every vector of the previous generation readable when the manifest swap fails", () => {
    const dims = 4;
    const wide = { ...header, dimensions: dims };
    const vectors = Object.fromEntries(Array.from({ length: EMBEDDING_CACHE_SHARD_VECTORS + 6 }, (_, i) => [`h${i}`, [i, 1, 2, 3]]));
    writeEmbeddingCache(root, { ...wide, syncedAt: SYNCED_AT, vectors });
    const tailBefore = readEmbeddingCacheManifest(root)!.shards[1]!.file;
    const writer = EmbeddingCacheWriter.open(root, wide, { maxBytes: 1e12 });
    chmodSync(embeddingCacheDir(root), 0o555);
    try {
      expect(() => writer.append([{ hash: "new", vector: [9, 9, 9, 9] }])).toThrow(/EACCES|permission/);
    } finally {
      chmodSync(embeddingCacheDir(root), 0o755);
    }
    resetEmbeddingVectorStores();
    expect(readEmbeddingCacheManifest(root)!.shards[1]!.file).toBe(tailBefore);
    expect(shardFiles()).toContain(tailBefore);
    const store = openEmbeddingVectorStore(root, { maxVectors: 1e9 })!;
    expect(store.corruptShards).toEqual([]);
    expect(store.size).toBe(EMBEDDING_CACHE_SHARD_VECTORS + 6);
    for (let i = 0; i < EMBEDDING_CACHE_SHARD_VECTORS + 6; i += 1) expect(store.get(`h${i}`)?.[0], `h${i}`).toBe(i);
    expect(store.has("new")).toBe(false);
    store.retire();
  });
});

describe("legacy coverage record", () => {
  it("survives every later page, prune and repack of the same generation", () => {
    writeEmbeddingCache(root, { ...header, syncedAt: SYNCED_AT, vectors: vectorsFor(10) });
    const record = { bytes: 1234, mtimeMs: 1_790_000_000_000, status: "migrated" as const, vectors: 10 };
    const first = EmbeddingCacheWriter.open(root, header);
    first.recordLegacySource(record);
    first.commit();
    expect(readEmbeddingCacheManifest(root)?.legacySource).toEqual(record);
    const second = EmbeddingCacheWriter.open(root, header);
    expect(second.legacySourceRecord).toEqual(record);
    second.append([{ hash: "later", vector: vec(99) }]);
    second.prune(new Set(["later"]));
    second.commit();
    expect(readEmbeddingCacheManifest(root)?.legacySource).toEqual(record);
    // A header change starts a new lineage: the record no longer describes it.
    EmbeddingCacheWriter.open(root, { ...header, model: "next" }).commit();
    expect(readEmbeddingCacheManifest(root)?.legacySource).toBeUndefined();
  });

  it.each([
    ["an unknown status", { status: "maybe" }],
    ["negative bytes", { bytes: -1 }],
    ["a non-numeric mtime", { mtimeMs: "yesterday" }]
  ])("rejects a manifest whose coverage record has %s", (_name, patch) => {
    mkdirSync(embeddingCacheDir(root), { recursive: true });
    writeFileSync(embeddingCacheManifestPath(root), JSON.stringify({
      format: EMBEDDING_CACHE_FORMAT, ...header, syncedAt: SYNCED_AT, generation: 1, vectorCount: 0,
      legacySource: { bytes: 10, mtimeMs: 1, status: "migrated", vectors: 0, ...patch }, shards: []
    }));
    expect(readEmbeddingCacheManifest(root)).toBeUndefined();
  });
});

describe("byte ceiling (size guard)", () => {
  it.each([
    [undefined, DEFAULT_EMBEDDING_CACHE_MAX_BYTES],
    ["1048576", 1_048_576],
    ["0", DEFAULT_EMBEDDING_CACHE_MAX_BYTES],
    ["-5", DEFAULT_EMBEDDING_CACHE_MAX_BYTES],
    ["1.5", DEFAULT_EMBEDDING_CACHE_MAX_BYTES],
    ["lots", DEFAULT_EMBEDDING_CACHE_MAX_BYTES],
    ["99999999999999999999", DEFAULT_EMBEDDING_CACHE_MAX_BYTES]
  ])("parses SERAI_EMBEDDING_CACHE_MAX_BYTES=%s", (raw, expected) => {
    expect(embeddingCacheMaxBytesFromEnv(raw === undefined ? {} : { SERAI_EMBEDDING_CACHE_MAX_BYTES: raw })).toBe(expected);
  });

  it("derives the vector ceiling from float32 bytes per vector", () => {
    expect(embeddingCacheMaxVectors(1536, DEFAULT_EMBEDDING_CACHE_MAX_BYTES)).toBe(349_525);
    expect(embeddingCacheMaxVectors(2, 40)).toBe(5);
  });

  it("refuses a page that would cross the ceiling and publishes nothing from it", () => {
    const writer = EmbeddingCacheWriter.open(root, header, { maxBytes: 5 * header.dimensions * 4 });
    writer.append(Array.from({ length: 4 }, (_, i) => ({ hash: `a${i}`, vector: vec(i) })));
    const published = readFileSync(embeddingCacheManifestPath(root), "utf8");
    expect(() => writer.append([{ hash: "b0", vector: vec(10) }, { hash: "b1", vector: vec(11) }]))
      .toThrow(EmbeddingCacheCeilingError);
    expect(() => writer.append([{ hash: "b0", vector: vec(10) }, { hash: "b1", vector: vec(11) }]))
      .toThrow(/adding 2 vectors to 4 would exceed the 5-vector cache ceiling/);
    expect(readFileSync(embeddingCacheManifestPath(root), "utf8")).toBe(published);
    expect(writer.append([{ hash: "b0", vector: vec(10) }])).toBe(1);
  });

  const GIB = 1024 * 1024 * 1024;

  it("writes the writer's ceiling into the manifest and reads a pre-field manifest unchanged", () => {
    const writer = EmbeddingCacheWriter.open(root, header, { maxBytes: 4096 });
    writer.append([{ hash: "a0", vector: vec(0) }]);
    expect(readEmbeddingCacheManifest(root)?.maxBytes).toBe(4096);

    const stored = JSON.parse(readFileSync(embeddingCacheManifestPath(root), "utf8")) as Record<string, unknown>;
    delete stored.maxBytes;
    writeFileSync(embeddingCacheManifestPath(root), JSON.stringify(stored));
    const legacy = readEmbeddingCacheManifest(root);
    expect(legacy).toBeDefined();
    expect(legacy).not.toHaveProperty("maxBytes");
    expect(legacy?.vectorCount).toBe(1);
    expect(openEmbeddingVectorStore(root)?.size).toBe(1);
  });

  it.each([
    ["a pre-field manifest uses the reader's default", undefined, undefined, DEFAULT_EMBEDDING_CACHE_MAX_BYTES],
    ["a pre-field manifest uses the reader's env", undefined, "4096", 4096],
    ["a lower manifest ceiling wins over the default", 4096, undefined, 4096],
    ["a lower manifest ceiling wins over a larger reader env", 4096, String(64 * GIB), 4096],
    ["a raised writer ceiling reaches a reader left at the default", 4 * GIB, undefined, 4 * GIB],
    ["a raised writer ceiling beats a smaller reader env", 4 * GIB, "4096", 4 * GIB],
    ["an absurd manifest ceiling stops at the trust bound", Number.MAX_SAFE_INTEGER, undefined, EMBEDDING_CACHE_MANIFEST_TRUST_MAX_BYTES],
    ["a smaller reader env does not lower the trust bound", Number.MAX_SAFE_INTEGER, "4096", EMBEDDING_CACHE_MANIFEST_TRUST_MAX_BYTES],
    ["only the reader's own env lifts the trust bound", Number.MAX_SAFE_INTEGER, String(64 * GIB), 64 * GIB]
  ])("reader ceiling: %s", (_name, manifestMaxBytes, envRaw, expected) => {
    expect(embeddingCacheReaderMaxBytes(
      manifestMaxBytes === undefined ? {} : { maxBytes: manifestMaxBytes },
      envRaw === undefined ? {} : { SERAI_EMBEDDING_CACHE_MAX_BYTES: envRaw }
    )).toBe(expected);
  });

  it("keeps the trust bound a finite multiple of the default ceiling", () => {
    expect(EMBEDDING_CACHE_MANIFEST_TRUST_MAX_BYTES).toBe(8 * DEFAULT_EMBEDDING_CACHE_MAX_BYTES);
  });

  it("a manifest cannot lift the reader ceiling without bound by declaring an absurd maxBytes", () => {
    vi.stubEnv("SERAI_EMBEDDING_CACHE_MAX_BYTES", "");
    try {
      const dimensions = 65_536;
      const declare = (shards: number): void => {
        mkdirSync(embeddingCacheDir(root), { recursive: true });
        writeFileSync(embeddingCacheManifestPath(root), JSON.stringify({
          format: EMBEDDING_CACHE_FORMAT,
          ...header,
          dimensions,
          maxBytes: Number.MAX_SAFE_INTEGER,
          syncedAt: SYNCED_AT,
          generation: 1,
          vectorCount: 0,
          shards: Array.from({ length: shards }, (_, index) => ({
            file: `a-${index.toString(16).padStart(12, "0")}.vec`,
            count: 65_535,
            bytes: 40
          }))
        }));
      };
      const trustVectors = embeddingCacheMaxVectors(dimensions, EMBEDDING_CACHE_MANIFEST_TRUST_MAX_BYTES);

      // Two declared shards claim more vectors than the trust bound admits at this width.
      declare(2);
      expect(readEmbeddingCacheManifest(root)?.maxBytes).toBe(Number.MAX_SAFE_INTEGER);
      expect(readEmbeddingCacheManifest(root)!.vectorCount).toBeGreaterThan(trustVectors);
      resetEmbeddingCacheIoStats();
      expect(() => openEmbeddingVectorStore(root)).toThrow(EmbeddingCacheCeilingError);
      expect(acquireEmbeddingVectorStore(root)).toBeUndefined();
      expect(embeddingCacheIoStats().shardIndexReads).toBe(0);

      // Under the bound the same absurd maxBytes is harmless: the store opens and only the
      // (missing) shard is reported corrupt.
      declare(1);
      expect(readEmbeddingCacheManifest(root)!.vectorCount).toBeLessThanOrEqual(trustVectors);
      expect(openEmbeddingVectorStore(root)?.corruptShards).toHaveLength(1);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("readers refuse to index a cache above their ceiling instead of allocating for it", () => {
    writeEmbeddingCache(root, { ...header, syncedAt: SYNCED_AT, vectors: vectorsFor(3) });
    expect(() => openEmbeddingVectorStore(root, { maxVectors: 2 })).toThrow(/holds 3 vectors, above the 2-vector ceiling/);
    expect(acquireEmbeddingVectorStore(root, { maxVectors: 2 })).toBeUndefined();
    expect(embeddingCacheIoStats().shardIndexReads).toBe(0);
  });
});

describe("corrupt or truncated shards", () => {
  function twoShardCache(): { healthy: string; broken: string } {
    writeEmbeddingCache(root, { ...header, syncedAt: SYNCED_AT, vectors: vectorsFor(EMBEDDING_CACHE_SHARD_VECTORS + 6) });
    const [healthy, broken] = readEmbeddingCacheManifest(root)!.shards;
    return { healthy: healthy!.file, broken: broken!.file };
  }

  it("a reader skips a truncated shard and still serves every other vector", () => {
    const { broken } = twoShardCache();
    const path = join(embeddingCacheShardDir(root), broken);
    truncateSync(path, Math.floor(statSync(path).size / 2));
    const store = openEmbeddingVectorStore(root)!;
    expect(store.corruptShards).toEqual([broken]);
    expect(store.size).toBe(EMBEDDING_CACHE_SHARD_VECTORS);
    expect(store.get(`h${EMBEDDING_CACHE_SHARD_VECTORS + 1}`)).toBeUndefined();
    expect(Array.from(store.get("h3")!)).toEqual(vec(3));
  });

  it.each([
    ["truncated", (path: string) => truncateSync(path, 30)],
    ["overwritten with garbage", (path: string) => writeFileSync(path, "x".repeat(statSync(path).size))],
    ["deleted", (path: string) => rmSync(path)]
  ])("a writer drops a %s shard once: only its hashes go missing and the file is cleared on publish", (_name, damage) => {
    const { healthy, broken } = twoShardCache();
    damage(join(embeddingCacheShardDir(root), broken));
    const writer = EmbeddingCacheWriter.open(root, header);
    expect(writer.corruptShards).toEqual([broken]);
    expect(writer.size).toBe(EMBEDDING_CACHE_SHARD_VECTORS);
    expect(writer.has("h0")).toBe(true);
    expect(writer.has(`h${EMBEDDING_CACHE_SHARD_VECTORS}`)).toBe(false);
    writer.commit();
    expect(readEmbeddingCacheManifest(root)!.shards.map((shard) => shard.file)).toEqual([healthy]);
    expect(shardFiles()).toEqual([healthy]);
    expect(EmbeddingCacheWriter.open(root, header).corruptShards).toEqual([]);
  });

  it("recovers a missing or torn manifest from the self-describing shards instead of re-downloading", () => {
    writeEmbeddingCache(root, { ...header, syncedAt: SYNCED_AT, vectors: vectorsFor(EMBEDDING_CACHE_SHARD_VECTORS + 6) });
    writeFileSync(embeddingCacheManifestPath(root), "{\"format\":\"serai-embedding-sh");
    const writer = EmbeddingCacheWriter.open(root, header);
    expect(writer.recoveredShards).toBe(2);
    expect(writer.size).toBe(EMBEDDING_CACHE_SHARD_VECTORS + 6);
    // Recovered vectors are real, but completeness is unproven: stale until a pass completes.
    expect(writer.currentSyncedAt).toBe(new Date(0).toISOString());
  });

  it("rejects a shard written for other dimensions", () => {
    writeEmbeddingCache(root, { ...header, syncedAt: SYNCED_AT, vectors: vectorsFor(2) });
    const manifest = JSON.parse(readFileSync(embeddingCacheManifestPath(root), "utf8")) as Record<string, unknown>;
    writeFileSync(embeddingCacheManifestPath(root), JSON.stringify({ ...manifest, dimensions: 3 }));
    const store = openEmbeddingVectorStore(root)!;
    expect(store.size).toBe(0);
    expect(store.corruptShards).toHaveLength(1);
    expect(() => EmbeddingCacheWriter.open(root, { ...header, dimensions: 0 })).toThrow(EmbeddingCacheShardError);
  });
});

describe("process-shared reader", () => {
  it.each(["unopened", "cached", "retired"])("rejects changed shard bytes on a %s reader", (state) => {
    writeEmbeddingCache(root, { ...header, syncedAt: SYNCED_AT, vectors: { protected: vec(1) } });
    const shard = readEmbeddingCacheManifest(root)!.shards[0]!;
    const path = join(embeddingCacheShardDir(root), shard.file);
    // Model a single coarse filesystem tick deterministically on every platform.
    // Date construction stays real; the observer must start with this case's clock,
    // not the previous case's +1 s Date.now spy. Freeze it through the rewrite.
    const tickNs = BigInt(new Date().getTime()) * 1_000_000n;
    vi.spyOn(Date, "now").mockReturnValue(Date.now());
    const verifiedIdentity = { ...statSync(path, { bigint: true }), mtimeNs: tickNs, ctimeNs: tickNs };
    vi.mocked(fstatSync).mockReturnValue(verifiedIdentity);
    const store = acquireEmbeddingVectorStore(root)!;
    if (state === "cached") expect(Array.from(store.get("protected")!)).toEqual(vec(1));
    if (state === "retired") store.retire();
    const bytes = readFileSync(path);
    const offset = 20 + bytes.readUInt32LE(16);
    bytes[offset] = bytes[offset]! ^ 0xff;
    writeFileSync(path, bytes);
    expect(store.get("protected")).toBeUndefined();
    const refreshed = acquireEmbeddingVectorStore(root)!;
    expect(refreshed.corruptShards).toEqual([shard.file]);
    expect(refreshed.get("protected")).toBeUndefined();
  });

  it("invalidates successful checksum and index memos after a same-size, same-mtime rewrite", () => {
    writeEmbeddingCache(root, { ...header, syncedAt: SYNCED_AT, vectors: { protected: vec(1) } });
    const shard = readEmbeddingCacheManifest(root)!.shards[0]!;
    const path = join(embeddingCacheShardDir(root), shard.file);
    const fixedTime = new Date("2026-10-05T12:34:56.000Z");
    utimesSync(path, fixedTime, fixedTime);
    const first = openEmbeddingVectorStore(root)!;
    const verifiedIdentity = statSync(path, { bigint: true });
    const bytes = readFileSync(path);
    const before = statSync(path);
    const offset = 20 + bytes.readUInt32LE(16);
    bytes[offset] = bytes[offset]! ^ 0xff;
    writeFileSync(path, bytes);
    utimesSync(path, fixedTime, fixedTime);
    const after = statSync(path);
    expect({ ino: after.ino, size: after.size, mtimeMs: after.mtimeMs }).toEqual({
      ino: before.ino,
      size: before.size,
      mtimeMs: before.mtimeMs
    });
    // Model the coarse Linux clock deterministically: the rewrite's fstat is indistinguishable
    // from the identity that populated the checksum memo, and observation remains in that tick.
    vi.mocked(fstatSync).mockReturnValue(verifiedIdentity);
    const newestNs = verifiedIdentity.ctimeNs > verifiedIdentity.mtimeNs
      ? verifiedIdentity.ctimeNs : verifiedIdentity.mtimeNs;
    vi.spyOn(Date, "now").mockReturnValue(Number(newestNs / 1_000_000n));
    const next = openEmbeddingVectorStore(root, { previous: first })!;
    expect(next.corruptShards).toEqual([shard.file]);
    expect(next.get("protected")).toBeUndefined();
    first.retire();
    next.retire();
  });

  it("re-proves a shard whose only verification happened inside the racy timestamp window", () => {
    writeEmbeddingCache(root, { ...header, syncedAt: SYNCED_AT, vectors: { protected: vec(1) } });
    const shard = readEmbeddingCacheManifest(root)!.shards[0]!;
    const path = join(embeddingCacheShardDir(root), shard.file);
    const verifiedIdentity = statSync(path, { bigint: true });
    const newestNs = verifiedIdentity.ctimeNs > verifiedIdentity.mtimeNs ? verifiedIdentity.ctimeNs : verifiedIdentity.mtimeNs;
    const tick = Number(newestNs / 1_000_000n);
    // Opened and verified inside the tick that stamped the file: the proof must not outlive it.
    vi.spyOn(Date, "now").mockReturnValue(tick);
    const store = openEmbeddingVectorStore(root)!;
    expect(store.corruptShards).toEqual([]);
    const bytes = readFileSync(path);
    const offset = 20 + bytes.readUInt32LE(16);
    bytes[offset] = bytes[offset]! ^ 0xff;
    writeFileSync(path, bytes);
    // The coarse clock leaves the rewrite indistinguishable, and the reader comes back later.
    vi.mocked(fstatSync).mockReturnValue(verifiedIdentity);
    vi.spyOn(Date, "now").mockReturnValue(tick + 1_000);
    expect(store.get("protected")).toBeUndefined();
    expect(store.shardIndexFor(shard.file, shard.bytes)).toBeUndefined();
    store.retire();
  });

  it("re-uses one store for an unchanged cache: no manifest re-parse, no shard re-read", () => {
    writeEmbeddingCache(root, { ...header, syncedAt: SYNCED_AT, vectors: vectorsFor(2 * EMBEDDING_CACHE_SHARD_VECTORS) });
    settleFileIdentities();
    resetEmbeddingCacheIoStats();
    const first = acquireEmbeddingVectorStore(root)!;
    const afterFirst = embeddingCacheIoStats();
    expect(afterFirst).toMatchObject({ storeOpens: 1, shardIndexReads: 2, shardDataReads: 0 });
    for (let i = 0; i < 5; i += 1) expect(acquireEmbeddingVectorStore(root)).toBe(first);
    expect(embeddingCacheIoStats()).toEqual(afterFirst);
  });

  it("re-indexes only the shards a new generation added, and never loads a payload whole", () => {
    writeEmbeddingCache(root, { ...header, syncedAt: SYNCED_AT, vectors: vectorsFor(2 * EMBEDDING_CACHE_SHARD_VECTORS + 3) });
    settleFileIdentities();
    const first = acquireEmbeddingVectorStore(root)!;
    EmbeddingCacheWriter.open(root, header).append([{ hash: "late", vector: vec(99) }]);
    resetEmbeddingCacheIoStats();

    const second = acquireEmbeddingVectorStore(root)!;
    expect(second).not.toBe(first);
    expect(embeddingCacheIoStats()).toMatchObject({ storeOpens: 1, shardIndexReads: 1, shardDataReads: 0 });
    expect(Array.from(second.get("late")!)).toEqual(vec(99));
    // The retired store keeps answering (open-read-close) for a scorer that still holds it.
    expect(first.healthy).toBe(false);
    expect(Array.from(first.get("h5")!)).toEqual(vec(5));
  });

  it("reads one vector per lookup into a caller-supplied buffer", () => {
    writeEmbeddingCache(root, { ...header, syncedAt: SYNCED_AT, vectors: vectorsFor(4) });
    const store = acquireEmbeddingVectorStore(root)!;
    const scratch = new Float32Array(header.dimensions);
    expect(store.get("h2", scratch)).toBe(scratch);
    expect(Array.from(scratch)).toEqual(vec(2));
    expect(store.get("absent", scratch)).toBeUndefined();
    expect(embeddingCacheIoStats().vectorReads).toBe(1);
  });

  it("drops the shared store when the cache disappears", () => {
    writeEmbeddingCache(root, { ...header, syncedAt: SYNCED_AT, vectors: vectorsFor(1) });
    expect(acquireEmbeddingVectorStore(root)).toBeDefined();
    rmSync(embeddingCacheDir(root), { recursive: true });
    expect(acquireEmbeddingVectorStore(root)).toBeUndefined();
  });
});

describe("attempt cursor (sync-state.json)", () => {
  it("names the ceiling a refused sync stopped at, and nothing for other outcomes", () => {
    const state = { schemaVersion: 1 as const, lastAttemptAt: SYNCED_AT, consecutiveFailures: 1 };
    expect(describeEmbeddingCacheSyncIssue({ ...state, outcome: "ceiling", ceilingBytes: 24 }))
      .toBe("embedding cache frozen: ceiling 24 bytes reached; raise SERAI_EMBEDDING_CACHE_MAX_BYTES");
    expect(describeEmbeddingCacheSyncIssue({ ...state, outcome: "ceiling" })).toMatch(/ceiling the configured byte limit reached/);
    expect(describeEmbeddingCacheSyncIssue({ ...state, outcome: "failed" })).toBeUndefined();
    expect(describeEmbeddingCacheSyncIssue(undefined)).toBeUndefined();
    writeEmbeddingCacheSyncState(root, { ...state, outcome: "ceiling", ceilingBytes: 24 });
    expect(readEmbeddingCacheSyncState(root)?.ceilingBytes).toBe(24);
  });

  it("round-trips and caps the stored error", () => {
    expect(readEmbeddingCacheSyncState(root)).toBeUndefined();
    writeEmbeddingCacheSyncState(root, {
      schemaVersion: 1, lastAttemptAt: SYNCED_AT, outcome: "partial", consecutiveFailures: 2, lastError: "e".repeat(5000)
    });
    const state = readEmbeddingCacheSyncState(root)!;
    expect(state).toMatchObject({ outcome: "partial", consecutiveFailures: 2, lastAttemptAt: SYNCED_AT });
    expect(state.lastError).toHaveLength(2000);
  });

  it.each([
    ["an unknown outcome", { outcome: "maybe" }],
    ["a negative failure count", { consecutiveFailures: -1 }],
    ["an unparseable attempt time", { lastAttemptAt: "yesterday" }],
    ["another schema version", { schemaVersion: 2 }]
  ])("ignores a state with %s", (_name, patch) => {
    mkdirSync(embeddingCacheDir(root), { recursive: true });
    writeFileSync(join(embeddingCacheDir(root), "sync-state.json"), JSON.stringify({
      schemaVersion: 1, lastAttemptAt: SYNCED_AT, outcome: "failed", consecutiveFailures: 1, ...patch
    }));
    expect(readEmbeddingCacheSyncState(root)).toBeUndefined();
  });
});

describe("SDK evolution gate", () => {
  it("classifies every piece of the sharded cache change as runtime-only, with a reason", () => {
    expect(LOCAL_VECTOR_CACHE_SHARDS_SDK_IMPACT.ownerCapabilities).toEqual(["retrieval"]);
    const decisions = Object.entries(LOCAL_VECTOR_CACHE_SHARDS_SDK_IMPACT)
      .filter(([key]) => key !== "ownerCapabilities")
      .map(([key, decision]) => [key, decision as { disposition: string; reason: string }] as const);
    expect(decisions.map(([key]) => key)).toEqual(["shardedVectorStore", "syncAttemptCursor", "byteCeiling", "legacyMigration"]);
    for (const [key, decision] of decisions) {
      expect(decision.disposition, key).toBe("runtime-only");
      expect(decision.reason.length, key).toBeGreaterThan(80);
    }
    // Derived mirror data must never be promoted into template content merely because it is on disk.
    expect(LOCAL_VECTOR_CACHE_SHARDS_SDK_IMPACT.shardedVectorStore.reason).toMatch(/never template content/);
  });
});
