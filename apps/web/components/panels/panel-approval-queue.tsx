"use client";

import { useState } from "react";
import { ChevronRight } from "lucide-react";
import { useQueryClient } from "@tanstack/react-query";
import { useHubScope } from "@/components/app-shell/hub-scope-context";
import { Button } from "@/components/ui/button";
import { AgentIcon } from "@/components/ui-bits/agent-icon";
import { showErrorToast, showSuccessToast } from "@/components/ui-bits/lazy-toast";
import { StatusPill } from "@/components/ui-bits/status-pill";
import type { ApprovalSummaryRow } from "@/lib/dao/control-plane-overview";
import { relativeMinAgo } from "@/lib/format";
import { APP_BASE } from "@/lib/nav";
import { approvalDecisionWarningList, approvalDecisionWarningSummary } from "@/lib/approval-decision-copy";
import { invalidateApprovalDecisionDashboards } from "./dashboard-invalidations";
import { PanelFrame } from "./panel-frame";

type Decision = "pending" | "approved" | "rejected" | "expired";

function riskTone(risk: string) {
  if (risk === "write") return "write" as const;
  if (risk === "external") return "external" as const;
  if (risk === "destructive") return "destructive" as const;
  return "read" as const;
}

// Optimistic footer count: the server's pending total minus the approvals the operator has
// resolved in THIS session (rows that started pending and now carry a decision). The old
// Math.max(pendingCount, livePending) pinned the count at the server total — pendingCount is always
// >= the number of visible pending rows, so the optimistic decrement was a no-op and the amber dot
// never cleared until a refetch. Mirrors panel-delegation-questions' session-resolved subtraction,
// counting only rows that transitioned away from pending so pre-resolved rows are not double-subtracted.
export function pendingApprovalCount(
  rows: ApprovalSummaryRow[],
  decisions: Record<string, Decision>,
  pendingCount: number
): number {
  const resolvedHere = rows.filter(
    (row) => row.status === "pending" && (decisions[row.id] ?? row.status) !== "pending"
  ).length;
  return Math.max(0, pendingCount - resolvedHere);
}

export function PanelApprovalQueue({
  rows,
  pendingCount
}: {
  rows: ApprovalSummaryRow[];
  pendingCount: number;
}) {
  const scope = useHubScope();
  const queryClient = useQueryClient();
  const [decisions, setDecisions] = useState<Record<string, Decision>>(() =>
    Object.fromEntries(rows.map((a) => [a.id, a.status]))
  );
  const [busy, setBusy] = useState<string | undefined>();

  const handleDecision = async (
    approval: ApprovalSummaryRow,
    decision: Exclude<Decision, "pending" | "expired">
  ) => {
    setBusy(approval.id);
    const response = await fetch(`/api/approvals/${encodeURIComponent(approval.id)}/decision`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        workspaceId: approval.workspaceId,
        projectId: approval.projectId ?? null,
        actorId: approval.agentId,
        decision,
        reason:
          decision === "approved"
            ? `Approved ${approval.toolName} from dashboard queue.`
            : `Denied ${approval.toolName} from dashboard queue.`
      })
    });
    const body = (await response.json().catch(() => ({}))) as {
      error?: string;
      approval?: { status?: string };
      warnings?: unknown;
    };
    setBusy(undefined);
    if (!response.ok) {
      void showErrorToast("Decision failed", { description: String(body.error ?? response.statusText) });
      return;
    }
    const nextStatus = String(body.approval?.status ?? decision) as Decision;
    setDecisions((prev) => ({ ...prev, [approval.id]: nextStatus }));
    // A139 — the decision landed; any annotation it could not apply rides along on the same
    // toast rather than disappearing. With no warnings the description is unchanged.
    const warningSummary = approvalDecisionWarningSummary(
      nextStatus,
      approvalDecisionWarningList(body.warnings)
    );
    const description = warningSummary ? `${approval.toolName} — ${warningSummary}` : approval.toolName;
    if (nextStatus === "approved") {
      void showSuccessToast("Approved", { description });
    } else {
      void showErrorToast("Denied", { description });
    }
    const dashboardScope = {
      workspaceId: scope.workspaceId ?? approval.workspaceId,
      projectId: scope.projectId ?? approval.projectId ?? null
    };
    void invalidateApprovalDecisionDashboards(queryClient, dashboardScope);
  };

  const totalPending = pendingApprovalCount(rows, decisions, pendingCount);

  return (
    <PanelFrame
      index={3}
      title="Approval Queue"
      viewAllHref={`${APP_BASE}/approvals`}
      footer={
        <span className="flex items-center gap-1.5">
          <span
            className={
              totalPending > 0 ? "h-1.5 w-1.5 rounded-full bg-amber-500" : "h-1.5 w-1.5 rounded-full bg-emerald-500"
            }
          />
          {totalPending} pending approvals
        </span>
      }
    >
      {rows.length === 0 ? (
        <p className="px-1 py-3 text-xs text-muted-foreground">
          No approvals pending. Agent risk-tagged tool calls land here.
        </p>
      ) : (
        <div>
          <div className="grid grid-cols-[1fr_36px_60px_64px_20px] items-center gap-x-2 pb-2 text-[10px] font-semibold uppercase tracking-wider text-muted-foreground">
            <span>Action</span>
            <span>Agent</span>
            <span>Risk</span>
            <span>Requested</span>
            <span aria-label="Details" />
          </div>
          <ul className="divide-y divide-border">
            {rows.map((approval) => {
              const decision = decisions[approval.id] ?? "pending";
              const isResolved = decision !== "pending";
              return (
                <li key={approval.id} className="py-3">
                  <div className="grid grid-cols-[1fr_36px_60px_64px_20px] items-center gap-x-2">
                    <span className="truncate text-sm font-medium text-foreground">
                      {approval.toolName}
                    </span>
                    <AgentIcon surface={approval.agentSurface} size="sm" />
                    <StatusPill tone={riskTone(approval.riskLevel)}>{approval.riskLevel}</StatusPill>
                    <span className="text-xs text-muted-foreground">
                      {relativeMinAgo(approval.requestedMinAgo)}
                    </span>
                    <ChevronRight className="h-3.5 w-3.5 text-muted-foreground" />
                  </div>
                  {approval.details ? (
                    <p className="mt-2 text-xs text-muted-foreground">{approval.details}</p>
                  ) : null}
                  <div className="mt-2 flex items-center gap-2">
                    <Button
                      size="sm"
                      variant={decision === "approved" ? "secondary" : "outline"}
                      disabled={isResolved || busy === approval.id}
                      onClick={() => handleDecision(approval, "approved")}
                      className="h-7 text-xs"
                    >
                      {decision === "approved" ? "Approved" : busy === approval.id ? "Saving" : "Approve"}
                    </Button>
                    <Button
                      size="sm"
                      variant="outline"
                      disabled={isResolved || busy === approval.id}
                      onClick={() => handleDecision(approval, "rejected")}
                      className="h-7 border-rose-200 text-xs text-rose-700 hover:bg-rose-50 dark:border-rose-900/50 dark:text-rose-300 dark:hover:bg-rose-950/40"
                    >
                      {decision === "rejected" ? "Rejected" : busy === approval.id ? "Saving" : "Reject"}
                    </Button>
                  </div>
                </li>
              );
            })}
          </ul>
        </div>
      )}
    </PanelFrame>
  );
}
