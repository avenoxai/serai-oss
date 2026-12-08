import { createHash } from "node:crypto";
import { closeSync, lstatSync, mkdirSync, openSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, resolve } from "node:path";
import type BetterSqlite3 from "better-sqlite3";
import { sha256, stableJson } from "../receipt.js";

/** A supplied vector is comparable only inside this exact embedding space. No provider runs here. */
export interface LocalDocumentEmbeddingSpace {
  provider: string;
  model: string;
  dimensions: number;
  inputVersion: string;
}

export interface LocalDocumentQueryEmbedding extends LocalDocumentEmbeddingSpace {
  vector: readonly number[];
}

/** Content-addressed lineage from the existing embedding_docs / embedding_repo_chunks rows. */
export interface LocalDocumentEmbedding extends LocalDocumentQueryEmbedding {
  workspaceId: string;
  projectId?: string;
  documentId: string;
  retrievalRecordId: string;
  embeddingInputHash: string;
}

export interface LocalDocumentIndexOptions {
  /** A digest of the actual source file identity, genesis and seed; never just the empty seed. */
  sourceIdentity: string;
  tables?: number;
  bits?: number;
}

export interface LocalDocumentIndexSearchOptions {
  workspaceId: string;
  projectId?: string;
  queryEmbedding: LocalDocumentQueryEmbedding;
  candidateLimit?: number;
  postingLimit?: number;
  bucketLimit?: number;
}

export interface LocalDocumentIndexCandidate extends Omit<LocalDocumentEmbedding, "vector"> {
  cosine: number;
}

export interface LocalDocumentIndexSearchResult {
  candidates: LocalDocumentIndexCandidate[];
  /** These are operator diagnostics, not audience-filtered result counts. */
  work: { candidates: number; postings: number; probes: number; saturated: boolean };
}

export interface LocalDocumentIndexPruneInput { afterKey?: string; limit?: number }
export interface LocalDocumentIndexPruneResult { examined: number; removed: number; afterKey?: string; reachedEnd: boolean }

interface IndexManifest {
  version: 1;
  algorithm: "rademacher-lsh-v1";
  sourceIdentity: string;
  tables: number;
  bits: number;
}

interface StoredVector {
  key: string;
  lineage_json: string;
  vector: Buffer;
  payload_hash: string;
}

const require = createRequire(import.meta.url);
const APPLICATION_ID = 0x53444c49;
const MAX_DIMENSIONS = 4096;
const MAX_LINEAGE_BYTES = 65_536;
// octet_length(column) uses SQLite's stored length metadata without loading large values;
// length(CAST(TEXT AS BLOB)) still materializes native TEXT, and length(TEXT) stops at NUL.
const STORED_VECTOR_COLUMNS = `
  CASE WHEN octet_length(key)=64 THEN key END AS key,
  CASE WHEN octet_length(lineage_json)<=${MAX_LINEAGE_BYTES} THEN lineage_json END AS lineage_json,
  CASE WHEN octet_length(vector)<=${MAX_DIMENSIONS * 4} THEN vector END AS vector,
  CASE WHEN octet_length(payload_hash)=64 THEN payload_hash END AS payload_hash`;
export const LOCAL_DOCUMENT_INDEX_BATCH_LIMIT = 256;
const DEFAULT_CANDIDATE_LIMIT = 512;
const DEFAULT_POSTING_LIMIT = 4096;

function integer(value: number, minimum: number, maximum: number, name: string): number {
  if (!Number.isSafeInteger(value) || value < minimum || value > maximum) {
    throw new Error(`${name} must be an integer between ${minimum} and ${maximum}.`);
  }
  return value;
}

function boundedText(value: unknown, name: string): asserts value is string {
  if (typeof value !== "string" || !value.trim() || value.length > 1024) {
    throw new Error(`Local document ${name} must be a non-empty string of at most 1024 characters.`);
  }
}

export function localDocumentEmbeddingSpaceId(space: LocalDocumentEmbeddingSpace): string {
  boundedText(space.provider, "embedding provider");
  boundedText(space.model, "embedding model");
  boundedText(space.inputVersion, "embedding input version");
  integer(space.dimensions, 1, MAX_DIMENSIONS, "Embedding dimensions");
  return sha256({ provider: space.provider, model: space.model, dimensions: space.dimensions, inputVersion: space.inputVersion });
}

function normalizeVector(vector: readonly number[], dimensions: number): Float32Array {
  if (!Array.isArray(vector) || vector.length !== dimensions) throw new Error("Local document vector dimensions do not match their embedding space.");
  let maximum = 0;
  for (const value of vector) {
    if (typeof value !== "number" || !Number.isFinite(value)) throw new Error("Local document vector contains a non-finite value.");
    maximum = Math.max(maximum, Math.abs(value));
  }
  if (maximum === 0) throw new Error("Local document vector must have non-zero magnitude.");
  // Scaling first also supports finite vectors whose naive sum-of-squares would overflow.
  let squared = 0;
  for (const value of vector) squared += (value / maximum) ** 2;
  const norm = Math.sqrt(squared);
  return Float32Array.from(vector, value => (value / maximum) / norm);
}

function vectorBytes(vector: Float32Array): Buffer {
  const bytes = Buffer.allocUnsafe(vector.length * 4);
  vector.forEach((value, index) => bytes.writeFloatLE(value, index * 4));
  return bytes;
}

function payloadHash(lineageJson: string, bytes: Buffer): string {
  return createHash("sha256").update(lineageJson).update("\n").update(bytes).digest("hex");
}

function lineageOf(record: LocalDocumentEmbedding): Omit<LocalDocumentEmbedding, "vector"> {
  for (const [name, value] of Object.entries({ workspaceId: record.workspaceId, documentId: record.documentId, retrievalRecordId: record.retrievalRecordId })) boundedText(value, name);
  if (record.projectId !== undefined) boundedText(record.projectId, "projectId");
  if (!/^[0-9a-f]{64}$/.test(record.embeddingInputHash)) throw new Error("Local document embedding input hash is invalid.");
  localDocumentEmbeddingSpaceId(record);
  return {
    provider: record.provider, model: record.model, dimensions: record.dimensions, inputVersion: record.inputVersion,
    workspaceId: record.workspaceId, ...(record.projectId ? { projectId: record.projectId } : {}),
    documentId: record.documentId, retrievalRecordId: record.retrievalRecordId, embeddingInputHash: record.embeddingInputHash
  };
}

function entryKey(record: Omit<LocalDocumentEmbedding, "vector">): string {
  return sha256([localDocumentEmbeddingSpaceId(record), record.workspaceId, record.projectId ?? "", record.retrievalRecordId]);
}

/** Archive intake may classify malformed optional embeddings before publishing its valid rows. */
export function validateLocalDocumentEmbedding(record: LocalDocumentEmbedding): void {
  lineageOf(record);
  normalizeVector(record.vector, record.dimensions);
}

function verifiedLineage(stored: StoredVector | undefined): Omit<LocalDocumentEmbedding, "vector"> {
  if (!stored || typeof stored.key !== "string" || !/^[0-9a-f]{64}$/.test(stored.key)
    || typeof stored.lineage_json !== "string" || !Buffer.isBuffer(stored.vector)
    || typeof stored.payload_hash !== "string" || !/^[0-9a-f]{64}$/.test(stored.payload_hash)
    || payloadHash(stored.lineage_json, stored.vector) !== stored.payload_hash) {
    throw new Error("Local document index vector failed bounded integrity verification; rebuild the sidecar.");
  }
  const lineage = lineageOf({ ...JSON.parse(stored.lineage_json), vector: [] } as LocalDocumentEmbedding);
  if (stableJson(lineage) !== stored.lineage_json || entryKey(lineage) !== stored.key || stored.vector.length !== lineage.dimensions * 4) {
    throw new Error("Local document index lineage failed integrity verification; rebuild the sidecar.");
  }
  return lineage;
}

/**
 * Rebuildable, single-host ANN sidecar. Every lookup has SQL LIMITs on indexed posting ranges,
 * including adversarial all-collision buckets. Updates replace one vector and a fixed number
 * of postings in one SQLite transaction. This file is never a HubStore or a source of authority.
 */
export class LocalDocumentIndex {
  readonly path: string;
  readonly sourceIdentity: string;
  private readonly database: BetterSqlite3.Database;
  private readonly manifest: IndexManifest;
  private readonly planes = new Map<string, Int8Array>();

  constructor(path: string, options: LocalDocumentIndexOptions) {
    if (!/^[0-9a-f]{64}$/.test(options.sourceIdentity)) throw new Error("Local document index requires an exact source identity digest.");
    this.path = resolve(path);
    this.sourceIdentity = options.sourceIdentity;
    mkdirSync(dirname(this.path), { recursive: true, mode: 0o700 });
    try {
      const fd = openSync(this.path, "wx", 0o600);
      closeSync(fd);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      if (!lstatSync(this.path).isFile()) throw new Error("Local document index must be a regular file, not a symbolic link or directory.");
    }
    const Sqlite = require("better-sqlite3") as typeof BetterSqlite3;
    this.database = new Sqlite(this.path);
    try {
      this.database.pragma("busy_timeout = 5000");
      const appId = this.database.pragma("application_id", { simple: true });
      const occupied = this.database.prepare("SELECT 1 FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' LIMIT 1").get();
      if (appId !== APPLICATION_ID && (appId !== 0 || occupied)) throw new Error("Refusing to use a hub database or unrelated SQLite file as a document index.");
      this.database.pragma("journal_mode = WAL");
      this.database.pragma("synchronous = FULL");
      this.database.pragma("foreign_keys = ON");
      this.manifest = this.database.transaction(() => {
        this.database.exec(`
          CREATE TABLE IF NOT EXISTS local_document_index_manifest (singleton INTEGER PRIMARY KEY CHECK(singleton=1), payload TEXT NOT NULL, hash TEXT NOT NULL) STRICT;
          CREATE TABLE IF NOT EXISTS local_document_vectors (
            key TEXT PRIMARY KEY, space_id TEXT NOT NULL, workspace_id TEXT NOT NULL, project_key TEXT NOT NULL,
            document_id TEXT NOT NULL, lineage_json TEXT NOT NULL CHECK(json_valid(lineage_json)), vector BLOB NOT NULL, payload_hash TEXT NOT NULL
          ) STRICT;
          CREATE TABLE IF NOT EXISTS local_document_postings (
            space_id TEXT NOT NULL, workspace_id TEXT NOT NULL, project_key TEXT NOT NULL, table_no INTEGER NOT NULL, bucket INTEGER NOT NULL,
            sample_key TEXT NOT NULL, entry_key TEXT NOT NULL REFERENCES local_document_vectors(key) ON DELETE CASCADE,
            PRIMARY KEY(space_id, workspace_id, project_key, table_no, bucket, sample_key, entry_key)
          ) WITHOUT ROWID, STRICT;
          CREATE INDEX IF NOT EXISTS local_document_postings_entry ON local_document_postings(entry_key);
        `);
        const existing = this.database.prepare("SELECT CASE WHEN octet_length(payload)<=16384 THEN payload END AS payload, CASE WHEN octet_length(hash)=64 THEN hash END AS hash FROM local_document_index_manifest WHERE singleton=1").get() as { payload: string; hash: string } | undefined;
        if (existing) {
          if (typeof existing.payload !== "string" || typeof existing.hash !== "string") throw new Error("Local document index manifest exceeds its integrity bounds; rebuild in a new sidecar file.");
          const manifest = JSON.parse(existing.payload) as IndexManifest;
          if (this.database.pragma("user_version", { simple: true }) !== 1 || sha256(manifest) !== existing.hash || manifest.version !== 1 || manifest.algorithm !== "rademacher-lsh-v1" || manifest.sourceIdentity !== options.sourceIdentity) {
            throw new Error("Local document index identity/format mismatch; rebuild in a new sidecar file.");
          }
          integer(manifest.tables, 4, 24, "LSH table count");
          integer(manifest.bits, 4, 20, "LSH bit count");
          if ((options.tables !== undefined && options.tables !== manifest.tables) || (options.bits !== undefined && options.bits !== manifest.bits)) throw new Error("Local document index algorithm parameters differ; rebuild in a new sidecar file.");
          return manifest;
        }
        if (this.database.prepare("SELECT 1 FROM local_document_vectors LIMIT 1").get()) throw new Error("Local document index has vectors without its manifest.");
        const manifest: IndexManifest = {
          version: 1, algorithm: "rademacher-lsh-v1", sourceIdentity: options.sourceIdentity,
          tables: integer(options.tables ?? 12, 4, 24, "LSH table count"), bits: integer(options.bits ?? 12, 4, 20, "LSH bit count")
        };
        this.database.prepare("INSERT INTO local_document_index_manifest VALUES (1, ?, ?)").run(stableJson(manifest), sha256(manifest));
        this.database.pragma(`application_id = ${APPLICATION_ID}`);
        this.database.pragma("user_version = 1");
        return manifest;
      }).immediate();
    } catch (error) {
      this.database.close();
      throw error;
    }
  }

  close(): void { this.database.close(); }

  private hyperplanes(space: LocalDocumentEmbeddingSpace): Int8Array {
    const key = localDocumentEmbeddingSpaceId(space);
    const existing = this.planes.get(key);
    if (existing) return existing;
    // Bound process memory even when an operator indexes many unrelated embedding spaces.
    if (this.planes.size >= 4) this.planes.delete(this.planes.keys().next().value!);
    let state = Number.parseInt(key.slice(0, 8), 16) || 1;
    const values = new Int8Array(this.manifest.tables * this.manifest.bits * space.dimensions);
    for (let index = 0; index < values.length; index++) {
      state ^= state << 13; state ^= state >>> 17; state ^= state << 5;
      values[index] = (state & 1) === 0 ? -1 : 1;
    }
    this.planes.set(key, values);
    return values;
  }

  private signatures(space: LocalDocumentEmbeddingSpace, vector: Float32Array): { bucket: number; margins: number[] }[] {
    const planes = this.hyperplanes(space);
    return Array.from({ length: this.manifest.tables }, (_, table) => {
      let bucket = 0;
      const margins: number[] = [];
      for (let bit = 0; bit < this.manifest.bits; bit++) {
        const start = (table * this.manifest.bits + bit) * space.dimensions;
        let projection = 0;
        for (let dimension = 0; dimension < space.dimensions; dimension++) projection += vector[dimension]! * planes[start + dimension]!;
        if (projection >= 0) bucket |= 1 << bit;
        margins.push(Math.abs(projection));
      }
      return { bucket, margins };
    });
  }

  upsertBatch(records: readonly LocalDocumentEmbedding[]): { updated: number } {
    integer(records.length, 0, LOCAL_DOCUMENT_INDEX_BATCH_LIMIT, "Local document update batch size");
    const prepared = records.map(record => {
      const lineage = lineageOf(record);
      const vector = normalizeVector(record.vector, record.dimensions);
      const json = stableJson(lineage);
      const bytes = vectorBytes(vector);
      return { lineage, json, bytes, hash: payloadHash(json, bytes), key: entryKey(lineage), space: localDocumentEmbeddingSpaceId(lineage), signatures: this.signatures(lineage, vector) };
    });
    const remove = this.database.prepare("DELETE FROM local_document_vectors WHERE key=?");
    const insert = this.database.prepare("INSERT INTO local_document_vectors VALUES (?, ?, ?, ?, ?, ?, ?, ?)");
    const posting = this.database.prepare("INSERT INTO local_document_postings VALUES (?, ?, ?, ?, ?, ?, ?)");
    this.database.transaction(() => {
      for (const item of prepared) {
        remove.run(item.key);
        insert.run(item.key, item.space, item.lineage.workspaceId, item.lineage.projectId ?? "", item.lineage.documentId, item.json, item.bytes, item.hash);
        item.signatures.forEach((signature, table) => {
          posting.run(item.space, item.lineage.workspaceId, item.lineage.projectId ?? "", table, signature.bucket, sha256([table, item.key]), item.key);
        });
      }
    }).immediate();
    return { updated: prepared.length };
  }

  removeBatch(records: readonly Omit<LocalDocumentEmbedding, "vector">[]): { removed: number } {
    integer(records.length, 0, LOCAL_DOCUMENT_INDEX_BATCH_LIMIT, "Local document removal batch size");
    const keys = records.map(record => entryKey(lineageOf({ ...record, vector: [] })));
    const remove = this.database.prepare("DELETE FROM local_document_vectors WHERE key=?");
    return this.database.transaction(() => {
      let removed = 0;
      for (const key of keys) removed += remove.run(key).changes;
      return { removed };
    }).immediate();
  }

  /** Bounded cursor GC keeps obsolete revisions from consuming an ANN candidate budget. */
  pruneBatch(isCurrent: (record: Omit<LocalDocumentEmbedding, "vector">) => boolean, input: LocalDocumentIndexPruneInput = {}): LocalDocumentIndexPruneResult {
    const limit = integer(input.limit ?? LOCAL_DOCUMENT_INDEX_BATCH_LIMIT, 1, LOCAL_DOCUMENT_INDEX_BATCH_LIMIT, "Local document prune batch size");
    if (input.afterKey !== undefined && !/^[0-9a-f]{64}$/.test(input.afterKey)) throw new Error("Invalid local document prune cursor.");
    return this.database.transaction(() => {
      const rows = this.database.prepare(`SELECT ${STORED_VECTOR_COLUMNS} FROM local_document_vectors WHERE key>? ORDER BY local_document_vectors.key LIMIT ?`).all(input.afterKey ?? "", limit) as StoredVector[];
      const remove = this.database.prepare("DELETE FROM local_document_vectors WHERE key=?");
      let removed = 0;
      for (const row of rows) {
        const lineage = verifiedLineage(row);
        if (!isCurrent(lineage)) removed += remove.run(row.key).changes;
      }
      return { examined: rows.length, removed, afterKey: rows.at(-1)?.key ?? input.afterKey, reachedEnd: rows.length < limit };
    }).immediate();
  }

  search(input: LocalDocumentIndexSearchOptions): LocalDocumentIndexSearchResult {
    boundedText(input.workspaceId, "workspaceId");
    if (input.projectId !== undefined) boundedText(input.projectId, "projectId");
    const spaceId = localDocumentEmbeddingSpaceId(input.queryEmbedding);
    const query = normalizeVector(input.queryEmbedding.vector, input.queryEmbedding.dimensions);
    const candidateLimit = integer(input.candidateLimit ?? DEFAULT_CANDIDATE_LIMIT, 1, 4096, "Local document candidate limit");
    const postingLimit = integer(input.postingLimit ?? DEFAULT_POSTING_LIMIT, 1, 65536, "Local document posting limit");
    const bucketLimit = integer(input.bucketLimit ?? 64, 1, 256, "Local document bucket limit");
    const signatures = this.signatures(input.queryEmbedding, query);
    const probes = signatures.map((signature, table) => ({ table, bucket: signature.bucket, margin: -1 }));
    signatures.forEach((signature, table) => signature.margins.forEach((margin, bit) => probes.push({ table, bucket: signature.bucket ^ (1 << bit), margin })));
    // Two-bit multiprobes improve moderate-cosine recall. The finite probe set and posting
    // budget still cap work when buckets are empty, skewed, or deliberately all identical.
    signatures.forEach((signature, table) => {
      for (let first = 0; first < this.manifest.bits; first++) {
        for (let second = first + 1; second < this.manifest.bits; second++) {
          probes.push({ table, bucket: signature.bucket ^ (1 << first) ^ (1 << second), margin: signature.margins[first]! + signature.margins[second]! });
        }
      }
    });
    probes.sort((left, right) => left.margin - right.margin || left.table - right.table || left.bucket - right.bucket);
    // Two exact ranges: workspace-global plus the selected project. Never a workspace-wide scan.
    const projectKeys = input.projectId ? ["", input.projectId] : [""];
    const readPosting = this.database.prepare("SELECT CASE WHEN octet_length(entry_key)=64 THEN entry_key END AS entry_key FROM local_document_postings WHERE space_id=? AND workspace_id=? AND project_key=? AND table_no=? AND bucket=? ORDER BY local_document_postings.sample_key, local_document_postings.entry_key LIMIT ?");
    const readVector = this.database.prepare(`SELECT ${STORED_VECTOR_COLUMNS} FROM local_document_vectors WHERE key=?`);
    // One read transaction keeps vector replacements/deletions coherent with their posting lists.
    return this.database.transaction(() => {
      const keys = new Set<string>();
      const work = { candidates: 0, postings: 0, probes: 0, saturated: false };
      probeLoop: for (const probe of probes) {
        for (const project of projectKeys) {
          const take = Math.min(bucketLimit, postingLimit - work.postings);
          if (take <= 0 || keys.size >= candidateLimit) { work.saturated = true; break probeLoop; }
          const rows = readPosting.all(spaceId, input.workspaceId, project, probe.table, probe.bucket, take) as { entry_key: string }[];
          work.probes++; work.postings += rows.length;
          if (rows.length === take) work.saturated = true;
          for (const row of rows) {
            if (typeof row.entry_key !== "string" || !/^[0-9a-f]{64}$/.test(row.entry_key)) throw new Error("Local document index posting failed bounded integrity verification; rebuild the sidecar.");
            keys.add(row.entry_key);
            if (keys.size >= candidateLimit) { work.saturated = true; break; }
          }
        }
      }
      const candidates: LocalDocumentIndexCandidate[] = [];
      for (const key of keys) {
        const stored = readVector.get(key) as StoredVector | undefined;
        const lineage = verifiedLineage(stored);
        if (localDocumentEmbeddingSpaceId(lineage) !== spaceId || lineage.workspaceId !== input.workspaceId || !projectKeys.includes(lineage.projectId ?? "") || stored!.vector.length !== query.length * 4) throw new Error("Local document index lineage failed integrity verification; rebuild the sidecar.");
        let dot = 0; let norm = 0;
        for (let dimension = 0; dimension < query.length; dimension++) {
          const value = stored!.vector.readFloatLE(dimension * 4);
          if (!Number.isFinite(value)) throw new Error("Local document index contains a non-finite stored vector.");
          dot += value * query[dimension]!; norm += value * value;
        }
        if (norm === 0) throw new Error("Local document index contains a zero stored vector.");
        candidates.push({ ...lineage, cosine: Math.max(-1, Math.min(1, dot / Math.sqrt(norm))) });
      }
      work.candidates = candidates.length;
      candidates.sort((left, right) => right.cosine - left.cosine ||
        (left.retrievalRecordId < right.retrievalRecordId ? -1 : left.retrievalRecordId > right.retrievalRecordId ? 1 : 0));
      return { candidates, work };
    })();
  }
}
