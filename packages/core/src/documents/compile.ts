import { findContextSourceByReference } from "../context-sources.js";
import type { AgentSurface, ContextSource, HubDataset, UUID } from "../types.js";
import type { DocumentWriteInput } from "./types.js";

export const COMPILED_DOCUMENT_MAX_BYTES = 256 * 1024;

export interface CompiledContextSourceDocumentInput {
  dataset: HubDataset;
  workspaceId: UUID;
  projectId?: UUID;
  actorId: UUID;
  surface?: AgentSurface;
  sessionId?: UUID;
  runId?: UUID;
  contextSourceId: UUID;
  title: string;
  content: string;
  path?: string;
  sourceRevisionIds?: UUID[];
  sourceChunkIds?: UUID[];
}

export type CompiledContextSourceDocumentWriteInput = Omit<DocumentWriteInput, "dataset">;

function inScope(resource: { workspaceId: UUID; projectId?: UUID; scope: "global" | "project" }, workspaceId: UUID, projectId?: UUID): boolean {
  if (resource.workspaceId !== workspaceId) return false;
  if (resource.scope === "global") return true;
  return Boolean(projectId && resource.projectId === projectId);
}

function sourcePathSegment(source: ContextSource): string {
  return (source.alias ?? source.name ?? source.id)
    .trim()
    .replace(/\\/g, "/")
    .replace(/^\/+/, "")
    .replace(/\s+/g, "-")
    .replace(/[^a-zA-Z0-9._/-]+/g, "-")
    .replace(/\/+/g, "/")
    .replace(/-+/g, "-") || source.id;
}

function sourceDocuments(dataset: HubDataset, source: ContextSource) {
  return dataset.documents.filter(
    (document) =>
      document.status === "active" &&
      document.contextSourceId === source.id &&
      document.metadata?.documentRole !== "compiled-knowledge"
  );
}

function resolveSourceRevisionIds(input: CompiledContextSourceDocumentInput, source: ContextSource): UUID[] {
  const documents = sourceDocuments(input.dataset, source);
  const sourceDocumentIds = new Set(documents.map((document) => document.id));
  if (!input.sourceRevisionIds?.length) {
    return documents.map((document) => document.currentRevisionId);
  }
  const ids = [...new Set(input.sourceRevisionIds)];
  for (const id of ids) {
    const revision = input.dataset.documentRevisions.find((item) => item.id === id);
    if (!revision || !sourceDocumentIds.has(revision.documentId)) {
      throw new Error(`Source revision ${id} was not found for context source ${source.id}.`);
    }
  }
  return ids;
}

function resolveSourceChunkIds(input: CompiledContextSourceDocumentInput, revisionIds: UUID[], source: ContextSource): UUID[] {
  const revisionSet = new Set(revisionIds);
  if (!input.sourceChunkIds?.length) {
    return input.dataset.documentChunks
      .filter((chunk) => revisionSet.has(chunk.revisionId))
      .sort((left, right) => left.documentId.localeCompare(right.documentId) || left.chunkIndex - right.chunkIndex)
      .map((chunk) => chunk.id);
  }
  const ids = [...new Set(input.sourceChunkIds)];
  for (const id of ids) {
    const chunk = input.dataset.documentChunks.find((item) => item.id === id);
    if (!chunk || !revisionSet.has(chunk.revisionId)) {
      throw new Error(`Source chunk ${id} was not found for context source ${source.id}.`);
    }
  }
  return ids;
}

export function buildCompiledContextSourceDocumentInput(input: CompiledContextSourceDocumentInput): CompiledContextSourceDocumentWriteInput {
  const source = findContextSourceByReference({
    dataset: input.dataset,
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    contextSourceId: input.contextSourceId,
    enabledOnly: true,
    inScope
  });
  if (!source) throw new Error(`Context source ${input.contextSourceId} was not found in scope.`);
  if (source.type !== "obsidian-vault" && source.type !== "markdown-folder") {
    throw new Error(`Context source ${source.id} has type ${source.type}; document-compile requires obsidian-vault or markdown-folder.`);
  }

  const title = input.title.trim();
  if (!title) throw new Error("document-compile requires a non-empty title.");
  const content = input.content.trim();
  if (!content) throw new Error("document-compile requires non-empty compiled markdown body.");
  const byteLength = Buffer.byteLength(content, "utf8");
  if (byteLength > COMPILED_DOCUMENT_MAX_BYTES) {
    throw new Error(`Compiled document body exceeds ${COMPILED_DOCUMENT_MAX_BYTES} bytes.`);
  }

  const sourceRevisionIds = resolveSourceRevisionIds(input, source);
  const sourceChunkIds = resolveSourceChunkIds(input, sourceRevisionIds, source);
  const sourceUri = `serai://context-source/${source.id}/compiled`;
  const existing = input.dataset.documents.find(
    (document) =>
      document.workspaceId === input.workspaceId &&
      document.sourceUri === sourceUri &&
      inScope(document, input.workspaceId, input.projectId) &&
      document.status === "active"
  );

  return {
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    actorId: input.actorId,
    surface: input.surface,
    sessionId: input.sessionId,
    runId: input.runId,
    contextSourceId: source.id,
    documentId: existing?.id,
    parentRevisionId: existing?.currentRevisionId,
    sourceUri,
    path: input.path ?? `compiled/${sourcePathSegment(source)}.md`,
    title,
    mimeType: "text/markdown",
    content,
    metadata: {
      documentRole: "compiled-knowledge",
      compiledFromSource: {
        sourceId: source.id,
        sourceType: source.type,
        sourceAlias: source.alias,
        sourceRootUri: source.rootUri,
        sourceRevisionIds,
        sourceChunkIds
      }
    }
  };
}
