import { createHash, randomBytes } from "node:crypto";
import {
  closeSync,
  existsSync,
  fstatSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
  writeSync
} from "node:fs";
import { endianness } from "node:os";
import { dirname, join, resolve } from "node:path";
import { directoryFsyncSupported } from "./file-lock.js";

// Local vector cache (ADR adr-local-first-hook-sync-v1 §4.3, phase P3). The sync daemon
// mirrors server-computed retrieval embedding vectors into <cacheDir>/embeddings/, keyed by
// the content-addressed embeddingInputHash (retrieval/embedding-keys.ts). The on-demand
// hub_get_context_frame path then ranks with local cosine instead of the pgvector RPC.
// Vectors are COPIED, never recomputed: the pull diffs hashes and fetches only the missing
// ones, so an unchanged row is never re-fetched. Embeddings are deliberately OFF the Realtime
// sync bus (apps/web/lib/sync/sync-map.ts), so the daemon refreshes this on a TTL, not a nudge.
//
// On-disk format (syncbloat-0923). The cache used to be ONE JSON file (`vectors.json`), read,
// parsed and rewritten whole by every daemon pass and every context build. At ~30k vectors ×
// 1536 dims that file reached V8's maximum string length: every write threw, the pass never
// advanced, and each 2-minute cycle parsed ~535 MB (~1.6 GB RSS) forever, while every CLI and
// MCP context build parsed it again. The format is now:
//
//   embeddings/manifest.json   small JSON: header, syncedAt, generation, shard list (+ dead slots)
//   embeddings/shards/*.vec    immutable binary shards: a 20-byte header, a JSON hash block,
//                              float32 values, then a SHA-256 checksum (v2)
//   embeddings/sync-state.json the attempt cursor (last attempt, outcome, consecutive failures)
//
// Every file is written temp + rename, so a reader sees the old or the new generation, never a
// torn one. A shard is never rewritten under its own name: an append writes a new tail shard,
// the manifest swap publishes it, and only then is the superseded file removed. Nothing ever
// builds a string or an array proportional to the whole cache: freshness reads only the manifest,
// the index reads only the per-shard hash blocks, and a vector is read on demand with one
// positional read. pgvector stores float4, so float32 storage is lossless for mirrored vectors.
//
// This module stays passive: on-disk format + readers/writers ONLY. The CLI host owns the
// Supabase SELECT, the cadence policy and the query embed (host owns cadence/network — §2).

export const EMBEDDING_CACHE_SCHEMA_VERSION = 1;
export const EMBEDDING_CACHE_FORMAT = "serai-embedding-shards-v1";
/** Vectors per full shard: 6 MiB of float32 at 1536 dims, the most a writer holds at once. */
export const EMBEDDING_CACHE_SHARD_VECTORS = 1024;
/** Default ceiling on mirrored vector payload bytes (≈ 349k vectors at 1536 dims). */
export const DEFAULT_EMBEDDING_CACHE_MAX_BYTES = 2 * 1024 * 1024 * 1024;

const EMBEDDING_CACHE_DIR = "embeddings";
const LEGACY_CACHE_FILE = "vectors.json";
const MANIFEST_FILE = "manifest.json";
const SYNC_STATE_FILE = "sync-state.json";
const SHARD_DIR = "shards";
const SHARD_SUFFIX = ".vec";
const SHARD_FILE_PATTERN = /^[a-z0-9]{1,16}-[a-f0-9]{12}\.vec$/;
const SHARD_MAGIC = 0x43455653; // "SVEC" as little-endian bytes
const LEGACY_SHARD_VERSION = 1;
const SHARD_VERSION = 2;
const SHARD_HEADER_BYTES = 20;
const SHARD_CHECKSUM_BYTES = 32;
const MAX_DIMENSIONS = 65_536;
const MAX_SHARD_SLOTS = 65_535;
const SLOT_SPAN = 65_536; // index location = shardPosition * SLOT_SPAN + slot
const MAX_HASH_CHARS = 512;
const MAX_MANIFEST_BYTES = 16 * 1024 * 1024;
const MAX_SYNC_STATE_BYTES = 64 * 1024;
const MANIFEST_PREFIX_BYTES = 4096;
const READER_FD_LIMIT = 16;
const SHARED_STORE_LIMIT = 4;
const MANIFEST_MEMO_LIMIT = 16;
const VERIFIED_SHARD_MEMO_LIMIT = 128;
// Linux filesystems commonly source inode timestamps from a 1-4 ms coarse kernel clock. Within
// that tick an in-place, same-size rewrite can retain dev/ino/size/mtime/ctime ("racily clean").
// Only identities older than this conservative window may justify skipping content verification.
const FILE_IDENTITY_SETTLE_NS = 10_000_000n;
const LITTLE_ENDIAN = endianness() === "LE";

export type EmbeddingCacheFsOperation =
  | "shard:file-sync" | "shard:rename" | "shard:directory-sync"
  | "manifest:file-sync" | "manifest:rename" | "manifest:directory-sync";

let fsOperationObserver: ((operation: EmbeddingCacheFsOperation) => void) | undefined;

/** Test seam for asserting publication ordering; production callers should not install one. */
export function setEmbeddingCacheFsOperationObserver(
  observer?: (operation: EmbeddingCacheFsOperation) => void
): void {
  fsOperationObserver = observer;
}

function observeFs(operation: EmbeddingCacheFsOperation): void {
  fsOperationObserver?.(operation);
}

function syncDirectory(path: string, operation: EmbeddingCacheFsOperation): void {
  if (!directoryFsyncSupported()) {
    // win32 cannot fsync a directory handle (the rename before it is journaled); the step is
    // complete as far as the platform allows, so the ordering seam still fires.
    observeFs(operation);
    return;
  }
  let fd: number | undefined;
  try {
    fd = openSync(path, "r");
    fsyncSync(fd);
    observeFs(operation);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    // Windows and a few network filesystems reject directory handles or directory fsync.
    if (code !== "EINVAL" && code !== "ENOTSUP" && code !== "EISDIR") throw error;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

// The provider/model/dimensions/inputVersion the cached vectors were computed under. The
// local rank path recomputes each record's embeddingInputHash with THESE values, so a
// mismatch on load must discard the cache and force a full re-pull (ADR §4.3): a query
// vector only shares a space with document vectors from the same provider/model/dims.
export interface EmbeddingCacheHeader {
  schemaVersion: number;
  provider: string;
  model: string;
  dimensions: number;
  inputVersion: string;
}

// The materialized, whole-cache view. Only test fixtures, the bench and diagnostics build one
// (writeEmbeddingCache / loadEmbeddingCache); production readers use EmbeddingVectorStore.
export interface EmbeddingCacheFile extends EmbeddingCacheHeader {
  // ISO timestamp of the last COMPLETE sync. The frame path treats a cache older than its
  // max-age as stale (network fallback); the daemon throttles re-pulls by the same field.
  syncedAt: string;
  // embeddingInputHash -> vector. Content-addressed, so an unchanged row keeps its key across
  // syncs and is never re-fetched; a changed row gets a new key and the old one is pruned.
  vectors: Record<string, number[]>;
}

export interface EmbeddingCacheShardEntry {
  file: string;
  count: number;
  bytes: number;
  /** Pruned slot indices, strictly increasing. A shard at least half dead is repacked. */
  dead?: number[];
}

// Proof that a legacy vectors.json has been converted into THIS cache lineage, keyed by the file's
// size + mtime. It is what licenses the sync daemon (and only the daemon) to delete the legacy file
// without converting it again, and what stops a non-daemon pass from re-parsing it every cycle.
export interface EmbeddingCacheLegacySource {
  bytes: number;
  mtimeMs: number;
  /** migrated: fully converted; partial: stopped at the byte ceiling; corrupt: stopped at a defect. */
  status: "migrated" | "partial" | "corrupt";
  /** Valid legacy vectors the cache held once conversion finished (converted now or earlier). */
  vectors: number;
}

export interface EmbeddingCacheManifest extends EmbeddingCacheHeader {
  format: typeof EMBEDDING_CACHE_FORMAT;
  /** Writer's vector-payload ceiling, authoritative for every reader of this generation. */
  maxBytes?: number;
  syncedAt: string;
  generation: number;
  /** Live vectors (slots minus dead slots), recomputed on read rather than trusted. */
  vectorCount: number;
  legacySource?: EmbeddingCacheLegacySource;
  shards: EmbeddingCacheShardEntry[];
}

export type EmbeddingCacheSyncOutcome = "complete" | "partial" | "failed" | "ceiling";

// The attempt cursor. It advances on EVERY pass that reaches the network, including partial and
// failed ones, so the host can back off instead of re-running an expensive pass each cycle.
// `syncedAt` in the manifest is the separate completeness cursor the readers' freshness uses.
export interface EmbeddingCacheSyncState {
  schemaVersion: 1;
  lastAttemptAt: string;
  outcome: EmbeddingCacheSyncOutcome;
  consecutiveFailures: number;
  lastError?: string;
  /** The byte ceiling a "ceiling" attempt refused at, so status can name the knob and value. */
  ceilingBytes?: number;
}

export class EmbeddingCacheCeilingError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "EmbeddingCacheCeilingError";
  }
}

export class EmbeddingCacheShardError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "EmbeddingCacheShardError";
  }
}

// ---------------------------------------------------------------------------------------------
// I/O accounting. Cheap counters so tests (and diagnostics) can prove a consumer did NOT re-read
// an unchanged store and a stale cache was rejected before any shard was touched.
// ---------------------------------------------------------------------------------------------

export interface EmbeddingCacheIoStats {
  manifestParses: number;
  shardIndexReads: number;
  shardDataReads: number;
  vectorReads: number;
  storeOpens: number;
}

const ioStats: EmbeddingCacheIoStats = {
  manifestParses: 0,
  shardIndexReads: 0,
  shardDataReads: 0,
  vectorReads: 0,
  storeOpens: 0
};

export function embeddingCacheIoStats(): EmbeddingCacheIoStats {
  return { ...ioStats };
}

export function resetEmbeddingCacheIoStats(): void {
  for (const key of Object.keys(ioStats) as Array<keyof EmbeddingCacheIoStats>) ioStats[key] = 0;
}

// ---------------------------------------------------------------------------------------------
// Paths, header helpers and the size ceiling.
// ---------------------------------------------------------------------------------------------

export function embeddingCacheDir(cacheDir: string): string {
  return join(cacheDir, EMBEDDING_CACHE_DIR);
}

export function embeddingCacheManifestPath(cacheDir: string): string {
  return join(embeddingCacheDir(cacheDir), MANIFEST_FILE);
}

export function legacyEmbeddingCachePath(cacheDir: string): string {
  return join(embeddingCacheDir(cacheDir), LEGACY_CACHE_FILE);
}

export function embeddingCacheShardDir(cacheDir: string): string {
  return join(embeddingCacheDir(cacheDir), SHARD_DIR);
}

/** The single-file JSON cache written before the sharded format. Migrated, never read whole. */
export function hasLegacyEmbeddingCache(cacheDir: string): boolean {
  return existsSync(legacyEmbeddingCachePath(cacheDir));
}

export function embeddingCacheHeadersMatch(a: EmbeddingCacheHeader, b: EmbeddingCacheHeader): boolean {
  return a.schemaVersion === b.schemaVersion
    && a.provider === b.provider
    && a.model === b.model
    && a.dimensions === b.dimensions
    && a.inputVersion === b.inputVersion;
}

function headerOf(value: EmbeddingCacheHeader): EmbeddingCacheHeader {
  return {
    schemaVersion: value.schemaVersion,
    provider: value.provider,
    model: value.model,
    dimensions: value.dimensions,
    inputVersion: value.inputVersion
  };
}

/** SERAI_EMBEDDING_CACHE_MAX_BYTES: a positive integer byte ceiling on mirrored vector payload. */
export function embeddingCacheMaxBytesFromEnv(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.SERAI_EMBEDDING_CACHE_MAX_BYTES?.trim();
  if (!raw || !/^\d+$/.test(raw)) return DEFAULT_EMBEDDING_CACHE_MAX_BYTES;
  const value = Number(raw);
  return Number.isSafeInteger(value) && value > 0 ? value : DEFAULT_EMBEDDING_CACHE_MAX_BYTES;
}

/** The most vectors of `dimensions` floats the byte ceiling admits. */
export function embeddingCacheMaxVectors(dimensions: number, maxBytes: number = embeddingCacheMaxBytesFromEnv()): number {
  return Math.floor(maxBytes / (Math.max(1, dimensions) * 4));
}

/**
 * How far a reader follows a manifest-recorded ceiling without its own environment agreeing.
 * The manifest is a file on disk: a corrupt or hand-edited `maxBytes` must not be able to
 * lift a reader's bound without limit.
 */
export const EMBEDDING_CACHE_MANIFEST_TRUST_MAX_BYTES = 8 * DEFAULT_EMBEDDING_CACHE_MAX_BYTES;

/**
 * The byte ceiling a READER applies to a manifest. The writer's recorded `maxBytes` is
 * authoritative (so the daemon and an MCP server agree about one generation) up to
 * {@link EMBEDDING_CACHE_MANIFEST_TRUST_MAX_BYTES}; past that it is honoured only as far as
 * the reader's own SERAI_EMBEDDING_CACHE_MAX_BYTES. A manifest that predates the field uses
 * the reader's environment, as before.
 */
export function embeddingCacheReaderMaxBytes(
  manifest: Pick<EmbeddingCacheManifest, "maxBytes">,
  env: NodeJS.ProcessEnv = process.env
): number {
  const own = embeddingCacheMaxBytesFromEnv(env);
  if (manifest.maxBytes === undefined) return own;
  return Math.min(manifest.maxBytes, Math.max(own, EMBEDDING_CACHE_MANIFEST_TRUST_MAX_BYTES));
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isValidHash(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= MAX_HASH_CHARS;
}

function writeFileAtomic(path: string, data: string | Uint8Array, durable = false): void {
  const tmp = `${path}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  let fd: number | undefined;
  try {
    if (durable) {
      fd = openSync(tmp, "w");
      writeAll(fd, typeof data === "string" ? Buffer.from(data) : data);
      fsyncSync(fd);
      observeFs("manifest:file-sync");
      closeSync(fd);
      fd = undefined;
    } else {
      writeFileSync(tmp, data);
    }
    renameSync(tmp, path);
    if (durable) {
      observeFs("manifest:rename");
      syncDirectory(dirname(path), "manifest:directory-sync");
    }
  } catch (error) {
    if (fd !== undefined) try { closeSync(fd); } catch { /* already closed */ }
    try { unlinkSync(tmp); } catch { /* never created */ }
    throw error;
  }
}

function removeQuietly(path: string): void {
  try { unlinkSync(path); } catch { /* already gone */ }
}

function readExactly(fd: number, target: Uint8Array, position: number): void {
  let offset = 0;
  while (offset < target.length) {
    const read = readSync(fd, target, offset, target.length - offset, position + offset);
    if (read <= 0) throw new EmbeddingCacheShardError(`unexpected end of shard at byte ${position + offset}`);
    offset += read;
  }
}

function writeAll(fd: number, source: Uint8Array): void {
  let offset = 0;
  while (offset < source.length) offset += writeSync(fd, source, offset, source.length - offset);
}

function swapFloat32Bytes(bytes: Uint8Array): void {
  for (let i = 0; i + 3 < bytes.length; i += 4) {
    const a = bytes[i]!, b = bytes[i + 1]!;
    bytes[i] = bytes[i + 3]!;
    bytes[i + 1] = bytes[i + 2]!;
    bytes[i + 2] = b;
    bytes[i + 3] = a;
  }
}

function float32Bytes(values: Float32Array): Uint8Array {
  const view = new Uint8Array(values.buffer, values.byteOffset, values.byteLength);
  if (LITTLE_ENDIAN) return view;
  const copy = Uint8Array.from(view);
  swapFloat32Bytes(copy);
  return copy;
}

// ---------------------------------------------------------------------------------------------
// Manifest + sync-state files.
// ---------------------------------------------------------------------------------------------

function parseManifest(text: string): EmbeddingCacheManifest | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (!isRecord(parsed) || parsed.format !== EMBEDDING_CACHE_FORMAT) return undefined;
  const { schemaVersion, provider, model, dimensions, inputVersion, maxBytes, syncedAt, generation, shards, legacySource } = parsed;
  if (typeof schemaVersion !== "number" || typeof provider !== "string" || typeof model !== "string") return undefined;
  if (typeof inputVersion !== "string" || typeof syncedAt !== "string") return undefined;
  if (typeof dimensions !== "number" || !Number.isInteger(dimensions) || dimensions < 1 || dimensions > MAX_DIMENSIONS) return undefined;
  if (maxBytes !== undefined && (typeof maxBytes !== "number" || !Number.isSafeInteger(maxBytes) || maxBytes < 1)) return undefined;
  if (typeof generation !== "number" || !Number.isSafeInteger(generation) || generation < 0) return undefined;
  if (!Array.isArray(shards)) return undefined;
  let legacy: EmbeddingCacheLegacySource | undefined;
  if (legacySource !== undefined) {
    if (!isRecord(legacySource)) return undefined;
    const { bytes, mtimeMs, status, vectors } = legacySource;
    if (typeof bytes !== "number" || !Number.isSafeInteger(bytes) || bytes < 0) return undefined;
    if (typeof mtimeMs !== "number" || !Number.isFinite(mtimeMs)) return undefined;
    if (status !== "migrated" && status !== "partial" && status !== "corrupt") return undefined;
    if (typeof vectors !== "number" || !Number.isSafeInteger(vectors) || vectors < 0) return undefined;
    legacy = { bytes, mtimeMs, status, vectors };
  }
  const entries: EmbeddingCacheShardEntry[] = [];
  const files = new Set<string>();
  let vectorCount = 0;
  for (const shard of shards) {
    if (!isRecord(shard)) return undefined;
    const { file, count, bytes, dead } = shard;
    if (typeof file !== "string" || !SHARD_FILE_PATTERN.test(file) || files.has(file)) return undefined;
    if (typeof count !== "number" || !Number.isInteger(count) || count < 1 || count > MAX_SHARD_SLOTS) return undefined;
    if (typeof bytes !== "number" || !Number.isSafeInteger(bytes) || bytes < SHARD_HEADER_BYTES) return undefined;
    let deadSlots: number[] | undefined;
    if (dead !== undefined) {
      if (!Array.isArray(dead)) return undefined;
      let previous = -1;
      for (const slot of dead) {
        if (typeof slot !== "number" || !Number.isInteger(slot) || slot <= previous || slot >= count) return undefined;
        previous = slot;
      }
      deadSlots = dead as number[];
    }
    files.add(file);
    vectorCount += count - (deadSlots?.length ?? 0);
    entries.push({ file, count, bytes, ...(deadSlots && deadSlots.length ? { dead: deadSlots } : {}) });
  }
  return {
    format: EMBEDDING_CACHE_FORMAT,
    schemaVersion,
    provider,
    model,
    dimensions,
    inputVersion,
    ...(maxBytes !== undefined ? { maxBytes } : {}),
    syncedAt,
    generation,
    vectorCount,
    ...(legacy ? { legacySource: legacy } : {}),
    shards: entries
  };
}

interface ManifestMemo {
  identity: string;
  manifest: EmbeddingCacheManifest | undefined;
}

// Per-process memo keyed by the manifest file's identity. Every manifest write is a rename, so a
// new generation always changes the inode; an unchanged file is never re-read or re-parsed.
const manifestMemo = new Map<string, ManifestMemo>();

function fileIdentity(stat: { dev: bigint; ino: bigint; size: bigint; mtimeNs: bigint; ctimeNs: bigint }): string {
  return `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`;
}

function fileIdentityIsSettled(
  stat: { mtimeNs: bigint; ctimeNs: bigint },
  observedAtNs: bigint = BigInt(Date.now()) * 1_000_000n
): boolean {
  const newestTimestamp = stat.mtimeNs > stat.ctimeNs ? stat.mtimeNs : stat.ctimeNs;
  return observedAtNs - newestTimestamp > FILE_IDENTITY_SETTLE_NS;
}

/**
 * Read the small manifest (never a vector). Returns undefined for a missing, oversized, torn or
 * schema-invalid manifest. The returned object is shared by every caller in the process: treat
 * it as read-only.
 */
export function readEmbeddingCacheManifest(cacheDir: string): EmbeddingCacheManifest | undefined {
  const path = embeddingCacheManifestPath(cacheDir);
  let stat;
  try {
    stat = statSync(path, { bigint: true });
  } catch {
    manifestMemo.delete(path);
    return undefined;
  }
  if (!stat.isFile() || stat.size > BigInt(MAX_MANIFEST_BYTES)) return undefined;
  const identity = fileIdentity(stat);
  const memo = manifestMemo.get(path);
  // Production manifest updates are atomic renames (writeManifestFile is the sole writer), so an
  // inode match is sufficient here; unlike shards, a manifest is never rewritten in place.
  if (memo && memo.identity === identity) {
    manifestMemo.delete(path);
    manifestMemo.set(path, memo);
    return memo.manifest;
  }
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch {
    return undefined;
  }
  ioStats.manifestParses += 1;
  const manifest = parseManifest(text);
  manifestMemo.set(path, { identity, manifest });
  while (manifestMemo.size > MANIFEST_MEMO_LIMIT) {
    const oldest = manifestMemo.keys().next().value;
    if (oldest === undefined) break;
    manifestMemo.delete(oldest);
  }
  return manifest;
}

function writeManifestFile(cacheDir: string, manifest: EmbeddingCacheManifest): void {
  mkdirSync(embeddingCacheDir(cacheDir), { recursive: true });
  // Key order is load-bearing: status readers regex `syncedAt` out of a bounded prefix, so the
  // header fields come first and the (possibly long) shard list last.
  writeFileAtomic(embeddingCacheManifestPath(cacheDir), JSON.stringify({
    format: EMBEDDING_CACHE_FORMAT,
    schemaVersion: manifest.schemaVersion,
    provider: manifest.provider,
    model: manifest.model,
    dimensions: manifest.dimensions,
    inputVersion: manifest.inputVersion,
    ...(manifest.maxBytes !== undefined ? { maxBytes: manifest.maxBytes } : {}),
    syncedAt: manifest.syncedAt,
    generation: manifest.generation,
    vectorCount: manifest.vectorCount,
    ...(manifest.legacySource ? { legacySource: manifest.legacySource } : {}),
    shards: manifest.shards
  }), true);
}

/** True when `manifest` records a finished conversion of exactly this legacy file (size + mtime). */
export function embeddingCacheCoversLegacyFile(
  manifest: Pick<EmbeddingCacheManifest, "legacySource"> | undefined,
  legacy: { size: number; mtimeMs: number }
): boolean {
  const source = manifest?.legacySource;
  // Whole milliseconds: stat precision differs by filesystem and a restored mtime loses sub-ms.
  return Boolean(source && source.bytes === legacy.size && Math.trunc(source.mtimeMs) === Math.trunc(legacy.mtimeMs));
}

/**
 * The manifest's `syncedAt` from a bounded prefix read (4 KiB), for network-free status surfaces
 * that must stay cheap however large the cache grows. Undefined when there is no sharded cache.
 */
export function readEmbeddingCacheSyncedAt(cacheDir: string): string | undefined {
  let fd: number;
  try {
    fd = openSync(embeddingCacheManifestPath(cacheDir), "r");
  } catch {
    return undefined;
  }
  try {
    const buffer = Buffer.alloc(MANIFEST_PREFIX_BYTES);
    const read = readSync(fd, buffer, 0, buffer.length, 0);
    const prefix = buffer.subarray(0, read).toString("utf8");
    if (!prefix.includes(`"format":"${EMBEDDING_CACHE_FORMAT}"`)) return undefined;
    const bodyOffset = prefix.indexOf("\"shards\"");
    const head = bodyOffset < 0 ? prefix : prefix.slice(0, bodyOffset);
    const match = /"syncedAt"\s*:\s*"([^"\\]+)"/.exec(head);
    return match && Number.isFinite(Date.parse(match[1]!)) ? match[1] : undefined;
  } catch {
    return undefined;
  } finally {
    closeSync(fd);
  }
}

export function readEmbeddingCacheSyncState(cacheDir: string): EmbeddingCacheSyncState | undefined {
  const path = join(embeddingCacheDir(cacheDir), SYNC_STATE_FILE);
  try {
    if (statSync(path).size > MAX_SYNC_STATE_BYTES) return undefined;
    const parsed = JSON.parse(readFileSync(path, "utf8")) as unknown;
    if (!isRecord(parsed) || parsed.schemaVersion !== 1) return undefined;
    const { lastAttemptAt, outcome, consecutiveFailures, lastError, ceilingBytes } = parsed;
    if (typeof lastAttemptAt !== "string" || !Number.isFinite(Date.parse(lastAttemptAt))) return undefined;
    if (outcome !== "complete" && outcome !== "partial" && outcome !== "failed" && outcome !== "ceiling") return undefined;
    if (typeof consecutiveFailures !== "number" || !Number.isSafeInteger(consecutiveFailures) || consecutiveFailures < 0) return undefined;
    return {
      schemaVersion: 1,
      lastAttemptAt,
      outcome,
      consecutiveFailures,
      ...(typeof lastError === "string" ? { lastError } : {}),
      ...(typeof ceilingBytes === "number" && Number.isSafeInteger(ceilingBytes) && ceilingBytes > 0 ? { ceilingBytes } : {})
    };
  } catch {
    return undefined;
  }
}

/**
 * The operator-facing sentence for a sync that is refusing to grow the cache, or undefined. Shared
 * by `hub status` (localVectorCache.detail) and `hub sync-status` so both name the knob to raise.
 */
export function describeEmbeddingCacheSyncIssue(state: EmbeddingCacheSyncState | undefined): string | undefined {
  if (!state || state.outcome !== "ceiling") return undefined;
  const bytes = state.ceilingBytes !== undefined ? `${state.ceilingBytes} bytes` : "the configured byte limit";
  return `embedding cache frozen: ceiling ${bytes} reached; raise SERAI_EMBEDDING_CACHE_MAX_BYTES`;
}

export function writeEmbeddingCacheSyncState(cacheDir: string, state: EmbeddingCacheSyncState): void {
  mkdirSync(embeddingCacheDir(cacheDir), { recursive: true });
  writeFileAtomic(join(embeddingCacheDir(cacheDir), SYNC_STATE_FILE), JSON.stringify({
    ...state,
    ...(state.lastError ? { lastError: state.lastError.slice(0, 2000) } : {})
  }));
}

// ---------------------------------------------------------------------------------------------
// Shard codec. Layout (little-endian):
//   u32 magic "SVEC" | u32 version | u32 dimensions | u32 count | u32 hashBlockBytes
//   hash block: JSON array of `count` hashes, space-padded to a 4-byte boundary
//   payload:    count × dimensions float32
//   v2 trailer: SHA-256(header + hash block + payload); v1 has no trailer and remains readable
// ---------------------------------------------------------------------------------------------

interface ShardIndex {
  file: string;
  count: number;
  bytes: number;
  dataOffset: number;
  hashes: string[];
  identity: string;
  checksumProtected: boolean;
}

const verifiedShardMemo = new Map<string, string>();

function newShardFileName(): string {
  return `${Date.now().toString(36)}-${randomBytes(6).toString("hex")}${SHARD_SUFFIX}`;
}

function writeShardFile(cacheDir: string, dimensions: number, hashes: readonly string[], data: Float32Array): ShardIndex {
  const count = hashes.length;
  if (count < 1 || count > MAX_SHARD_SLOTS) throw new EmbeddingCacheShardError(`refusing to write a ${count}-slot shard`);
  if (data.length < count * dimensions) throw new EmbeddingCacheShardError("shard payload shorter than its hash block");
  const dir = embeddingCacheShardDir(cacheDir);
  mkdirSync(dir, { recursive: true });
  const rawBlock = Buffer.from(JSON.stringify(hashes), "utf8");
  const blockBytes = Math.ceil(rawBlock.length / 4) * 4;
  const block = blockBytes === rawBlock.length
    ? rawBlock
    : Buffer.concat([rawBlock, Buffer.alloc(blockBytes - rawBlock.length, 0x20)]);
  const header = Buffer.alloc(SHARD_HEADER_BYTES);
  header.writeUInt32LE(SHARD_MAGIC, 0);
  header.writeUInt32LE(SHARD_VERSION, 4);
  header.writeUInt32LE(dimensions, 8);
  header.writeUInt32LE(count, 12);
  header.writeUInt32LE(blockBytes, 16);
  const payload = float32Bytes(data.subarray(0, count * dimensions));
  const checksum = createHash("sha256").update(header).update(block).update(payload).digest();
  const file = newShardFileName();
  const path = join(dir, file);
  const tmp = `${path}.${process.pid}.tmp`;
  const fd = openSync(tmp, "w");
  try {
    writeAll(fd, header);
    writeAll(fd, block);
    writeAll(fd, payload);
    writeAll(fd, checksum);
    fsyncSync(fd);
    observeFs("shard:file-sync");
  } catch (error) {
    closeSync(fd);
    removeQuietly(tmp);
    throw error;
  }
  closeSync(fd);
  renameSync(tmp, path);
  observeFs("shard:rename");
  syncDirectory(dir, "shard:directory-sync");
  const stat = statSync(path, { bigint: true });
  return {
    file,
    count,
    bytes: SHARD_HEADER_BYTES + blockBytes + payload.byteLength + SHARD_CHECKSUM_BYTES,
    dataOffset: SHARD_HEADER_BYTES + blockBytes,
    hashes: [...hashes],
    identity: fileIdentity(stat),
    checksumProtected: true
  };
}

function verifyShardChecksum(
  fd: number,
  path: string,
  size: number,
  identity: string,
  stat: { mtimeNs: bigint; ctimeNs: bigint }
): void {
  const settled = fileIdentityIsSettled(stat);
  if (settled && verifiedShardMemo.get(path) === identity) return;
  const contentBytes = size - SHARD_CHECKSUM_BYTES;
  const hash = createHash("sha256");
  const chunk = Buffer.alloc(Math.min(64 * 1024, contentBytes));
  let position = 0;
  while (position < contentBytes) {
    const length = Math.min(chunk.length, contentBytes - position);
    readExactly(fd, chunk.subarray(0, length), position);
    hash.update(chunk.subarray(0, length));
    position += length;
  }
  const expected = Buffer.alloc(SHARD_CHECKSUM_BYTES);
  readExactly(fd, expected, contentBytes);
  if (!hash.digest().equals(expected)) throw new EmbeddingCacheShardError(`shard ${path} checksum does not match`);
  verifiedShardMemo.delete(path);
  if (!settled) return;
  verifiedShardMemo.set(path, identity);
  while (verifiedShardMemo.size > VERIFIED_SHARD_MEMO_LIMIT) {
    const oldest = verifiedShardMemo.keys().next().value;
    if (oldest === undefined) break;
    verifiedShardMemo.delete(oldest);
  }
}

/** Validate the index and stream a v2 checksum in bounded chunks, without decoding vectors. */
function readShardIndex(
  cacheDir: string,
  file: string,
  dimensions: number,
  expected?: { count: number; bytes: number }
): ShardIndex {
  const path = join(embeddingCacheShardDir(cacheDir), file);
  const fd = openSync(path, "r");
  ioStats.shardIndexReads += 1; // counted per attempt, so a read of a damaged shard still shows
  try {
    const stat = fstatSync(fd, { bigint: true });
    const size = Number(stat.size);
    const identity = fileIdentity(stat);
    if (expected && size !== expected.bytes) {
      throw new EmbeddingCacheShardError(`shard ${file} is ${size} bytes, manifest expects ${expected.bytes}`);
    }
    if (size < SHARD_HEADER_BYTES) throw new EmbeddingCacheShardError(`shard ${file} is truncated`);
    const header = Buffer.alloc(SHARD_HEADER_BYTES);
    readExactly(fd, header, 0);
    const magic = header.readUInt32LE(0);
    const version = header.readUInt32LE(4);
    const dims = header.readUInt32LE(8);
    const count = header.readUInt32LE(12);
    const blockBytes = header.readUInt32LE(16);
    if (magic !== SHARD_MAGIC || (version !== LEGACY_SHARD_VERSION && version !== SHARD_VERSION)) throw new EmbeddingCacheShardError(`shard ${file} has a bad header`);
    if (dims !== dimensions) throw new EmbeddingCacheShardError(`shard ${file} holds ${dims}-dim vectors, cache expects ${dimensions}`);
    if (count < 1 || count > MAX_SHARD_SLOTS || (expected && count !== expected.count)) {
      throw new EmbeddingCacheShardError(`shard ${file} slot count ${count} is invalid`);
    }
    if (blockBytes % 4 !== 0 || blockBytes > count * (MAX_HASH_CHARS * 6 + 3) + 2) {
      throw new EmbeddingCacheShardError(`shard ${file} hash block is invalid`);
    }
    const expectedSize = SHARD_HEADER_BYTES + blockBytes + count * dims * 4
      + (version === SHARD_VERSION ? SHARD_CHECKSUM_BYTES : 0);
    if (size !== expectedSize) throw new EmbeddingCacheShardError(`shard ${file} is ${size} bytes, its header implies ${expectedSize}`);
    const block = Buffer.alloc(blockBytes);
    readExactly(fd, block, SHARD_HEADER_BYTES);
    let hashes: unknown;
    try {
      hashes = JSON.parse(block.toString("utf8"));
    } catch {
      throw new EmbeddingCacheShardError(`shard ${file} hash block is not JSON`);
    }
    if (!Array.isArray(hashes) || hashes.length !== count || !hashes.every(isValidHash)) {
      throw new EmbeddingCacheShardError(`shard ${file} hash block does not match its slot count`);
    }
    if (version === SHARD_VERSION) verifyShardChecksum(fd, path, size, identity, stat);
    return {
      file, count, bytes: size, dataOffset: SHARD_HEADER_BYTES + blockBytes,
      hashes: hashes as string[], identity, checksumProtected: version === SHARD_VERSION
    };
  } finally {
    closeSync(fd);
  }
}

/** Read one shard's whole payload (at most EMBEDDING_CACHE_SHARD_VECTORS × dims floats). */
function readShardData(cacheDir: string, shard: ShardIndex, dimensions: number): Float32Array {
  const data = new Float32Array(shard.count * dimensions);
  const bytes = new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
  const fd = openSync(join(embeddingCacheShardDir(cacheDir), shard.file), "r");
  try {
    readExactly(fd, bytes, shard.dataOffset);
  } finally {
    closeSync(fd);
  }
  if (!LITTLE_ENDIAN) swapFloat32Bytes(bytes);
  ioStats.shardDataReads += 1;
  return data;
}

// ---------------------------------------------------------------------------------------------
// Reader: a lazily indexed, positional-read vector store, shared per process.
// ---------------------------------------------------------------------------------------------

export interface EmbeddingVectorStoreOptions {
  /** Refuse to index more vectors than this (defaults to the byte ceiling for the dimensions). */
  maxVectors?: number;
  /** A previous store for the same directory: unchanged (immutable) shards reuse its index. */
  previous?: EmbeddingVectorStore;
}

export class EmbeddingVectorStore {
  readonly header: EmbeddingCacheHeader;
  readonly syncedAt: string;
  readonly generation: number;
  /** Shards the manifest names that were missing, truncated or malformed; their vectors miss. */
  readonly corruptShards: string[];
  private readonly shards: ShardIndex[];
  private readonly shardsByFile = new Map<string, ShardIndex>();
  private readonly index = new Map<string, number>();
  private readonly fds = new Map<number, number>();
  private retired = false;
  private broken = false;

  constructor(
    readonly cacheDir: string,
    readonly manifest: EmbeddingCacheManifest,
    options: EmbeddingVectorStoreOptions = {}
  ) {
    const maxVectors = options.maxVectors ??
      embeddingCacheMaxVectors(manifest.dimensions, embeddingCacheReaderMaxBytes(manifest));
    if (manifest.vectorCount > maxVectors) {
      throw new EmbeddingCacheCeilingError(`local vector cache holds ${manifest.vectorCount} vectors, above the ${maxVectors}-vector ceiling`);
    }
    this.header = headerOf(manifest);
    this.syncedAt = manifest.syncedAt;
    this.generation = manifest.generation;
    this.corruptShards = [];
    this.shards = [];
    ioStats.storeOpens += 1;
    for (const entry of manifest.shards) {
      let shard = options.previous?.shardIndexFor(entry.file, entry.bytes);
      if (!shard) {
        try {
          shard = readShardIndex(cacheDir, entry.file, manifest.dimensions, entry);
        } catch {
          this.corruptShards.push(entry.file);
          continue;
        }
      }
      const position = this.shards.length;
      this.shards.push(shard);
      this.shardsByFile.set(shard.file, shard);
      const dead = entry.dead ? new Set(entry.dead) : undefined;
      for (let slot = 0; slot < shard.count; slot += 1) {
        if (dead?.has(slot)) continue;
        const hash = shard.hashes[slot]!;
        if (!this.index.has(hash)) this.index.set(hash, position * SLOT_SPAN + slot);
      }
    }
  }

  get size(): number {
    return this.index.size;
  }

  /** False once retired or after a failed read (the shared registry then re-opens). */
  get healthy(): boolean {
    return !this.retired && !this.broken;
  }

  has(hash: string): boolean {
    return this.index.has(hash);
  }

  hashes(): IterableIterator<string> {
    return this.index.keys();
  }

  /** Shard files are immutable under their name, so a parsed hash block is reusable as-is. */
  shardIndexFor(file: string, bytes: number): ShardIndex | undefined {
    const shard = this.shardsByFile.get(file);
    if (!shard || shard.bytes !== bytes) return undefined;
    try {
      const stat = statSync(join(embeddingCacheShardDir(this.cacheDir), file), { bigint: true });
      // Borrow only what a settled verification proved: an index verified inside the racy window
      // may describe bytes that were rewritten in the same timestamp tick.
      if (fileIdentity(stat) !== shard.identity || !fileIdentityIsSettled(stat)) return undefined;
      if (shard.checksumProtected && verifiedShardMemo.get(join(embeddingCacheShardDir(this.cacheDir), file)) !== shard.identity) {
        return undefined;
      }
      return shard;
    } catch {
      return undefined;
    }
  }

  /**
   * One vector by content hash, read with a single positional read (no shard is ever loaded
   * whole). Pass `target` (length = dimensions) to reuse one buffer across lookups.
   */
  get(hash: string, target?: Float32Array): Float32Array | undefined {
    const location = this.index.get(hash);
    if (location === undefined) return undefined;
    const position = Math.floor(location / SLOT_SPAN);
    const slot = location % SLOT_SPAN;
    const shard = this.shards[position]!;
    const dims = this.header.dimensions;
    const vector = target && target.length === dims ? target : new Float32Array(dims);
    const bytes = new Uint8Array(vector.buffer, vector.byteOffset, dims * 4);
    const offset = shard.dataOffset + slot * dims * 4;
    try {
      const fd = this.retired
        ? openSync(join(embeddingCacheShardDir(this.cacheDir), shard.file), "r")
        : this.fdFor(position, shard);
      try {
        // A same-length in-place write must not reuse a checksum proved for older bytes.
        const stat = fstatSync(fd, { bigint: true });
        if (fileIdentity(stat) !== shard.identity) {
          throw new EmbeddingCacheShardError(`shard ${shard.file} changed after verification`);
        }
        // Returns at once on a settled memo hit; otherwise (racy window, or a shard whose only
        // verification happened inside it) the bytes are re-proved before they are served.
        if (shard.checksumProtected) {
          verifyShardChecksum(fd, join(embeddingCacheShardDir(this.cacheDir), shard.file), shard.bytes, shard.identity, stat);
        }
        readExactly(fd, bytes, offset);
      } finally {
        if (this.retired) closeSync(fd);
      }
    } catch {
      this.broken = true;
      return undefined;
    }
    if (!LITTLE_ENDIAN) swapFloat32Bytes(bytes);
    ioStats.vectorReads += 1;
    return vector;
  }

  /** Close cached descriptors. A retired store keeps answering with open-read-close lookups. */
  retire(): void {
    this.retired = true;
    for (const fd of this.fds.values()) {
      try { closeSync(fd); } catch { /* already closed */ }
    }
    this.fds.clear();
  }

  private fdFor(position: number, shard: ShardIndex): number {
    const cached = this.fds.get(position);
    if (cached !== undefined) {
      this.fds.delete(position);
      this.fds.set(position, cached);
      return cached;
    }
    const fd = openSync(join(embeddingCacheShardDir(this.cacheDir), shard.file), "r");
    this.fds.set(position, fd);
    while (this.fds.size > READER_FD_LIMIT) {
      const [oldest, oldestFd] = this.fds.entries().next().value as [number, number];
      this.fds.delete(oldest);
      try { closeSync(oldestFd); } catch { /* already closed */ }
    }
    return fd;
  }
}

/** Open a store over the current manifest. Undefined when there is no sharded cache. */
export function openEmbeddingVectorStore(
  cacheDir: string,
  options: EmbeddingVectorStoreOptions & { manifest?: EmbeddingCacheManifest } = {}
): EmbeddingVectorStore | undefined {
  const manifest = options.manifest ?? readEmbeddingCacheManifest(cacheDir);
  return manifest ? new EmbeddingVectorStore(cacheDir, manifest, options) : undefined;
}

const sharedStores = new Map<string, EmbeddingVectorStore>();

/**
 * The process-shared store for a cache directory. Long-lived hosts (the MCP server, the daemon)
 * call this per context build: an unchanged manifest returns the SAME store with no file I/O
 * beyond one stat; a new generation re-indexes only shards it has not seen. Undefined when the
 * cache is absent, unreadable or over the ceiling — callers degrade to lexical.
 */
export function acquireEmbeddingVectorStore(
  cacheDir: string,
  options: { manifest?: EmbeddingCacheManifest; maxVectors?: number } = {}
): EmbeddingVectorStore | undefined {
  const key = resolve(cacheDir);
  const manifest = options.manifest ?? readEmbeddingCacheManifest(cacheDir);
  const current = sharedStores.get(key);
  if (!manifest) {
    if (current) {
      sharedStores.delete(key);
      current.retire();
    }
    return undefined;
  }
  if (current && current.manifest === manifest && current.healthy) {
    sharedStores.delete(key);
    sharedStores.set(key, current);
    return current;
  }
  let next: EmbeddingVectorStore;
  try {
    next = new EmbeddingVectorStore(cacheDir, manifest, {
      ...(options.maxVectors !== undefined ? { maxVectors: options.maxVectors } : {}),
      ...(current ? { previous: current } : {})
    });
  } catch {
    return undefined;
  }
  if (current) current.retire();
  sharedStores.delete(key);
  sharedStores.set(key, next);
  while (sharedStores.size > SHARED_STORE_LIMIT) {
    const [oldestKey, oldest] = sharedStores.entries().next().value as [string, EmbeddingVectorStore];
    sharedStores.delete(oldestKey);
    oldest.retire();
  }
  return next;
}

/** Drop every process-shared store and manifest memo (tests; a host that rotates cache dirs). */
export function resetEmbeddingVectorStores(): void {
  for (const store of sharedStores.values()) store.retire();
  sharedStores.clear();
  manifestMemo.clear();
  verifiedShardMemo.clear();
}

// ---------------------------------------------------------------------------------------------
// Writer: incremental, per-page durable, bounded memory (one shard buffer at a time).
// ---------------------------------------------------------------------------------------------

interface WriterShard extends ShardIndex {
  dead: Set<number>;
}

export interface EmbeddingCacheWriterOptions {
  /** Byte ceiling for vector payload; defaults to SERAI_EMBEDDING_CACHE_MAX_BYTES. */
  maxBytes?: number;
  /** Start empty and delete the existing generation on the first publish (full replacement). */
  discardExisting?: boolean;
  /** Adopt valid orphan shards when the manifest is missing or unreadable (default true). */
  recover?: boolean;
}

export interface EmbeddingCacheEntry {
  hash: string;
  vector: ArrayLike<number>;
}

/**
 * The single writer of a cache directory. Hosts serialize writers (the daemon holds a path lock
 * for the whole pass); readers never write. Each `append` durably publishes one page: the tail
 * shard is rewritten under a new name and the manifest swapped, so a crash or a later failure
 * never loses validated progress and never forces a full re-pull.
 */
export class EmbeddingCacheWriter {
  readonly header: EmbeddingCacheHeader;
  readonly maxBytes: number;
  readonly maxVectors: number;
  /** Manifest-listed shards dropped as missing/truncated/malformed (their vectors re-pull once). */
  readonly corruptShards: string[] = [];
  /** Orphan shards adopted because the manifest was missing or unreadable. */
  recoveredShards = 0;
  private syncedAt: string;
  private generation: number;
  private shards: WriterShard[] = [];
  private readonly index = new Map<string, { shard: WriterShard; slot: number }>();
  private tail: { shard: WriterShard; data: Float32Array } | undefined;
  private readonly pendingDeletes = new Set<string>();
  private legacySource: EmbeddingCacheLegacySource | undefined;

  private constructor(readonly cacheDir: string, header: EmbeddingCacheHeader, options: EmbeddingCacheWriterOptions) {
    if (!Number.isInteger(header.dimensions) || header.dimensions < 1 || header.dimensions > MAX_DIMENSIONS) {
      throw new EmbeddingCacheShardError(`invalid embedding cache dimensions ${header.dimensions}`);
    }
    this.header = headerOf(header);
    this.maxBytes = options.maxBytes ?? embeddingCacheMaxBytesFromEnv();
    this.maxVectors = embeddingCacheMaxVectors(header.dimensions, this.maxBytes);
    this.syncedAt = new Date(0).toISOString();
    this.generation = 0;
  }

  static open(cacheDir: string, header: EmbeddingCacheHeader, options: EmbeddingCacheWriterOptions = {}): EmbeddingCacheWriter {
    const writer = new EmbeddingCacheWriter(cacheDir, header, options);
    writer.load(options);
    return writer;
  }

  get size(): number {
    return this.index.size;
  }

  get currentSyncedAt(): string {
    return this.syncedAt;
  }

  /** The legacy-conversion record this generation carries (preserved across every write). */
  get legacySourceRecord(): EmbeddingCacheLegacySource | undefined {
    return this.legacySource;
  }

  /** Record a finished legacy conversion; published with the next page or commit. */
  recordLegacySource(source: EmbeddingCacheLegacySource): void {
    this.legacySource = { ...source };
  }

  has(hash: string): boolean {
    return this.index.has(hash);
  }

  heldHashes(): Set<string> {
    return new Set(this.index.keys());
  }

  /** Mark every held hash absent from `remote` dead. Published with the next page or commit. */
  prune(remote: ReadonlySet<string>): number {
    let pruned = 0;
    for (const [hash, location] of this.index) {
      if (remote.has(hash)) continue;
      location.shard.dead.add(location.slot);
      this.index.delete(hash);
      pruned += 1;
    }
    if (pruned && this.tail && this.tail.shard.dead.size) this.tail = undefined;
    return pruned;
  }

  /**
   * Durably add one page of vectors (already-held hashes are skipped). Throws
   * EmbeddingCacheCeilingError, writing nothing, if the page would cross the ceiling.
   */
  append(entries: readonly EmbeddingCacheEntry[]): number {
    const dims = this.header.dimensions;
    const fresh: EmbeddingCacheEntry[] = [];
    const inPage = new Set<string>();
    for (const entry of entries) {
      if (!isValidHash(entry.hash)) throw new EmbeddingCacheShardError("embedding cache hash must be a non-empty string of at most 512 characters");
      if (entry.vector.length !== dims) {
        throw new EmbeddingCacheShardError(`vector for ${entry.hash} has ${entry.vector.length} dimensions, cache expects ${dims}`);
      }
      if (this.index.has(entry.hash) || inPage.has(entry.hash)) continue;
      inPage.add(entry.hash);
      fresh.push(entry);
    }
    if (fresh.length === 0) return 0;
    if (this.index.size + fresh.length > this.maxVectors) {
      throw new EmbeddingCacheCeilingError(`adding ${fresh.length} vectors to ${this.index.size} would exceed the ${this.maxVectors}-vector cache ceiling`);
    }
    let { buffer, hashes, replaces } = this.openTail();
    let count = hashes.length;
    for (const entry of fresh) {
      if (count === EMBEDDING_CACHE_SHARD_VECTORS) {
        this.publishShard(hashes, buffer, replaces);
        replaces = undefined;
        hashes = [];
        count = 0;
      }
      buffer.set(entry.vector, count * dims);
      hashes.push(entry.hash);
      count += 1;
    }
    const tail = this.publishShard(hashes, buffer, replaces);
    this.tail = { shard: tail, data: buffer };
    this.writeManifest();
    return fresh.length;
  }

  /**
   * Publish the final generation: optionally advance `syncedAt` (a complete pass), repack
   * shards at least half dead, merge small shards, and remove orphans (caller holds the lock).
   */
  commit(options: { syncedAt?: string; removeOrphans?: boolean } = {}): void {
    if (options.syncedAt !== undefined) this.syncedAt = options.syncedAt;
    this.repack();
    this.writeManifest();
    if (options.removeOrphans !== false) this.removeOrphans();
  }

  private load(options: EmbeddingCacheWriterOptions): void {
    const manifest = readEmbeddingCacheManifest(this.cacheDir);
    if (manifest) this.generation = manifest.generation;
    if (manifest && !options.discardExisting && embeddingCacheHeadersMatch(manifest, this.header)) {
      this.syncedAt = manifest.syncedAt;
      if (manifest.legacySource) this.legacySource = { ...manifest.legacySource };
      for (const entry of manifest.shards) {
        let shard: ShardIndex;
        try {
          shard = readShardIndex(this.cacheDir, entry.file, this.header.dimensions, entry);
        } catch {
          this.corruptShards.push(entry.file);
          this.pendingDeletes.add(entry.file);
          continue;
        }
        this.adopt(shard, entry.dead);
      }
      return;
    }
    if (manifest) {
      // Header drift or an explicit replacement: the old generation is deleted on first publish.
      for (const entry of manifest.shards) this.pendingDeletes.add(entry.file);
      return;
    }
    if (options.recover === false || options.discardExisting) return;
    for (const file of this.listShardFiles()) {
      try {
        this.adopt(readShardIndex(this.cacheDir, file, this.header.dimensions));
        this.recoveredShards += 1;
      } catch {
        this.pendingDeletes.add(file);
      }
    }
  }

  private adopt(index: ShardIndex, dead?: readonly number[]): void {
    const shard: WriterShard = { ...index, dead: new Set(dead ?? []) };
    for (let slot = 0; slot < shard.count; slot += 1) {
      if (shard.dead.has(slot)) continue;
      const hash = shard.hashes[slot]!;
      if (this.index.has(hash)) shard.dead.add(slot); // duplicate (e.g. recovered twice): keep the first
      else this.index.set(hash, { shard, slot });
    }
    this.shards.push(shard);
  }

  private openTail(): { buffer: Float32Array; hashes: string[]; replaces: WriterShard | undefined } {
    const dims = this.header.dimensions;
    const last = this.shards[this.shards.length - 1];
    if (this.tail && this.tail.shard === last && last.dead.size === 0 && last.count < EMBEDDING_CACHE_SHARD_VECTORS) {
      return { buffer: this.tail.data, hashes: [...last.hashes], replaces: last };
    }
    const buffer = new Float32Array(EMBEDDING_CACHE_SHARD_VECTORS * dims);
    if (!last || last.count >= EMBEDDING_CACHE_SHARD_VECTORS) return { buffer, hashes: [], replaces: undefined };
    // Continue the partial last shard: copy its live slots into the page buffer (≤ one shard).
    let data: Float32Array;
    try {
      data = readShardData(this.cacheDir, last, dims);
    } catch {
      return { buffer, hashes: [], replaces: undefined };
    }
    const hashes: string[] = [];
    for (let slot = 0; slot < last.count; slot += 1) {
      if (last.dead.has(slot)) continue;
      buffer.set(data.subarray(slot * dims, (slot + 1) * dims), hashes.length * dims);
      hashes.push(last.hashes[slot]!);
    }
    return { buffer, hashes, replaces: last };
  }

  /** Write `hashes` (+ their slice of `buffer`) as a new shard, replacing `replaces` in place. */
  private publishShard(hashes: string[], buffer: Float32Array, replaces: WriterShard | undefined): WriterShard {
    const written = writeShardFile(this.cacheDir, this.header.dimensions, hashes, buffer);
    const shard: WriterShard = { ...written, dead: new Set() };
    if (replaces) {
      const position = this.shards.indexOf(replaces);
      if (position >= 0) this.shards[position] = shard;
      else this.shards.push(shard);
      this.pendingDeletes.add(replaces.file);
    } else {
      this.shards.push(shard);
    }
    for (let slot = 0; slot < shard.count; slot += 1) this.index.set(shard.hashes[slot]!, { shard, slot });
    return shard;
  }

  private repack(): void {
    const dims = this.header.dimensions;
    const small = EMBEDDING_CACHE_SHARD_VECTORS / 4;
    const live = (shard: WriterShard) => shard.count - shard.dead.size;
    const deadHeavy = this.shards.filter((shard) => shard.dead.size > 0 && shard.dead.size * 2 >= shard.count);
    const smallOnes = this.shards.filter((shard) => live(shard) < small && !deadHeavy.includes(shard));
    const candidates = [...deadHeavy, ...(smallOnes.length >= 2 || deadHeavy.length ? smallOnes : [])];
    if (candidates.length === 0) return;
    const removed = new Set(candidates);
    const keep = this.shards.filter((shard) => !removed.has(shard));
    const output = new Float32Array(EMBEDDING_CACHE_SHARD_VECTORS * dims);
    let hashes: string[] = [];
    const repacked: WriterShard[] = [];
    const flush = () => {
      if (!hashes.length) return;
      const written = writeShardFile(this.cacheDir, dims, hashes, output);
      repacked.push({ ...written, dead: new Set() });
      hashes = [];
    };
    for (const shard of candidates) {
      if (live(shard) > 0) {
        const data = readShardData(this.cacheDir, shard, dims);
        for (let slot = 0; slot < shard.count; slot += 1) {
          if (shard.dead.has(slot)) continue;
          output.set(data.subarray(slot * dims, (slot + 1) * dims), hashes.length * dims);
          hashes.push(shard.hashes[slot]!);
          if (hashes.length === EMBEDDING_CACHE_SHARD_VECTORS) flush();
        }
      }
      this.pendingDeletes.add(shard.file);
    }
    flush();
    this.shards = [...keep, ...repacked];
    for (const shard of repacked) {
      for (let slot = 0; slot < shard.count; slot += 1) this.index.set(shard.hashes[slot]!, { shard, slot });
    }
    this.tail = undefined;
  }

  private writeManifest(): void {
    const survivors: WriterShard[] = [];
    for (const shard of this.shards) {
      if (shard.count - shard.dead.size > 0) survivors.push(shard);
      else this.pendingDeletes.add(shard.file);
    }
    this.shards = survivors;
    this.generation += 1;
    writeManifestFile(this.cacheDir, {
      ...this.header,
      format: EMBEDDING_CACHE_FORMAT,
      maxBytes: this.maxBytes,
      syncedAt: this.syncedAt,
      generation: this.generation,
      vectorCount: this.index.size,
      ...(this.legacySource ? { legacySource: this.legacySource } : {}),
      shards: survivors.map((shard) => ({
        file: shard.file,
        count: shard.count,
        bytes: shard.bytes,
        ...(shard.dead.size ? { dead: [...shard.dead].sort((a, b) => a - b) } : {})
      }))
    });
    // Only after the manifest swap: superseded shards are unreachable from the new generation.
    const referenced = new Set(survivors.map((shard) => shard.file));
    for (const file of this.pendingDeletes) {
      if (!referenced.has(file)) removeQuietly(join(embeddingCacheShardDir(this.cacheDir), file));
    }
    this.pendingDeletes.clear();
  }

  private listShardFiles(): string[] {
    try {
      return readdirSync(embeddingCacheShardDir(this.cacheDir)).filter((file) => SHARD_FILE_PATTERN.test(file));
    } catch {
      return [];
    }
  }

  private removeOrphans(): void {
    const referenced = new Set(this.shards.map((shard) => shard.file));
    let files: string[];
    try {
      files = readdirSync(embeddingCacheShardDir(this.cacheDir));
    } catch {
      return;
    }
    for (const file of files) {
      if (referenced.has(file)) continue;
      if (file.endsWith(SHARD_SUFFIX) || file.endsWith(".tmp")) removeQuietly(join(embeddingCacheShardDir(this.cacheDir), file));
    }
  }
}

// ---------------------------------------------------------------------------------------------
// Whole-cache compatibility helpers (fixtures, bench, diagnostics). They materialize every
// vector, so production paths never call them.
// ---------------------------------------------------------------------------------------------

/**
 * Materialize the cache as one object. Undefined for a missing/unreadable cache or one above the
 * byte ceiling (it would allocate proportionally to the cache). Test and diagnostic use only.
 */
export function loadEmbeddingCache(cacheDir: string): EmbeddingCacheFile | undefined {
  const manifest = readEmbeddingCacheManifest(cacheDir);
  if (!manifest) return undefined;
  let store: EmbeddingVectorStore;
  try {
    store = new EmbeddingVectorStore(cacheDir, manifest);
  } catch {
    return undefined;
  }
  try {
    const vectors: Record<string, number[]> = {};
    for (const hash of store.hashes()) {
      const vector = store.get(hash);
      if (vector) vectors[hash] = Array.from(vector);
    }
    return { ...headerOf(manifest), syncedAt: manifest.syncedAt, vectors };
  } finally {
    store.retire();
  }
}

// Load the cache iff it was written under the SAME header; otherwise return an empty cache
// carrying the requested header (discard + re-pull on a provider/model/version/dims change,
// ADR §4.3). The epoch syncedAt makes any freshness gate treat it as stale ⇒ sync now.
export function loadEmbeddingCacheForHeader(cacheDir: string, header: EmbeddingCacheHeader): EmbeddingCacheFile {
  const existing = loadEmbeddingCache(cacheDir);
  if (existing && embeddingCacheHeadersMatch(existing, header)) return existing;
  return { ...header, syncedAt: new Date(0).toISOString(), vectors: {} };
}

/**
 * Replace the whole cache with `file` (fixtures, bench). Vectors shorter than the header's
 * dimensions are zero-padded (the cosine reads the common prefix, so scores are unchanged);
 * longer ones are rejected. Not serialized against a concurrent daemon pass — callers own the dir.
 */
export function writeEmbeddingCache(cacheDir: string, file: EmbeddingCacheFile): void {
  const writer = EmbeddingCacheWriter.open(cacheDir, file, { discardExisting: true, maxBytes: Number.MAX_SAFE_INTEGER });
  const dims = file.dimensions;
  let page: EmbeddingCacheEntry[] = [];
  for (const [hash, vector] of Object.entries(file.vectors)) {
    if (vector.length > dims) {
      throw new EmbeddingCacheShardError(`vector for ${hash} has ${vector.length} dimensions, cache expects ${dims}`);
    }
    const padded = new Float32Array(dims);
    padded.set(vector);
    page.push({ hash, vector: padded });
    if (page.length === EMBEDDING_CACHE_SHARD_VECTORS) {
      writer.append(page);
      page = [];
    }
  }
  if (page.length) writer.append(page);
  writer.commit({ syncedAt: file.syncedAt });
  // A legacy vectors.json is deliberately left alone: only the sync daemon may remove it (see
  // embedding-cache-legacy.ts), because a still-running pre-shard daemon re-downloads every vector
  // the moment it disappears.
}

export function heldEmbeddingHashes(file: Pick<EmbeddingCacheFile, "vectors">): Set<string> {
  return new Set(Object.keys(file.vectors));
}

// The hashes present remotely but missing locally — the incremental pull set (ADR §4.3).
// De-dupes remote so a hash shared by two rows is fetched once.
export function diffMissingEmbeddingHashes(local: ReadonlySet<string>, remote: Iterable<string>): string[] {
  const missing: string[] = [];
  const seen = new Set<string>();
  for (const hash of remote) {
    if (local.has(hash) || seen.has(hash)) continue;
    seen.add(hash);
    missing.push(hash);
  }
  return missing;
}

// Drop locally-held vectors whose hash is no longer remote (content changed or row deleted),
// bounding the cache to the current synced window. Returns a fresh vectors map.
export function pruneEmbeddingVectors(
  vectors: Record<string, number[]>,
  remoteHashes: ReadonlySet<string>
): Record<string, number[]> {
  const kept: Record<string, number[]> = {};
  for (const [hash, vector] of Object.entries(vectors)) {
    if (remoteHashes.has(hash)) kept[hash] = vector;
  }
  return kept;
}
