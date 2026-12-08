import { isoInstantToEpochMs } from "../iso-instant.js";

/** How a stored claim reads at one supplied instant, before terminal status is considered. */
export type WorkflowLeaseClaimState = "unclaimed" | "active" | "expired" | "invalid" | "clock-before-state";

export interface WorkflowLeaseClaimFields {
  claimToken?: string;
  claimLeaseExpiresAt?: string;
  claimedByActorId?: string;
  updatedAt: string;
}

/** Epoch milliseconds of a strict zoned instant; lease arithmetic refuses anything else. */
export function workflowClockMs(now: string): number {
  const instant = isoInstantToEpochMs(now);
  if (instant === null) throw new Error("Workflow clock must be an ISO-8601 instant with a zone.");
  return instant;
}

/**
 * @internal The one claim classifier behind the public lease readout and the passive schedule
 * planner. The caller supplies the clock as epoch milliseconds from a strict instant; nothing here
 * reads a clock. A partial claim, an unparseable stored instant, or a clock behind the row's own
 * update is unresolved. A missing holder remains unresolved while its lease is live;
 * expiry permits takeover even when the actor was deleted (ON DELETE SET NULL).
 */
export function classifyWorkflowLeaseClaim(row: WorkflowLeaseClaimFields, nowMs: number): WorkflowLeaseClaimState {
  if (!row.claimToken && !row.claimLeaseExpiresAt) return "unclaimed";
  const expiry = row.claimLeaseExpiresAt === undefined ? null : isoInstantToEpochMs(row.claimLeaseExpiresAt);
  const updated = isoInstantToEpochMs(row.updatedAt);
  if (!row.claimToken || expiry === null || updated === null) return "invalid";
  if (nowMs < updated) return "clock-before-state";
  if (expiry <= nowMs) return "expired";
  return row.claimedByActorId ? "active" : "invalid";
}
