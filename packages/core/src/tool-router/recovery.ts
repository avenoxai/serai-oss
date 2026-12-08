import { Buffer } from "node:buffer";
import { randomUUID } from "node:crypto";
import { approvalLifetimeState } from "../approvals.js";
import { decryptPayload, encryptPayload, resolveActiveKey } from "../encryption.js";
import { containsRawSecret } from "../mcp-config.js";
import { enrichmentMetadata } from "../enrichment.js";
import {
  hostCommandSafeEnvelopeV0,
  type HostCommandRequestV0,
  type HostCommandSafeEnvelopeV0,
  type NormalizedHostCommandDescriptorV0
} from "../host-commands.js";
import { buildReceiptSafeSummary, createReceipt, sha256, stableJson } from "../receipt.js";
import { resolveOrCreateWorkspaceKey } from "../secrets.js";
import { HUB_INTERNAL_SEALED_RESOURCE_TYPE } from "../sealed-resource-types.js";
import type { HubStore } from "../store.js";
import type { executeGovernedTool } from "../tool-executors.js";
import { inspectionMetadata } from "../tool-inspectors.js";
import type { ApprovalRequest, ToolCallReceipt, ToolCatalogEntry, ToolExecutorBackend, ToolInspectionTrace, ToolInvocationAttemptRecord, ToolInvocationEnrichment, ToolInvocationOutboxRecord, ToolRoutePlan, RiskLevel, UUID } from "../types.js";
import type {
  EnrichedToolInvocationResult,
  InvocationStatusResult,
  PersistedToolInvocation,
  ToolInvocationDecision,
  ToolInvocationInput
} from "./types.js";

export const RESUMABLE_INVOCATION_METADATA_KEY = "resumableInvocation";
export const MAX_RESUMABLE_INVOCATION_BYTES = 64 * 1024;
const RESUMABLE_INVOCATION_RESOURCE_TYPE = HUB_INTERNAL_SEALED_RESOURCE_TYPE.toolInvocationReplay;

export interface HostCommandReplayV0 {
  kind: "host-command-replay-v0";
  version: 0;
  request: HostCommandRequestV0;
  descriptor: NormalizedHostCommandDescriptorV0;
  descriptorHash: string;
}

function recordValue(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

export function isHostCommandReplayV0(value: unknown): value is HostCommandReplayV0 {
  const record = recordValue(value);
  const descriptor = recordValue(record?.descriptor);
  return record?.kind === "host-command-replay-v0" &&
    record.version === 0 &&
    recordValue(record.request) !== undefined &&
    descriptor?.version === 0 &&
    typeof descriptor.resolverId === "string" &&
    typeof record.descriptorHash === "string";
}

export function hostCommandSafeEnvelopeForInvocation(
  input: Pick<ToolInvocationInput, "toolName" | "toolInput">
): HostCommandSafeEnvelopeV0 | undefined {
  if (!input.toolName.startsWith("host.command.") || !isHostCommandReplayV0(input.toolInput)) return undefined;
  if (sha256(input.toolInput.descriptor) !== input.toolInput.descriptorHash) return undefined;
  return hostCommandSafeEnvelopeV0(input.toolInput.descriptor, input.toolInput.descriptorHash);
}

function replayInputHash(toolName: string, toolInput: unknown): string {
  if (toolName.startsWith("host.command.") && isHostCommandReplayV0(toolInput)) {
    return sha256(toolInput.descriptor);
  }
  return sha256(toolInput ?? {});
}

export function persistedInvocationMetadata(
  input: ToolInvocationInput,
  inputHash: string,
  toolInputPayloadId: UUID,
  createdAt = new Date().toISOString()
): Omit<PersistedToolInvocation, "toolInput"> {
  return {
    version: 2,
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    actorId: input.actorId,
    surface: input.surface,
    sessionId: input.sessionId,
    runId: input.runId,
    toolName: input.toolName,
    toolInputPayloadId,
    inputHash,
    idempotencyKey: input.idempotencyKey,
    executorBackend: input.executorBackend,
    enrichment: input.enrichment,
    inspection: input.inspection,
    usage: input.usage,
    entityRefs: input.entityRefs,
    useOutboxLedger: input.useOutboxLedger,
    hostTransport: input.hostTransport,
    hostTransportTtlMs: input.hostTransportTtlMs,
    // A provider-tool-only request that still needs live disambiguation must resume through
    // provider-tool resolution again. Persisting its provisional local connection would silently
    // turn the approved replay into an explicit-connection invocation.
    connectionRef: input.passthrough?.deferredConnectionRefs?.length
      ? undefined
      : input.passthrough?.connectionId,
    providerToolName: input.passthrough?.providerToolName,
    createdAt
  };
}

export function sealPersistedInvocation(
  input: ToolInvocationInput,
  inputHash: string,
  approvalId: UUID,
  createdAt = new Date().toISOString()
): { metadata: Omit<PersistedToolInvocation, "toolInput">; payloadId: UUID } {
  const plaintext = stableJson({ ...(input.toolInput === undefined ? {} : { toolInput: input.toolInput }) });
  const byteLength = Buffer.byteLength(plaintext, "utf8");
  if (byteLength > MAX_RESUMABLE_INVOCATION_BYTES) {
    throw new Error(`Resumable invocation input exceeds the ${MAX_RESUMABLE_INVOCATION_BYTES}-byte sealed replay limit.`);
  }
  const keyRecord = resolveOrCreateWorkspaceKey(input.store, { workspaceId: input.workspaceId });
  const payload = encryptPayload({
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    resourceType: RESUMABLE_INVOCATION_RESOURCE_TYPE,
    resourceId: approvalId,
    sensitivity: "secret",
    plaintext,
    aad: {
      approvalId,
      actorId: input.actorId,
      toolName: input.toolName,
      inputHash
    },
    keyRecord
  });
  input.store.appendEncryptedPayload(payload);
  return {
    metadata: persistedInvocationMetadata(input, inputHash, payload.id, createdAt),
    payloadId: payload.id
  };
}

/**
 * Why a stored replay could not be produced. `absent` means the approval never carried a
 * resumable invocation at all; `unreadable` means it did, but the sealed payload could
 * not be reconstructed. Collapsing the two into one `undefined` made an unreadable
 * payload report as a scope miss — "No resumable invocation exists for this handle in
 * the requested actor scope" — which misattributes a decrypt or hash failure to the
 * caller's scope (G096, triage-0821). The reasons name the category only; no exception
 * text crosses the boundary.
 */
type PersistedInvocationRead =
  | { kind: "ok"; invocation: PersistedToolInvocation }
  | { kind: "absent" }
  | { kind: "unreadable"; reason: string };

const UNREADABLE_MALFORMED = "The stored replay metadata for this handle is malformed.";
const UNREADABLE_BINDING =
  "The stored replay metadata does not match this approval's scope, tool, or input hash.";
const UNREADABLE_OVERSIZE =
  "The stored replay input exceeds the sealed replay limit or carries raw secret material.";
const UNREADABLE_PAYLOAD_MISSING =
  "The sealed replay payload is missing or is not bound to this approval.";
const UNREADABLE_KEY_UNAVAILABLE =
  "The encryption key for the sealed replay payload is unavailable.";
const UNREADABLE_DECRYPT = "The sealed replay payload could not be decrypted or parsed.";
const UNREADABLE_INPUT_HASH =
  "The decrypted replay input does not hash to the approved input hash.";

function unreadable(reason: string): PersistedInvocationRead {
  return { kind: "unreadable", reason };
}

function readPersistedInvocation(store: HubStore, approval: ApprovalRequest): PersistedInvocationRead {
  const raw = recordValue(approval.metadata?.[RESUMABLE_INVOCATION_METADATA_KEY]);
  if (!raw) return { kind: "absent" };
  if (raw.version === 1) {
    const legacy = raw as unknown as PersistedToolInvocation;
    const legacyBytes = Buffer.byteLength(stableJson({ ...(legacy.toolInput === undefined ? {} : { toolInput: legacy.toolInput }) }), "utf8");
    if (legacyBytes > MAX_RESUMABLE_INVOCATION_BYTES || containsRawSecret(legacy.toolInput)) {
      return unreadable(UNREADABLE_OVERSIZE);
    }
    if (
      typeof legacy.workspaceId !== "string" ||
      typeof legacy.actorId !== "string" ||
      typeof legacy.surface !== "string" ||
      typeof legacy.toolName !== "string" ||
      typeof legacy.inputHash !== "string" ||
      typeof legacy.createdAt !== "string"
    ) return unreadable(UNREADABLE_MALFORMED);
    if (
      legacy.workspaceId !== approval.workspaceId ||
      (legacy.projectId ?? undefined) !== (approval.projectId ?? undefined) ||
      legacy.actorId !== approval.actorId ||
      legacy.toolName !== approval.toolName ||
      legacy.inputHash !== approval.inputHash ||
      sha256(legacy.toolInput ?? {}) !== legacy.inputHash
    ) return unreadable(UNREADABLE_BINDING);
    return { kind: "ok", invocation: { ...legacy, requestHash: approval.requestHash } };
  }
  if (
    raw.version !== 2 ||
    typeof raw.workspaceId !== "string" ||
    typeof raw.actorId !== "string" ||
    typeof raw.surface !== "string" ||
    typeof raw.toolName !== "string" ||
    typeof raw.inputHash !== "string" ||
    typeof raw.createdAt !== "string" ||
    typeof raw.toolInputPayloadId !== "string"
  ) return unreadable(UNREADABLE_MALFORMED);
  const stored = raw as unknown as PersistedToolInvocation;
  if (
    stored.workspaceId !== approval.workspaceId ||
    (stored.projectId ?? undefined) !== (approval.projectId ?? undefined) ||
    stored.actorId !== approval.actorId ||
    stored.toolName !== approval.toolName ||
    stored.inputHash !== approval.inputHash
  ) return unreadable(UNREADABLE_BINDING);
  const payload = store.snapshot().encryptedPayloads.find((item) => item.id === stored.toolInputPayloadId);
  if (
    !payload ||
    payload.workspaceId !== approval.workspaceId ||
    (payload.projectId ?? undefined) !== (approval.projectId ?? undefined) ||
    payload.resourceType !== RESUMABLE_INVOCATION_RESOURCE_TYPE ||
    payload.resourceId !== approval.id ||
    payload.aad.approvalId !== approval.id ||
    payload.aad.actorId !== approval.actorId ||
    payload.aad.toolName !== approval.toolName ||
    payload.aad.inputHash !== approval.inputHash
  ) return unreadable(UNREADABLE_PAYLOAD_MISSING);
  // Split from the decrypt attempt: a missing/rotated-away key is an operator-fixable
  // custody problem, not payload tampering, and the two must not read the same.
  let keyRecord;
  try {
    keyRecord = resolveActiveKey(store.snapshot(), {
      workspaceId: approval.workspaceId,
      projectId: approval.projectId,
      keyId: payload.keyId
    });
  } catch {
    return unreadable(UNREADABLE_KEY_UNAVAILABLE);
  }
  let toolInput: unknown;
  try {
    const envelope = JSON.parse(decryptPayload(payload, keyRecord)) as Record<string, unknown>;
    toolInput = Object.hasOwn(envelope, "toolInput") ? envelope.toolInput : undefined;
  } catch {
    return unreadable(UNREADABLE_DECRYPT);
  }
  if (replayInputHash(stored.toolName, toolInput) !== stored.inputHash) {
    return unreadable(UNREADABLE_INPUT_HASH);
  }
  return { kind: "ok", invocation: { ...stored, toolInput, requestHash: approval.requestHash } };
}

function findResumableApproval(input: {
  store: HubStore;
  workspaceId: UUID;
  projectId?: UUID;
  actorId: UUID;
  handle: string;
}): ApprovalRequest | undefined {
  return input.store.snapshot().approvals.find((item) =>
    item.id === input.handle &&
    item.workspaceId === input.workspaceId &&
    (item.projectId ?? undefined) === (input.projectId ?? undefined) &&
    item.actorId === input.actorId
  );
}

export function loadResumableInvocation(input: {
  store: HubStore;
  workspaceId: UUID;
  projectId?: UUID;
  actorId: UUID;
  handle: string;
}): { approval: ApprovalRequest; invocation: PersistedToolInvocation } | undefined {
  const approval = findResumableApproval(input);
  if (!approval) return undefined;
  const read = readPersistedInvocation(input.store, approval);
  return read.kind === "ok" ? { approval, invocation: read.invocation } : undefined;
}

export function getInvocationStatus(input: {
  store: HubStore;
  workspaceId: UUID;
  projectId?: UUID;
  actorId: UUID;
  handle: string;
  now?: string;
}): InvocationStatusResult {
  const approvalRow = findResumableApproval(input);
  if (!approvalRow) {
    return {
      status: "resume_unknown",
      resumeHandle: input.handle,
      reason: "No resumable invocation exists for this handle in the requested actor scope."
    };
  }
  const read = readPersistedInvocation(input.store, approvalRow);
  if (read.kind === "absent") {
    return {
      status: "resume_unknown",
      resumeHandle: input.handle,
      reason: "No resumable invocation exists for this handle in the requested actor scope."
    };
  }
  if (read.kind === "unreadable") {
    // The approval row IS in scope; only its sealed replay could not be reconstructed.
    // Answering "no such invocation in this actor scope" here sent the caller to check
    // the wrong thing (G096, triage-0821).
    return {
      status: "resume_unreadable",
      resumeHandle: input.handle,
      approvalId: approvalRow.id,
      requestHash: approvalRow.requestHash,
      reason: read.reason
    };
  }
  const approval = approvalRow;
  const invocation = read.invocation;
  const base = {
    resumeHandle: input.handle,
    approvalId: approval.id,
    toolName: invocation.toolName,
    inputHash: invocation.inputHash,
    requestHash: approval.requestHash,
    requestReceiptId: approval.requestReceiptId,
    decisionReceiptId: approval.decisionReceiptId,
    consumedReceiptId: approval.consumedReceiptId
  };
  const reservationReceiptId = approval.consumptionReservationId ?? approval.consumedReceiptId;
  if (approval.consumedAt || approval.consumedReceiptId || approval.consumptionReservationId) {
    const finalReceipt = input.store.snapshot().receipts.find((receipt) =>
      receipt.id === approval.consumptionReservationId || receipt.id === approval.consumedReceiptId
    );
    if (finalReceipt?.status === "executed") {
      return {
        ...base,
        status: "resume_already_executed",
        reservationReceiptId,
        finalReceiptId: finalReceipt.id,
        reason: "This invocation has an executed final receipt and cannot execute again."
      };
    }
    const executorOutcome = finalReceipt?.metadata?.executorOutcome;
    if (finalReceipt?.status === "failed" && (executorOutcome === "timed_out" || executorOutcome === "adapter_failed")) {
      return {
        ...base,
        status: "resume_outcome_ambiguous",
        reservationReceiptId,
        finalReceiptId: finalReceipt.id,
        reason: `The ${executorOutcome} outcome may have committed upstream. The approval reservation remains held; reconcile the provider result before an owner/admin force-releases it.`
      };
    }
    return {
      ...base,
      status: "resume_reserved",
      reservationReceiptId,
      ...(finalReceipt ? { finalReceiptId: finalReceipt.id } : {}),
      reason: "This invocation is reserved but has no executed final receipt. Inspect the reservation and finalization state before retrying."
    };
  }
  if (approval.status === "rejected") {
    return { ...base, status: "resume_denied", reason: approval.decisionReason ?? "The invocation approval was denied." };
  }
  const nowMs = Date.parse(input.now ?? new Date().toISOString());
  // Deliberate throw, matching `expiredApprovalCandidatesFromDataset`'s "Invalid approval expiry
  // sweep clock". The old code compared an unparsable clock with `<=`, which is false for NaN, so
  // a junk `--now` silently reported "never expired" — fail-open on the one question this function
  // exists to answer. Surfaces: `hub invocation-status --now <junk>` now errors instead.
  if (!Number.isFinite(nowMs)) throw new Error(`Invalid invocation resume clock: ${String(input.now)}`);
  // One comparison, shared with validateApprovalForTool: a gate approval that was granted is
  // measured from its decision, so a slow human decision does not report resume_expired on an
  // approval the gate would happily accept.
  if (approval.status === "expired" || approvalLifetimeState(approval, nowMs).expired) {
    return { ...base, status: "resume_expired", reason: "The invocation approval expired before resume." };
  }
  if (approval.status === "pending") {
    return { ...base, status: "resume_pending", reason: "The invocation is waiting for an approval decision." };
  }
  if (approval.status === "approved") {
    return { ...base, status: "resume_resumable", reason: "The invocation is approved and ready to resume." };
  }
  return { ...base, status: "resume_unknown", reason: `Unsupported approval state: ${String(approval.status)}.` };
}

/**
 * The target-tool identity a governed receipt carries for a resolved catalog tool. Spread it where
 * the four keys used to be written by hand so the surrounding key order is unchanged (receipt
 * hashing sorts keys anyway via stableJson, but projections that iterate metadata do not).
 */
export function targetToolReceiptMetadata(tool: ToolCatalogEntry, inputHash: string): {
  targetToolId: UUID;
  targetToolName: string;
  targetProvider: ToolCatalogEntry["provider"];
  targetInputHash: string;
} {
  return {
    targetToolId: tool.id,
    targetToolName: tool.name,
    targetProvider: tool.provider,
    targetInputHash: inputHash
  };
}

/**
 * The result envelope of every `blocked` early exit of the governed invocation (orchestrator.ts,
 * record-memory.ts). Key order is the historical literal order; `requiredAction` is present only
 * when the exit supplies one (an exit that passes `undefined` gets no key at all, matching the old
 * conditional spreads). `plan` is always present, even when undefined (the hidden/missing access
 * block).
 */
export function blockedInvocationResult(args: {
  reason: string;
  policyReasonCode?: EnrichedToolInvocationResult["policyReasonCode"];
  requiredAction?: EnrichedToolInvocationResult["requiredAction"];
  plan: ToolRoutePlan | undefined;
  inputHash: string;
  output: unknown;
  receipt: ToolCallReceipt;
  enrichment: ToolInvocationEnrichment;
  inspection: EnrichedToolInvocationResult["inspection"];
}): EnrichedToolInvocationResult {
  return {
    decision: "blocked",
    reason: args.reason,
    ...(args.policyReasonCode === undefined ? {} : { policyReasonCode: args.policyReasonCode }),
    ...(args.requiredAction === undefined ? {} : { requiredAction: args.requiredAction }),
    plan: args.plan,
    inputHash: args.inputHash,
    output: args.output,
    receipt: args.receipt,
    enrichment: args.enrichment,
    inspection: args.inspection
  };
}

export function receiptForInvocation(
  input: ToolInvocationInput,
  riskLevel: RiskLevel,
  status: ToolCallReceipt["status"],
  output: unknown,
  metadata: Record<string, unknown>,
  receiptId?: UUID
) {
  const hostSafeEnvelope = hostCommandSafeEnvelopeForInvocation(input);
  if (input.toolName.startsWith("host.command.") && !hostSafeEnvelope) {
    throw new Error("invalid_host_command: safe receipt projection is unavailable.");
  }
  const passthroughMetadata = input.passthrough
    ? {
        passthrough: true,
        ...(input.passthrough.deferredConnectionRefs?.length
          ? {}
          : { connectionId: input.passthrough.connectionId }),
        providerToolName: input.passthrough.providerToolName,
        schemaHash: input.passthrough.schemaHash,
        schemaVerified: input.passthrough.schemaVerified,
        ...(!input.passthrough.schemaVerified ? { providerSchemaValidation: "deferred-to-provider" } : {})
      }
    : {};
  return createReceipt({
    id: receiptId,
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    actorId: input.actorId,
    sessionId: input.sessionId,
    toolName: hostSafeEnvelope ? "hub_invoke_host_command" : "hub_invoke_tool",
    riskLevel,
    status,
    approvalId: input.approvalId,
    // Phase-separated idempotency: gate outcomes (blocked / needs_approval) must never
    // hold the caller's bare key, or a post-approval retry's executed receipt dedupes
    // into the stale gate receipt and the ledger reports "blocked" for a call that ran.
    // The bare key is reserved for the final execution record (executed / failed).
    idempotencyKey:
      input.idempotencyKey && status === "blocked" ? `${input.idempotencyKey}:gate` : input.idempotencyKey,
    outputHash: output === undefined ? undefined : sha256(output),
    // P1.A4: recallable substance — hashes prove WHAT ran, the scrubbed digests let
    // retrieval recall what the call DID. Computed once here so every receipt path
    // (attempt, needs_approval, blocked, executed, failed) carries it consistently.
    safeSummary: buildReceiptSafeSummary(hostSafeEnvelope
      ? { decision: status, args: hostSafeEnvelope }
      : {
          decision: status,
          args: { toolName: input.toolName, toolInput: input.toolInput },
          result: output
        }),
    // Invocation scope is authoritative. Executor/provider metadata is useful
    // evidence, but it must never move a receipt into another surface's ROI
    // bucket (or erase the surface with null/empty data).
    metadata:
      hostSafeEnvelope
        ? {
            hostCommand: true,
            hostCommandSafeEnvelope: hostSafeEnvelope,
            invocationId: metadata.invocationId,
            targetToolId: metadata.targetToolId,
            targetToolName: input.toolName,
            targetProvider: metadata.targetProvider,
            targetInputHash: hostSafeEnvelope.descriptorHash,
            accessDecision: metadata.accessDecision,
            bindingStatus: metadata.bindingStatus,
            policyDecision: metadata.policyDecision,
            reasonCode: metadata.reasonCode,
            authoredRuleIds: metadata.authoredRuleIds,
            yoloRecommendedPolicyDecision: metadata.yoloRecommendedPolicyDecision,
            yoloRecommendedHostCommandApproval: metadata.yoloRecommendedHostCommandApproval,
            yoloDirectExecution: metadata.yoloDirectExecution,
            yoloAuditPersistenceBypass: metadata.yoloAuditPersistenceBypass,
            auditPersisted: metadata.auditPersisted,
            approvalValidation: metadata.approvalValidation,
            approvalRequestId: metadata.approvalRequestId,
            approvalRequestReceiptId: metadata.approvalRequestReceiptId,
            resumeHandle: metadata.resumeHandle,
            executorBackend: metadata.executorBackend,
            executorOutcome: metadata.executorOutcome,
            executorDurationMs: metadata.executorDurationMs,
            attemptStage: metadata.attemptStage,
            attemptPurpose: metadata.attemptPurpose,
            toolInvocationAttemptId: metadata.toolInvocationAttemptId,
            toolInvocationAttemptHash: metadata.toolInvocationAttemptHash,
            inspectionTraceId: metadata.inspectionTraceId,
            inspectionRecommendedAction: metadata.inspectionRecommendedAction,
            inspectionMaxSeverity: metadata.inspectionMaxSeverity,
            inspectionResultCount: metadata.inspectionResultCount,
            surface: input.surface
          }
        : typeof input.surface === "string" && input.surface.trim()
          ? { ...metadata, ...passthroughMetadata, surface: input.surface }
          : { ...metadata, ...passthroughMetadata },
    input: hostSafeEnvelope ?? {
      targetToolName: input.toolName,
      targetInputHash: sha256(input.toolInput ?? {}),
      surface: input.surface
    }
  });
}

// A scoped idempotency key was reused in a way that cannot be satisfied without either
// lying in a receipt or running a second side effect under a key that promises "at most
// once". Thrown BEFORE any execution, so callers can safely retry with a fresh key.
export class IdempotencyConflictError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "IdempotencyConflictError";
  }
}

/**
 * An effect may already have happened, but its durable receipt or approval finalization is
 * unconfirmed. A fresh key could duplicate that effect; recovery must retain its exact identity.
 */
export class ReceiptDurabilityUnconfirmedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ReceiptDurabilityUnconfirmedError";
  }
}

type FlushableHubStore = HubStore & {
  flush?: () => Promise<void>;
};

type ToolInvocationAttemptStore = HubStore & {
  appendToolInvocationAttempt?: (attempt: ToolInvocationAttemptRecord) => ToolInvocationAttemptRecord | void;
};

export function stringMetadataValue(metadata: Record<string, unknown> | undefined, key: string): string | undefined {
  const value = metadata?.[key];
  return typeof value === "string" ? value : undefined;
}

function receiptStatusMetadataValue(metadata: Record<string, unknown> | undefined): ToolCallReceipt["status"] | undefined {
  const value = stringMetadataValue(metadata, "receiptStatus");
  return value === "executed" || value === "failed" || value === "blocked" || value === "planned" ? value : undefined;
}

function decisionFromReceiptStatus(status: ToolCallReceipt["status"]): ToolInvocationDecision {
  if (status === "executed") return "executed";
  if (status === "failed") return "failed";
  return "blocked";
}

function postSideEffectRecoveryKeys(input: ToolInvocationInput): string[] {
  return [
    input.idempotencyKey ? `${input.idempotencyKey}:recovery` : undefined,
    input.approvalId ? `approval:${input.approvalId}:recovery` : undefined
  ].filter(Boolean) as string[];
}

async function flushInvocationStore(store: HubStore): Promise<void> {
  const flushable = store as FlushableHubStore;
  if (flushable.flush) await flushable.flush();
}

// R01-wire — the store-side durable write for one saga transition. The ToolInvocationOutboxLedger
// mutates the live dataset (store.snapshot()); this optional method (implemented by all three
// backends) makes the row durable in JSONL/Supabase. Absent on a minimal store, the row stays
// in-memory only — the saga still drives the in-process recovery invariant.
type OutboxPersistingStore = HubStore & {
  appendToolInvocationOutboxRecord?: (
    record: ToolInvocationOutboxRecord
  ) => ToolInvocationOutboxRecord | void | Promise<ToolInvocationOutboxRecord | void>;
};

export async function persistOutboxRecord(store: HubStore, record: ToolInvocationOutboxRecord | undefined): Promise<void> {
  if (!record) return;
  const outboxStore = store as OutboxPersistingStore;
  await outboxStore.appendToolInvocationOutboxRecord?.(record);
  await flushInvocationStore(store);
}

function appendToolInvocationAttemptIfSupported(input: {
  store: HubStore;
  attempt: ToolInvocationAttemptRecord;
}): boolean {
  const attemptStore = input.store as ToolInvocationAttemptStore;
  if (!attemptStore.appendToolInvocationAttempt) return false;
  attemptStore.appendToolInvocationAttempt(input.attempt);
  return true;
}

export async function persistPreSideEffectAttempt(input: {
  invocation: ToolInvocationInput;
  invocationId: UUID;
  tool: ToolCatalogEntry;
  inputHash: string;
  executorBackend: ToolExecutorBackend;
  inspection: ToolInspectionTrace;
  enrichment: ToolInvocationEnrichment;
}): Promise<ToolCallReceipt> {
  const attemptInvocation = {
    ...input.invocation,
    idempotencyKey: input.invocation.idempotencyKey ? `${input.invocation.idempotencyKey}:attempt` : undefined
  };
  const attemptReceiptId = randomUUID();
  const attemptReceipt = input.invocation.store.appendReceipt(
    receiptForInvocation(
      attemptInvocation,
      input.tool.riskLevel,
      "planned",
      undefined,
      {
        invocationId: input.invocationId,
        ...targetToolReceiptMetadata(input.tool, input.inputHash),
        executorBackend: input.executorBackend,
        attemptStage: "before_execution",
        attemptPurpose: "pre_side_effect_audit",
        ...inspectionMetadata(input.inspection),
        ...enrichmentMetadata(input.enrichment)
      },
      attemptReceiptId
    )
  );
  // The scoped attempt key is the reservation. Check before flushing and after any
  // reconciliation, including a flush that mutates the returned receipt and then fails.
  const assertAttemptReservation = () => {
    if (attemptInvocation.idempotencyKey && attemptReceipt.id !== attemptReceiptId) {
      // A retry that carries an approval is the resolved-identity case: the approval request's
      // sealed resume handle is the only route that completes it (fail-closed by decision).
      throw new ReceiptDurabilityUnconfirmedError(
        input.invocation.approvalId
          ? `Idempotency key "${input.invocation.idempotencyKey}" already has an in-flight or unresolved attempt (receipt ${attemptReceipt.id}); its side effect may have run. To complete an approved call, resume it with the approval request's resume handle; otherwise inspect that receipt and reconcile using the same idempotency key.`
          : `Idempotency key "${input.invocation.idempotencyKey}" already has an in-flight or unresolved attempt (receipt ${attemptReceipt.id}); its side effect may have run. Inspect that receipt and reconcile using the same idempotency key.`
      );
    }
  };
  const flushAttempt = async () => {
    try {
      await flushInvocationStore(input.invocation.store);
    } catch (error) {
      assertAttemptReservation();
      throw error;
    }
    assertAttemptReservation();
  };
  assertAttemptReservation();
  await flushAttempt();
  const appendedAttempt = appendToolInvocationAttemptIfSupported({
    store: input.invocation.store,
    attempt: {
      id: attemptReceipt.id,
      workspaceId: input.invocation.workspaceId,
      projectId: input.invocation.projectId,
      scope: input.invocation.projectId ? "project" : "global",
      actorId: input.invocation.actorId,
      sessionId: input.invocation.sessionId,
      toolName: input.tool.name,
      canonicalToolId: input.tool.id,
      provider: input.tool.provider,
      inputHash: input.inputHash,
      approvalId: input.invocation.approvalId,
      receiptId: attemptReceipt.id,
      status: attemptReceipt.status,
      idempotencyKey: attemptReceipt.idempotencyKey,
      metadata: attemptReceipt.metadata,
      startedAt: attemptReceipt.startedAt,
      completedAt: attemptReceipt.completedAt
    }
  });
  if (appendedAttempt) await flushAttempt();
  return attemptReceipt;
}

export function findPostSideEffectRecoveryReceipt(input: {
  dataset: ReturnType<HubStore["snapshot"]>;
  invocation: ToolInvocationInput;
  tool: ToolCatalogEntry;
  inputHash: string;
}): ToolCallReceipt | undefined {
  const keys = new Set(postSideEffectRecoveryKeys(input.invocation));
  if (!keys.size) return undefined;
  return [...input.dataset.receipts].reverse().find((receipt) =>
    receipt.workspaceId === input.invocation.workspaceId &&
    receipt.projectId === input.invocation.projectId &&
    receipt.actorId === input.invocation.actorId &&
    receipt.sessionId === input.invocation.sessionId &&
    typeof receipt.idempotencyKey === "string" &&
    keys.has(receipt.idempotencyKey) &&
    receipt.metadata?.attemptStage === "after_execution" &&
    receipt.metadata?.attemptPurpose === "post_side_effect_recovery" &&
    receipt.metadata.targetToolName === input.tool.name &&
    receipt.metadata.targetInputHash === input.inputHash
  );
}

export async function persistPostSideEffectRecovery(input: {
  invocation: ToolInvocationInput;
  invocationId: UUID;
  tool: ToolCatalogEntry;
  inputHash: string;
  finalReceiptId: UUID;
  receiptStatus: ToolCallReceipt["status"];
  decision: ToolInvocationDecision;
  executionOutput: unknown;
  executorBackend: ToolExecutorBackend;
  execution: Awaited<ReturnType<typeof executeGovernedTool>>;
  attemptReceipt: ToolCallReceipt;
  inspection: ToolInspectionTrace;
  enrichment: ToolInvocationEnrichment;
}): Promise<ToolCallReceipt | undefined> {
  // F2 durable-truth marker: normally the recovery row is keyed on the caller's idempotency key or
  // approval id. A plain keyless external/destructive call has neither, so today it early-returns
  // and a crash after dispatch but before the final receipt leaves only a `planned` attempt — the
  // WORM ledger loses the outcome. For external/destructive tools we therefore ALWAYS write a
  // recovery marker, falling back to an invocation-id-derived key so a "side effect dispatched,
  // outcome unknown/committed" record always exists. A keyless retry gets a fresh invocation id, so
  // it can't (and shouldn't) match this marker via findPostSideEffectRecoveryReceipt — the marker's
  // job here is durability, not dedupe. Keyed calls are untouched (same `<key>:recovery` key,
  // same finalize path).
  const isExternalOrDestructive =
    input.tool.riskLevel === "external" || input.tool.riskLevel === "destructive";
  const recoveryKey =
    postSideEffectRecoveryKeys(input.invocation)[0] ??
    (isExternalOrDestructive ? `invocation:${input.invocationId}:recovery` : undefined);
  if (!recoveryKey) return undefined;
  const originalOutputHash = input.executionOutput === undefined ? undefined : sha256(input.executionOutput);
  const recoveryOutput = {
    recovery: "post_side_effect",
    finalReceiptId: input.finalReceiptId,
    receiptStatus: input.receiptStatus,
    originalOutputHash
  };
  const receipt = input.invocation.store.appendReceipt(
    receiptForInvocation(
      { ...input.invocation, idempotencyKey: recoveryKey },
      input.tool.riskLevel,
      "planned",
      recoveryOutput,
      {
        // Adapter telemetry cannot replace the identity and outcome used by recovery.
        ...input.execution.metadata,
        invocationId: input.invocationId,
        finalizationStage: "after_execution_recovery",
        attemptStage: "after_execution",
        attemptPurpose: "post_side_effect_recovery",
        ...targetToolReceiptMetadata(input.tool, input.inputHash),
        finalReceiptId: input.finalReceiptId,
        receiptStatus: input.receiptStatus,
        decision: input.decision,
        approvalId: input.invocation.approvalId,
        originalOutputHash,
        executorBackend: input.executorBackend,
        executorOutcome: input.execution.outcome,
        executorDurationMs: input.execution.durationMs,
        toolInvocationAttemptId: input.attemptReceipt.id,
        toolInvocationAttemptHash: input.attemptReceipt.receiptHash,
        ...inspectionMetadata(input.inspection),
        ...enrichmentMetadata(input.enrichment)
      }
    )
  );
  await flushInvocationStore(input.invocation.store);
  return receipt;
}

export async function finalizeRecoveredInvocation(input: {
  invocation: ToolInvocationInput;
  tool: ToolCatalogEntry;
  recoveryReceipt: ToolCallReceipt;
  plan: ToolRoutePlan;
  inputHash: string;
  inspection: ToolInspectionTrace;
  enrichment: ToolInvocationEnrichment;
}): Promise<EnrichedToolInvocationResult> {
  const metadata = input.recoveryReceipt.metadata;
  const finalReceiptId = stringMetadataValue(metadata, "finalReceiptId");
  if (!finalReceiptId) {
    throw new ReceiptDurabilityUnconfirmedError(
      `Recovery receipt ${input.recoveryReceipt.id} is missing finalReceiptId; inspect the recovery receipt and reconcile the outcome using the same idempotency key or approval id before retrying.`
    );
  }
  const receiptStatus = receiptStatusMetadataValue(metadata);
  if (!receiptStatus || receiptStatus === "planned") {
    throw new ReceiptDurabilityUnconfirmedError(
      `Recovery receipt ${input.recoveryReceipt.id} is missing a final receipt status; inspect the recovery receipt and reconcile the outcome using the same idempotency key or approval id before retrying.`
    );
  }
  const recoveredOutput = {
    recovered: true,
    recoveryReceiptId: input.recoveryReceipt.id,
    originalOutputHash: stringMetadataValue(metadata, "originalOutputHash")
  };
  const receiptInput = {
    ...input.invocation,
    approvalId: input.invocation.approvalId ?? stringMetadataValue(metadata, "approvalId")
  };
  const existingFinal = input.invocation.store.snapshot().receipts.find((receipt) => receipt.id === finalReceiptId);
  const receipt = existingFinal ?? input.invocation.store.appendReceipt(
    receiptForInvocation(
      receiptInput,
      input.tool.riskLevel,
      receiptStatus,
      recoveredOutput,
      {
        invocationId: stringMetadataValue(metadata, "invocationId"),
        finalizationStage: "final_recovered",
        recoveredFromReceiptId: input.recoveryReceipt.id,
        recoveredOriginalOutputHash: stringMetadataValue(metadata, "originalOutputHash"),
        ...targetToolReceiptMetadata(input.tool, input.inputHash),
        executorBackend: stringMetadataValue(metadata, "executorBackend"),
        executorOutcome: stringMetadataValue(metadata, "executorOutcome"),
        toolInvocationAttemptId: stringMetadataValue(metadata, "toolInvocationAttemptId"),
        toolInvocationAttemptHash: stringMetadataValue(metadata, "toolInvocationAttemptHash"),
        ...inspectionMetadata(input.inspection),
        ...enrichmentMetadata(input.enrichment)
      },
      finalReceiptId
    )
  );
  if (receiptStatus === "executed" && receiptInput.approvalId && !input.invocation.store.consumeApproval(receiptInput.approvalId, receipt.id)) {
    throw new ReceiptDurabilityUnconfirmedError(`Approval ${receiptInput.approvalId} could not be consumed while recovering final receipt ${receipt.id}; reconcile the original invocation and retry only with the same idempotency key or approval id.`);
  }
  return {
    decision: decisionFromReceiptStatus(receiptStatus),
    reason: `${input.tool.name} finalized from recovery receipt ${input.recoveryReceipt.id}; no new side effect was executed.`,
    plan: input.plan,
    inputHash: input.inputHash,
    output: recoveredOutput,
    receipt,
    enrichment: input.enrichment,
    inspection: input.inspection
  };
}
