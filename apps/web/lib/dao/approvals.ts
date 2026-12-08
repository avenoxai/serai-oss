import {
  APPROVAL_DECISION_RUN_EVENT_SKIP_KEY,
  DecisionRefusalError,
  hasGovernancePrivilege,
  type ApprovalRequest,
  type InMemoryHubStore,
  type ToolCallReceipt
} from "@serai/core";
import { authorizeWebViewer, WebAuthError } from "../actor-auth";
import { getRequestDbClient } from "../request-context";
import { flushRuntimeStore, loadRuntimeStore } from "../runtime-store";
import { requireWebScope } from "../scope-resolver";
import { logServerError } from "../server-log";

// The decision route answers a thrown message verbatim, so a runtime-store failure is logged and
// replaced by fixed text here; only typed domain refusals keep their own message.
async function storeStep<T>(label: string, run: () => T | Promise<T>, preserveRefusal = false): Promise<T> {
  try {
    return await run();
  } catch (error) {
    if (error instanceof WebAuthError || (preserveRefusal && error instanceof DecisionRefusalError)) throw error;
    logServerError(label, error);
    throw new Error("Could not record the approval decision.");
  }
}

async function loadStore(scope: { workspaceId?: string; projectId?: string | null }) {
  return storeStep("[approvals.decide] store load failed", () =>
    loadRuntimeStore({ workspaceId: scope.workspaceId, projectId: scope.projectId ?? undefined }, { sections: ["governance"] })
  );
}

function normalizeDecision(value: unknown): "approved" | "rejected" {
  if (value === "approve" || value === "approved") return "approved";
  if (value === "deny" || value === "denied" || value === "reject" || value === "rejected") return "rejected";
  throw new Error("decision must be approve or deny.");
}

/**
 * A139 — "Approve anyway" must succeed while every annotation the decision could NOT apply is
 * reported instead of silently dropped: the requester's session is out of the decider's binding
 * (B134) and the requester's run timeline can refuse the ApprovalDecided event. Neither rolls the
 * decision back, so the surface has to say so.
 */
export function approvalDecisionWarnings(approval: ApprovalRequest, receipt: ToolCallReceipt): string[] {
  const warnings: string[] = [];
  const skippedSession = receipt.metadata?.sessionBindingSkipped;
  if (typeof skippedSession === "string") {
    const requesterSessionId = receipt.metadata?.requesterSessionId;
    warnings.push(
      `The requesting agent's session (${typeof requesterSessionId === "string" ? requesterSessionId : "unknown"}) is outside your scope, so the decision receipt was not linked to it (${skippedSession}). The decision itself was recorded.`
    );
  }
  const skippedRunEvent = approval.metadata?.[APPROVAL_DECISION_RUN_EVENT_SKIP_KEY];
  if (typeof skippedRunEvent === "string") {
    warnings.push(`The decision was recorded, but its run-timeline event was not applied: ${skippedRunEvent}`);
  }
  return warnings;
}

export async function decideApprovalRecord(input: {
  approvalId: string;
  decision: unknown;
  workspaceId?: string;
  projectId?: string | null;
  actorId?: string;
  decidedBy?: string;
  reason?: string;
  ownerOverride?: boolean;
}) {
  const db = await getRequestDbClient();
  const scope = await requireWebScope(db, input);
  const { workspaceId, projectId } = scope;
  const store = await loadStore({ workspaceId, projectId });
  const { viewer, actorId, ownerId } = await authorizeWebViewer(db, store.snapshot(), {
    workspaceId,
    projectId,
    requestedActorId: input.actorId
  });
  if (!hasGovernancePrivilege(viewer.role)) {
    throw new WebAuthError(403, "You need an owner or admin seat to decide approvals.");
  }
  if (!ownerId) throw new WebAuthError(403, "Approval decisions require an enrolled actor owner.");

  const decision = normalizeDecision(input.decision);
  const result = await storeStep("[approvals.decide] store mutation failed", () => (store as unknown as InMemoryHubStore).decideApproval({
    workspaceId,
    projectId,
    actorId,
    approvalId: input.approvalId,
    decision,
    decidedBy: ownerId,
    reason: input.reason ?? "Operator decision recorded from web.",
    ownerOverride: input.ownerOverride === true
  }), true);
  await storeStep("[approvals.decide] store flush failed", () => flushRuntimeStore(store));
  const runEvent = result.approval.runId
    ? store.snapshot().runEvents.find((event) => event.approvalId === result.approval.id && event.eventType === "ApprovalDecided")
    : undefined;
  return {
    source: db.kind === "supabase" ? "supabase" as const : "demo" as const,
    approval: result.approval,
    receipt: result.receipt,
    runEvent,
    warnings: approvalDecisionWarnings(result.approval, result.receipt)
  };
}
