import { sha256 } from "../receipt.js";
import type {
  AgentSurface,
  HookEventRecord,
  UUID
} from "../types.js";
import type { DocumentMutationResult } from "./types.js";

export function documentMutationHookEvent(input: {
  result: DocumentMutationResult;
  surface?: AgentSurface;
  sessionId?: UUID;
  runId?: UUID;
}): HookEventRecord {
  const { document, revision, receipt, chunks, indexJob, created } = input.result;
  const eventName = created ? "DocumentCreated" : "DocumentChanged";
  const payload = {
    documentId: document.id,
    revisionId: revision.id,
    operation: revision.operation,
    path: document.path,
    title: document.title,
    status: document.status,
    currentVersion: document.currentVersion,
    receiptId: receipt.id
  };
  return {
    id: `doc_hook_${sha256({ eventName, ...payload }).slice(0, 24)}`,
    workspaceId: document.workspaceId,
    projectId: document.projectId,
    scope: document.scope,
    actorId: revision.actorId,
    surface: input.surface ?? "cli",
    sessionId: input.sessionId,
    runId: input.runId,
    eventName,
    toolName: created ? "hub.document_created" : "hub.document_changed",
    decision: "record",
    reason: `${revision.operation} document ${document.path}`,
    receiptId: receipt.id,
    payloadHash: sha256(payload),
    createdAt: revision.createdAt,
    metadata: {
      ...payload,
      created,
      contextSourceId: document.contextSourceId,
      chunkCount: chunks.length,
      indexJobId: indexJob.id,
      sourceReceiptId: revision.sourceReceiptId
    }
  };
}
