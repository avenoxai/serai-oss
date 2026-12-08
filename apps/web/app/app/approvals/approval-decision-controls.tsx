"use client";

import { useEffect, useState } from "react";
import { Check, X } from "lucide-react";
import { useQueryClient } from "@tanstack/react-query";
import { showErrorToast, showSuccessToast } from "@/components/ui-bits/lazy-toast";
import { useHubScope } from "@/components/app-shell/hub-scope-context";
import { invalidateApprovalDecisionDashboards } from "@/components/panels/dashboard-invalidations";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { approvalDecisionWarningList, approvalDecisionWarningSummary } from "@/lib/approval-decision-copy";

export type ApprovalDecisionStatus = "pending" | "approved" | "rejected" | "expired";
export type ApprovalOwnerOverrideCause = "owned-actor" | "unresolvable-actor";

function defaultDecisionReason(decision: "approved" | "rejected", toolName: string) {
  return decision === "approved"
    ? `Approved ${toolName} from web queue.`
    : `Denied ${toolName} from web queue.`;
}

export function approvalDecisionReason(
  decision: "approved" | "rejected",
  toolName: string,
  reason?: string
) {
  return reason?.trim() || defaultDecisionReason(decision, toolName);
}

export async function submitApprovalDecision(
  input: {
    approvalId: string;
    workspaceId: string;
    projectId?: string;
    actorId?: string;
    decision: "approved" | "rejected";
    toolName: string;
    reason?: string;
    ownerOverride?: boolean;
  },
  fetchImpl: typeof globalThis.fetch = globalThis.fetch
): Promise<{ ok: true; status: ApprovalDecisionStatus; warnings: string[] } | { ok: false; error: string }> {
  const { approvalId, workspaceId, projectId, actorId, decision, toolName, reason, ownerOverride } = input;
  const fetch = fetchImpl;
  try {
    const response = await fetch(`/api/approvals/${encodeURIComponent(approvalId)}/decision`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        workspaceId,
        projectId: projectId ?? null,
        actorId,
        decision,
        reason: approvalDecisionReason(decision, toolName, reason),
        ...(ownerOverride === true ? { ownerOverride: true } : {})
      })
    });
    const body = (await response.json().catch(() => ({}))) as {
      approval?: { status?: ApprovalDecisionStatus };
      warnings?: unknown;
      error?: unknown;
    };
    if (!response.ok) {
      return { ok: false, error: String(body.error ?? response.statusText ?? "Approval decision failed.") };
    }
    return {
      ok: true,
      status: body.approval?.status ?? decision,
      warnings: approvalDecisionWarningList(body.warnings)
    };
  } catch (error) {
    return {
      ok: false,
      error: error instanceof Error && error.message ? error.message : "Could not reach the hub."
    };
  }
}

export function isApprovalSeparationOfDutiesError(error: string): boolean {
  return /^Separation of duties:/i.test(error.trim());
}

export function approvalOwnerOverrideCause(error: string): ApprovalOwnerOverrideCause | undefined {
  if (!isApprovalSeparationOfDutiesError(error)) return undefined;
  return /cannot be resolved|cannot be confirmed as independent/i.test(error)
    ? "unresolvable-actor"
    : "owned-actor";
}

function statusLabel(status: ApprovalDecisionStatus) {
  if (status === "approved") return "Approved";
  if (status === "rejected") return "Denied";
  if (status === "expired") return "Expired";
  return "Pending";
}

export function ApprovalDecisionControlsView({
  status,
  submitting,
  ownerOverrideDecision,
  ownerOverrideCause = "owned-actor",
  canDecide,
  reason = "",
  warnings = [],
  onApprove,
  onDeny,
  onReasonChange,
  onConfirmOwnerOverride,
  onCancelOwnerOverride
}: {
  status: ApprovalDecisionStatus;
  submitting?: "approved" | "rejected";
  ownerOverrideDecision?: "approved" | "rejected";
  ownerOverrideCause?: ApprovalOwnerOverrideCause;
  canDecide: boolean;
  reason?: string;
  /** Annotations the recorded decision could not apply (A139). Empty renders nothing at all. */
  warnings?: readonly string[];
  onApprove: () => void;
  onDeny: () => void;
  onReasonChange?: (reason: string) => void;
  onConfirmOwnerOverride?: () => void;
  onCancelOwnerOverride?: () => void;
}) {
  const resolved = status !== "pending";
  if (!canDecide) {
    return (
      <p role="status" className="max-w-[260px] text-right text-xs text-muted-foreground">
        {statusLabel(status)}. Only an owner or admin seat can decide approval requests.
      </p>
    );
  }

  const reasonInput = !resolved ? (
    <label className="block space-y-1 text-left">
      <span className="text-[11px] font-medium text-muted-foreground">Decision note (optional)</span>
      <Input
        value={reason}
        onChange={(event) => onReasonChange?.(event.target.value)}
        placeholder="Leave blank to use the default decision reason"
        disabled={Boolean(submitting)}
        className="h-8 min-w-[260px] text-xs"
      />
    </label>
  ) : null;

  if (!resolved && ownerOverrideDecision) {
    const action = ownerOverrideDecision === "approved" ? "Approve" : "Deny";
    return (
      <div className="space-y-2">
        {reasonInput}
        <div className="space-y-2 rounded-md border border-amber-300 bg-amber-50 p-3 text-left dark:border-amber-900/60 dark:bg-amber-950/30">
          <p className="max-w-md text-xs text-amber-950 dark:text-amber-100">
            {ownerOverrideCause === "unresolvable-actor"
              ? `The requesting actor cannot be resolved, so an independent decision cannot be confirmed. ${action} anyway as owner override (recorded on the receipt).`
              : `You own the agent that requested this. ${action} anyway as owner override (recorded on the receipt).`}
          </p>
          <div className="flex items-center justify-end gap-2">
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={Boolean(submitting)}
              onClick={onCancelOwnerOverride}
              className="h-8"
            >
              Cancel
            </Button>
            <Button
              type="button"
              size="sm"
              variant={ownerOverrideDecision === "approved" ? "default" : "destructive"}
              disabled={Boolean(submitting)}
              onClick={onConfirmOwnerOverride}
              className="h-8"
            >
              {submitting === ownerOverrideDecision
                ? ownerOverrideDecision === "approved" ? "Approving" : "Denying"
                : `${action} anyway`}
            </Button>
          </div>
        </div>
      </div>
    );
  }
  const warningSummary = approvalDecisionWarningSummary(status, warnings);
  return (
    <div className="space-y-2">
      {reasonInput}
      {warningSummary ? (
        <p role="status" className="max-w-[260px] text-right text-xs text-muted-foreground">
          {warningSummary}
        </p>
      ) : null}
      <div className="flex items-center justify-end gap-2">
        <Button
          type="button"
          size="sm"
          variant={status === "approved" ? "secondary" : "outline"}
          disabled={resolved || Boolean(submitting)}
          onClick={onApprove}
          className="h-8"
        >
          <Check data-icon="inline-start" />
          {status === "approved" ? "Approved" : submitting === "approved" ? "Approving" : "Approve"}
        </Button>
        <Button
          type="button"
          size="sm"
          variant="outline"
          disabled={resolved || Boolean(submitting)}
          onClick={onDeny}
          className="h-8 border-rose-200 text-rose-700 hover:bg-rose-50 dark:border-rose-900/50 dark:text-rose-300 dark:hover:bg-rose-950/40"
        >
          <X data-icon="inline-start" />
          {status === "rejected" ? "Denied" : submitting === "rejected" ? "Denying" : "Deny"}
        </Button>
      </div>
    </div>
  );
}

export function ApprovalDecisionControls({
  approvalId,
  workspaceId,
  projectId,
  status,
  toolName,
  actorId,
  canDecide
}: {
  approvalId: string;
  workspaceId: string;
  projectId?: string;
  status: ApprovalDecisionStatus;
  toolName: string;
  actorId?: string;
  canDecide: boolean;
}) {
  const scope = useHubScope();
  const queryClient = useQueryClient();
  const [currentStatus, setCurrentStatus] = useState<ApprovalDecisionStatus>(status);
  const [submitting, setSubmitting] = useState<"approved" | "rejected" | undefined>();
  const [ownerOverrideDecision, setOwnerOverrideDecision] = useState<"approved" | "rejected" | undefined>();
  const [ownerOverrideCause, setOwnerOverrideCause] = useState<ApprovalOwnerOverrideCause>("owned-actor");
  const [decisionReason, setDecisionReason] = useState("");
  const [decisionWarnings, setDecisionWarnings] = useState<string[]>([]);

  useEffect(() => {
    setCurrentStatus(status);
    setOwnerOverrideDecision(undefined);
    setOwnerOverrideCause("owned-actor");
    setDecisionReason("");
    setDecisionWarnings([]);
  }, [status]);

  async function decide(decision: "approved" | "rejected", ownerOverride = false) {
    setSubmitting(decision);
    const result = await submitApprovalDecision({
      approvalId,
      workspaceId,
      projectId,
      actorId,
      decision,
      toolName,
      reason: decisionReason,
      ...(ownerOverride ? { ownerOverride: true } : {})
    });
    if (!result.ok) {
      setSubmitting(undefined);
      const overrideCause = !ownerOverride ? approvalOwnerOverrideCause(result.error) : undefined;
      if (overrideCause) {
        setOwnerOverrideDecision(decision);
        setOwnerOverrideCause(overrideCause);
        return;
      }
      void showErrorToast("Approval decision failed", { description: result.error });
      return;
    }
    const nextStatus = result.status;
    setCurrentStatus(nextStatus);
    setSubmitting(undefined);
    setOwnerOverrideDecision(undefined);
    setOwnerOverrideCause("owned-actor");
    setDecisionReason("");
    setDecisionWarnings(result.warnings);
    void showSuccessToast(nextStatus === "approved" ? "Approved" : "Denied", { description: toolName });
    const dashboardScope = {
      workspaceId: scope.workspaceId ?? workspaceId,
      projectId: scope.projectId ?? projectId ?? null
    };
    void invalidateApprovalDecisionDashboards(queryClient, dashboardScope);
  }

  return (
    <ApprovalDecisionControlsView
      status={currentStatus}
      submitting={submitting}
      ownerOverrideDecision={ownerOverrideDecision}
      ownerOverrideCause={ownerOverrideCause}
      canDecide={canDecide}
      reason={decisionReason}
      warnings={decisionWarnings}
      onReasonChange={setDecisionReason}
      onApprove={() => void decide("approved")}
      onDeny={() => void decide("rejected")}
      onConfirmOwnerOverride={() => {
        if (ownerOverrideDecision) void decide(ownerOverrideDecision, true);
      }}
      onCancelOwnerOverride={() => setOwnerOverrideDecision(undefined)}
    />
  );
}
