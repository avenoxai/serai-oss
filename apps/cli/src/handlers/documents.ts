import {
  SqliteHubStore,
  buildCompiledContextSourceDocumentInput,
  createReceipt,
  documentIndexJobsWithEmbeddingStatus,
  pendingDocumentEmbeddingIds,
  projectDocumentSearchResultForAgent,
  repairIncompleteDocumentWrites,
  sha256,
  type HubStore,
  type LocalDocumentEmbedding,
  type LocalDocumentQueryEmbedding,
  type UUID
} from "@serai/core";
import { closeSync, fstatSync, openSync, readSync } from "node:fs";
import {
  assertSurface,
  documentReplacementContentFromFlags,
  documentWritePayloadFromFlags,
  parseCsv,
  parseOptionalListLimit,
  parseMetadata,
  parseRetrievalBudget,
  requireDocumentId,
  requireTargetRevision
} from "../cli-validators.js";
import { markHydrationDependentResult, possiblyDegradedNotFoundError } from "../dispatch/honest-reads.js";

const DOCUMENT_LOOKUP_READ_COMMANDS = new Set([
  "document-content",
  "document-context",
  "document-lines",
  "document-history",
  "document-backlinks"
]);

function localEmbeddingJsonFile(path: unknown): unknown {
  const maximumBytes = 1_048_576;
  const fd = openSync(String(path), "r");
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > maximumBytes) throw new Error("Local embedding input must be a regular JSON file of at most 1 MiB.");
    // Bound the actual read as well as the initial stat: another process can grow the file.
    const bytes = Buffer.allocUnsafe(maximumBytes + 1);
    let length = 0;
    while (length < bytes.length) {
      const read = readSync(fd, bytes, length, bytes.length - length, null);
      if (read === 0) break;
      length += read;
    }
    if (length > maximumBytes) throw new Error("Local embedding input exceeds 1 MiB.");
    return JSON.parse(bytes.subarray(0, length).toString("utf8"));
  } finally { closeSync(fd); }
}

export interface DocumentsCommandInput {
  command: string;
  flags: Record<string, unknown>;
  runtimeStore: HubStore;
  workspaceId: UUID;
  projectId?: UUID;
  actorId: UUID;
  degradedFacets?: readonly string[];
}

export async function handleDocumentsCommand(input: DocumentsCommandInput): Promise<unknown> {
  const { command, flags, runtimeStore, workspaceId, projectId, actorId, degradedFacets } = input;

  try {
    switch (command) {
    case "documents": {
      return markHydrationDependentResult(command, runtimeStore.listDocuments({
        workspaceId,
        projectId,
        actorId,
        surface: assertSurface(String(flags.surface)),
        contextSourceId: flags.contextSource ? String(flags.contextSource) : undefined,
        status: flags.includeArchived ? "all" : "active"
      }), degradedFacets);
    }

    case "document-create": {
      const writePayload = documentWritePayloadFromFlags(flags);
      return runtimeStore.upsertDocument({
        workspaceId,
        projectId,
        actorId,
        contextSourceId: flags.contextSource ? String(flags.contextSource) : undefined,
        documentId: flags.documentId ? String(flags.documentId) : undefined,
        sourceUri: flags.originPath ? String(flags.originPath) : undefined,
        path: writePayload.path,
        title: writePayload.title,
        mimeType: writePayload.mimeType,
        content: writePayload.content,
        contentBase64: writePayload.contentBase64,
        rawContentRef: writePayload.rawContentRef,
        metadata: writePayload.metadata,
        acceptSecretRiskReason: writePayload.acceptSecretRiskReason,
        idempotencyKey: flags.idempotencyKey ? String(flags.idempotencyKey) : undefined
      });
    }

    case "document-update": {
      const writePayload = documentWritePayloadFromFlags(flags);
      return runtimeStore.upsertDocument({
        workspaceId,
        projectId,
        actorId,
        contextSourceId: flags.contextSource ? String(flags.contextSource) : undefined,
        documentId: requireDocumentId(flags),
        parentRevisionId: flags.parentRevision ? String(flags.parentRevision) : undefined,
        sourceUri: flags.originPath ? String(flags.originPath) : undefined,
        path: writePayload.path,
        title: writePayload.title,
        mimeType: writePayload.mimeType,
        content: writePayload.content,
        contentBase64: writePayload.contentBase64,
        rawContentRef: writePayload.rawContentRef,
        metadata: writePayload.metadata,
        acceptSecretRiskReason: writePayload.acceptSecretRiskReason,
        idempotencyKey: flags.idempotencyKey ? String(flags.idempotencyKey) : undefined
      });
    }

    case "document-move": {
      const writePayload = documentWritePayloadFromFlags(flags);
      if (!writePayload.path) throw new Error("document-move requires --path.");
      return runtimeStore.moveDocument({
        workspaceId,
        projectId,
        actorId,
        documentId: requireDocumentId(flags),
        parentRevisionId: flags.parentRevision ? String(flags.parentRevision) : undefined,
        path: writePayload.path,
        title: writePayload.title,
        metadata: writePayload.metadata,
        idempotencyKey: flags.idempotencyKey ? String(flags.idempotencyKey) : undefined
      });
    }

    case "document-content":
      return runtimeStore.getDocumentContent({
        workspaceId,
        projectId,
        actorId,
        surface: assertSurface(String(flags.surface)),
        documentId: requireDocumentId(flags),
        revisionId: flags.parentRevision ? String(flags.parentRevision) : undefined,
        includeRawRef: Boolean(flags.includeRawRef)
      });

    case "document-context":
      // Document-scoped hybrid retrieval when a vector backend is present (context v3 T3);
      // lexical rankChunks otherwise — same degrade posture as document-search.
      return runtimeStore.getDocumentContextSemantic({
        workspaceId,
        projectId,
        actorId,
        surface: assertSurface(String(flags.surface)),
        documentId: requireDocumentId(flags),
        revisionId: flags.parentRevision ? String(flags.parentRevision) : undefined,
        query: flags.query ? String(flags.query) : flags.task ? String(flags.task) : undefined,
        maxChunks: flags.maxChunks ? Number(flags.maxChunks) : undefined,
        budget: parseRetrievalBudget(flags)
      });

    case "document-search": {
      if (!flags.query && !flags.task) throw new Error("document-search requires --query or --task.");
      const query = flags.query ? String(flags.query) : String(flags.task);
      let queryEmbedding: LocalDocumentQueryEmbedding | undefined;
      if (flags.localIndex || flags.queryEmbeddingFile) {
        if (!flags.localIndex || !flags.queryEmbeddingFile) throw new Error("Local semantic search requires both --localIndex and --queryEmbeddingFile.");
        if (!(runtimeStore instanceof SqliteHubStore)) throw new Error("--localIndex requires the selected SQLite runtime store.");
        queryEmbedding = localEmbeddingJsonFile(flags.queryEmbeddingFile) as LocalDocumentQueryEmbedding;
        if (!queryEmbedding || !Array.isArray(queryEmbedding.vector) || queryEmbedding.vector.length !== queryEmbedding.dimensions || queryEmbedding.vector.length === 0 || queryEmbedding.vector.length > 4096 || queryEmbedding.vector.some(value => typeof value !== "number" || !Number.isFinite(value))) throw new Error("Query embedding JSON requires a finite non-empty vector with matching dimensions and embedding-space metadata.");
        await runtimeStore.configureLocalDocumentIndex(String(flags.localIndex));
      }
      // Semantic hybrid retrieval when a vector backend is present, keyword otherwise. The query
      // may carry oversight facets (author:/surface:/kind:/path:/since:/run:) applied post-gate.
      return markHydrationDependentResult(command, projectDocumentSearchResultForAgent(await runtimeStore.searchDocumentsSemantic({
        workspaceId,
        projectId,
        actorId,
        surface: assertSurface(String(flags.surface)),
        query,
        ...(queryEmbedding ? { queryEmbedding } : {}),
        contextSourceId: flags.contextSource ? String(flags.contextSource) : undefined,
        maxItems: parseOptionalListLimit(flags.maxItems !== undefined ? flags.maxItems : flags.limit)
      }), query, Boolean(flags.verbose)), degradedFacets);
    }

    case "document-reindex": {
      if (!flags.localIndex && (flags.embeddingFile || flags.indexCursor || flags.indexTable || flags.pruneIndex)) throw new Error("Local index maintenance flags require --localIndex.");
      if (flags.localIndex) {
        if (!(runtimeStore instanceof SqliteHubStore)) throw new Error("--localIndex requires the selected SQLite runtime store.");
        if ((flags.pruneIndex && (flags.embeddingFile || flags.indexTable)) || (flags.embeddingFile && (flags.indexCursor || flags.indexTable))) throw new Error("Choose one local index operation: archive import, --embeddingFile, or --pruneIndex.");
        await runtimeStore.configureLocalDocumentIndex(String(flags.localIndex));
        const scope = { workspaceId, projectId, actorId };
        if (flags.pruneIndex) return runtimeStore.pruneLocalDocumentIndex({
          cursor: flags.indexCursor ? JSON.parse(String(flags.indexCursor)) : undefined,
          scope,
          limit: flags.batchSize !== undefined ? Number(flags.batchSize) : undefined
        });
        if (flags.embeddingFile) {
          const records = localEmbeddingJsonFile(flags.embeddingFile);
          if (!Array.isArray(records)) throw new Error("--embeddingFile must contain an array of at most 256 lineage-stamped document embeddings.");
          return runtimeStore.updateLocalDocumentIndex(records as LocalDocumentEmbedding[], scope);
        }
        return runtimeStore.importLocalDocumentIndex({
          scope,
          table: flags.indexTable ? String(flags.indexTable) as "embedding_docs" | "embedding_repo_chunks" : undefined,
          cursor: flags.indexCursor ? JSON.parse(String(flags.indexCursor)) : undefined,
          limit: flags.batchSize !== undefined ? Number(flags.batchSize) : undefined
        });
      }
      const documentIds = flags.documentId
        ? [String(flags.documentId)]
        : runtimeStore.snapshot().documents
          .filter((document) =>
            document.workspaceId === workspaceId &&
            document.status === "active" &&
            (projectId ? document.scope === "global" || document.projectId === projectId : document.scope === "global")
          )
          .map((document) => document.id);
      if (!runtimeStore.ensureDocumentEmbeddings) {
        return {
          requestedDocuments: documentIds.length,
          candidateChunks: 0,
          embedded: 0,
          tokensEmbedded: 0,
          deferred: 0,
          warnings: ["document reindex requires a vector-backed runtime store; current store has no embedding backend."]
        };
      }
      return await runtimeStore.ensureDocumentEmbeddings({
        workspaceId,
        projectId,
        actorId,
        documentIds,
        maxTokens: flags.maxTokens !== undefined ? Number(flags.maxTokens) : undefined
      });
    }

    case "docs-embed-repair":
    case "docs:embed-repair": {
      const requestedDocumentIds = parseCsv(flags.documentId);
      const maxDocuments = Math.max(1, Number(flags.maxDocuments ?? 500));
      const batchSize = Math.max(1, Number(flags.batchSize ?? 50));
      const maxTokens = flags.maxTokens !== undefined ? Number(flags.maxTokens) : undefined;
      const structural = repairIncompleteDocumentWrites({
        dataset: runtimeStore.snapshot(),
        workspaceId,
        projectId,
        actorId,
        documentIds: requestedDocumentIds,
        maxDocuments,
        now: new Date().toISOString()
      });
      for (const chunk of structural.chunks) runtimeStore.appendDocumentChunk(chunk);
      for (const job of structural.indexJobs) runtimeStore.appendDocumentIndexJob(job);
      for (const document of structural.documents) runtimeStore.appendDocument(document);

      const pendingIds = pendingDocumentEmbeddingIds({
        dataset: runtimeStore.snapshot(),
        workspaceId,
        projectId,
        contextSourceId: flags.contextSource ? String(flags.contextSource) : undefined,
        documentIds: requestedDocumentIds,
        limit: maxDocuments
      });
      const warnings = [...structural.warnings];
      let embedded = 0;
      let tokensEmbedded = 0;
      let deferred = 0;
      let candidateChunks = 0;
      let batches = 0;
      let remainingTokens = maxTokens;

      if (!runtimeStore.ensureDocumentEmbeddings) {
        if (pendingIds.length > 0) {
          warnings.push("docs embed-repair requires a vector-backed runtime store; current store has no embedding backend.");
          deferred += pendingIds.length;
        }
      } else {
        for (let offset = 0; offset < pendingIds.length; offset += batchSize) {
          if (remainingTokens !== undefined && remainingTokens <= 0) {
            deferred += pendingIds.length - offset;
            break;
          }
          const documentIds = pendingIds.slice(offset, offset + batchSize);
          const outcome = await runtimeStore.ensureDocumentEmbeddings({
            workspaceId,
            projectId,
            actorId,
            documentIds,
            maxTokens: remainingTokens
          });
          batches += 1;
          candidateChunks += outcome.candidateChunks;
          embedded += outcome.embedded;
          tokensEmbedded += outcome.tokensEmbedded;
          deferred += outcome.deferred;
          warnings.push(...outcome.warnings);
          const status = outcome.warnings.length ? "degraded" : outcome.deferred > 0 ? "partial" : "succeeded";
          for (const job of documentIndexJobsWithEmbeddingStatus({
            dataset: runtimeStore.snapshot(),
            documentIds,
            status,
            now: new Date().toISOString(),
            metadata: {
              embedded: outcome.embedded,
              tokensEmbedded: outcome.tokensEmbedded,
              deferred: outcome.deferred,
              warnings: outcome.warnings
            }
          })) {
            runtimeStore.appendDocumentIndexJob(job);
          }
          if (remainingTokens !== undefined) remainingTokens = Math.max(0, remainingTokens - outcome.tokensEmbedded);
        }
      }

      const output = {
        structuralRepair: {
          scanned: structural.scanned,
          repairedDocuments: structural.repairedDocuments,
          chunksCreated: structural.chunksCreated,
          indexJobsCreated: structural.indexJobsCreated,
          documentsMarkedComplete: structural.documentsMarkedComplete,
          unrepairable: structural.unrepairable
        },
        embeddingRepair: {
          requestedDocuments: pendingIds.length,
          batches,
          candidateChunks,
          embedded,
          tokensEmbedded,
          deferred,
          warnings
        }
      };
      const receipt = runtimeStore.appendReceipt(createReceipt({
        workspaceId,
        projectId,
        actorId,
        toolName: "hub_docs_embed_repair",
        riskLevel: "write",
        status: "executed",
        outputHash: sha256(output),
        input: {
          contextSourceId: flags.contextSource ? String(flags.contextSource) : undefined,
          requestedDocumentIds,
          maxDocuments,
          batchSize,
          maxTokens,
          pendingDocuments: pendingIds.length,
          embedded,
          deferred,
          warnings
        }
      }));
      return { ...output, receipt };
    }

    case "document-compile": {
      const writePayload = documentWritePayloadFromFlags(flags);
      const title = writePayload.title ?? (flags.name ? String(flags.name) : undefined);
      if (!flags.contextSource) throw new Error("document-compile requires --contextSource.");
      if (!title) throw new Error("document-compile requires --title or --name.");
      const content = writePayload.content ?? (writePayload.contentBase64 ? Buffer.from(writePayload.contentBase64, "base64").toString("utf8") : undefined);
      if (content === undefined) throw new Error("document-compile requires --content or --contentBase64.");
      const compiledInput = buildCompiledContextSourceDocumentInput({
        dataset: runtimeStore.snapshot(),
        workspaceId,
        projectId,
        actorId,
        contextSourceId: String(flags.contextSource),
        title,
        content,
        path: writePayload.path,
        sourceRevisionIds: flags.sourceRevision ? parseCsv(flags.sourceRevision) : undefined,
        sourceChunkIds: flags.sourceChunk ? parseCsv(flags.sourceChunk) : undefined
      });
      return runtimeStore.upsertDocument({
        ...compiledInput,
        idempotencyKey: flags.idempotencyKey ? String(flags.idempotencyKey) : undefined
      });
    }

    case "document-lines": {
      const documentId = requireDocumentId(flags);
      const requestedEndLine = flags.endLine ? Number(flags.endLine) : undefined;
      const read = (endLine: number | undefined) => runtimeStore.getDocumentLines({
        workspaceId,
        projectId,
        actorId,
        surface: assertSurface(String(flags.surface)),
        documentId,
        revisionId: flags.parentRevision ? String(flags.parentRevision) : undefined,
        startLine: flags.startLine ? Number(flags.startLine) : undefined,
        endLine,
        includeRawRef: Boolean(flags.includeRawRef)
      });
      try {
        return read(requestedEndLine);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        const overshoot = /^Document .+ has (\d+) lines; requested end line (\d+)\.$/.exec(message);
        if (!overshoot || requestedEndLine === undefined || Number(overshoot[2]) !== requestedEndLine) throw error;
        const eofLine = Number(overshoot[1]);
        const result = read(eofLine);
        return {
          ...result,
          note: `Requested end line ${requestedEndLine} exceeds EOF at line ${eofLine}; returned available lines ${result.startLine}-${result.endLine}.`
        };
      }
    }

    case "document-edit-lines":
      return runtimeStore.patchDocumentLines({
        workspaceId,
        projectId,
        actorId,
        documentId: requireDocumentId(flags),
        parentRevisionId: flags.parentRevision ? String(flags.parentRevision) : undefined,
        startLine: flags.startLine !== undefined ? Number(flags.startLine) : 1,
        endLine: flags.endLine !== undefined ? Number(flags.endLine) : flags.startLine !== undefined ? Number(flags.startLine) : 1,
        replacementContent: documentReplacementContentFromFlags(flags),
        metadata: parseMetadata(flags.metadata),
        idempotencyKey: flags.idempotencyKey ? String(flags.idempotencyKey) : undefined
      });

    case "document-history":
      return runtimeStore.getDocumentHistory({
        workspaceId,
        projectId,
        actorId,
        surface: assertSurface(String(flags.surface)),
        documentId: requireDocumentId(flags),
        windowDays: flags.windowDays ? Number(flags.windowDays) : undefined,
        maxChanges: flags.maxChanges ? Number(flags.maxChanges) : undefined,
        maxDiffLines: flags.maxDiffLines ? Number(flags.maxDiffLines) : undefined
      });

    case "document-restore":
      return runtimeStore.restoreDocumentRevision({
        workspaceId,
        projectId,
        actorId,
        documentId: requireDocumentId(flags),
        targetRevisionId: requireTargetRevision(flags),
        parentRevisionId: flags.parentRevision ? String(flags.parentRevision) : undefined,
        metadata: parseMetadata(flags.metadata),
        idempotencyKey: flags.idempotencyKey ? String(flags.idempotencyKey) : undefined
      });

    case "document-archive":
      return runtimeStore.archiveDocument({
        workspaceId,
        projectId,
        actorId,
        documentId: requireDocumentId(flags),
        parentRevisionId: flags.parentRevision ? String(flags.parentRevision) : undefined,
        idempotencyKey: flags.idempotencyKey ? String(flags.idempotencyKey) : undefined
      });

    case "document-backlinks":
      return runtimeStore.getDocumentBacklinks({
        workspaceId,
        projectId,
        actorId,
        surface: assertSurface(String(flags.surface)),
        documentId: requireDocumentId(flags)
      });

    case "document-provenance":
      return runtimeStore.getDocumentProvenance({
        workspaceId,
        projectId,
        actorId,
        surface: assertSurface(String(flags.surface)),
        documentId: flags.documentId ? String(flags.documentId) : undefined,
        status: flags.includeArchived ? "all" : undefined,
        staleAfterDays: flags.staleAfterDays ? Number(flags.staleAfterDays) : undefined
      });

    case "document-gardener":
      return runtimeStore.planDocumentGardener({
        workspaceId,
        projectId,
        actorId,
        surface: assertSurface(String(flags.surface)),
        contextSourceId: flags.contextSource ? String(flags.contextSource) : undefined,
        status: flags.includeArchived ? "all" : undefined,
        staleAfterDays: flags.staleAfterDays ? Number(flags.staleAfterDays) : undefined
      });

    case "document-graph":
      return runtimeStore.buildDocumentGraph({
        workspaceId,
        projectId,
        actorId,
        surface: assertSurface(String(flags.surface)),
        maxNodes: flags.maxNodes ? Number(flags.maxNodes) : undefined
      });

    default:
      throw new Error(`Unsupported documents command: ${command}`);
    }
  } catch (error) {
    if (DOCUMENT_LOOKUP_READ_COMMANDS.has(command)) {
      throw possiblyDegradedNotFoundError(error, "documents", degradedFacets);
    }
    throw error;
  }
}
