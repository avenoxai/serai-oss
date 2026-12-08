import { authenticateMcpRequest } from "../auth.js";
import { projectDocumentSearchResultForAgent, type AgentSurface } from "@serai/core";
import { z } from "zod";
import {
  agentSurfaceSchema,
  authInputSchema,
  governedInvocationInputSchema,
  invokeGovernedMcpTool,
  jsonResponse,
  registerTool,
} from "../server-context.js";

/** documents domain tools — registerTool() calls extracted verbatim from the pre-split index.ts. */
export function registerDocumentsTools(): void {


registerTool(
  "hub_list_documents",
  "List documents visible to the actor as an inventory tree with resolved document links. Use search/content/context tools for body retrieval.",
  {
    workspaceId: z.string().optional(),
    projectId: z.string().optional(),
    actorId: z.string().optional(),
    surface: agentSurfaceSchema.default("mcp"),
    contextSourceId: z.string().optional(),
    status: z.enum(["active", "archived", "all"]).optional().default("active"),
    hubToken: z.string().optional()
  },
  async (input, handlerContext) => {
    const auth = authenticateMcpRequest(input);
    return jsonResponse(handlerContext.store.listDocuments({
      workspaceId: auth.workspaceId,
      projectId: input.projectId,
      actorId: auth.actorId,
      surface: input.surface as AgentSurface,
      contextSourceId: input.contextSourceId,
      status: input.status
    }));
  }
);


registerTool(
  "hub_create_document",
  "Create a document context artifact from markdown/text/code/metadata or a raw blob reference. Writes are receipt-backed, versioned, indexed, and default seat-private.",
  {
    workspaceId: z.string().optional(),
    projectId: z.string().optional(),
    actorId: z.string().optional(),
    contextSourceId: z.string().optional(),
    documentId: z.string().optional(),
    sourceUri: z.string().optional(),
    path: z.string().optional(),
    title: z.string().optional(),
    mimeType: z.string().optional(),
    content: z.string().optional(),
    contentBase64: z.string().optional(),
    rawContentRef: z.string().optional(),
    metadata: z.record(z.unknown()).optional(),
    ...governedInvocationInputSchema,
    ...authInputSchema
  },
  async (input, handlerContext) => {
    const auth = authenticateMcpRequest(input);
    return invokeGovernedMcpTool({ ...input, ...auth }, "hub.create_document", {
      contextSourceId: input.contextSourceId,
      documentId: input.documentId,
      sourceUri: input.sourceUri,
      path: input.path,
      title: input.title,
      mimeType: input.mimeType,
      content: input.content,
      contentBase64: input.contentBase64,
      rawContentRef: input.rawContentRef,
      metadata: input.metadata,
      idempotencyKey: input.idempotencyKey
    });
  }
);


registerTool(
  "hub_update_document",
  "Update a document context artifact. Pass parentRevisionId to enforce stale-write protection.",
  {
    workspaceId: z.string().optional(),
    projectId: z.string().optional(),
    actorId: z.string().optional(),
    documentId: z.string(),
    parentRevisionId: z.string().optional(),
    contextSourceId: z.string().optional(),
    sourceUri: z.string().optional(),
    path: z.string().optional(),
    title: z.string().optional(),
    mimeType: z.string().optional(),
    content: z.string().optional(),
    contentBase64: z.string().optional(),
    rawContentRef: z.string().optional(),
    metadata: z.record(z.unknown()).optional(),
    ...governedInvocationInputSchema,
    ...authInputSchema
  },
  async (input, handlerContext) => {
    const auth = authenticateMcpRequest(input);
    return invokeGovernedMcpTool({ ...input, ...auth }, "hub.update_document", {
      documentId: input.documentId,
      parentRevisionId: input.parentRevisionId,
      contextSourceId: input.contextSourceId,
      sourceUri: input.sourceUri,
      path: input.path,
      title: input.title,
      mimeType: input.mimeType,
      content: input.content,
      contentBase64: input.contentBase64,
      rawContentRef: input.rawContentRef,
      metadata: input.metadata,
      idempotencyKey: input.idempotencyKey
    });
  }
);


registerTool(
  "hub_move_document",
  "Move or rename a document without changing its content. Writes a move revision, rekeys current chunks using the existing stable embedding key scheme, and preserves backlink resolution by title/alias.",
  {
    workspaceId: z.string().optional(),
    projectId: z.string().optional(),
    actorId: z.string().optional(),
    documentId: z.string(),
    parentRevisionId: z.string().optional(),
    path: z.string(),
    title: z.string().optional(),
    metadata: z.record(z.unknown()).optional(),
    ...governedInvocationInputSchema,
    ...authInputSchema
  },
  async (input, handlerContext) => {
    const auth = authenticateMcpRequest(input);
    return invokeGovernedMcpTool({ ...input, ...auth }, "hub.move_document", {
      documentId: input.documentId,
      parentRevisionId: input.parentRevisionId,
      path: input.path,
      title: input.title,
      metadata: input.metadata,
      idempotencyKey: input.idempotencyKey
    });
  }
);


registerTool(
  "hub_compile_context_source",
  "Create or update an agent-authored compiled knowledge document from a markdown/vault context source. The hub records source revision/chunk provenance but does not generate the body.",
  {
    workspaceId: z.string().optional(),
    projectId: z.string().optional(),
    actorId: z.string(),
    contextSourceId: z.string(),
    title: z.string(),
    content: z.string(),
    path: z.string().optional(),
    sourceRevisionIds: z.array(z.string()).optional(),
    sourceChunkIds: z.array(z.string()).optional(),
    ...governedInvocationInputSchema,
    ...authInputSchema
  },
  async (input, handlerContext) => {
    const auth = authenticateMcpRequest(input);
    return invokeGovernedMcpTool({ ...input, ...auth }, "hub.compile_context_source", {
      contextSourceId: input.contextSourceId,
      title: input.title,
      content: input.content,
      path: input.path,
      sourceRevisionIds: input.sourceRevisionIds,
      sourceChunkIds: input.sourceChunkIds,
      idempotencyKey: input.idempotencyKey
    });
  }
);


registerTool(
  "hub_archive_document",
  "Archive a document context artifact while preserving its revision and receipt history.",
  {
    workspaceId: z.string().optional(),
    projectId: z.string().optional(),
    actorId: z.string().optional(),
    documentId: z.string(),
    parentRevisionId: z.string().optional(),
    ...governedInvocationInputSchema,
    ...authInputSchema
  },
  async (input, handlerContext) => {
    const auth = authenticateMcpRequest(input);
    return invokeGovernedMcpTool({ ...input, ...auth }, "hub.archive_document", {
      documentId: input.documentId,
      parentRevisionId: input.parentRevisionId,
      idempotencyKey: input.idempotencyKey
    });
  }
);


registerTool(
  "hub_get_document_content",
  "Return the full extracted content for a visible document revision. includeRawRef requires raw-io access.",
  {
    workspaceId: z.string().optional(),
    projectId: z.string().optional(),
    actorId: z.string().optional(),
    surface: agentSurfaceSchema.default("mcp"),
    documentId: z.string(),
    revisionId: z.string().optional(),
    includeRawRef: z.boolean().optional(),
    hubToken: z.string().optional()
  },
  async (input, handlerContext) => {
    const auth = authenticateMcpRequest(input);
    return jsonResponse(handlerContext.store.getDocumentContent({
      workspaceId: auth.workspaceId,
      projectId: input.projectId,
      actorId: auth.actorId,
      surface: input.surface as AgentSurface,
      documentId: input.documentId,
      revisionId: input.revisionId,
      includeRawRef: input.includeRawRef
    }));
  }
);


registerTool(
  "hub_get_document_context",
  "Return the best matching chunks for one document, using Serai's document index and receipting the retrieval.",
  {
    workspaceId: z.string().optional(),
    projectId: z.string().optional(),
    actorId: z.string().optional(),
    surface: agentSurfaceSchema.default("mcp"),
    documentId: z.string(),
    revisionId: z.string().optional(),
    query: z.string().optional(),
    maxChunks: z.number().int().positive().max(50).optional(),
    hubToken: z.string().optional()
  },
  async (input, handlerContext) => {
    const auth = authenticateMcpRequest(input);
    // Document-scoped hybrid retrieval when a vector backend is present (context v3 T3);
    // lexical rankChunks otherwise — same degrade posture as hub_search_documents.
    return jsonResponse(await handlerContext.store.getDocumentContextSemantic({
      workspaceId: auth.workspaceId,
      projectId: input.projectId,
      actorId: auth.actorId,
      surface: input.surface as AgentSurface,
      documentId: input.documentId,
      revisionId: input.revisionId,
      query: input.query,
      maxChunks: input.maxChunks
    }));
  }
);


registerTool(
  "hub_search_documents",
  "Search visible indexed document chunks across the scoped project/workspace context. Returns compact handles and bounded snippets by default; set includeFullContent=true only when complete revision/chunk records are required. Uses semantic hybrid retrieval when a vector backend is available and degrades to keyword search otherwise. The query supports oversight facets stripped from the free text: author:, surface:, kind:, path:, since:, run: (e.g. `deploy runbook author:agent_codex since:7d kind:markdown`). Facets only narrow what the actor may already read.",
  {
    workspaceId: z.string().optional(),
    projectId: z.string().optional(),
    actorId: z.string().optional(),
    surface: agentSurfaceSchema.default("mcp"),
    query: z.string(),
    contextSourceId: z.string().optional(),
    maxItems: z.number().int().positive().max(50).optional(),
    includeFullContent: z.boolean().optional().default(false),
    hubToken: z.string().optional()
  },
  async (input, handlerContext) => {
    const auth = authenticateMcpRequest(input);
    return jsonResponse(projectDocumentSearchResultForAgent(await handlerContext.store.searchDocumentsSemantic({
      workspaceId: auth.workspaceId,
      projectId: input.projectId,
      actorId: auth.actorId,
      surface: input.surface as AgentSurface,
      query: input.query,
      contextSourceId: input.contextSourceId,
      maxItems: input.maxItems
    }), input.query, input.includeFullContent));
  }
);


registerTool(
  "hub_reindex_documents",
  "Backfill semantic retrieval embeddings for active documents in scope, or one document when documentId is supplied. Vector-backed stores report real embedded/deferred counts; non-vector stores return an honest no-backend warning.",
  {
    workspaceId: z.string().optional(),
    projectId: z.string().optional(),
    actorId: z.string().optional(),
    documentId: z.string().optional(),
    maxTokens: z.number().int().nonnegative().optional(),
    hubToken: z.string().optional()
  },
  async (input, handlerContext) => {
    const auth = authenticateMcpRequest(input);
    const workspaceId = auth.workspaceId;
    const projectId = input.projectId;
    const actorId = auth.actorId ?? input.actorId;
    const documentIds = input.documentId
      ? [input.documentId]
      : handlerContext.store.snapshot().documents
        .filter((document) =>
          document.workspaceId === workspaceId &&
          document.status === "active" &&
          (projectId ? document.scope === "global" || document.projectId === projectId : document.scope === "global")
        )
        .map((document) => document.id);
    if (!handlerContext.store.ensureDocumentEmbeddings) {
      return jsonResponse({
        requestedDocuments: documentIds.length,
        candidateChunks: 0,
        embedded: 0,
        tokensEmbedded: 0,
        deferred: 0,
        warnings: ["document reindex requires a vector-backed runtime store; current store has no embedding backend."]
      });
    }
    return jsonResponse(await handlerContext.store.ensureDocumentEmbeddings({
      workspaceId,
      projectId,
      actorId,
      documentIds,
      maxTokens: input.maxTokens
    }));
  }
);


registerTool(
  "hub_get_document_backlinks",
  "List inbound document links (backlinks) to a document, computed ONLY over documents the actor can read. A source the viewer cannot read never appears, and an invisible target returns an empty set with no document echoed (no existence leak). Dangling/unresolved links are outgoing references and are not included. Backlinks are scoped to the same workspace/project as the call — links from a project-scoped note to a global-scope target are not surfaced when projectId is omitted.",
  {
    workspaceId: z.string().optional(),
    projectId: z.string().optional(),
    actorId: z.string().optional(),
    surface: agentSurfaceSchema.default("mcp"),
    documentId: z.string(),
    hubToken: z.string().optional()
  },
  async (input, handlerContext) => {
    const auth = authenticateMcpRequest(input);
    return jsonResponse(handlerContext.store.getDocumentBacklinks({
      workspaceId: auth.workspaceId,
      projectId: input.projectId,
      actorId: auth.actorId,
      surface: input.surface as AgentSurface,
      documentId: input.documentId
    }));
  }
);


registerTool(
  "hub_document_provenance",
  "Return per-document oversight provenance for documents visible to the actor (or one when documentId is given): authoring agent + surface, the producing run/session, age in days, an age-based staleness flag, and a needs-reindex signal (content edited after its last index pass). Use it to audit what an agent fleet has written and how fresh it is.",
  {
    workspaceId: z.string().optional(),
    projectId: z.string().optional(),
    actorId: z.string().optional(),
    surface: agentSurfaceSchema.default("mcp"),
    documentId: z.string().optional(),
    status: z.enum(["active", "archived", "all"]).optional(),
    staleAfterDays: z.number().int().positive().max(3650).optional(),
    hubToken: z.string().optional()
  },
  async (input, handlerContext) => {
    const auth = authenticateMcpRequest(input);
    return jsonResponse(handlerContext.store.getDocumentProvenance({
      workspaceId: auth.workspaceId,
      projectId: input.projectId,
      actorId: auth.actorId,
      surface: input.surface as AgentSurface,
      documentId: input.documentId,
      status: input.status,
      staleAfterDays: input.staleAfterDays
    }));
  }
);


registerTool(
  "hub_document_gardener",
  "Plan non-destructive document lifecycle maintenance for visible documents: computed lifecycle state, injection score factors, stale/reindex/link repair recommendations, and compiled/canonical preference hints.",
  {
    workspaceId: z.string().optional(),
    projectId: z.string().optional(),
    actorId: z.string().optional(),
    surface: agentSurfaceSchema.default("mcp"),
    contextSourceId: z.string().optional(),
    status: z.enum(["active", "archived", "all"]).optional(),
    staleAfterDays: z.number().int().positive().max(3650).optional(),
    hubToken: z.string().optional()
  },
  async (input, handlerContext) => {
    const auth = authenticateMcpRequest(input);
    return jsonResponse(handlerContext.store.planDocumentGardener({
      workspaceId: auth.workspaceId,
      projectId: input.projectId,
      actorId: auth.actorId,
      surface: input.surface as AgentSurface,
      contextSourceId: input.contextSourceId,
      status: input.status,
      staleAfterDays: input.staleAfterDays
    }));
  }
);


registerTool(
  "hub_document_graph",
  "Return the note-link graph for documents visible to the actor: nodes are documents (carrying degree counts computed over visible links only) and edges are RESOLVED interlinks whose BOTH endpoints the actor can read. A link to a document the actor cannot see never appears — no node, path, or existence is leaked. maxNodes caps the result to the highest-degree nodes and sets truncated. Use it to see how an agent fleet's notes interlink.",
  {
    workspaceId: z.string().optional(),
    projectId: z.string().optional(),
    actorId: z.string().optional(),
    surface: agentSurfaceSchema.default("mcp"),
    maxNodes: z.number().int().positive().max(2000).optional(),
    hubToken: z.string().optional()
  },
  async (input, handlerContext) => {
    const auth = authenticateMcpRequest(input);
    return jsonResponse(handlerContext.store.buildDocumentGraph({
      workspaceId: auth.workspaceId,
      projectId: input.projectId,
      actorId: auth.actorId,
      surface: input.surface as AgentSurface,
      maxNodes: input.maxNodes
    }));
  }
);


registerTool(
  "hub_get_document_lines",
  "Return specific 1-based lines from a visible document revision with retrieval receipting.",
  {
    workspaceId: z.string().optional(),
    projectId: z.string().optional(),
    actorId: z.string().optional(),
    surface: agentSurfaceSchema.default("mcp"),
    documentId: z.string(),
    revisionId: z.string().optional(),
    startLine: z.number().int().positive().optional(),
    endLine: z.number().int().positive().optional(),
    includeRawRef: z.boolean().optional(),
    hubToken: z.string().optional()
  },
  async (input, handlerContext) => {
    const auth = authenticateMcpRequest(input);
    return jsonResponse(handlerContext.store.getDocumentLines({
      workspaceId: auth.workspaceId,
      projectId: input.projectId,
      actorId: auth.actorId,
      surface: input.surface as AgentSurface,
      documentId: input.documentId,
      revisionId: input.revisionId,
      startLine: input.startLine,
      endLine: input.endLine,
      includeRawRef: input.includeRawRef
    }));
  }
);


registerTool(
  "hub_patch_document_lines",
  "Replace or delete a 1-based inclusive document line range. The edit writes a normal indexed revision with stale-parent protection.",
  {
    workspaceId: z.string().optional(),
    projectId: z.string().optional(),
    actorId: z.string().optional(),
    documentId: z.string(),
    parentRevisionId: z.string().optional(),
    startLine: z.number().int().positive(),
    endLine: z.number().int().positive().optional(),
    replacementContent: z.string(),
    metadata: z.record(z.unknown()).optional(),
    ...governedInvocationInputSchema,
    ...authInputSchema
  },
  async (input, handlerContext) => {
    const auth = authenticateMcpRequest(input);
    return invokeGovernedMcpTool({ ...input, ...auth }, "hub.patch_document_lines", {
      documentId: input.documentId,
      parentRevisionId: input.parentRevisionId,
      startLine: input.startLine,
      endLine: input.endLine,
      replacementContent: input.replacementContent,
      metadata: input.metadata,
      idempotencyKey: input.idempotencyKey
    });
  }
);


registerTool(
  "hub_get_document_history",
  "Return compact rollback context for a document, choosing the smaller of a recent time window or latest change count.",
  {
    workspaceId: z.string().optional(),
    projectId: z.string().optional(),
    actorId: z.string().optional(),
    surface: agentSurfaceSchema.default("mcp"),
    documentId: z.string(),
    windowDays: z.number().int().positive().optional().default(3),
    maxChanges: z.number().int().positive().max(50).optional().default(5),
    maxDiffLines: z.number().int().positive().max(200).optional().default(80),
    hubToken: z.string().optional()
  },
  async (input, handlerContext) => {
    const auth = authenticateMcpRequest(input);
    return jsonResponse(handlerContext.store.getDocumentHistory({
      workspaceId: auth.workspaceId,
      projectId: input.projectId,
      actorId: auth.actorId,
      surface: input.surface as AgentSurface,
      documentId: input.documentId,
      windowDays: input.windowDays,
      maxChanges: input.maxChanges,
      maxDiffLines: input.maxDiffLines
    }));
  }
);


registerTool(
  "hub_restore_document_revision",
  "Restore a document to an earlier revision by creating a new indexed restore revision.",
  {
    workspaceId: z.string().optional(),
    projectId: z.string().optional(),
    actorId: z.string().optional(),
    documentId: z.string(),
    targetRevisionId: z.string(),
    parentRevisionId: z.string().optional(),
    metadata: z.record(z.unknown()).optional(),
    ...governedInvocationInputSchema,
    ...authInputSchema
  },
  async (input, handlerContext) => {
    const auth = authenticateMcpRequest(input);
    return invokeGovernedMcpTool({ ...input, ...auth }, "hub.restore_document_revision", {
      documentId: input.documentId,
      targetRevisionId: input.targetRevisionId,
      parentRevisionId: input.parentRevisionId,
      metadata: input.metadata,
      idempotencyKey: input.idempotencyKey
    });
  }
);

}
