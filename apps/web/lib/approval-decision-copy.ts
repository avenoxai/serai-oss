/**
 * Shared decision-outcome copy for every surface that can decide an approval (the approvals page
 * controls and the dashboard queue panel). It lives in lib/ rather than under the approvals page
 * tree so the panels can import it without naming the physical /app mount.
 */

export type ApprovalDecisionOutcome = "approved" | "rejected" | "pending" | "expired";

/**
 * A139 — a decision can land while an annotation around it could not be applied (the requester's
 * session is outside the decider's binding, or the requester's run timeline refused the event).
 * The decision is still recorded, so this reads as a qualifier on the outcome, never as a failure.
 */
export function approvalDecisionWarningSummary(
  status: ApprovalDecisionOutcome,
  warnings: readonly string[]
): string | undefined {
  if (warnings.length === 0) return undefined;
  const outcome = status === "approved" ? "Approved" : status === "rejected" ? "Denied" : "Decided";
  const noun = warnings.length === 1 ? "warning" : "warnings";
  return `${outcome} with ${warnings.length} ${noun}: ${warnings.join(" ")}`;
}

/** Keep only the string entries an API response actually carried, so bad input renders nothing. */
export function approvalDecisionWarningList(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.filter((entry): entry is string => typeof entry === "string" && entry.trim().length > 0);
}
