import { closeSync, existsSync, openSync, readSync, renameSync, statSync, unlinkSync } from "node:fs";
import {
  EMBEDDING_CACHE_SHARD_VECTORS,
  EmbeddingCacheCeilingError,
  EmbeddingCacheWriter,
  embeddingCacheCoversLegacyFile,
  embeddingCacheHeadersMatch,
  embeddingCacheMaxBytesFromEnv,
  legacyEmbeddingCachePath,
  readEmbeddingCacheManifest,
  type EmbeddingCacheEntry,
  type EmbeddingCacheHeader,
  type EmbeddingCacheLegacySource
} from "./embedding-cache.js";

// One-time migration of the legacy single-file cache (`embeddings/vectors.json`, one JSON object
// `{schemaVersion, provider, model, dimensions, inputVersion, syncedAt, vectors: {hash: [..]}}`)
// into the sharded format, in BOUNDED memory. The legacy file reached ~535 MB, a hair under V8's
// maximum string length, so it can never be read into one string again; this reader streams it in
// 1 MiB chunks, scans one token at a time, and hands the sharded writer one shard-sized page at a
// time. Peak memory is the chunk buffer plus two shard buffers (~13 MiB at 1536 dims), whatever
// the file size. A torn or truncated file keeps every complete vector before the defect (the
// daemon then pulls only what is missing); it never falls back to a full re-download.
//
// Who may remove the legacy file (review H1). A pre-shard daemon that is still running treats a
// missing vectors.json as an empty cache and re-downloads EVERY vector on each stale pass. So
// conversion never removes the source by default: any new-code pass (sync-tick, CLI) may convert,
// and the finished conversion is recorded in the manifest (`legacySource`: size + mtime). Only the
// sync daemon — which holds the singleton pidfile, so no pre-shard daemon can be alive beside it —
// passes `removeSource`, and it removes the file only once the manifest covers that exact file
// (converting first if it does not). A file that changed since (the old daemon rewrote it) or a
// killed conversion simply converts again, merging into the same generation; `append` skips every
// hash already held, so a resumed conversion writes only the remainder.
//
// Not on the hook's eager import graph: only the sync pass (and the barrel) reaches it.

const CHUNK_BYTES = 1 << 20;
const MAX_TOKEN_BYTES = 4096;
const MAX_NUMBER_BYTES = 64;
const MAX_SKIP_DEPTH = 64;
const DEFAULT_YIELD_EVERY = 256;
// 10^k is an exact double for k ≤ 22, so digits / 10^k is ONE correctly rounded division: the
// same double Number(token) produces, without allocating a string per float.
const POW10 = Array.from({ length: 23 }, (_, k) => 10 ** k);

export type LegacyEmbeddingMigrationStatus = "absent" | "superseded" | "migrated" | "partial" | "discarded";

export interface LegacyEmbeddingMigrationResult {
  status: LegacyEmbeddingMigrationStatus;
  /** Vectors written into the sharded cache by THIS call (a resumed conversion writes the rest). */
  vectors: number;
  /** Valid legacy vectors that the cache already held (a resumed or repeated conversion). */
  alreadyHeld: number;
  /** Legacy entries that were not a finite vector of the header's dimensions. */
  skipped: number;
  /** Bytes of the legacy file consumed by the streaming reader. */
  bytesRead: number;
  /** The legacy file is gone from its path (deleted, or quarantined when it was corrupt). */
  legacyRemoved: boolean;
  /** Where a corrupt legacy file was moved (its basename), when it was quarantined. */
  quarantinedAs?: string;
  syncedAt?: string;
  reason?: string;
}

export interface LegacyEmbeddingMigrationOptions {
  /** The current provider header. A legacy file written under another header is discarded. */
  expectedHeader?: EmbeddingCacheHeader;
  /** Read this file instead of `<cacheDir>/embeddings/vectors.json` (a dry run into a temp dir). */
  sourcePath?: string;
  /**
   * Remove the legacy file once the manifest covers it (a corrupt one is quarantined instead).
   * SYNC-DAEMON ONLY — see the header comment. Default false: every other caller converts and
   * leaves the file for pre-shard processes that may still be reading it.
   */
  removeSource?: boolean;
  /** Byte ceiling for the converted payload (defaults to SERAI_EMBEDDING_CACHE_MAX_BYTES). */
  maxBytes?: number;
  /** Vectors converted between event-loop yields (the daemon keeps serving its timers). */
  yieldEvery?: number;
}

class LegacyParseError extends Error {}

/** A pull tokenizer over a file descriptor that never holds more than one chunk (+ one token). */
class LegacyJsonReader {
  private readonly buffer = Buffer.allocUnsafe(CHUNK_BYTES + MAX_TOKEN_BYTES);
  private pos = 0;
  private end = 0;
  private filePos = 0;
  private eof = false;

  constructor(private readonly fd: number) {}

  get bytesConsumed(): number {
    return this.filePos - (this.end - this.pos);
  }

  private fill(min: number): void {
    if (this.end - this.pos >= min || this.eof) return;
    if (this.pos > 0) {
      this.buffer.copy(this.buffer, 0, this.pos, this.end);
      this.end -= this.pos;
      this.pos = 0;
    }
    while (this.end < min && !this.eof) {
      const read = readSync(this.fd, this.buffer, this.end, this.buffer.length - this.end, this.filePos);
      if (read <= 0) {
        this.eof = true;
        break;
      }
      this.end += read;
      this.filePos += read;
    }
  }

  private fail(message: string): never {
    throw new LegacyParseError(`legacy vector cache ${message} at byte ${this.bytesConsumed}`);
  }

  /** The next non-whitespace byte, not consumed; -1 at end of file. */
  peek(): number {
    for (;;) {
      if (this.pos >= this.end) {
        this.fill(1);
        if (this.pos >= this.end) return -1;
      }
      const c = this.buffer[this.pos]!;
      if (c === 0x20 || c === 0x0a || c === 0x0d || c === 0x09) {
        this.pos += 1;
        continue;
      }
      return c;
    }
  }

  take(): number {
    const c = this.peek();
    if (c < 0) this.fail("ended early");
    this.pos += 1;
    return c;
  }

  expect(byte: number, what: string): void {
    if (this.peek() !== byte) this.fail(`expected ${what}`);
    this.pos += 1;
  }

  readString(): string {
    if (this.peek() !== 0x22) this.fail("expected a string");
    this.fill(MAX_TOKEN_BYTES);
    const start = this.pos + 1;
    const limit = Math.min(this.end, start + MAX_TOKEN_BYTES);
    let escaped = false;
    let i = start;
    for (; i < limit; i += 1) {
      const c = this.buffer[i]!;
      if (c === 0x5c) {
        escaped = true;
        i += 1;
        continue;
      }
      if (c === 0x22) break;
      if (c < 0x20) this.fail("has a control character in a string");
    }
    if (i >= limit) this.fail("has an unterminated or oversized string");
    let value: string;
    if (escaped) {
      try {
        value = JSON.parse(this.buffer.toString("utf8", start - 1, i + 1)) as string;
      } catch {
        this.fail("has an invalid string escape");
      }
    } else {
      value = this.buffer.toString("utf8", start, i);
    }
    this.pos = i + 1;
    return value;
  }

  readNumber(): number {
    this.peek();
    this.fill(MAX_NUMBER_BYTES);
    const buffer = this.buffer;
    const start = this.pos;
    const limit = Math.min(this.end, start + MAX_NUMBER_BYTES);
    let i = start;
    let negative = false;
    if (buffer[i] === 0x2d) {
      negative = true;
      i += 1;
    }
    let mantissa = 0;
    let significant = 0;
    let digits = 0;
    let fraction = 0;
    let sawDot = false;
    let simple = true;
    for (; i < limit; i += 1) {
      const c = buffer[i]!;
      if (c >= 0x30 && c <= 0x39) {
        digits += 1;
        if (mantissa !== 0 || c !== 0x30) significant += 1;
        mantissa = mantissa * 10 + (c - 0x30);
        if (sawDot) fraction += 1;
      } else if (c === 0x2e && !sawDot) {
        sawDot = true;
      } else if (c === 0x65 || c === 0x45 || c === 0x2b || c === 0x2d || c === 0x2e) {
        simple = false;
      } else {
        break;
      }
    }
    if (i === limit && limit - start === MAX_NUMBER_BYTES) this.fail("has an oversized number");
    if (digits === 0) this.fail("has a malformed number");
    this.pos = i;
    if (simple && significant <= 15 && fraction < POW10.length) {
      const value = mantissa / POW10[fraction]!;
      return negative ? -value : value;
    }
    const value = Number(buffer.toString("latin1", start, i));
    if (Number.isNaN(value)) this.fail("has a malformed number");
    return value;
  }

  private readLiteral(): void {
    this.fill(5);
    const c = this.buffer[this.pos];
    const word = c === 0x74 ? "true" : c === 0x66 ? "false" : c === 0x6e ? "null" : undefined;
    if (!word || this.buffer.toString("latin1", this.pos, this.pos + word.length) !== word) this.fail("has an invalid literal");
    this.pos += word.length;
  }

  skipValue(depth = 0): void {
    if (depth > MAX_SKIP_DEPTH) this.fail("nests too deeply");
    const c = this.peek();
    if (c === 0x22) {
      this.readString();
      return;
    }
    if (c === 0x7b || c === 0x5b) {
      const close = c === 0x7b ? 0x7d : 0x5d;
      this.pos += 1;
      if (this.peek() === close) {
        this.pos += 1;
        return;
      }
      for (;;) {
        if (c === 0x7b) {
          this.readString();
          this.expect(0x3a, "':'");
        }
        this.skipValue(depth + 1);
        const next = this.take();
        if (next === 0x2c) continue;
        if (next === close) return;
        this.fail("has an unterminated container");
      }
    }
    if (c === 0x74 || c === 0x66 || c === 0x6e) {
      this.readLiteral();
      return;
    }
    if (c < 0) this.fail("ended early");
    this.readNumber();
  }

  /** Read one `[n, n, …]` into `target`; true iff it held exactly target.length finite floats. */
  readVectorInto(target: Float32Array): boolean {
    if (this.peek() !== 0x5b) {
      this.skipValue();
      return false;
    }
    this.pos += 1;
    if (this.peek() === 0x5d) {
      this.pos += 1;
      return false;
    }
    let count = 0;
    let valid = true;
    for (;;) {
      const c = this.peek();
      if (c === 0x2d || (c >= 0x30 && c <= 0x39)) {
        const value = this.readNumber();
        if (count < target.length) {
          target[count] = value;
          if (!Number.isFinite(target[count]!)) valid = false;
        } else {
          valid = false;
        }
      } else {
        this.skipValue(1);
        valid = false;
      }
      count += 1;
      const next = this.take();
      if (next === 0x2c) continue;
      if (next === 0x5d) break;
      this.fail("has an unterminated vector");
    }
    return valid && count === target.length;
  }
}

const HEADER_STRING_KEYS = new Set(["provider", "model", "inputVersion", "syncedAt"]);
const HEADER_NUMBER_KEYS = new Set(["schemaVersion", "dimensions"]);

function headerFrom(scalars: Map<string, string | number>): EmbeddingCacheHeader | undefined {
  const schemaVersion = scalars.get("schemaVersion");
  const provider = scalars.get("provider");
  const model = scalars.get("model");
  const dimensions = scalars.get("dimensions");
  const inputVersion = scalars.get("inputVersion");
  if (typeof schemaVersion !== "number" || typeof provider !== "string" || typeof model !== "string") return undefined;
  if (typeof dimensions !== "number" || !Number.isInteger(dimensions) || dimensions < 1) return undefined;
  if (typeof inputVersion !== "string") return undefined;
  return { schemaVersion, provider, model, dimensions, inputVersion };
}

function removeFile(path: string): boolean {
  try {
    unlinkSync(path);
  } catch {
    return !existsSync(path);
  }
  return true;
}

const QUARANTINE_SUFFIX = ".corrupt";

/** Move a corrupt legacy file aside (one slot, replaced on the next quarantine) instead of deleting it. */
function quarantineFile(path: string): string | undefined {
  try {
    renameSync(path, `${path}${QUARANTINE_SUFFIX}`);
    return `${path.slice(path.lastIndexOf("/") + 1)}${QUARANTINE_SUFFIX}`;
  } catch {
    return undefined;
  }
}

function laterIso(a: string, b: string | undefined): string {
  if (b === undefined || !Number.isFinite(Date.parse(b))) return a;
  return Date.parse(b) > Date.parse(a) ? b : a;
}

function yieldToEventLoop(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

/**
 * Convert the legacy `vectors.json` into the sharded format with bounded memory. A cache whose
 * manifest already covers this exact file is `superseded` (nothing is re-read). A cache that holds
 * part of it (a killed conversion, or a file the old daemon rewrote) is resumed in place. The source
 * is removed only with `removeSource` (the sync daemon), and only once the manifest covers it.
 */
export async function migrateLegacyEmbeddingCache(
  cacheDir: string,
  options: LegacyEmbeddingMigrationOptions = {}
): Promise<LegacyEmbeddingMigrationResult> {
  const sourcePath = options.sourcePath ?? legacyEmbeddingCachePath(cacheDir);
  const removeSource = options.removeSource === true;
  const base = { vectors: 0, alreadyHeld: 0, skipped: 0, bytesRead: 0, legacyRemoved: false };
  let source: { size: number; mtimeMs: number };
  try {
    const stat = statSync(sourcePath);
    source = { size: stat.size, mtimeMs: stat.mtimeMs };
  } catch {
    return { status: "absent", ...base };
  }
  const existing = readEmbeddingCacheManifest(cacheDir);
  const existingUsable = existing && (!options.expectedHeader || embeddingCacheHeadersMatch(existing, options.expectedHeader));
  if (existingUsable && embeddingCacheCoversLegacyFile(existing, source)) {
    // Already converted: the daemon removes it without reading it again; anyone else leaves it.
    if (!removeSource) return { status: "superseded", ...base };
    if (existing.legacySource?.status === "corrupt") {
      const quarantinedAs = quarantineFile(sourcePath);
      return { status: "superseded", ...base, legacyRemoved: quarantinedAs !== undefined, ...(quarantinedAs ? { quarantinedAs } : {}) };
    }
    return { status: "superseded", ...base, legacyRemoved: removeFile(sourcePath) };
  }

  const maxBytes = options.maxBytes ?? embeddingCacheMaxBytesFromEnv();
  const yieldEvery = Math.max(1, Math.floor(options.yieldEvery ?? DEFAULT_YIELD_EVERY));
  const scalars = new Map<string, string | number>();
  let writer: EmbeddingCacheWriter | undefined;
  let status: LegacyEmbeddingMigrationStatus = "migrated";
  let reason: string | undefined;
  let corrupt = false;
  let vectors = 0;
  let alreadyHeld = 0;
  let skipped = 0;
  let bytesRead = 0;
  const fd = openSync(sourcePath, "r");
  const reader = new LegacyJsonReader(fd);
  let page: EmbeddingCacheEntry[] = [];
  const flush = () => {
    if (!writer || page.length === 0) return;
    const added = writer.append(page);
    alreadyHeld += page.length - added;
    vectors += added;
    page = [];
  };
  try {
    reader.expect(0x7b, "'{'");
    let more = reader.peek() !== 0x7d;
    if (!more) reader.take();
    while (more) {
      const key = reader.readString();
      reader.expect(0x3a, "':'");
      if (key === "vectors" && !writer && status === "migrated") {
        const header = headerFrom(scalars);
        if (!header) {
          status = "discarded";
          reason = "legacy header fields must precede its vectors";
          break;
        }
        if (options.expectedHeader && !embeddingCacheHeadersMatch(header, options.expectedHeader)) {
          status = "discarded";
          reason = "legacy cache was written under a different provider/model/dimensions/version";
          break;
        }
        // Merge into a same-header generation (resume); a different-header one is discarded.
        writer = EmbeddingCacheWriter.open(cacheDir, header, { maxBytes });
        const scratch = new Float32Array(header.dimensions);
        reader.expect(0x7b, "'{'");
        let entries = reader.peek() !== 0x7d;
        if (!entries) reader.take();
        let sinceYield = 0;
        while (entries) {
          const hash = reader.readString();
          reader.expect(0x3a, "':'");
          if (reader.readVectorInto(scratch) && hash.length > 0 && hash.length <= 512) {
            page.push({ hash, vector: Float32Array.from(scratch) });
            if (page.length === EMBEDDING_CACHE_SHARD_VECTORS) flush();
          } else {
            skipped += 1;
          }
          const next = reader.take();
          if (next === 0x7d) entries = false;
          else if (next !== 0x2c) throw new LegacyParseError("legacy vector cache has an unterminated vectors object");
          sinceYield += 1;
          if (sinceYield >= yieldEvery) {
            sinceYield = 0;
            await yieldToEventLoop();
          }
        }
      } else if (HEADER_STRING_KEYS.has(key) && reader.peek() === 0x22) {
        scalars.set(key, reader.readString());
      } else if (HEADER_NUMBER_KEYS.has(key) && (reader.peek() === 0x2d || (reader.peek() >= 0x30 && reader.peek() <= 0x39))) {
        scalars.set(key, reader.readNumber());
      } else {
        reader.skipValue();
      }
      const next = reader.take();
      if (next === 0x7d) more = false;
      else if (next !== 0x2c) throw new LegacyParseError("legacy vector cache has an unterminated top-level object");
    }
    flush();
  } catch (error) {
    if (error instanceof EmbeddingCacheCeilingError) {
      status = "partial";
      reason = error.message;
    } else if (error instanceof LegacyParseError) {
      // Keep every complete vector before the defect; the next pass pulls only what is missing.
      try {
        flush();
      } catch (flushError) {
        if (!(flushError instanceof EmbeddingCacheCeilingError)) throw flushError;
      }
      status = writer ? "partial" : "discarded";
      reason = error.message;
      corrupt = true;
    } else {
      throw error;
    }
  } finally {
    bytesRead = reader.bytesConsumed;
    closeSync(fd);
  }

  let syncedAt: string | undefined;
  if (writer) {
    const legacySyncedAt = scalars.get("syncedAt");
    // A completed conversion is as fresh as the newer of the two generations it unites; a partial
    // one keeps whatever freshness the target already had (epoch for a first conversion), so the
    // next pass fills the gap (incrementally) before any reader ranks on it.
    syncedAt = status === "migrated"
      ? laterIso(writer.currentSyncedAt, typeof legacySyncedAt === "string" ? legacySyncedAt : undefined)
      : writer.currentSyncedAt;
    const record: EmbeddingCacheLegacySource = {
      bytes: source.size,
      mtimeMs: Math.trunc(source.mtimeMs),
      status: corrupt ? "corrupt" : status === "migrated" ? "migrated" : "partial",
      vectors: vectors + alreadyHeld
    };
    writer.recordLegacySource(record);
    writer.commit({ syncedAt });
  }
  let legacyRemoved = false;
  let quarantinedAs: string | undefined;
  if (removeSource) {
    if (corrupt) {
      quarantinedAs = quarantineFile(sourcePath);
      legacyRemoved = quarantinedAs !== undefined;
    } else {
      legacyRemoved = removeFile(sourcePath);
    }
  }
  if (!bytesRead) bytesRead = source.size;
  return {
    status,
    vectors,
    alreadyHeld,
    skipped,
    bytesRead,
    legacyRemoved,
    ...(quarantinedAs ? { quarantinedAs } : {}),
    ...(syncedAt ? { syncedAt } : {}),
    ...(reason ? { reason } : {})
  };
}
