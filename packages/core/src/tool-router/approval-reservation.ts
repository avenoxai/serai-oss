import type { HubStore } from "../store.js";
import { inspectionMetadata } from "../tool-inspectors.js";
import type { ApprovalRequest, ToolInspectionTrace, UUID } from "../types.js";

export async function reserveApprovalConsumption(
  store: HubStore,
  approvalId: UUID,
  reservationId: UUID
): Promise<ApprovalRequest | undefined> {
  if (store.reserveApprovalConsumption) {
    return await store.reserveApprovalConsumption(approvalId, reservationId);
  }
  return store.consumeApproval(approvalId, reservationId);
}

export async function releaseApprovalReservation(
  store: HubStore,
  approvalId: UUID,
  reservationId: UUID
): Promise<ApprovalRequest | undefined> {
  if (store.releaseApprovalConsumptionReservation) {
    return await store.releaseApprovalConsumptionReservation(approvalId, reservationId);
  }
  return store.releaseApprovalConsumption(approvalId, reservationId);
}

export function inspectionApprovalDetails(inspection: ToolInspectionTrace): string | undefined {
  if (!inspection.results.length) return undefined;
  return inspection.results
    .map((item) => `${item.inspector}: ${item.reason} [${item.signal}/${item.severity}]`)
    .join("\n")
    .slice(0, 1200);
}

export function inspectionApprovalMetadata(inspection: ToolInspectionTrace): Record<string, unknown> {
  return {
    ...inspectionMetadata(inspection),
    inspectionTrace: {
      id: inspection.id,
      summary: inspection.summary,
      results: inspection.results.map((item) => ({
        inspector: item.inspector,
        severity: item.severity,
        confidence: item.confidence,
        reason: item.reason,
        redactedEvidence: item.redactedEvidence,
        signal: item.signal,
        remediationHint: item.remediationHint // P5.R10b: static advisory hint
      }))
    }
  };
}
