import { randomUUID } from "node:crypto";
import { redactDiagnosticsRecord } from "./diagnostics-redaction.js";
import { createReceipt, hashReceipt, sha256 } from "./receipt.js";
import { buildSafeEnvelope, sanitizeWarRoomText } from "./war-room.js";
import type {
  AgentSurface,
  CompactionArtifact,
  CompactionArtifactKind,
  HubDataset,
  ResourceScope,
  RunEventRecord,
  ToolCallReceipt,
  UUID
} from "./types.js";

export interface CompactionArtifactStore {
  snapshot(): HubDataset;
  appendReceipt(receipt: ToolCallReceipt): ToolCallReceipt;
  appendCompactionArtifact(artifact: CompactionArtifact): CompactionArtifact;
  recordRunEvent?(input: {
    workspaceId: UUID;
    projectId?: UUID;
    runId: UUID;
    actorId?: UUID;
    surface?: AgentSurface;
    eventType: "CompactionArtifactWritten";
    status?: "running" | "waiting_approval" | "blocked" | "succeeded" | "failed" | "cancelled";
    title?: string;
    receiptId?: UUID;
    safePayload?: Record<string, unknown>;
    idempotencyKey?: string;
  }): RunEventRecord;
}

export interface CreateCompactionArtifactInput {
  workspaceId: UUID;
  projectId?: UUID;
  actorId: UUID;
  surface: AgentSurface;
  kind: CompactionArtifactKind;
  title: string;
  summary: string;
  sessionId?: UUID;
  runId?: UUID;
  sourceRunId?: UUID;
  sourceEventIds?: UUID[];
  sourceReceiptIds?: UUID[];
  content?: Record<string, unknown>;
  idempotencyKey?: string;
  metadata?: Record<string, unknown>;
  now?: string;
}

export interface CompactionArtifactResult {
  artifact: CompactionArtifact;
  receipt: ToolCallReceipt;
  existing?: boolean;
}

export const COMPACTION_CONTINUATION_MAX_BYTES = 64 * 1024;
const COMPACTION_CONTINUATION_MAX_NODES = 4096;
const COMPACTION_CONTINUATION_MAX_DEPTH = 32;
const COMPACTION_CONTINUATION_MAX_REFERENCES = 128;
const COMPACTION_CONTINUATION_MAX_RECEIPT_ROWS = 2048;

/** Bound the traversal before stableJson/hash can allocate or recurse over the full body. */
function measureCompactionContinuationContent(content: unknown) {
  let bytes = 0;
  let nodes = 0;
  let reason: "byte-limit" | "node-limit" | "depth-limit" | "unsupported-json" | undefined;
  const parents = new Set<object>();
  const add = (amount: number) => {
    bytes += amount;
    if (bytes > COMPACTION_CONTINUATION_MAX_BYTES) reason = "byte-limit";
  };
  const text = (value: string) => {
    if (value.length > COMPACTION_CONTINUATION_MAX_BYTES - bytes) { reason = "byte-limit"; return; }
    add(Buffer.byteLength(JSON.stringify(value), "utf8"));
  };
  const visit = (value: unknown, depth: number, inArray = false): void => {
    if (reason) return;
    nodes += 1;
    if (nodes > COMPACTION_CONTINUATION_MAX_NODES) { reason = "node-limit"; return; }
    if (depth > COMPACTION_CONTINUATION_MAX_DEPTH) { reason = "depth-limit"; return; }
    if (value === null) { add(4); return; }
    if (typeof value === "string") { text(value); return; }
    if (typeof value === "boolean" || typeof value === "number") { add(JSON.stringify(value).length); return; }
    if (value === undefined || typeof value === "function" || typeof value === "symbol") { if (inArray) add(4); return; }
    if (typeof value !== "object" || parents.has(value)) { reason = "unsupported-json"; return; }
    parents.add(value);
    if (Array.isArray(value)) {
      if (value.length > COMPACTION_CONTINUATION_MAX_NODES - nodes) { reason = "node-limit"; return; }
      add(2 + Math.max(0, value.length - 1));
      for (let index = 0; index < value.length && !reason; index++) {
        const descriptor = Object.getOwnPropertyDescriptor(value, String(index));
        if (descriptor && !("value" in descriptor)) { reason = "unsupported-json"; break; }
        visit(descriptor?.value, depth + 1, true);
      }
    } else {
      if (Object.getPrototypeOf(value) !== Object.prototype && Object.getPrototypeOf(value) !== null) { reason = "unsupported-json"; return; }
      add(2);
      let members = 0;
      for (const key in value) {
        if (reason) break;
        const descriptor = Object.getOwnPropertyDescriptor(value, key);
        if (!descriptor?.enumerable) continue;
        if (!("value" in descriptor)) { reason = "unsupported-json"; break; }
        // Omitted JSON members still spend traversal work; none can hide an unlimited key set.
        if (descriptor.value === undefined || typeof descriptor.value === "function" || typeof descriptor.value === "symbol") {
          visit(descriptor.value, depth + 1);
          continue;
        }
        if (members++ > 0) add(1);
        text(key);
        add(1);
        visit(descriptor.value, depth + 1);
      }
    }
    parents.delete(value);
  };
  visit(content, 0);
  return {
    maxBytes: COMPACTION_CONTINUATION_MAX_BYTES,
    maxNodes: COMPACTION_CONTINUATION_MAX_NODES,
    maxDepth: COMPACTION_CONTINUATION_MAX_DEPTH,
    overBudget: reason !== undefined,
    ...(reason ? { reason } : { serializedBytes: bytes }),
    visitedNodes: Math.min(nodes, COMPACTION_CONTINUATION_MAX_NODES)
  };
}

/** Read-only continuation evidence; matching hashes never confer current authority or fact truth. */
export function inspectCompactionArtifactContinuation(dataset: HubDataset, artifact: CompactionArtifact) {
  const contentBudget = measureCompactionContinuationContent(artifact.safeContent);
  const artifactIntegrity = contentBudget.overBudget ? "unverified-over-budget" as const
    : sha256(artifact.safeContent) === artifact.contentHash ? "digest-matched" as const : "digest-mismatch" as const;
  const expected = artifact.sourceReceiptIds.length;
  const admitted = new Set(artifact.sourceReceiptIds.slice(0, COMPACTION_CONTINUATION_MAX_REFERENCES));
  const captured = !contentBudget.overBudget && Array.isArray(artifact.safeContent.sourceReceipts)
    ? artifact.safeContent.sourceReceipts.slice(0, COMPACTION_CONTINUATION_MAX_REFERENCES) : [];
  const hashes = new Map<string, string>();
  for (const row of captured) {
    if (row && typeof row === "object" && typeof row.id === "string" && typeof row.receiptHash === "string") {
      hashes.set(row.id, row.receiptHash);
    }
  }
  const receiptRows = dataset.receipts.slice(0, COMPACTION_CONTINUATION_MAX_RECEIPT_ROWS);
  const current = new Map(receiptRows.filter(receipt => admitted.has(receipt.id) &&
    receipt.workspaceId === artifact.workspaceId && (!receipt.projectId || receipt.projectId === artifact.projectId))
    .map(receipt => [receipt.id, receipt.receiptHash]));
  let matching = 0;
  let changed = 0;
  let unobserved = 0;
  for (const id of admitted) {
    if (!current.has(id) || !hashes.has(id)) unobserved += 1;
    else if (current.get(id) === hashes.get(id)) matching += 1;
    else changed += 1;
  }
  return {
    version: "compaction-continuation.v1" as const,
    artifactId: artifact.id,
    contentHash: artifact.contentHash,
    artifactIntegrity,
    contentBudget,
    // Receipt rows may be outside the hydrated history window. Missing evidence remains
    // unknown; it is neither a valid replay proof nor proof that a source was deleted.
    sourceReceipts: { expected, inspected: admitted.size, matching, changed, unobserved,
      truncated: expected > admitted.size, inspectedCurrentRows: receiptRows.length,
      currentRowsTruncated: dataset.receipts.length > receiptRows.length },
    factFreshness: "unknown" as const,
    currentAuthority: "requires-current-read" as const,
    recovery: {
      tool: "hub_get_context_frame" as const,
      workspaceId: artifact.workspaceId,
      ...(artifact.projectId ? { projectId: artifact.projectId } : {}),
      actorId: artifact.actorId,
      surface: artifact.surface,
      include: ["facts", "memories"] as const
    }
  };
}

function scoped(projectId?: UUID): { scope: ResourceScope; projectId?: UUID } {
  return projectId ? { scope: "project", projectId } : { scope: "global" };
}

function inScope(resource: { workspaceId: UUID; projectId?: UUID; scope?: ResourceScope }, input: { workspaceId: UUID; projectId?: UUID }): boolean {
  if (resource.workspaceId !== input.workspaceId) return false;
  if (!input.projectId) return !resource.projectId || resource.scope === "global";
  return !resource.projectId || resource.scope === "global" || resource.projectId === input.projectId;
}

function sanitizeContent(value: Record<string, unknown> | undefined): Record<string, unknown> {
  return buildSafeEnvelope(redactDiagnosticsRecord(value ?? {}) as Record<string, unknown>);
}

function collectSourceEvents(dataset: HubDataset, input: CreateCompactionArtifactInput): RunEventRecord[] {
  return (dataset.runEvents ?? []).filter((event) => {
    if (!inScope(event, input)) return false;
    if (input.sourceRunId && event.runId !== input.sourceRunId) return false;
    if (input.sourceEventIds?.length && !input.sourceEventIds.includes(event.id)) return false;
    return Boolean(input.sourceRunId || input.sourceEventIds?.length);
  });
}

function collectSourceReceipts(dataset: HubDataset, input: CreateCompactionArtifactInput, events: RunEventRecord[]): ToolCallReceipt[] {
  const ids = new Set(input.sourceReceiptIds ?? []);
  for (const event of events) {
    if (event.receiptId) ids.add(event.receiptId);
  }
  return (dataset.receipts ?? []).filter((receipt) => {
    if (!ids.has(receipt.id)) return false;
    if (receipt.workspaceId !== input.workspaceId) return false;
    if (!input.projectId) return !receipt.projectId;
    if (input.projectId && receipt.projectId && receipt.projectId !== input.projectId) return false;
    return true;
  });
}

function windowedOutCreationReceipt(artifact: CompactionArtifact): ToolCallReceipt {
  const inputHash = sha256({ artifactId: artifact.id, receiptWindowedOut: true });
  const receiptWithoutHash: Omit<ToolCallReceipt, "receiptHash"> = {
    id: artifact.receiptId,
    workspaceId: artifact.workspaceId,
    projectId: artifact.projectId,
    actorId: artifact.actorId,
    sessionId: artifact.sessionId,
    toolName: "hub_create_compaction_artifact",
    riskLevel: "write",
    inputHash,
    outputHash: artifact.contentHash,
    status: "executed",
    startedAt: artifact.createdAt,
    completedAt: artifact.createdAt,
    metadata: {
      synthesizedFromArtifact: true,
      reason: "creation-receipt-windowed-out"
    }
  };
  return { ...receiptWithoutHash, receiptHash: hashReceipt(receiptWithoutHash) };
}

export function createCompactionArtifactOnStore(
  store: CompactionArtifactStore,
  input: CreateCompactionArtifactInput
): CompactionArtifactResult {
  const dataset = store.snapshot();
  if (input.idempotencyKey) {
    const existing = (dataset.compactionArtifacts ?? []).find(
      (artifact) =>
        artifact.workspaceId === input.workspaceId &&
        artifact.projectId === input.projectId &&
        artifact.metadata?.idempotencyKey === input.idempotencyKey
    );
    if (existing) {
      const receipt = dataset.receipts.find((item) => item.id === existing.receiptId);
      return { artifact: existing, receipt: receipt ?? windowedOutCreationReceipt(existing), existing: true };
    }
  }

  const events = collectSourceEvents(dataset, input);
  const receipts = collectSourceReceipts(dataset, input, events);
  const sourceReceiptIds = [...new Set(receipts.map((receipt) => receipt.id))];
  if (sourceReceiptIds.length === 0) {
    throw new Error("Compaction artifact requires at least one source receipt id.");
  }

  const now = input.now ?? new Date().toISOString();
  const sourceEventIds = [...new Set(events.map((event) => event.id))];
  const safeContent = sanitizeContent({
    summary: input.summary,
    details: input.content,
    sourceEvents: events.map((event) => ({
      id: event.id,
      sequence: event.sequence,
      eventType: event.eventType,
      status: event.status,
      title: event.title,
      receiptId: event.receiptId,
      safePayload: event.safePayload
    })),
    sourceReceipts: receipts.map((receipt) => ({
      id: receipt.id,
      toolName: receipt.toolName,
      status: receipt.status,
      riskLevel: receipt.riskLevel,
      receiptHash: receipt.receiptHash,
      completedAt: receipt.completedAt
    }))
  });
  const contentHash = sha256(safeContent);
  const receipt = store.appendReceipt(createReceipt({
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    actorId: input.actorId,
    sessionId: input.sessionId,
    toolName: "hub_create_compaction_artifact",
    riskLevel: "write",
    status: "executed",
    idempotencyKey: input.idempotencyKey ? `${input.idempotencyKey}:hub_create_compaction_artifact` : undefined,
    input: {
      kind: input.kind,
      title: input.title,
      sourceRunId: input.sourceRunId,
      sourceEventIds,
      sourceReceiptIds
    },
    outputHash: contentHash,
    metadata: {
      kind: input.kind,
      sourceRunId: input.sourceRunId,
      sourceReceiptIds
    }
  }));

  const artifact = store.appendCompactionArtifact({
    id: randomUUID(),
    workspaceId: input.workspaceId,
    ...scoped(input.projectId),
    kind: input.kind,
    title: sanitizeWarRoomText(input.title),
    summary: sanitizeWarRoomText(input.summary),
    actorId: input.actorId,
    surface: input.surface,
    sessionId: input.sessionId,
    runId: input.runId,
    sourceRunId: input.sourceRunId,
    sourceEventIds,
    sourceReceiptIds,
    safeContent,
    contentHash,
    receiptId: receipt.id,
    createdAt: now,
    metadata: buildSafeEnvelope({ idempotencyKey: input.idempotencyKey, ...input.metadata })
  });

  const eventRunId = input.runId ?? input.sourceRunId;
  if (eventRunId && store.recordRunEvent) {
    store.recordRunEvent({
      workspaceId: input.workspaceId,
      projectId: input.projectId,
      runId: eventRunId,
      actorId: input.actorId,
      surface: input.surface,
      eventType: "CompactionArtifactWritten",
      status: "succeeded",
      title: input.title,
      receiptId: receipt.id,
      safePayload: {
        artifactId: artifact.id,
        kind: artifact.kind,
        sourceRunId: artifact.sourceRunId,
        sourceReceiptIds: artifact.sourceReceiptIds,
        contentHash: artifact.contentHash
      },
      idempotencyKey: `${artifact.id}:CompactionArtifactWritten`
    });
  }

  return { artifact, receipt };
}
