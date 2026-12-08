import { resolveWorkspaceTuning } from "../tuning/resolve.js";
import { randomUUID } from "node:crypto";
import { hasGovernancePrivilege, resolveActorAccess } from "../access.js";
import { gateApprovalRequestLifetime, hasCommittedApprovalEffect, validateApprovalForTool } from "../approvals.js";
import { enrichmentMetadata } from "../enrichment.js";
import { currentLatencyTracer } from "../latency/index.js";
import { createReceipt, sha256 } from "../receipt.js";
import type { HubStore } from "../store.js";
import { inspectionMetadata } from "../tool-inspectors.js";
import type {
  AgentSurface,
  ApprovalRequest,
  HubDataset,
  ToolCallReceipt,
  ToolCatalogEntry,
  ToolInspectionTrace,
  ToolInvocationEnrichment,
  ToolRoutePlan,
  UUID
} from "../types.js";
import {
  inspectionApprovalDetails,
  inspectionApprovalMetadata,
  releaseApprovalReservation,
  reserveApprovalConsumption
} from "./approval-reservation.js";
import {
  hostCommandSafeEnvelopeForInvocation,
  receiptForInvocation,
  RESUMABLE_INVOCATION_METADATA_KEY,
  sealPersistedInvocation
} from "./recovery.js";
import type { EnrichedToolInvocationResult, ToolInvocationInput } from "./types.js";

export async function handleApprovalGate(params: {
  gated: boolean;
  dataset: HubDataset;
  invocation: ToolInvocationInput;
  tool: ToolCatalogEntry;
  inputHash: string;
  plan: ToolRoutePlan;
  invocationId: UUID;
  inspection: ToolInspectionTrace;
  enrichment: ToolInvocationEnrichment;
  policyMetadata?: Record<string, unknown>;
  mandatoryReasonCode?: string;
  reserveApproval?: boolean;
}): Promise<{ result?: EnrichedToolInvocationResult; approvalReservationReceiptId?: UUID }> {
  const {
    gated,
    dataset,
    invocation,
    tool,
    inputHash,
    plan,
    invocationId,
    inspection,
    enrichment,
    policyMetadata,
    mandatoryReasonCode,
    reserveApproval = true
  } = params;
  if (!gated) return {};
  const approvalSpan = currentLatencyTracer()?.startSpan({
    unitKind: "subsystem",
    unitName: "approval.flow",
    metadata: { toolName: tool.name, approvalPresent: Boolean(invocation.approvalId) }
  });
  let validation: ReturnType<typeof validateApprovalForTool>;
  try {
    validation = validateApprovalForTool({
      dataset,
      workspaceId: invocation.workspaceId,
      projectId: invocation.projectId,
      actorId: invocation.actorId,
      surface: invocation.surface,
      sessionId: invocation.sessionId,
      runId: invocation.runId,
      approvalId: invocation.approvalId,
      tool,
      inputHash
    });
  } catch (error) {
    approvalSpan?.end("error", { error: error instanceof Error ? error.message : String(error) });
    throw error;
  } finally {
    approvalSpan?.end();
  }

  if (!validation.valid) {
    // Replay uses a scoped encrypted-payload reference. Input-bound tools also carry a
    // credential-free, allowlisted display projection; raw normalized input stays sealed.
    const approvalId = randomUUID();
    const hostSafeEnvelope = hostCommandSafeEnvelopeForInvocation(invocation);
    if (invocation.toolName.startsWith("host.command.") && !hostSafeEnvelope) {
      throw new Error("invalid_host_command: safe approval projection is unavailable.");
    }
    const sealedReplay = sealPersistedInvocation(invocation, inputHash, approvalId);
    const approvalReason = mandatoryReasonCode
      ? "Governed host commands require mandatory human approval."
      : validation.reason;
    // An approval the gate opens on the agent's behalf gets TWO lifetimes. Without any,
    // `createApprovalPlan` leaves `expiresAt` undefined, the janitor's expiry sweep (which
    // only selects rows WITH an expiresAt) can never reach it, and a request nobody answered
    // stays pending — and approvable — for ever, still holding its sealed replay payload.
    // With only one, the wait and the grant share a deadline and a Friday request approved on
    // Monday is dead on arrival. `approvals.gateRequestTtlMinutes` bounds the WAIT for a human;
    // the grant minutes are stamped into the marker here, at request time, so a later knob
    // change never re-dates an approval that already exists.
    const lifetime = gateApprovalRequestLifetime(undefined, await resolveWorkspaceTuning(invocation.store, invocation.workspaceId));
    let approvalPlan: ReturnType<typeof invocation.store.requestApproval>;
    try {
      approvalPlan = invocation.store.requestApproval({
        approvalId,
        workspaceId: invocation.workspaceId,
        projectId: invocation.projectId,
        actorId: invocation.actorId,
        surface: invocation.surface,
        sessionId: invocation.sessionId,
        runId: invocation.runId,
        toolName: tool.name,
        reason: approvalReason,
        riskLevel: tool.riskLevel,
        input: hostSafeEnvelope ?? invocation.toolInput,
        inputHash,
        ttlMinutes: lifetime.ttlMinutes,
        // Keep approval-request dedupe sensitive to the caller's key without letting the blocked
        // request receipt occupy the bare key reserved for the eventual executed/failed receipt.
        idempotencyKey: invocation.idempotencyKey ? `${invocation.idempotencyKey}:approval-request` : undefined,
        details: hostSafeEnvelope ? undefined : inspectionApprovalDetails(inspection),
        metadata: hostSafeEnvelope
          ? {
              hostCommand: true,
              hostCommandSafeEnvelope: hostSafeEnvelope,
              ...policyMetadata,
              ...(mandatoryReasonCode ? { reasonCode: mandatoryReasonCode } : {}),
              [RESUMABLE_INVOCATION_METADATA_KEY]: sealedReplay.metadata,
              ...lifetime.metadata
            }
          : {
              ...policyMetadata,
              ...inspectionApprovalMetadata(inspection),
              [RESUMABLE_INVOCATION_METADATA_KEY]: sealedReplay.metadata,
              ...lifetime.metadata
            }
      });
    } catch (error) {
      invocation.store.deleteEncryptedPayload(sealedReplay.payloadId);
      throw error;
    }
    if (approvalPlan.approval.id !== approvalId) {
      invocation.store.deleteEncryptedPayload(sealedReplay.payloadId);
    }
    const resumeHandle = approvalPlan.approval.id;
    const output = { plan, reason: approvalReason, approvalId: resumeHandle, resumeHandle };
    const receipt = invocation.store.appendReceipt(
      receiptForInvocation({ ...invocation, approvalId: resumeHandle }, tool.riskLevel, "blocked", output, {
        invocationId,
        targetToolName: tool.name,
        targetInputHash: inputHash,
        approvalValidation: approvalReason,
        approvalRequestId: resumeHandle,
        approvalRequestReceiptId: approvalPlan.receipt.id,
        resumeHandle,
        ...policyMetadata,
        ...(mandatoryReasonCode ? { reasonCode: mandatoryReasonCode } : {}),
        ...inspectionMetadata(inspection),
        ...enrichmentMetadata(enrichment)
      })
    );
    return {
      result: {
        decision: "needs_approval",
        reason: approvalReason,
        requiredAction: "request_approval",
        plan,
        inputHash,
        output,
        receipt,
        approval: approvalPlan.approval,
        approvalReceipt: approvalPlan.receipt,
        resumeHandle,
        enrichment,
        inspection
      }
    };
  }

  if (!reserveApproval) return {};

  const approvalReservationReceiptId = randomUUID();
  const reservation = await reserveApprovalConsumption(invocation.store, invocation.approvalId!, approvalReservationReceiptId);
  if (!reservation) {
    const output = { plan, reason: "Approval has already been reserved or consumed.", approvalId: invocation.approvalId };
    const receipt = invocation.store.appendReceipt(
      receiptForInvocation(invocation, tool.riskLevel, "blocked", output, {
        invocationId,
        targetToolName: tool.name,
        targetInputHash: inputHash,
        approvalValidation: output.reason,
        ...policyMetadata,
        ...inspectionMetadata(inspection),
        ...enrichmentMetadata(enrichment)
      })
    );
    return {
      result: {
        decision: "blocked",
        reason: output.reason,
        plan,
        inputHash,
        output,
        receipt,
        enrichment,
        inspection
      }
    };
  }
  return { approvalReservationReceiptId };
}

export interface ForceReleaseApprovalReservationInput {
  store: HubStore;
  workspaceId: UUID;
  actorId: UUID;
  approvalId: UUID;
  reason: string;
  projectId?: UUID;
  surface?: AgentSurface;
  sessionId?: UUID;
  now?: string;
}

export interface ForceReleaseApprovalReservationResult {
  approval: ApprovalRequest;
  receipt: ToolCallReceipt;
}

/**
 * F1 companion — the operator escape hatch for a reservation that fail-closed left held.
 *
 * After F1, an ambiguous executor outcome (timed_out / adapter_failed) intentionally does NOT
 * auto-release its one-time approval reservation, because the external side effect may have
 * committed upstream. That is the right default, but it means a flaky adapter can wedge a
 * human-granted approval forever with no consumer. This function reopens such a reservation — but
 * ONLY for a workspace owner/admin (mirroring the `resolveActorAccess` governance-privilege gate
 * used elsewhere), and only after appending a WORM receipt recording who released it and why, so the
 * deliberate re-opening of a governance gate is auditable and never silent. It does not re-run the
 * side effect; it only clears the reservation so the operator can decide to retry.
 *
 * Deliberately NOT wired to a CLI verb here — a later lane owns surfacing it.
 */
export async function forceReleaseApprovalReservation(
  input: ForceReleaseApprovalReservationInput
): Promise<ForceReleaseApprovalReservationResult> {
  const reason = input.reason?.trim();
  if (!reason) {
    throw new Error("A reason is required to force-release an approval reservation.");
  }
  const dataset = input.store.snapshot();
  const access = resolveActorAccess(dataset, input.workspaceId, input.actorId);
  if (!hasGovernancePrivilege(access.role)) {
    throw new Error("Only workspace owners or admins can force-release an approval reservation.");
  }
  const approval = dataset.approvals.find(
    (item) =>
      item.id === input.approvalId &&
      item.workspaceId === input.workspaceId &&
      (item.projectId ?? undefined) === (input.projectId ?? undefined)
  );
  if (!approval) {
    throw new Error(`Approval ${input.approvalId} not found in scope.`);
  }
  // Memory/JSONL historical reservations may also carry consumedReceiptId. A successful
  // receipt or exact reservation-bound recovery/outbox commit evidence prevents release.
  const reservationId = approval.consumptionReservationId ?? approval.consumedReceiptId;
  if (!reservationId) {
    throw new Error(`Approval ${input.approvalId} has no held reservation to release.`);
  }
  if (hasCommittedApprovalEffect(dataset, approval, reservationId)) {
    throw new Error(`Approval ${input.approvalId} has a finalized execution and cannot be released.`);
  }
  const released = await releaseApprovalReservation(input.store, input.approvalId, reservationId);
  if (!released) {
    throw new Error(
      `Approval ${input.approvalId} reservation ${reservationId} could not be released; inspect the approval before retrying.`
    );
  }
  const now = input.now ?? new Date().toISOString();
  // Audit ordering: like decideApproval, the state mutation precedes its receipt (appending the
  // receipt FIRST would be worse — a failed release would leave a WORM receipt attesting to a
  // release that never happened). Unlike decideApproval, release + receipt are not one store
  // operation here, so a receipt failure after a successful release must not surface as a generic
  // throw that hides the state change: wrap it in an explicit operator-facing error.
  let receipt: ToolCallReceipt;
  try {
    receipt = input.store.appendReceipt(
      createReceipt({
        workspaceId: input.workspaceId,
        projectId: input.projectId,
        actorId: input.actorId,
        sessionId: input.sessionId,
        toolName: "hub_force_release_approval_reservation",
        riskLevel: "write",
        status: "executed",
        approvalId: input.approvalId,
        outputHash: sha256({ approvalId: input.approvalId, releasedReservationId: reservationId, reason }),
        input: { approvalId: input.approvalId, reason },
        metadata: {
          releasedBy: access.userId ?? input.actorId,
          releasedByRole: access.role,
          releasedReservationId: reservationId,
          reason,
          // Marks the audit trail so a downstream reviewer knows this reopened an F1 fail-closed
          // wedged reservation rather than finalizing a normal consume.
          forcedReleaseOfWedgedReservation: true
        },
        completedAt: now
      })
    );
  } catch (error) {
    throw new Error(
      `Approval ${input.approvalId} reservation ${reservationId} WAS released, but appending the audit receipt failed: ` +
        `${error instanceof Error ? error.message : String(error)}. The release is live and unreceipted — record it manually before retrying.`
    );
  }
  return { approval: released, receipt };
}
