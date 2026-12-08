import type { SupabaseStoreContext } from "../context.js";
import {
  deterministicUuid,
  getRowNumber,
  getRowObject,
  getRowString,
  isUuid,
  rowScope,
  scopedRow,
  type DbRecord
} from "../row-mappers.js";
import {
  DEFAULT_EMBEDDING_DIMENSIONS
} from "../../embedding.js";
import {
  TOKENIZER_LIBRARY,
  TOKENIZER_LIBRARY_VERSION,
  TOKENIZER_NAME
} from "../../tokenizer.js";
import type {
  DocumentChunk,
  DocumentIndexJob,
  DocumentRecord,
  DocumentRevision,
  UUID
} from "../../types.js";

function documentIdForDb(ctx: SupabaseStoreContext, documentId: UUID): UUID {
  const resolved = ctx.resolveAlias(documentId);
  return isUuid(resolved) ? resolved : deterministicUuid(`document:${documentId}`);
}

function revisionIdForDb(ctx: SupabaseStoreContext, revisionId: UUID): UUID {
  const resolved = ctx.resolveAlias(revisionId);
  return isUuid(resolved) ? resolved : deterministicUuid(`document-revision:${revisionId}`);
}

export function appendDocument(ctx: SupabaseStoreContext, document: DocumentRecord): DocumentRecord {
  const index = ctx.dataset.documents.findIndex((item) => item.id === document.id);
  if (index >= 0) {
    ctx.dataset.documents[index] = document;
  } else {
    ctx.dataset.documents.push(document);
  }
  ctx.enqueue(() => persistDocument(ctx, document));
  return document;
}

// Document-mutation writer helper: keep the in-memory dataset authoritative (full pointer) but
// enqueue the DURABLE upsert with a NULL current_revision_id so the live circular FK pair is
// satisfiable before the revision row lands. The pointer is repaired by a later appendDocument.
export function appendDocumentWithNullRevisionPointer(ctx: SupabaseStoreContext, document: DocumentRecord): DocumentRecord {
  const index = ctx.dataset.documents.findIndex((item) => item.id === document.id);
  if (index >= 0) {
    ctx.dataset.documents[index] = document;
  } else {
    ctx.dataset.documents.push(document);
  }
  ctx.enqueue(() => persistDocument(ctx, document, { currentRevisionId: null }));
  return document;
}

export function appendDocumentRevision(ctx: SupabaseStoreContext, revision: DocumentRevision): DocumentRevision {
  const index = ctx.dataset.documentRevisions.findIndex((item) => item.id === revision.id);
  if (index >= 0) {
    ctx.dataset.documentRevisions[index] = revision;
  } else {
    ctx.dataset.documentRevisions.push(revision);
  }
  ctx.enqueue(() => persistDocumentRevision(ctx, revision));
  return revision;
}

export function appendDocumentChunk(ctx: SupabaseStoreContext, chunk: DocumentChunk): DocumentChunk {
  const index = ctx.dataset.documentChunks.findIndex((item) => item.id === chunk.id);
  if (index >= 0) {
    ctx.dataset.documentChunks[index] = chunk;
  } else {
    ctx.dataset.documentChunks.push(chunk);
  }
  ctx.enqueue(() => persistDocumentChunk(ctx, chunk));
  return chunk;
}

export function appendDocumentIndexJob(ctx: SupabaseStoreContext, job: DocumentIndexJob): DocumentIndexJob {
  const index = ctx.dataset.documentIndexJobs.findIndex((item) => item.id === job.id);
  if (index >= 0) {
    ctx.dataset.documentIndexJobs[index] = job;
  } else {
    ctx.dataset.documentIndexJobs.push(job);
  }
  ctx.enqueue(() => persistDocumentIndexJob(ctx, job));
  return job;
}

export async function persistDocument(ctx: SupabaseStoreContext, document: DocumentRecord, options: { currentRevisionId?: UUID | null } = {}) {
  const refs = await ctx.resolveActorRefs({ workspaceId: document.workspaceId, projectId: document.projectId, actorId: document.updatedBy });
  const documentId = documentIdForDb(ctx, document.id);
  ctx.idAliases.set(document.id, documentId);
  const contextSourceRef = document.contextSourceId ? ctx.resolveAlias(document.contextSourceId) : undefined;
  // The live FK pair (documents.current_revision_id -> document_revisions.id and
  // document_revisions.document_id -> documents.id) is circular and non-deferrable. The mutation
  // writer threads it by first upserting the document with a NULL pointer (options.currentRevisionId
  // === null), then the revision, then re-upserting the document with the real pointer.
  const currentRevisionId =
    options.currentRevisionId === null
      ? null
      : revisionIdForDb(ctx, options.currentRevisionId ?? document.currentRevisionId);
  await ctx.upsert("documents", {
    id: documentId,
    ...scopedRow(refs, document),
    owner_id: refs.ownerId,
    context_source_id: contextSourceRef ? (isUuid(contextSourceRef) ? contextSourceRef : deterministicUuid(`context-source:${contextSourceRef}`)) : null,
    source_uri: document.sourceUri,
    path: document.path,
    title: document.title,
    mime_type: document.mimeType,
    kind: document.kind,
    status: document.status,
    current_revision_id: currentRevisionId,
    current_version: document.currentVersion,
    content_hash: document.contentHash,
    metadata: document.metadata ?? {},
    created_by: isUuid(ctx.resolveAlias(document.createdBy)) ? ctx.resolveAlias(document.createdBy) : refs.actorId,
    updated_by: refs.actorId,
    created_at: document.createdAt,
    updated_at: document.updatedAt,
    last_indexed_at: document.lastIndexedAt ?? null
  });
}

export async function persistDocumentRevision(ctx: SupabaseStoreContext, revision: DocumentRevision) {
  const refs = await ctx.resolveActorRefs({ workspaceId: revision.workspaceId, projectId: revision.projectId, actorId: revision.actorId });
  const revisionId = revisionIdForDb(ctx, revision.id);
  ctx.idAliases.set(revision.id, revisionId);
  await ctx.upsert("document_revisions", {
    id: revisionId,
    ...scopedRow(refs, revision),
    owner_id: refs.ownerId,
    document_id: documentIdForDb(ctx, revision.documentId),
    version: revision.version,
    operation: revision.operation,
    parent_revision_id: revision.parentRevisionId ? revisionIdForDb(ctx, revision.parentRevisionId) : null,
    actor_id: refs.actorId,
    source_uri: revision.sourceUri,
    path: revision.path,
    title: revision.title,
    mime_type: revision.mimeType,
    kind: revision.kind,
    extraction_mode: revision.extractionMode,
    content: revision.content,
    content_hash: revision.contentHash,
    byte_length: revision.byteLength,
    raw_content_hash: revision.rawContentHash ?? null,
    raw_content_ref: revision.rawContentRef ?? null,
    source_receipt_id: revision.sourceReceiptId && isUuid(ctx.resolveAlias(revision.sourceReceiptId)) ? ctx.resolveAlias(revision.sourceReceiptId) : null,
    metadata: revision.metadata ?? {},
    created_at: revision.createdAt
  });
}

export async function persistDocumentChunk(ctx: SupabaseStoreContext, chunk: DocumentChunk) {
  const scope = await ctx.resolveScope(chunk.workspaceId, chunk.projectId);
  await ctx.upsert("document_chunks", {
    id: isUuid(chunk.id) ? chunk.id : deterministicUuid(`document-chunk:${chunk.id}`),
    ...scopedRow(scope, chunk),
    owner_id: scope.ownerId,
    document_id: documentIdForDb(ctx, chunk.documentId),
    revision_id: revisionIdForDb(ctx, chunk.revisionId),
    chunk_index: chunk.chunkIndex,
    content: chunk.content,
    content_hash: chunk.contentHash,
    token_count: chunk.tokenCount,
    tokenizer_name: chunk.tokenizerName,
    tokenizer_library: chunk.tokenizerLibrary,
    tokenizer_library_version: chunk.tokenizerLibraryVersion,
    chunker_version: chunk.chunkerVersion,
    embedding_model: chunk.embeddingModel,
    embedding_dimensions: chunk.embeddingDimensions,
    scope_path: chunk.scopePath,
    semantic_path: chunk.semanticPath,
    metadata: chunk.metadata ?? {},
    created_at: chunk.createdAt
  });
}

export async function persistDocumentIndexJob(ctx: SupabaseStoreContext, job: DocumentIndexJob) {
  const refs = await ctx.resolveActorRefs({ workspaceId: job.workspaceId, projectId: job.projectId, actorId: job.actorId });
  await ctx.upsert("document_index_jobs", {
    id: isUuid(job.id) ? job.id : deterministicUuid(`document-index-job:${job.id}`),
    ...scopedRow(refs, job),
    owner_id: refs.ownerId,
    document_id: documentIdForDb(ctx, job.documentId),
    revision_id: revisionIdForDb(ctx, job.revisionId),
    actor_id: refs.actorId,
    status: job.status,
    reason: job.reason,
    chunk_count: job.chunkCount,
    error: job.error ?? null,
    metadata: job.metadata ?? {},
    queued_at: job.queuedAt,
    started_at: job.startedAt ?? null,
    finished_at: job.finishedAt ?? null
  });
}

export function mapDocumentRow(row: DbRecord): DocumentRecord {
  return {
    ...rowScope(row),
    id: String(row.id),
    contextSourceId: getRowString(row, "context_source_id"),
    sourceUri: String(row.source_uri),
    path: getRowString(row, "path") ?? String(row.source_uri),
    title: String(row.title),
    mimeType: getRowString(row, "mime_type") ?? "text/markdown",
    kind: String(row.kind ?? "markdown") as DocumentRecord["kind"],
    status: String(row.status ?? "active") as DocumentRecord["status"],
    currentRevisionId: getRowString(row, "current_revision_id") ?? String(row.id),
    currentVersion: getRowNumber(row, "current_version", 1),
    contentHash: String(row.content_hash),
    metadata: getRowObject(row, "metadata"),
    createdBy: getRowString(row, "created_by") ?? getRowString(row, "owner_id") ?? String(row.workspace_id),
    updatedBy: getRowString(row, "updated_by") ?? getRowString(row, "created_by") ?? getRowString(row, "owner_id") ?? String(row.workspace_id),
    createdAt: String(row.created_at),
    updatedAt: getRowString(row, "updated_at") ?? String(row.created_at),
    lastIndexedAt: getRowString(row, "last_indexed_at")
  };
}

export function mapDocumentRevisionRow(row: DbRecord): DocumentRevision {
  return {
    ...rowScope(row),
    id: String(row.id),
    documentId: String(row.document_id),
    version: getRowNumber(row, "version", 1),
    operation: String(row.operation) as DocumentRevision["operation"],
    parentRevisionId: getRowString(row, "parent_revision_id"),
    actorId: getRowString(row, "actor_id") ?? getRowString(row, "owner_id") ?? String(row.workspace_id),
    sourceUri: String(row.source_uri),
    path: String(row.path),
    title: String(row.title),
    mimeType: String(row.mime_type),
    kind: String(row.kind) as DocumentRevision["kind"],
    extractionMode: String(row.extraction_mode) as DocumentRevision["extractionMode"],
    content: String(row.content),
    contentHash: String(row.content_hash),
    byteLength: getRowNumber(row, "byte_length"),
    rawContentHash: getRowString(row, "raw_content_hash"),
    rawContentRef: getRowString(row, "raw_content_ref"),
    sourceReceiptId: getRowString(row, "source_receipt_id"),
    metadata: getRowObject(row, "metadata"),
    createdAt: String(row.created_at)
  };
}

export function mapDocumentChunkRow(row: DbRecord): DocumentChunk {
  return {
    ...rowScope(row),
    id: String(row.id),
    documentId: String(row.document_id),
    revisionId: getRowString(row, "revision_id") ?? String(row.document_id),
    chunkIndex: getRowNumber(row, "chunk_index"),
    content: String(row.content),
    contentHash: String(row.content_hash),
    tokenCount: getRowNumber(row, "token_count"),
    tokenizerName: getRowString(row, "tokenizer_name") ?? TOKENIZER_NAME,
    tokenizerLibrary: getRowString(row, "tokenizer_library") ?? TOKENIZER_LIBRARY,
    tokenizerLibraryVersion: getRowString(row, "tokenizer_library_version") ?? TOKENIZER_LIBRARY_VERSION,
    chunkerVersion: getRowString(row, "chunker_version") ?? "legacy",
    embeddingModel: getRowString(row, "embedding_model") ?? "deterministic-local",
    embeddingDimensions: getRowNumber(row, "embedding_dimensions", DEFAULT_EMBEDDING_DIMENSIONS),
    scopePath: getRowString(row, "scope_path") ?? "",
    semanticPath: getRowString(row, "semantic_path") ?? "",
    metadata: getRowObject(row, "metadata"),
    createdAt: String(row.created_at)
  };
}

export function mapDocumentIndexJobRow(row: DbRecord): DocumentIndexJob {
  return {
    ...rowScope(row),
    id: String(row.id),
    documentId: String(row.document_id),
    revisionId: String(row.revision_id),
    actorId: getRowString(row, "actor_id") ?? getRowString(row, "owner_id") ?? String(row.workspace_id),
    status: String(row.status) as DocumentIndexJob["status"],
    reason: String(row.reason),
    chunkCount: getRowNumber(row, "chunk_count"),
    error: getRowString(row, "error"),
    metadata: getRowObject(row, "metadata"),
    queuedAt: String(row.queued_at),
    startedAt: getRowString(row, "started_at"),
    finishedAt: getRowString(row, "finished_at")
  };
}
