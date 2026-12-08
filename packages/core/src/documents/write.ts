import { randomUUID } from "node:crypto";
import { isoInstantToEpochNanos } from "../iso-instant.js";
import { chunkCode, chunkDocs } from "../chunker.js";
import { createReceipt, sha256 } from "../receipt.js";
import { resolveActorAccess } from "../access.js";
import {
  DOCUMENT_CHUNK_STABLE_EMBEDDING_KEY_METADATA,
  DOCUMENT_CHUNK_STABLE_EMBEDDING_OCCURRENCE_METADATA,
  documentChunkStableEmbeddingKey
} from "./embedding-keys.js";
import { parseObsidianLinks } from "../obsidian-links.js";
import {
  assertCanMutateDocument,
  assertCanReadDocumentRevision,
  assertDocumentMutableInScope,
  assertSafeDocumentSourceUri,
  assertNoSecretMetadata,
  assertNoSecretText,
  assertNoSecrets,
  assertSafeDocumentPath,
  basename,
  buildRevisionLinkCacheMetadata,
  captureDocumentRevisionVisibility,
  createDocumentLineDiff,
  currentRevision,
  decodeContent,
  findContextSource,
  inMutationScope,
  inScope,
  inferDocumentKind,
  inferMimeType,
  joinDocumentLines,
  normalizeRawContentRef,
  nextVersion,
  normalizeContent,
  resolveDocumentForWrite,
  REVISION_LINK_CACHE_METADATA_KEY,
  REVISION_VISIBILITY_METADATA_KEY,
  scoped,
  splitDocumentLines,
  splitReplacementLines
} from "./internal.js";
import type {
  DocumentLinePatchInput,
  DocumentLinePatchResult,
  DocumentMutationResult,
  DocumentRestoreInput,
  DocumentWriteInput
} from "./types.js";
import type {
  DocumentChunk,
  DocumentIndexJob,
  DocumentKind,
  DocumentRecord,
  DocumentRevision,
  DocumentRevisionOperation,
  ResourceScope,
  ToolCallReceipt,
  UUID
} from "../types.js";

export const DOCUMENT_WRITE_COMPLETENESS_METADATA_KEY = "documentWriteCompleteness";

/**
 * The blocked `hub_upsert_document` receipt a DENIED document write carries on its error, or
 * undefined for every other failure. Archive and move route through upsertDocument, so a denied
 * archive or move carries the same receipt.
 */
export function documentWriteDenialReceipt(error: unknown): ToolCallReceipt | undefined {
  if (!(error instanceof Error)) return undefined;
  const receipt = (error as Error & { receipt?: unknown }).receipt;
  if (!receipt || typeof receipt !== "object") return undefined;
  const candidate = receipt as Partial<ToolCallReceipt>;
  return candidate.status === "blocked" && candidate.toolName === "hub_upsert_document"
    ? receipt as ToolCallReceipt
    : undefined;
}

/**
 * Run a core document write; when it is denied, append its blocked receipt before rethrowing, so a
 * refused write leaves an audit row like every other hub denial. The error then carries the
 * receipt as the ledger stored it. A failing append never masks the denial: the ORIGINAL error is
 * rethrown with the append failure attached as `receiptPersistError`.
 */
export function withDocumentWriteDenialReceipt<T>(
  write: () => T,
  appendReceipt: (receipt: ToolCallReceipt) => ToolCallReceipt
): T {
  try {
    return write();
  } catch (error) {
    const receipt = documentWriteDenialReceipt(error);
    if (receipt) {
      const denial = error as Error & { receipt: ToolCallReceipt; receiptPersistError?: unknown };
      try {
        denial.receipt = appendReceipt(receipt);
      } catch (persistError) {
        denial.receiptPersistError = persistError;
      }
    }
    throw error;
  }
}

export type DocumentWriteCompletenessStatus = "pending" | "complete";
export type DocumentEmbeddingWriteStatus = "not-applicable" | "pending" | "disabled" | "succeeded" | "partial" | "degraded";

export interface DocumentWriteCompletenessMetadata {
  schemaVersion: 1;
  status: DocumentWriteCompletenessStatus;
  documentId: UUID;
  revisionId: UUID;
  contentHash: string;
  expectedChunkCount: number;
  chunkContentHashes: string[];
  embeddingStatus: DocumentEmbeddingWriteStatus;
  updatedAt: string;
}

export interface DocumentWriteRepairInput {
  dataset: {
    documents: DocumentRecord[];
    documentRevisions: DocumentRevision[];
    documentChunks: DocumentChunk[];
    documentIndexJobs: DocumentIndexJob[];
  };
  workspaceId: UUID;
  projectId?: UUID;
  actorId: UUID;
  documentIds?: UUID[];
  maxDocuments?: number;
  now?: string;
}

export interface DocumentWriteRepairResult {
  scanned: number;
  repairedDocuments: number;
  chunksCreated: number;
  indexJobsCreated: number;
  documentsMarkedComplete: number;
  unrepairable: number;
  repairedDocumentIds: UUID[];
  warnings: string[];
  documents: DocumentRecord[];
  chunks: DocumentChunk[];
  indexJobs: DocumentIndexJob[];
}

export interface PendingDocumentEmbeddingInput {
  dataset: {
    documents: DocumentRecord[];
    documentRevisions: DocumentRevision[];
    documentIndexJobs: DocumentIndexJob[];
  };
  workspaceId: UUID;
  projectId?: UUID;
  contextSourceId?: UUID;
  documentIds?: UUID[];
  limit?: number;
}

export interface DocumentEmbeddingStatusUpdateInput {
  dataset: {
    documents: DocumentRecord[];
    documentRevisions: DocumentRevision[];
    documentIndexJobs: DocumentIndexJob[];
  };
  documentIds: UUID[];
  status: Extract<DocumentEmbeddingWriteStatus, "succeeded" | "partial" | "degraded">;
  now?: string;
  metadata?: Record<string, unknown>;
}

export function documentWriteCompletenessFromMetadata(metadata: Record<string, unknown> | undefined): DocumentWriteCompletenessMetadata | undefined {
  const value = metadata?.[DOCUMENT_WRITE_COMPLETENESS_METADATA_KEY];
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const marker = value as Record<string, unknown>;
  if (marker.schemaVersion !== 1) return undefined;
  if (marker.status !== "pending" && marker.status !== "complete") return undefined;
  if (
    marker.embeddingStatus !== "not-applicable" &&
    marker.embeddingStatus !== "pending" &&
    marker.embeddingStatus !== "disabled" &&
    marker.embeddingStatus !== "succeeded" &&
    marker.embeddingStatus !== "partial" &&
    marker.embeddingStatus !== "degraded"
  ) {
    return undefined;
  }
  if (
    typeof marker.documentId !== "string" ||
    typeof marker.revisionId !== "string" ||
    typeof marker.contentHash !== "string" ||
    typeof marker.expectedChunkCount !== "number" ||
    !Array.isArray(marker.chunkContentHashes) ||
    !marker.chunkContentHashes.every((item) => typeof item === "string") ||
    typeof marker.updatedAt !== "string"
  ) {
    return undefined;
  }
  return {
    schemaVersion: 1,
    status: marker.status,
    documentId: marker.documentId,
    revisionId: marker.revisionId,
    contentHash: marker.contentHash,
    expectedChunkCount: marker.expectedChunkCount,
    chunkContentHashes: marker.chunkContentHashes,
    embeddingStatus: marker.embeddingStatus,
    updatedAt: marker.updatedAt
  };
}

function withDocumentWriteCompletenessMetadata(
  metadata: Record<string, unknown> | undefined,
  marker: DocumentWriteCompletenessMetadata
): Record<string, unknown> {
  return {
    ...(metadata ?? {}),
    [DOCUMENT_WRITE_COMPLETENESS_METADATA_KEY]: marker
  };
}

export function documentRecordWithWriteCompleteness(
  document: DocumentRecord,
  status: DocumentWriteCompletenessStatus,
  now: string
): DocumentRecord {
  const current = documentWriteCompletenessFromMetadata(document.metadata);
  if (!current) return document;
  return {
    ...document,
    metadata: withDocumentWriteCompletenessMetadata(document.metadata, {
      ...current,
      status,
      updatedAt: now
    }),
    lastIndexedAt: status === "complete" ? now : document.lastIndexedAt
  };
}

function documentWriteCompleteness(input: {
  documentId: UUID;
  revisionId: UUID;
  contentHash: string;
  chunks: DocumentChunk[];
  embeddingStatus: DocumentEmbeddingWriteStatus;
  status: DocumentWriteCompletenessStatus;
  now: string;
}): DocumentWriteCompletenessMetadata {
  return {
    schemaVersion: 1,
    status: input.status,
    documentId: input.documentId,
    revisionId: input.revisionId,
    contentHash: input.contentHash,
    expectedChunkCount: input.chunks.length,
    chunkContentHashes: input.chunks.map((chunk) => chunk.contentHash),
    embeddingStatus: input.embeddingStatus,
    updatedAt: input.now
  };
}

function buildDocumentChunks(input: {
  workspaceId: UUID;
  projectId?: UUID;
  scope: ResourceScope;
  documentId: UUID;
  revisionId: UUID;
  kind: DocumentKind;
  extractionMode: string;
  content: string;
  path: string;
  title: string;
  now: string;
}): DocumentChunk[] {
  const sourceChunks = input.kind === "code"
    ? chunkCode({ sourceId: input.revisionId, text: input.content, path: input.path, title: input.title })
    : chunkDocs({ sourceId: input.revisionId, text: input.content, path: input.path, title: input.title });
  const chunkContentOccurrences = new Map<string, number>();
  return sourceChunks.map((chunk, index) => {
    const chunkContentHash = sha256(chunk.text);
    const occurrence = chunkContentOccurrences.get(chunkContentHash) ?? 0;
    chunkContentOccurrences.set(chunkContentHash, occurrence + 1);
    const stableEmbeddingKey = documentChunkStableEmbeddingKey({
      documentId: input.documentId,
      contentHash: chunkContentHash,
      occurrence
    });
    return {
      id: randomUUID(),
      workspaceId: input.workspaceId,
      projectId: input.projectId,
      scope: input.scope,
      documentId: input.documentId,
      revisionId: input.revisionId,
      chunkIndex: index,
      content: chunk.text,
      contentHash: chunkContentHash,
      tokenCount: chunk.embeddingTokenCount,
      tokenizerName: chunk.tokenizerName,
      tokenizerLibrary: chunk.tokenizerLibrary,
      tokenizerLibraryVersion: chunk.tokenizerLibraryVersion,
      chunkerVersion: chunk.chunkerVersion,
      embeddingModel: chunk.embeddingModel,
      embeddingDimensions: chunk.embeddingDimensions,
      scopePath: input.path,
      semanticPath: chunk.metadata.semantic_path,
      metadata: {
        ...chunk.metadata,
        documentKind: input.kind,
        extractionMode: input.extractionMode,
        [DOCUMENT_CHUNK_STABLE_EMBEDDING_KEY_METADATA]: stableEmbeddingKey,
        [DOCUMENT_CHUNK_STABLE_EMBEDDING_OCCURRENCE_METADATA]: occurrence
      },
      createdAt: input.now
    };
  });
}

function latestIndexJobForRevision(dataset: Pick<DocumentWriteRepairInput["dataset"], "documentIndexJobs">, documentId: UUID, revisionId: UUID): DocumentIndexJob | undefined {
  return dataset.documentIndexJobs
    .filter((job) => job.documentId === documentId && job.revisionId === revisionId && isoInstantToEpochNanos(job.queuedAt) !== null)
    .sort((left, right) => {
      const a = isoInstantToEpochNanos(left.queuedAt);
      const b = isoInstantToEpochNanos(right.queuedAt);
      if (a !== null && b !== null && a !== b) return a > b ? -1 : 1;
      if ((a === null) !== (b === null)) return a === null ? 1 : -1;
      return right.id < left.id ? -1 : right.id > left.id ? 1 : 0;
    })[0];
}

function chunkMatchesExpected(chunk: DocumentChunk, expected: DocumentChunk): boolean {
  return chunk.chunkIndex === expected.chunkIndex &&
    chunk.contentHash === expected.contentHash &&
    chunk.revisionId === expected.revisionId &&
    chunk.documentId === expected.documentId;
}

function sameOptional(left: UUID | undefined, right: UUID | undefined): boolean {
  return (left ?? "") === (right ?? "");
}

function replayDocumentMutationByIdempotencyKey(input: DocumentWriteInput): DocumentMutationResult | undefined {
  if (!input.idempotencyKey) return undefined;
  const receipt = [...input.dataset.receipts].reverse().find((item) =>
    item.workspaceId === input.workspaceId &&
    sameOptional(item.projectId, input.projectId) &&
    item.actorId === input.actorId &&
    sameOptional(item.sessionId, input.sessionId) &&
    item.idempotencyKey === input.idempotencyKey
  );
  if (!receipt) return undefined;
  const revision = input.dataset.documentRevisions.find((item) =>
    item.sourceReceiptId === receipt.id &&
    item.metadata?.idempotencyKey === input.idempotencyKey
  );
  if (!revision) return undefined;
  const document = input.dataset.documents.find((item) =>
    item.id === revision.documentId &&
    item.workspaceId === input.workspaceId &&
    item.currentRevisionId === revision.id &&
    inMutationScope(item, input.workspaceId, input.projectId)
  );
  if (!document) return undefined;
  const chunks = input.dataset.documentChunks
    .filter((chunk) => chunk.documentId === document.id && chunk.revisionId === revision.id)
    .sort((left, right) => left.chunkIndex - right.chunkIndex);
  const indexJob = input.dataset.documentIndexJobs.find((job) =>
    job.documentId === document.id && job.revisionId === revision.id
  );
  if (!indexJob) return undefined;
  return {
    document,
    revision,
    chunks,
    indexJob,
    receipt,
    created: false
  };
}

export function upsertDocument(input: DocumentWriteInput): DocumentMutationResult {
  const replay = replayDocumentMutationByIdempotencyKey(input);
  if (replay) return replay;

  const access = resolveActorAccess(input.dataset, input.workspaceId, input.actorId);
  if (!access.permissions.includes("write")) {
    const receipt = createReceipt({
      workspaceId: input.workspaceId,
      projectId: input.projectId,
      actorId: input.actorId,
      toolName: "hub_upsert_document",
      riskLevel: "write",
      status: "blocked",
      input: { documentId: input.documentId, path: input.path, contextSourceId: input.contextSourceId }
    });
    throw Object.assign(new Error("Document writes require editor-capable write access."), { receipt });
  }

  const now = input.now ?? new Date().toISOString();
  const scope = scoped(input.projectId);
  const contextSource = findContextSource(input.dataset, input);
  // On an update identified by documentId, preserve the existing path/title when the caller omits
  // them — otherwise an edit that sends only `content` would re-derive "untitled.md" and silently
  // rename the document (breaking its path + every inbound wikilink). Creates are unaffected.
  const existingForDefaults = input.documentId
    ? input.dataset.documents.find((document) => document.id === input.documentId && document.workspaceId === input.workspaceId)
    : undefined;
  const provisionalPath = assertSafeDocumentPath(input.path ?? existingForDefaults?.path ?? input.title ?? "untitled.md");
  const mimeType = inferMimeType(provisionalPath, input.mimeType);
  const kind = inferDocumentKind(provisionalPath, mimeType);
  const title = (input.title?.trim() || existingForDefaults?.title || basename(provisionalPath)).trim();
  assertNoSecretText("title", title);
  const sourceUri = assertSafeDocumentSourceUri(input.sourceUri?.trim() || (contextSource ? `${contextSource.rootUri.replace(/\/$/, "")}/${provisionalPath}` : `serai://documents/${input.workspaceId}/${input.projectId ?? "global"}/${provisionalPath}`));
  const rawContentRef = normalizeRawContentRef(input.rawContentRef);
  const existing = resolveDocumentForWrite(input, sourceUri);
  const contextSourceId = contextSource?.id ?? input.contextSourceId ?? existing?.contextSourceId;
  if (existing) assertCanMutateDocument(input.dataset, existing, input);
  if (existing) {
    assertDocumentMutableInScope(existing, input);
  }
  if (existing && input.parentRevisionId && existing.currentRevisionId !== input.parentRevisionId) {
    throw new Error(`Document ${existing.id} has current revision ${existing.currentRevisionId}; received stale parent ${input.parentRevisionId}.`);
  }

  const decoded = decodeContent(input);
  const normalized = normalizeContent({ rawText: decoded.text, metadata: input.metadata, kind, path: provisionalPath, title, mimeType });
  const acceptSecretRiskReason = input.acceptSecretRiskReason?.trim();
  assertNoSecrets(provisionalPath, normalized.content, { acceptSecretRiskReason });
  const contentHash = sha256(normalized.content);
  const rawContentHash = decoded.rawHash;
  const created = !existing;
  const documentId = existing?.id ?? input.documentId ?? randomUUID();
  const version = existing ? nextVersion(input.dataset, existing.id) : 1;
  const revisionId = randomUUID();
  const existingCurrentRevision = existing
    ? input.dataset.documentRevisions.find((revision) => revision.id === existing.currentRevisionId && revision.documentId === existing.id)
    : undefined;
  const previousRevision = existing
    ? existingCurrentRevision ??
      (documentWriteCompletenessFromMetadata(existing.metadata)?.status === "pending" ? undefined : currentRevision(input.dataset, existing))
    : undefined;
  const operation: DocumentRevisionOperation = input.operation ?? (existing && previousRevision ? "update" : "create");
  const lineDiff = previousRevision ? createDocumentLineDiff(previousRevision.content, normalized.content) : undefined;
  const revisionVisibility = captureDocumentRevisionVisibility({
    dataset: input.dataset,
    document: existing,
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    actorId: input.actorId,
    documentId,
    scope: scope.scope,
    now
  });
  const revisionMetadata = {
    ...(input.metadata ?? {}),
    idempotencyKey: input.idempotencyKey,
    ...(lineDiff ? { documentDiff: lineDiff } : {}),
    ...(revisionVisibility ? { [REVISION_VISIBILITY_METADATA_KEY]: revisionVisibility } : {}),
    // Parse wikilinks ONCE at write time and persist them on the revision, so inventory/backlink/
    // graph reads stop re-parsing every document's full content. Assigned after the input.metadata
    // spread so a caller-supplied key can never smuggle a fabricated link cache past the parser.
    [REVISION_LINK_CACHE_METADATA_KEY]: buildRevisionLinkCacheMetadata(parseObsidianLinks(normalized.content))
  };
  const revision: DocumentRevision = {
    id: revisionId,
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    scope: scope.scope,
    documentId,
    version,
    operation,
    parentRevisionId: previousRevision?.id,
    actorId: input.actorId,
    sourceUri,
    path: provisionalPath,
    title,
    mimeType,
    kind,
    extractionMode: normalized.extractionMode,
    content: normalized.content,
    contentHash,
    byteLength: decoded.byteLength || Buffer.byteLength(normalized.content, "utf8"),
    rawContentHash,
    rawContentRef,
    metadata: revisionMetadata,
    createdAt: now
  };

  const chunks = buildDocumentChunks({
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    scope: scope.scope,
    documentId,
    revisionId,
    kind,
    extractionMode: normalized.extractionMode,
    content: normalized.content,
    path: provisionalPath,
    title,
    now
  });
  const embeddingMode = input.embeddingMode ?? "default";
  const embeddingStatus: DocumentEmbeddingWriteStatus =
    embeddingMode === "deferred" ? "pending" : embeddingMode === "disabled" ? "disabled" : "not-applicable";
  const writeCompleteness = documentWriteCompleteness({
    documentId,
    revisionId,
    contentHash,
    chunks,
    embeddingStatus,
    status: "complete",
    now
  });
  revision.metadata = withDocumentWriteCompletenessMetadata(revisionMetadata, writeCompleteness);
  assertNoSecretMetadata(revision.metadata);

  const indexJob: DocumentIndexJob = {
    id: randomUUID(),
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    scope: scope.scope,
    documentId,
    revisionId,
    actorId: input.actorId,
    status: "succeeded",
    reason: "chunk-only",
    chunkCount: chunks.length,
    metadata: {
      contentHash,
      extractionMode: normalized.extractionMode,
      embeddingBackend: embeddingStatus === "pending" ? "supabase-retrieval" : "none",
      embeddingStatus,
      ...(embeddingStatus === "pending" ? { deferred: chunks.length } : {}),
      idempotencyKey: input.idempotencyKey,
      ...(acceptSecretRiskReason ? { acceptedSecretRisk: true } : {}),
      [DOCUMENT_WRITE_COMPLETENESS_METADATA_KEY]: writeCompleteness
    },
    queuedAt: now,
    startedAt: now,
    finishedAt: now
  };

  const document: DocumentRecord = {
    id: documentId,
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    scope: scope.scope,
    // Preserve the source binding on edit: a caller that omits contextSourceId (e.g. the web
    // document editor) must not silently unbind an Obsidian-managed doc. The vault sync always
    // passes contextSourceId explicitly, so it still rebinds/keeps as intended; only an omitted
    // value falls back to the existing binding. This makes the web read-only guard defense-in-depth
    // rather than the sole control. (archive/restore/patch already preserve it via `existing`.)
    contextSourceId,
    sourceUri,
    path: provisionalPath,
    title,
    mimeType,
    kind,
    status: "active",
    currentRevisionId: revisionId,
    currentVersion: version,
    contentHash,
    metadata: withDocumentWriteCompletenessMetadata(
      acceptSecretRiskReason ? { ...(input.metadata ?? {}), acceptedSecretRisk: true } : input.metadata,
      writeCompleteness
    ),
    createdBy: existing?.createdBy ?? input.actorId,
    updatedBy: input.actorId,
    createdAt: existing?.createdAt ?? now,
    updatedAt: now,
    lastIndexedAt: now
  };

  const receipt = createReceipt({
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    actorId: input.actorId,
    toolName: created ? "hub_create_document" : "hub_update_document",
    riskLevel: "write",
    status: "executed",
    idempotencyKey: input.idempotencyKey,
    outputHash: sha256({ document, revision, chunkIds: chunks.map((chunk) => chunk.id) }),
    input: {
      documentId,
      contextSourceId,
      path: provisionalPath,
      title,
      mimeType,
      kind,
      contentHash,
      parentRevisionId: input.parentRevisionId
    },
    metadata: {
      ...(acceptSecretRiskReason ? {
        acceptedSecretRisk: true,
        acceptedSecretRiskReason: acceptSecretRiskReason
      } : {})
    }
  });
  revision.sourceReceiptId = receipt.id;

  return { document, revision, chunks, indexJob, receipt, created };
}

export function repairIncompleteDocumentWrites(input: DocumentWriteRepairInput): DocumentWriteRepairResult {
  const now = input.now ?? new Date().toISOString();
  const requested = input.documentIds ? new Set(input.documentIds.map(String)) : undefined;
  const maxDocuments = input.maxDocuments === undefined ? Number.MAX_SAFE_INTEGER : Math.max(0, Math.floor(input.maxDocuments));
  const candidates = input.dataset.documents
    .filter((document) =>
      document.workspaceId === input.workspaceId &&
      document.status === "active" &&
      inScope(document, input.workspaceId, input.projectId) &&
      (!requested || requested.has(document.id))
    )
    .sort((left, right) => (left.path < right.path ? -1 : left.path > right.path ? 1 : 0) ||
      (left.id < right.id ? -1 : left.id > right.id ? 1 : 0))
    .slice(0, maxDocuments);

  const result: DocumentWriteRepairResult = {
    scanned: candidates.length,
    repairedDocuments: 0,
    chunksCreated: 0,
    indexJobsCreated: 0,
    documentsMarkedComplete: 0,
    unrepairable: 0,
    repairedDocumentIds: [],
    warnings: [],
    documents: [],
    chunks: [],
    indexJobs: []
  };

  for (const document of candidates) {
    const revision = input.dataset.documentRevisions.find((item) => item.id === document.currentRevisionId && item.documentId === document.id);
    if (!revision) {
      result.unrepairable += 1;
      result.warnings.push(`Document ${document.id} points at missing revision ${document.currentRevisionId}; rerun the source import to restore content.`);
      continue;
    }

    const expectedChunks = buildDocumentChunks({
      workspaceId: revision.workspaceId,
      projectId: revision.projectId,
      scope: revision.scope,
      documentId: document.id,
      revisionId: revision.id,
      kind: revision.kind,
      extractionMode: revision.extractionMode,
      content: revision.content,
      path: revision.path,
      title: revision.title,
      now
    });
    const existingChunks = input.dataset.documentChunks
      .filter((chunk) => chunk.documentId === document.id && chunk.revisionId === revision.id)
      .sort((left, right) => left.chunkIndex - right.chunkIndex);
    const chunksToCreate = expectedChunks.filter((expected) =>
      !existingChunks.some((chunk) => chunk.chunkIndex === expected.chunkIndex)
    );
    const staleChunkCount = existingChunks.filter((chunk) =>
      !expectedChunks.some((expected) => chunkMatchesExpected(chunk, expected))
    ).length;
    if (staleChunkCount > 0) {
      result.warnings.push(`Document ${document.id} has ${staleChunkCount} stale current-revision chunk row(s); repair kept them because deletion requires the durable store.`);
    }
    const canMarkComplete = staleChunkCount === 0 && existingChunks.length + chunksToCreate.length >= expectedChunks.length;

    const marker = documentWriteCompleteness({
      documentId: document.id,
      revisionId: revision.id,
      contentHash: revision.contentHash,
      chunks: expectedChunks,
      embeddingStatus: documentWriteCompletenessFromMetadata(document.metadata)?.embeddingStatus ?? "not-applicable",
      status: "complete",
      now
    });
    const latestJob = latestIndexJobForRevision(input.dataset, document.id, revision.id);
    const latestMarker = documentWriteCompletenessFromMetadata(latestJob?.metadata);
    const needsIndexJob = canMarkComplete && (
      !latestJob ||
        latestJob.chunkCount !== expectedChunks.length ||
        latestMarker?.revisionId !== revision.id ||
        latestMarker?.expectedChunkCount !== expectedChunks.length
    );
    const documentMarker = documentWriteCompletenessFromMetadata(document.metadata);
    const needsDocumentMarker = canMarkComplete && (
      documentMarker?.status !== "complete" ||
        documentMarker?.revisionId !== revision.id ||
        documentMarker?.contentHash !== revision.contentHash ||
        documentMarker?.expectedChunkCount !== expectedChunks.length
    );

    if (chunksToCreate.length === 0 && !needsIndexJob && !needsDocumentMarker) continue;

    result.chunks.push(...chunksToCreate);
    result.chunksCreated += chunksToCreate.length;
    if (needsIndexJob) {
      result.indexJobs.push({
        id: randomUUID(),
        workspaceId: document.workspaceId,
        projectId: document.projectId,
        scope: document.scope,
        documentId: document.id,
        revisionId: revision.id,
        actorId: input.actorId,
        status: "succeeded",
        reason: "repair-sweep",
        chunkCount: expectedChunks.length,
        metadata: {
          contentHash: revision.contentHash,
          extractionMode: revision.extractionMode,
          embeddingBackend: marker.embeddingStatus === "pending" ? "supabase-retrieval" : "none",
          embeddingStatus: marker.embeddingStatus,
          repairedAt: now,
          [DOCUMENT_WRITE_COMPLETENESS_METADATA_KEY]: marker
        },
        queuedAt: now,
        startedAt: now,
        finishedAt: now
      });
      result.indexJobsCreated += 1;
    }
    if (needsDocumentMarker) {
      result.documents.push({
        ...document,
        metadata: withDocumentWriteCompletenessMetadata(document.metadata, marker),
        lastIndexedAt: now,
        updatedAt: document.updatedAt
      });
      result.documentsMarkedComplete += 1;
    }
    result.repairedDocuments += 1;
    result.repairedDocumentIds.push(document.id);
  }

  return result;
}

export function pendingDocumentEmbeddingIds(input: PendingDocumentEmbeddingInput): UUID[] {
  const requested = input.documentIds ? new Set(input.documentIds.map(String)) : undefined;
  const ids: UUID[] = [];
  const limit = input.limit === undefined ? Number.MAX_SAFE_INTEGER : Math.max(0, Math.floor(input.limit));
  if (limit === 0) return ids;
  for (const document of input.dataset.documents
    .filter((item) =>
      item.workspaceId === input.workspaceId &&
      item.status === "active" &&
      inScope(item, input.workspaceId, input.projectId) &&
      (!input.contextSourceId || item.contextSourceId === input.contextSourceId) &&
      (!requested || requested.has(item.id))
    )
    .sort((left, right) => left.path.localeCompare(right.path))) {
    const revision = input.dataset.documentRevisions.find((item) => item.id === document.currentRevisionId && item.documentId === document.id);
    if (!revision) continue;
    const latestJob = latestIndexJobForRevision(input.dataset, document.id, revision.id);
    const status = typeof latestJob?.metadata?.embeddingStatus === "string"
      ? latestJob.metadata.embeddingStatus
      : documentWriteCompletenessFromMetadata(document.metadata)?.embeddingStatus;
    if (status === "pending" || status === "partial" || status === "degraded") {
      ids.push(document.id);
      if (ids.length >= limit) break;
    }
  }
  return ids;
}

export function documentIndexJobsWithEmbeddingStatus(input: DocumentEmbeddingStatusUpdateInput): DocumentIndexJob[] {
  const now = input.now ?? new Date().toISOString();
  const requested = new Set(input.documentIds.map(String));
  const updated: DocumentIndexJob[] = [];
  for (const document of input.dataset.documents.filter((item) => requested.has(item.id))) {
    const revision = input.dataset.documentRevisions.find((item) => item.id === document.currentRevisionId && item.documentId === document.id);
    if (!revision) continue;
    const job = latestIndexJobForRevision(input.dataset, document.id, revision.id);
    if (!job) continue;
    const marker = documentWriteCompletenessFromMetadata(job.metadata);
    updated.push({
      ...job,
      metadata: {
        ...(job.metadata ?? {}),
        ...(input.metadata ?? {}),
        embeddingStatus: input.status,
        embeddingStatusUpdatedAt: now,
        ...(marker
          ? {
              [DOCUMENT_WRITE_COMPLETENESS_METADATA_KEY]: {
                ...marker,
                embeddingStatus: input.status,
                updatedAt: now
              } satisfies DocumentWriteCompletenessMetadata
            }
          : {})
      }
    });
  }
  return updated;
}

export function archiveDocument(input: DocumentWriteInput & { documentId: UUID }): DocumentMutationResult {
  const existing = input.dataset.documents.find((item) => item.id === input.documentId && inScope(item, input.workspaceId, input.projectId));
  if (!existing) throw new Error(`Document ${input.documentId} was not found in scope.`);
  assertCanMutateDocument(input.dataset, existing, input);
  const current = currentRevision(input.dataset, existing);
  // The caller's parent goes through unchanged: upsertDocument answers an idempotent retry of this
  // same archive first, then refuses a stale parent before it writes anything. Checking here as
  // well would refuse that retry, whose parent is stale only because its first attempt landed.
  const result = upsertDocument({
    ...input,
    path: existing.path,
    title: existing.title,
    mimeType: existing.mimeType,
    content: current.content,
    metadata: existing.metadata,
    parentRevisionId: input.parentRevisionId ?? existing.currentRevisionId,
    operation: "archive"
  });
  result.document.status = "archived";
  result.revision.operation = "archive";
  result.receipt.toolName = "hub_archive_document";
  result.receipt.outputHash = sha256({ document: result.document, revision: result.revision, chunkIds: result.chunks.map((chunk) => chunk.id) });
  return result;
}

export function patchDocumentLines(input: DocumentLinePatchInput): DocumentLinePatchResult {
  const document = input.dataset.documents.find((item) => item.id === input.documentId && inScope(item, input.workspaceId, input.projectId));
  if (!document) throw new Error(`Document ${input.documentId} was not found in scope.`);
  assertCanMutateDocument(input.dataset, document, input);
  assertDocumentMutableInScope(document, input);
  if (input.parentRevisionId && document.currentRevisionId !== input.parentRevisionId) {
    throw new Error(`Document ${document.id} has current revision ${document.currentRevisionId}; received stale parent ${input.parentRevisionId}.`);
  }
  const revision = currentRevision(input.dataset, document);
  const { lines, finalNewline } = splitDocumentLines(revision.content);
  const startLine = input.startLine;
  const endLine = input.endLine ?? input.startLine;
  if (!Number.isInteger(startLine) || !Number.isInteger(endLine) || startLine < 1 || endLine < startLine) {
    throw new Error("Document line patch must use positive 1-based start/end lines.");
  }
  if (lines.length === 0 && (startLine !== 1 || endLine !== 1)) {
    throw new Error("Empty documents can only be patched at line 1.");
  }
  if (lines.length > 0 && endLine > lines.length) {
    throw new Error(`Document ${document.id} has ${lines.length} lines; requested end line ${endLine}.`);
  }
  const replacementLines = splitReplacementLines(input.replacementContent);
  const nextLines = [...lines];
  const deletedLineCount = lines.length === 0 ? 0 : endLine - startLine + 1;
  nextLines.splice(startLine - 1, endLine - startLine + 1, ...replacementLines);
  const nextContent = joinDocumentLines(nextLines, finalNewline);
  const diff = createDocumentLineDiff(revision.content, nextContent);
  const result = upsertDocument({
    dataset: input.dataset,
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    actorId: input.actorId,
    documentId: document.id,
    parentRevisionId: document.currentRevisionId,
    contextSourceId: document.contextSourceId,
    sourceUri: document.sourceUri,
    path: document.path,
    title: document.title,
    mimeType: document.mimeType,
    content: nextContent,
    rawContentRef: revision.rawContentRef,
    metadata: {
      ...(document.metadata ?? {}),
      ...(input.metadata ?? {}),
      linePatch: {
        startLine,
        endLine,
        insertedLineCount: replacementLines.length,
        deletedLineCount
      }
    },
    idempotencyKey: input.idempotencyKey,
    now: input.now
  });
  return {
    ...result,
    linePatch: {
      startLine,
      endLine,
      insertedLineCount: replacementLines.length,
      deletedLineCount,
      diff
    }
  };
}

export function restoreDocumentRevision(input: DocumentRestoreInput): DocumentMutationResult {
  const document = input.dataset.documents.find((item) => item.id === input.documentId && inScope(item, input.workspaceId, input.projectId));
  if (!document) throw new Error(`Document ${input.documentId} was not found in scope.`);
  assertCanMutateDocument(input.dataset, document, input);
  assertDocumentMutableInScope(document, input);
  if (input.parentRevisionId && document.currentRevisionId !== input.parentRevisionId) {
    throw new Error(`Document ${document.id} has current revision ${document.currentRevisionId}; received stale parent ${input.parentRevisionId}.`);
  }
  const target = input.dataset.documentRevisions.find((revision) => revision.id === input.targetRevisionId && revision.documentId === document.id);
  if (!target) throw new Error(`Revision ${input.targetRevisionId} was not found for document ${document.id}.`);
  assertCanReadDocumentRevision(input.dataset, document, target, input);
  const targetPath = assertSafeDocumentPath(target.path);
  const collision = input.dataset.documents.find((item) =>
    item.id !== document.id &&
    item.status === "active" &&
    item.workspaceId === input.workspaceId &&
    inMutationScope(item, input.workspaceId, input.projectId) &&
    item.path === targetPath
  );
  if (collision) throw new Error(`Document path ${targetPath} is already used by active document ${collision.id}.`);
  return upsertDocument({
    dataset: input.dataset,
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    actorId: input.actorId,
    documentId: document.id,
    parentRevisionId: input.parentRevisionId ?? document.currentRevisionId,
    contextSourceId: document.contextSourceId,
    sourceUri: target.sourceUri,
    path: targetPath,
    title: target.title,
    mimeType: target.mimeType,
    content: target.content,
    rawContentRef: target.rawContentRef,
    metadata: {
      ...(document.metadata ?? {}),
      ...(input.metadata ?? {}),
      restoredFromRevisionId: target.id,
      restoredFromVersion: target.version
    },
    operation: "restore",
    idempotencyKey: input.idempotencyKey,
    now: input.now
  });
}
