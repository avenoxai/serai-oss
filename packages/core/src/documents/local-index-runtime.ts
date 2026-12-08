import { realpathSync, statSync } from "node:fs";
import { GEMINI_EMBEDDING_INPUT_VERSION } from "../embedding.js";
import { sha256 } from "../receipt.js";
import { RRF_K } from "../retrieval/engine.js";
import { buildRetrievalDocumentEmbeddingRequest, retrievalEmbeddingInputHash } from "../retrieval/embedding-keys.js";
import type { SearchableRecord } from "../retrieval/records.js";
import { readImportManifest } from "../store/sqlite-import-base.js";
import type { SqliteDatabase } from "../store/sqlite-schema.js";
import type { DocumentChunk, DocumentRecord, DocumentRevision, HubDataset } from "../types.js";
import { documentChunkRetrievalRecordId } from "./embedding-keys.js";
import { canMutateDocument, canReadDocument, clampDocumentSearchMaxItems, createRetrievalReceipt, documentMatchesContextSource, inMutationScope, inScope } from "./internal.js";
import { LocalDocumentIndex, LOCAL_DOCUMENT_INDEX_BATCH_LIMIT, localDocumentEmbeddingSpaceId, validateLocalDocumentEmbedding, type LocalDocumentEmbedding, type LocalDocumentIndexOptions, type LocalDocumentIndexSearchOptions } from "./local-index.js";
import { applyDocumentSearchFacets, documentSearchHasFacets, parseFacetQuery } from "./queries.js";
import type { DocumentSearchResult, DocumentSemanticSearchInput } from "./types.js";

type DocumentRows = "documents" | "documentRevisions" | "documentChunks";
type DocumentRow = DocumentRecord | DocumentRevision | DocumentChunk;
const MAX_TAIL_ROWS_PER_READ = 4096;
const MAX_ARCHIVE_ROW_BYTES = 1_048_576;
const MAX_EMBEDDING_TEXT_CHARACTERS = 131_072;

/**
 * Positions, not cached row objects: every candidate is checked against the CURRENT array slot.
 * A same-length replacement, scope edit or deletion cannot turn a stale cached row into a hit.
 * Structural reshuffles can lose recall until explicit refresh; they can never widen visibility.
 * Initial binding/refresh is O(rows); reads only examine candidates plus a bounded appended tail.
 */
class LiveDocumentRows {
  private readonly positions = new Map<DocumentRows, Map<string, number>>();
  private readonly lengths = new Map<DocumentRows, number>();
  private readonly chunksByRecordId = new Map<string, number>();

  constructor(private readonly dataset: HubDataset) { this.refresh(); }

  refresh(): void {
    this.positions.clear(); this.lengths.clear(); this.chunksByRecordId.clear();
    for (const domain of ["documents", "documentRevisions", "documentChunks"] as const) {
      const positions = new Map<string, number>();
      this.dataset[domain].forEach((row, index) => { if (!positions.has(row.id)) positions.set(row.id, index); });
      this.positions.set(domain, positions);
      this.lengths.set(domain, this.dataset[domain].length);
    }
    this.dataset.documentChunks.forEach((chunk, index) => this.rememberCurrentChunk(chunk, index));
  }

  catchUpTail(): void {
    let remaining = MAX_TAIL_ROWS_PER_READ;
    for (const domain of ["documents", "documentRevisions", "documentChunks"] as const) {
      const rows = this.dataset[domain];
      const previous = this.lengths.get(domain)!;
      const end = Math.min(rows.length, previous + remaining);
      for (let index = previous; index < end; index++) {
        const row = rows[index]!;
        if (!this.positions.get(domain)!.has(row.id)) this.positions.get(domain)!.set(row.id, index);
        if (domain === "documentChunks") this.rememberCurrentChunk(row as DocumentChunk, index);
        remaining--;
      }
      // Never reset this downwards: removals/reshuffles do not prove any old cached position.
      this.lengths.set(domain, Math.max(previous, end));
      if (end < rows.length) throw new Error("Local document lookup has a large appended tail; refresh the local document index binding.");
    }
  }

  private get<T extends DocumentRow>(domain: DocumentRows, id: string): T | undefined {
    const position = this.positions.get(domain)!.get(id);
    const row = position === undefined ? undefined : this.dataset[domain][position];
    return row?.id === id ? row as T : undefined;
  }

  private rememberCurrentChunk(chunk: DocumentChunk, position: number): void {
    const document = this.get<DocumentRecord>("documents", chunk.documentId);
    if (document?.currentRevisionId === chunk.revisionId) this.chunksByRecordId.set(documentChunkRetrievalRecordId(chunk), position);
  }

  document(id: string): DocumentRecord | undefined { return this.get<DocumentRecord>("documents", id); }

  current(documentId: string, retrievalRecordId: string): { document: DocumentRecord; revision: DocumentRevision; chunk: DocumentChunk } | undefined {
    const document = this.get<DocumentRecord>("documents", documentId);
    if (!document || document.status !== "active") return undefined;
    const revision = this.get<DocumentRevision>("documentRevisions", document.currentRevisionId);
    if (!revision || revision.documentId !== document.id || revision.workspaceId !== document.workspaceId || revision.scope !== document.scope || (revision.projectId ?? "") !== (document.projectId ?? "")) return undefined;
    const position = this.chunksByRecordId.get(retrievalRecordId);
    const chunk = position === undefined ? undefined : this.dataset.documentChunks[position];
    if (!chunk || documentChunkRetrievalRecordId(chunk) !== retrievalRecordId || chunk.documentId !== document.id || chunk.revisionId !== revision.id || chunk.workspaceId !== document.workspaceId || chunk.scope !== document.scope || (chunk.projectId ?? "") !== (document.projectId ?? "")) return undefined;
    return { document, revision, chunk };
  }
}

/** The exact existing document embedding recipe, restricted to one live candidate. */
export function localDocumentEmbeddingInputHash(input: {
  document: DocumentRecord; revision: DocumentRevision; chunk: DocumentChunk;
  provider: string; model: string; dimensions: number; inputVersion: string;
}): string {
  if (input.inputVersion !== GEMINI_EMBEDDING_INPUT_VERSION) throw new Error("Unsupported local document embedding input version; retain the archived row until a compatible reader is available.");
  const { document, revision, chunk } = input;
  if (chunk.content.length + document.title.length + chunk.scopePath.length + chunk.semanticPath.length > MAX_EMBEDDING_TEXT_CHARACTERS) throw new Error("Local document embedding text exceeds the bounded lineage verification budget.");
  const record: SearchableRecord = {
    id: documentChunkRetrievalRecordId(chunk), resourceKind: "document", resourceId: document.id,
    workspaceId: document.workspaceId, projectId: document.projectId, scope: document.scope,
    sourceKind: document.kind === "code" ? "repo_code" : "docs", sourceId: chunk.id,
    title: `${document.title}#${chunk.chunkIndex + 1}`, content: chunk.content,
    createdAt: revision.createdAt, scopePath: chunk.scopePath, semanticPath: chunk.semanticPath
  };
  return retrievalEmbeddingInputHash({ ...buildRetrievalDocumentEmbeddingRequest(record), dimensions: input.dimensions }, input.provider, input.model);
}

/** Omission is an operator-level whole-file API; authenticated surfaces always supply this. */
export interface LocalDocumentMaintenanceScope { workspaceId: string; projectId?: string; actorId: string }

function maintenanceScopeHash(scope: LocalDocumentMaintenanceScope | undefined): string | undefined {
  if (scope === undefined) return undefined;
  for (const value of [scope.workspaceId, scope.actorId, ...(scope.projectId === undefined ? [] : [scope.projectId])]) {
    if (typeof value !== "string" || !value.trim() || value.length > 1024) throw new Error("Local document maintenance requires a valid workspace/project/actor scope.");
  }
  return sha256({ version: 1, workspaceId: scope.workspaceId, projectId: scope.projectId, actorId: scope.actorId });
}

export interface LocalDocumentPruneCursor { sourceIdentity: string; scopeHash?: string; afterKey?: string }
export interface LocalDocumentPruneBatchInput { limit?: number; cursor?: LocalDocumentPruneCursor; scope?: LocalDocumentMaintenanceScope }
export interface LocalDocumentPruneBatchResult { examined: number; removed: number; reachedEnd: boolean; cursor: LocalDocumentPruneCursor }

export interface LocalDocumentArchiveCursor {
  version: 1;
  sourceIdentity: string;
  manifestHash: string;
  table: "embedding_docs" | "embedding_repo_chunks";
  afterOrdinal: number;
  scopeHash?: string;
}

export interface LocalDocumentArchiveBatchInput {
  table?: LocalDocumentArchiveCursor["table"];
  cursor?: LocalDocumentArchiveCursor;
  limit?: number;
  scope?: LocalDocumentMaintenanceScope;
}

export interface LocalDocumentArchiveBatchResult {
  source: "local-import-archive";
  examined: number;
  indexed: number;
  skipped: { nonDocument: number; unsupported: number; stale: number };
  /** End of this immutable table, not a HubStore parity or provider-quality claim. */
  reachedEnd: boolean;
  cursor: LocalDocumentArchiveCursor;
}

export function sqliteDocumentIndexSourceIdentity(database: SqliteDatabase, sourcePath: string): string {
  const seed = database.prepare("SELECT seed_hash, created_at FROM store_seed_identity WHERE singleton=1").get() as { seed_hash: string; created_at: string } | undefined;
  if (!seed) throw new Error("Local document index requires an initialized SQLite hub source.");
  const manifest = readImportManifest(database);
  const file = statSync(sourcePath, { bigint: true });
  return sha256({
    version: 1, path: realpathSync(sourcePath), device: String(file.dev), inode: String(file.ino),
    seedHash: seed.seed_hash, seedCreatedAt: seed.created_at, importManifestHash: manifest ? sha256(manifest) : null
  });
}

/** Runtime adapter owns live lineage checks; the sidecar alone never authorizes a document read. */
export class LocalDocumentIndexBinding {
  readonly index: LocalDocumentIndex;
  private readonly rows: LiveDocumentRows;

  constructor(private readonly source: SqliteDatabase, private readonly dataset: HubDataset, path: string, options: LocalDocumentIndexOptions) {
    this.index = new LocalDocumentIndex(path, options);
    try { this.rows = new LiveDocumentRows(dataset); }
    catch (error) { this.index.close(); throw error; }
  }

  close(): void { this.index.close(); }
  refreshRows(): void { this.rows.refresh(); }

  pruneBatch(input: LocalDocumentPruneBatchInput = {}): LocalDocumentPruneBatchResult {
    const scopeHash = maintenanceScopeHash(input.scope);
    if (input.cursor && (input.cursor.sourceIdentity !== this.index.sourceIdentity || input.cursor.scopeHash !== scopeHash)) throw new Error("Local document prune cursor does not match this source and selected scope.");
    this.rows.catchUpTail();
    let examined = 0;
    const result = this.index.pruneBatch(record => {
      if (input.scope && !this.mayMaintain(record, input.scope)) return true;
      examined++;
      return this.isCurrent(record);
    }, { limit: input.limit, afterKey: input.cursor?.afterKey });
    return { examined, removed: result.removed, reachedEnd: result.reachedEnd, cursor: { sourceIdentity: this.index.sourceIdentity, scopeHash, afterKey: result.afterKey } };
  }

  updateBatch(records: readonly LocalDocumentEmbedding[], scope?: LocalDocumentMaintenanceScope): { updated: number; stale: number } {
    if (records.length > LOCAL_DOCUMENT_INDEX_BATCH_LIMIT) throw new Error("Local document update batch exceeds 256 vectors.");
    maintenanceScopeHash(scope);
    this.rows.catchUpTail();
    if (scope && records.some(record => !this.mayReplaceEmbedding(record, scope))) throw new Error("Local document update batch requires mutation authority; it contains inaccessible or missing documents for mutation in the selected scope.");
    const current = records.filter(record => this.isCurrent(record));
    return { ...this.index.upsertBatch(current), stale: records.length - current.length };
  }

  private mayMaintain(record: Pick<LocalDocumentEmbedding, "workspaceId" | "projectId" | "documentId">, scope: LocalDocumentMaintenanceScope): boolean {
    const document = this.rows.document(record.documentId);
    return Boolean(document && document.workspaceId === record.workspaceId && (document.projectId ?? "") === (record.projectId ?? "")
      && inScope(document, scope.workspaceId, scope.projectId) && canReadDocument(this.dataset, document, scope));
  }

  private mayReplaceEmbedding(record: Pick<LocalDocumentEmbedding, "workspaceId" | "projectId" | "documentId">, scope: LocalDocumentMaintenanceScope): boolean {
    const document = this.rows.document(record.documentId);
    // The input hash proves lineage, not the vector's contents. Caller-supplied vectors
    // can change shared retrieval, so they need the document's ordinary mutation authority.
    return Boolean(document && this.mayMaintain(record, scope)
      && inMutationScope(document, scope.workspaceId, scope.projectId) && canMutateDocument(this.dataset, document, scope));
  }

  private isCurrent(record: Omit<LocalDocumentEmbedding, "vector">): boolean {
    const current = this.rows.current(record.documentId, record.retrievalRecordId);
    if (!current || current.document.workspaceId !== record.workspaceId || (current.document.projectId ?? "") !== (record.projectId ?? "")) return false;
    // Public JSON may contain extra keys: it must never replace authoritative current rows.
    return localDocumentEmbeddingInputHash({ ...current, provider: record.provider, model: record.model, dimensions: record.dimensions, inputVersion: record.inputVersion }) === record.embeddingInputHash;
  }

  importArchiveBatch(input: LocalDocumentArchiveBatchInput = {}): LocalDocumentArchiveBatchResult {
    const limit = input.limit ?? LOCAL_DOCUMENT_INDEX_BATCH_LIMIT;
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > LOCAL_DOCUMENT_INDEX_BATCH_LIMIT) throw new Error("Local document archive batch size must be between 1 and 256.");
    const table = input.table ?? input.cursor?.table ?? "embedding_docs";
    if (table !== "embedding_docs" && table !== "embedding_repo_chunks") throw new Error("Only archived document embedding relations can feed the local index.");
    const manifest = readImportManifest(this.source);
    if (!manifest) throw new Error("This SQLite hub has no imported embedding archive; supply embeddings through updateLocalDocumentIndex instead.");
    const manifestHash = sha256(manifest);
    const scopeHash = maintenanceScopeHash(input.scope);
    const previous = input.cursor?.afterOrdinal ?? -1;
    if (!Number.isSafeInteger(previous) || previous < -1 || (input.cursor && (input.cursor.version !== 1 || input.cursor.sourceIdentity !== this.index.sourceIdentity || input.cursor.manifestHash !== manifestHash || input.cursor.table !== table || input.cursor.scopeHash !== scopeHash))) throw new Error("Local document archive cursor does not match this exact source/manifest/table and selected scope.");
    const expectedCount = manifest.tables[table]?.count ?? 0;
    if (previous >= expectedCount && previous !== -1) throw new Error("Local document archive cursor lies beyond the manifested table.");
    // Gate bytes inside SQLite before crossing into JS, then stream accepted payloads.
    // A large archived relation row must not be materialized merely to classify it unsupported.
    const raw = this.source.prepare("SELECT ordinal, CASE WHEN octet_length(payload_json)<=? THEN payload_json END AS payload_json, CASE WHEN octet_length(payload_hash)=64 THEN payload_hash END AS payload_hash FROM store_import_archive WHERE source_table=? AND ordinal>? ORDER BY ordinal LIMIT ?")
      .iterate(MAX_ARCHIVE_ROW_BYTES, table, previous, limit) as Iterable<{ ordinal: number; payload_json: string | null; payload_hash: string }>;
    this.rows.catchUpTail();
    const records: LocalDocumentEmbedding[] = [];
    const skipped = { nonDocument: 0, unsupported: 0, stale: 0 };
    let ordinal = previous; let scanned = 0; let examined = 0;
    for (const row of raw) {
      if (row.ordinal !== ordinal + 1 || row.ordinal >= expectedCount) throw new Error("Local document embedding archive has missing or unmanifested rows.");
      ordinal = row.ordinal;
      scanned++;
      if (typeof row.payload_hash !== "string" || !/^[0-9a-f]{64}$/.test(row.payload_hash)) throw new Error("Local document embedding archive row failed integrity verification.");
      if (row.payload_json === null) { if (!input.scope) { examined++; skipped.unsupported++; } continue; }
      const parsed = JSON.parse(row.payload_json) as Record<string, unknown>;
      if (sha256(parsed) !== row.payload_hash) throw new Error("Local document embedding archive row failed integrity verification.");
      const metadata = parsed?.source_metadata as Record<string, unknown> | undefined;
      if (!metadata || metadata.resourceKind !== "document" || typeof metadata.documentId !== "string" || typeof metadata.retrievalRecordId !== "string") { if (!input.scope) { examined++; skipped.nonDocument++; } continue; }
      if (input.scope && !this.mayMaintain({ documentId: metadata.documentId, workspaceId: typeof parsed.workspace_id === "string" ? parsed.workspace_id : "", projectId: typeof parsed.project_id === "string" ? parsed.project_id : undefined }, input.scope)) continue;
      examined++;
      if (typeof parsed.workspace_id !== "string" || (parsed.project_id !== null && parsed.project_id !== undefined && typeof parsed.project_id !== "string") || typeof metadata.embeddingProvider !== "string" || typeof metadata.embeddingModel !== "string" || metadata.embeddingInputVersion !== GEMINI_EMBEDDING_INPUT_VERSION || typeof metadata.embeddingDimensions !== "number" || parsed.embedding_dimensions !== metadata.embeddingDimensions || parsed.embedding_model !== metadata.embeddingModel || typeof metadata.embeddingInputHash !== "string") { skipped.unsupported++; continue; }
      let vector: unknown;
      try { vector = typeof parsed.embedding === "string" ? JSON.parse(parsed.embedding) : parsed.embedding; }
      catch { skipped.unsupported++; continue; }
      if (!Array.isArray(vector)) { skipped.unsupported++; continue; }
      const record: LocalDocumentEmbedding = {
        provider: metadata.embeddingProvider, model: metadata.embeddingModel, dimensions: metadata.embeddingDimensions,
        inputVersion: metadata.embeddingInputVersion, workspaceId: parsed.workspace_id,
        projectId: typeof parsed.project_id === "string" ? parsed.project_id : undefined,
        documentId: metadata.documentId, retrievalRecordId: metadata.retrievalRecordId,
        embeddingInputHash: metadata.embeddingInputHash, vector
      };
      try {
        validateLocalDocumentEmbedding(record);
        if ((metadata.embeddingSourceHash !== undefined && metadata.embeddingSourceHash !== record.embeddingInputHash)
          || (metadata.embeddingGenerationId !== undefined && metadata.embeddingGenerationId !== `embedding-generation:${localDocumentEmbeddingSpaceId(record).slice(0, 24)}`)
          || (metadata.embeddingTask !== undefined && metadata.embeddingTask !== "retrieval_document")) { skipped.unsupported++; continue; }
        if (!this.isCurrent(record)) { skipped.stale++; continue; }
      } catch { skipped.unsupported++; continue; }
      records.push(record);
    }
    if (scanned < limit && ordinal + 1 !== expectedCount) throw new Error("Local document embedding archive ended before its manifested count.");
    this.index.upsertBatch(records);
    return {
      source: "local-import-archive", examined, indexed: records.length, skipped,
      reachedEnd: ordinal + 1 === expectedCount,
      cursor: { version: 1, sourceIdentity: this.index.sourceIdentity, manifestHash, table, afterOrdinal: ordinal, scopeHash }
    };
  }

  search(input: Omit<DocumentSemanticSearchInput, "dataset" | "hits"> & { queryEmbedding: NonNullable<DocumentSemanticSearchInput["queryEmbedding"]> }, limits?: Pick<LocalDocumentIndexSearchOptions, "candidateLimit" | "postingLimit" | "bucketLimit">): DocumentSearchResult {
    this.rows.catchUpTail();
    if (input.queryEmbedding.inputVersion !== GEMINI_EMBEDDING_INPUT_VERSION) throw new Error("Local document query embedding input version is unsupported.");
    const search = this.index.search({ workspaceId: input.workspaceId, projectId: input.projectId, queryEmbedding: input.queryEmbedding, ...limits });
    const ranked: DocumentSearchResult["items"] = [];
    const seen = new Set<string>();
    for (const candidate of search.candidates) {
      if (candidate.cosine <= 0) continue;
      const current = this.rows.current(candidate.documentId, candidate.retrievalRecordId);
      if (!current || seen.has(current.chunk.id) || !inScope(current.document, input.workspaceId, input.projectId) || !documentMatchesContextSource(this.dataset, current.document, input.contextSourceId) || !canReadDocument(this.dataset, current.document, input) || !this.isCurrent(candidate)) continue;
      seen.add(current.chunk.id);
      ranked.push({ ...current, score: Number((1 / (RRF_K + ranked.length + 1)).toFixed(6)), semanticSimilarity: Number(candidate.cosine.toFixed(6)) });
    }
    const parsed = parseFacetQuery(input.query);
    const now = input.now ?? new Date().toISOString();
    const maxItems = clampDocumentSearchMaxItems(input);
    const faceted = applyDocumentSearchFacets({ dataset: this.dataset, items: ranked, facets: parsed.facets, now });
    const items = faceted.slice(0, maxItems);
    const retrievalReceipt = createRetrievalReceipt({
      workspaceId: input.workspaceId, projectId: input.projectId, actorId: input.actorId, surface: input.surface,
      query: input.query, itemIds: items.map(item => item.chunk.id), citationIds: items.map(item => `citation_${sha256({ chunkId: item.chunk.id, query: input.query }).slice(0, 24)}`),
      maxItems, truncated: faceted.length > items.length, now,
      metadata: {
        mode: "document-search-semantic", semanticProvider: "local_document_lsh_cosine_v1", approximate: true,
        candidateHitCount: ranked.length, searchedDocumentCount: new Set(ranked.map(item => item.document.id)).size,
        searchedDocumentCountMeaning: "readable-candidates", contextSourceId: input.contextSourceId,
        // Do not publish raw posting/candidate/saturation counts: they include unreadable records.
        ...(documentSearchHasFacets(parsed.facets) ? { appliedFacets: parsed.facets, textQuery: parsed.query } : {}),
        ...(parsed.unknownFacetTokens.length ? { unknownFacetTokens: parsed.unknownFacetTokens } : {})
      }
    });
    return { items, retrievalReceipt };
  }
}
