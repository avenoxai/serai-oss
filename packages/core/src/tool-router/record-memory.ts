import { planToolRoute } from "../context.js";
import { enrichmentMetadata } from "../enrichment.js";
import { MemoryReconciliationError, validateMemoryProposalForPersistence } from "../memory.js";
import { sha256 } from "../receipt.js";
import { inspectionMetadata } from "../tool-inspectors.js";
import type {
  HubDataset,
  ToolCallReceipt,
  ToolCatalogEntry,
  ToolExecutorBackend,
  ToolInvocationEnrichment,
  ToolInvocationOutboxRecord,
  ToolRoutePlan
} from "../types.js";
import { releaseApprovalReservation } from "./approval-reservation.js";
import { resolveExecutorBackend } from "./backends.js";
import type { executeToolStage } from "./execution.js";
import {
  blockedInvocationResult,
  IdempotencyConflictError,
  persistOutboxRecord,
  receiptForInvocation,
  targetToolReceiptMetadata
} from "./recovery.js";
import type { EnrichedToolInvocationResult, ToolInvocationInput } from "./types.js";

/**
 * hub.record_memory is the one native tool whose side effect is a durable reconciliation saga
 * (ADR memory reconciliation): the outbox row is keyed by `providerIdempotencyKey`, finalization is
 * disposition-driven, and an ambiguous executor outcome leaves the saga pending for recovery. The
 * governed router stays tool-agnostic at those seams by calling into this module.
 *
 * The seams are synchronous wherever the original inline code was, so a call that is not a memory
 * replay/rejection takes no extra await on the hot governed path.
 */
export function isRecordMemoryTool(tool: Pick<ToolCatalogEntry, "name">): boolean {
  return tool.name === "hub.record_memory";
}

type InvocationEvidence = {
  input: ToolInvocationInput;
  tool: ToolCatalogEntry;
  inputHash: string;
  enrichment: ToolInvocationEnrichment;
  inspection: EnrichedToolInvocationResult["inspection"];
};

/**
 * Seam 1: replay a durable saga a previous attempt left under this caller's idempotency key once
 * its effect was observed (applied, or definitively not applied). Returns undefined (synchronously)
 * when there is nothing to replay: not hub.record_memory, no key, no saga, or a saga still pending.
 * A saga bound to a different proposal under the same key throws IdempotencyConflictError.
 */
export function replayObservedMemorySaga(
  ctx: InvocationEvidence & { dataset: HubDataset }
): Promise<EnrichedToolInvocationResult> | undefined {
  const { dataset, input, tool, inputHash } = ctx;
  if (!isRecordMemoryTool(tool) || !input.idempotencyKey) return undefined;
  const memorySaga = (dataset.toolInvocationOutbox ?? []).find((record) =>
    record.workspaceId === input.workspaceId &&
    record.projectId === input.projectId &&
    record.actorId === input.actorId &&
    record.sessionId === input.sessionId &&
    record.toolName === tool.name &&
    record.providerIdempotencyKey === input.idempotencyKey
  );
  if (!memorySaga) return undefined;
  if (
    memorySaga.inputHash !== inputHash ||
    sha256(memorySaga.inputPayload ?? {}) !== sha256(input.toolInput ?? {})
  ) {
    throw new IdempotencyConflictError(
      `Memory idempotency key "${input.idempotencyKey}" is bound to a different proposal.`
    );
  }
  if (memorySaga.state !== "effect_observed" && memorySaga.state !== "no_effect_observed") return undefined;
  return finalizeObservedMemorySaga(ctx, memorySaga);
}

/**
 * Finalize an observed saga without re-executing the proposal. Reuses the saga's preallocated final
 * receipt when it already exists, consumes the approval on an applied effect or releases the held
 * reservation on a definitive no-effect, then moves the saga to its terminal state.
 */
async function finalizeObservedMemorySaga(
  { input, tool, inputHash, enrichment, inspection }: InvocationEvidence,
  memorySaga: ToolInvocationOutboxRecord
): Promise<EnrichedToolInvocationResult> {
  const disposition = memorySaga.resultEnvelope?.disposition;
  const noEffectFailure = disposition === "stale" || disposition === "rejected";
  const receiptStatus: ToolCallReceipt["status"] = noEffectFailure ? "blocked" : "executed";
  const output = memorySaga.resultEnvelope?.result ?? {
    status: noEffectFailure ? "rejected" : "applied",
    recoveredFromSagaId: memorySaga.id
  };
  const existingFinal = input.store.snapshot().receipts.find(
    (receipt) => receipt.id === memorySaga.finalReceiptId
  );
  const receipt = existingFinal ?? input.store.appendReceipt(receiptForInvocation(
    input,
    tool.riskLevel,
    receiptStatus,
    output,
    {
      invocationId: memorySaga.id,
      finalizationStage: "final_recovered_saga",
      recoveredFromSagaId: memorySaga.id,
      ...targetToolReceiptMetadata(tool, inputHash),
      executorBackend: resolveExecutorBackend(tool, input.executorBackend),
      executorOutcome: noEffectFailure ? "rejected" : "executed",
      ...(typeof disposition === "string" ? { memoryDisposition: disposition } : {})
    },
    memorySaga.finalReceiptId
  ));
  if (receiptStatus === "executed" && memorySaga.approvalId) {
    input.store.consumeApproval(memorySaga.approvalId, receipt.id);
  } else if (receiptStatus === "blocked" && memorySaga.approvalId) {
    await releaseApprovalReservation(input.store, memorySaga.approvalId, receipt.id);
  }
  memorySaga.state = noEffectFailure ? "compensated" : "finalized";
  memorySaga.updatedAt = receipt.completedAt ?? receipt.startedAt;
  if (noEffectFailure) memorySaga.lastError = String(disposition);
  await persistOutboxRecord(input.store, memorySaga);
  return {
    decision: noEffectFailure ? "blocked" : "executed",
    reason: `${tool.name} finalized from observed saga ${memorySaga.id}; no memory proposal was re-executed.`,
    plan: planToolRoute(tool),
    inputHash,
    output,
    receipt,
    enrichment,
    inspection
  };
}

/**
 * Seam 2 (validation, synchronous): the exact proposal the reconciliation RPC will revalidate,
 * pinned on the saga row as `inputPayload`. Every other tool has no payload (undefined). Throws
 * the validation error unchanged; the caller hands it to rejectMemoryInvocationPayload.
 */
export function validateMemoryInvocationPayload(ctx: {
  input: ToolInvocationInput;
  tool: ToolCatalogEntry;
}): Record<string, unknown> | undefined {
  return isRecordMemoryTool(ctx.tool)
    ? validateMemoryProposalForPersistence(ctx.input.toolInput) as unknown as Record<string, unknown>
    : undefined;
}

/**
 * Seam 2 (rejection): release the held approval reservation FIRST (for any validation throw), then
 * rethrow anything that is not a MemoryReconciliationError, else record the blocked rejection.
 */
export async function rejectMemoryInvocationPayload(
  ctx: InvocationEvidence & {
    invocationId: string;
    plan: ToolRoutePlan;
    error: unknown;
    approvalReservationReceiptId: string | undefined;
  }
): Promise<EnrichedToolInvocationResult> {
  const { input, tool, inputHash, invocationId, plan, error, approvalReservationReceiptId, enrichment, inspection } = ctx;
  if (approvalReservationReceiptId && input.approvalId) {
    await releaseApprovalReservation(input.store, input.approvalId, approvalReservationReceiptId);
  }
  if (!(error instanceof MemoryReconciliationError)) throw error;
  const output = { status: "rejected", code: error.code, reason: error.message };
  // Preserved as-is: unlike its sibling blocked exits, this receipt carries no
  // inspection/enrichment metadata trailer. Pinned; do not "fix" inside a refactor.
  const receipt = input.store.appendReceipt(receiptForInvocation(
    input,
    tool.riskLevel,
    "blocked",
    output,
    {
      invocationId,
      ...targetToolReceiptMetadata(tool, inputHash),
      executorOutcome: "rejected",
      rejectionCode: error.code
    }
  ));
  return blockedInvocationResult({
    reason: error.message,
    plan,
    inputHash,
    output,
    receipt,
    enrichment,
    inspection
  });
}

/**
 * Seam 3: an ambiguous executor outcome (adapter_failed / timed_out) for hub.record_memory. The RPC
 * may have committed memory + effect_observed before its response was lost. Keep the original saga
 * pending in this projection, keep its approval reservation owned by the preallocated final
 * receipt, and write only a separate non-terminal diagnostic receipt. Persisting a local
 * compensation here could overwrite a committed durable saga.
 */
export async function memoryUncertainOutcomeResult(
  ctx: InvocationEvidence & {
    invocationId: string;
    plan: ToolRoutePlan;
    executorBackend: ToolExecutorBackend;
    execution: Awaited<ReturnType<typeof executeToolStage>>;
    attemptReceipt: ToolCallReceipt;
  }
): Promise<EnrichedToolInvocationResult> {
  const { input, tool, inputHash, invocationId, plan, executorBackend, execution, attemptReceipt, enrichment, inspection } = ctx;
  const output = {
    status: "uncertain",
    code: "memory_reconciliation_outcome_uncertain",
    reason: execution.error ?? "Atomic memory reconciliation response was unavailable.",
    sagaId: invocationId,
    finalizationPending: true
  };
  const diagnosticInvocation = input.idempotencyKey
    ? { ...input, idempotencyKey: `${input.idempotencyKey}:uncertain` }
    : input;
  const receipt = input.store.appendReceipt(receiptForInvocation(
    diagnosticInvocation,
    tool.riskLevel,
    "failed",
    output,
    {
      invocationId,
      finalizationStage: "memory_outcome_uncertain",
      ...targetToolReceiptMetadata(tool, inputHash),
      executorBackend,
      executorOutcome: execution.outcome,
      toolInvocationAttemptId: attemptReceipt.id,
      toolInvocationAttemptHash: attemptReceipt.receiptHash,
      ...inspectionMetadata(inspection),
      ...enrichmentMetadata(enrichment)
    }
  ));
  const flushable = input.store as typeof input.store & { flush?: () => Promise<void> };
  await flushable.flush?.();
  return {
    decision: "failed",
    reason: "Atomic memory reconciliation may have committed; durable saga recovery is required.",
    plan,
    inputHash,
    output,
    receipt,
    enrichment,
    inspection
  };
}
