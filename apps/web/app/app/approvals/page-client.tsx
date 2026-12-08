"use client";

import { useState } from "react";
import { Clock, FileCheck2, ShieldCheck } from "lucide-react";
import { useHubScope } from "@/components/app-shell/hub-scope-context";
import { Badge } from "@/components/ui/badge";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { AgentIcon } from "@/components/ui-bits/agent-icon";
import { DataStatePanel } from "@/components/ui-bits/data-state-panel";
import { PageHeader } from "@/components/ui-bits/page-header";
import { StatusPill } from "@/components/ui-bits/status-pill";
import { NumberedSteps, SurfaceHero } from "@/components/ui-bits/surface-onboarding";
import { SurfacePageSkeleton, TableSkeleton } from "@/components/ui-bits/surface-skeletons";
import type { ApprovalDashboard } from "@/lib/dao/dashboard";
import { dataStateFromThrown } from "@/lib/data-state";
import { useDashboardQuery } from "@/lib/query/hooks";
import { ApprovalDetail } from "./approval-detail";
import { ApprovalDecisionControls } from "./approval-decision-controls";
import { APPROVAL_QUEUE_EXPLAINER } from "./approval-copy";
import { ApprovalsFilters, DEFAULT_APPROVAL_FILTERS, filterApprovalRows, type ApprovalFilters } from "./approvals-filters";
import { ApprovalsSyncBanner } from "./approvals-sync-banner";

function ApprovalsPendingState() {
  return (
    <SurfacePageSkeleton>
      <PageHeader
        title="Approvals"
        subtitle="Risk-tagged gates between agent intent and external execution."
      />
      <TableSkeleton rows={8} cols={6} />
    </SurfacePageSkeleton>
  );
}

export function ApprovalsPageClient() {
  const scope = useHubScope();
  const query = useDashboardQuery<ApprovalDashboard>("approvals", {
    workspaceId: scope.workspaceId ?? "",
    projectId: scope.projectId
  });
  const [filters, setFilters] = useState<ApprovalFilters>(DEFAULT_APPROVAL_FILTERS);

  if (!scope.workspaceId) {
    return <PageHeader title="Approvals" subtitle="Workspace scope is required." />;
  }

  if (query.isPending) {
    return <ApprovalsPendingState />;
  }

  if (query.isError) {
    const state = dataStateFromThrown(query.error);
    return (
      <div className="mx-auto w-full max-w-7xl space-y-6">
        <PageHeader
          title="Approvals"
          subtitle="Risk-tagged gates between agent intent and external execution."
        />
        <DataStatePanel state={state} title="Approvals unavailable" />
      </div>
    );
  }

  const dashboard = query.data.data;
  const approvals = dashboard.approvals;
  const canDecide = dashboard.viewerCanDecide;
  // The optional fallbacks keep older cached/API payloads readable while the DAO now
  // supplies a fully paged pending queue plus separately bounded terminal history.
  const pendingApprovals = dashboard.pendingApprovals
    ?? approvals.filter((approval) => approval.status === "pending");
  const historyApprovals = dashboard.historyApprovals
    ?? approvals.filter((approval) => approval.status !== "pending");
  const pending = pendingApprovals.length;
  const allApprovals = [...pendingApprovals, ...historyApprovals];
  const visibleApprovals = filterApprovalRows(allApprovals, filters);

  return (
    <div className="mx-auto w-full max-w-7xl space-y-6">
      <PageHeader
        title="Approvals"
        subtitle="Risk-tagged gates between agent intent and external execution."
      />

      <ApprovalsSyncBanner />

      <SurfaceHero
        title="Approve before you execute"
        subtitle={APPROVAL_QUEUE_EXPLAINER}
        status={{ tone: pending > 0 ? "pending" : "live", label: `${pending} pending in latest 200 records or older (full queue)` }}
        tiles={[
          {
            icon: FileCheck2,
            title: "Write",
            subtitle: "Mutations the agent owns; usually fast-approve."
          },
          {
            icon: ShieldCheck,
            title: "External",
            subtitle: "Outbound calls (email, push); human-in-loop."
          },
          {
            icon: Clock,
            title: "Destructive",
            subtitle: "Rollback-required actions; always require approval."
          }
        ]}
      />

      <NumberedSteps
        steps={[
          {
            title: "Agent requests approval via the hub",
            description: "Surfaces it on this page and stops the action until you respond.",
            lang: "bash",
            code: 'hub approval --tool github.push_branch --risk write --reason "ship skeleton"'
          },
          {
            title: "You inspect the receipt + diff",
            description: "The hub attaches the proposing receipt and any context bundle the agent saw.",
            bullets: [
              "Receipt hash and actor are mandatory.",
              "Read scope is verified before approval lands."
            ]
          },
          {
            title: "Approve or deny",
            description: "Decision is written to a new receipt. Denials propagate back to the agent without re-execution."
          }
        ]}
      />

      <ApprovalsFilters
        rows={allApprovals}
        value={filters}
        onChange={setFilters}
        resultCount={visibleApprovals.length}
      />

      <Card>
        <CardHeader className="flex flex-row items-center justify-between gap-3">
          <div className="space-y-1">
            <CardTitle className="text-base">{filters.status === "pending" ? "Pending requests" : "Pending + recent decisions"}</CardTitle>
            <p className="text-xs text-muted-foreground">All pending requests are shown; terminal history is bounded to the newest 200 approval records.</p>
          </div>
          <div className="flex items-center gap-2">
            <Badge variant="outline" className="text-[10px]">{visibleApprovals.length} shown</Badge>
          </div>
        </CardHeader>
        <CardContent className="overflow-x-auto">
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>Tool</TableHead>
                <TableHead>Agent</TableHead>
                <TableHead>Risk</TableHead>
                <TableHead>Status</TableHead>
                <TableHead>Details</TableHead>
                <TableHead className="text-right">Requested</TableHead>
                <TableHead className="text-right">Decision</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {visibleApprovals.length === 0 ? (
                <TableRow>
                  <TableCell colSpan={7} className="py-8 text-center text-sm text-muted-foreground">
                    No pending approval requests appear in the latest 200 records. The full pending queue is empty.
                  </TableCell>
                </TableRow>
              ) : (
                visibleApprovals.map((approval) => (
                  <TableRow key={approval.id}>
                    <TableCell>
                      <div className="flex max-w-[220px] flex-col gap-1">
                        <span className="truncate font-mono text-xs" title={approval.toolName}>
                          {approval.toolName}
                        </span>
                        <span className="truncate text-[11px] text-muted-foreground" title={approval.reason}>
                          {approval.reason}
                        </span>
                      </div>
                    </TableCell>
                    <TableCell>
                      <div className="flex items-center gap-2">
                        <AgentIcon surface={approval.surface ?? "cli"} size="sm" />
                        <div className="flex min-w-0 flex-col gap-1">
                          <span>{approval.agentDisplayName}</span>
                          <span className="truncate font-mono text-[11px] text-muted-foreground" title={approval.actorId}>
                            {approval.actorId}
                          </span>
                        </div>
                      </div>
                    </TableCell>
                    <TableCell>
                      <StatusPill tone={approval.riskLevel}>{approval.riskLevel}</StatusPill>
                    </TableCell>
                    <TableCell>
                      <StatusPill tone={approval.status === "pending" ? "pending" : "committed"}>
                        {approval.status}
                      </StatusPill>
                    </TableCell>
                    <TableCell>
                      <ApprovalDetail approval={approval} />
                    </TableCell>
                    <TableCell className="text-right text-xs text-muted-foreground">
                      {approval.requestedMinAgo}m ago
                    </TableCell>
                    <TableCell className="text-right">
                      <ApprovalDecisionControls
                        approvalId={approval.id}
                        workspaceId={approval.workspaceId}
                        projectId={approval.projectId}
                        actorId={approval.actorId}
                        status={approval.status as "pending" | "approved" | "rejected" | "expired"}
                        toolName={approval.toolName}
                        canDecide={canDecide}
                      />
                    </TableCell>
                  </TableRow>
                ))
              )}
            </TableBody>
          </Table>
        </CardContent>
      </Card>
    </div>
  );
}
