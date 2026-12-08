import { sha256 } from "../receipt.js";
import {
  assertCanMutateDocument,
  assertDocumentMutableInScope,
  assertSafeDocumentPath,
  assertSafeDocumentSourceUri,
  basename,
  currentRevision,
  findContextSource,
  inMutationScope,
  inScope
} from "./internal.js";
import { upsertDocument } from "./write.js";
import type { DocumentMoveInput, DocumentMutationResult } from "./types.js";

function sourceUriForMove(input: DocumentMoveInput, path: string, contextSourceId: string | undefined): string {
  const contextSource = findContextSource(input.dataset, { ...input, contextSourceId });
  const raw = contextSource
    ? `${contextSource.rootUri.replace(/\/$/, "")}/${path}`
    : `serai://documents/${input.workspaceId}/${input.projectId ?? "global"}/${path}`;
  return assertSafeDocumentSourceUri(raw);
}

export function moveDocument(input: DocumentMoveInput): DocumentMutationResult {
  const document = input.dataset.documents.find((item) => item.id === input.documentId && inScope(item, input.workspaceId, input.projectId));
  if (!document) throw new Error(`Document ${input.documentId} was not found in scope.`);
  assertCanMutateDocument(input.dataset, document, input);
  assertDocumentMutableInScope(document, input);
  if (document.status === "archived") throw new Error(`Document ${document.id} is archived and cannot be moved.`);
  if (input.parentRevisionId && document.currentRevisionId !== input.parentRevisionId) {
    throw new Error(`Document ${document.id} has current revision ${document.currentRevisionId}; received stale parent ${input.parentRevisionId}.`);
  }

  const path = assertSafeDocumentPath(input.path);
  const title = (input.title?.trim() || document.title || basename(path)).trim();
  const collision = input.dataset.documents.find((item) =>
    item.id !== document.id &&
    item.status === "active" &&
    item.workspaceId === input.workspaceId &&
    inMutationScope(item, input.workspaceId, input.projectId) &&
    item.path === path
  );
  if (collision) throw new Error(`Document path ${path} is already used by active document ${collision.id}.`);

  const current = currentRevision(input.dataset, document);
  const result = upsertDocument({
    dataset: input.dataset,
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    actorId: input.actorId,
    contextSourceId: document.contextSourceId,
    documentId: document.id,
    parentRevisionId: input.parentRevisionId ?? document.currentRevisionId,
    sourceUri: sourceUriForMove(input, path, document.contextSourceId),
    path,
    title,
    mimeType: document.mimeType,
    content: current.content,
    rawContentRef: current.rawContentRef,
    metadata: {
      ...(document.metadata ?? {}),
      ...(input.metadata ?? {}),
      movedFrom: {
        path: document.path,
        title: document.title,
        revisionId: document.currentRevisionId
      }
    },
    operation: "move",
    idempotencyKey: input.idempotencyKey,
    now: input.now
  });
  result.receipt.toolName = "hub_move_document";
  result.receipt.outputHash = sha256({ document: result.document, revision: result.revision, chunkIds: result.chunks.map((chunk) => chunk.id) });
  return result;
}
