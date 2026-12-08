"use client";

import dynamic from "next/dynamic";
import { AgentsPageActions } from "@/components/panels/agents-page-actions";
import { PanelAgentOnboarding } from "@/components/panels/panel-agent-onboarding";
import { PanelAgentSessions } from "@/components/panels/panel-agent-sessions";
import { PanelApprovalQueue } from "@/components/panels/panel-approval-queue";
import { PanelAutoClaim } from "@/components/panels/panel-auto-claim";
import { PanelContextBundle } from "@/components/panels/panel-context-bundle";
import { PanelDelegationQuestions } from "@/components/panels/panel-delegation-questions";
import { PanelReceiptLedger } from "@/components/panels/panel-receipt-ledger";
import { PanelSkillForge } from "@/components/panels/panel-skill-forge";
import { useHubScope } from "@/components/app-shell/hub-scope-context";
import { DataStatePanel } from "@/components/ui-bits/data-state-panel";
import { PageHeader } from "@/components/ui-bits/page-header";
import { CardGridSkeleton, SurfacePageSkeleton } from "@/components/ui-bits/surface-skeletons";
import { dataStateFromThrown } from "@/lib/data-state";
import { useDashboardQuery } from "@/lib/query/hooks";
import type { ControlPlaneOverview } from "@/lib/dao/control-plane-overview";
import type { DelegationQuestionInbox } from "@/lib/dao/delegation-messages";

type AgentsDashboardPayload = {
  overview: ControlPlaneOverview;
  delegationInbox: DelegationQuestionInbox;
};

function AgentPanelPlaceholder() {
  return <div className="min-h-48 rounded-xl border border-border bg-card shadow" aria-hidden />;
}

const PanelVersionControl = dynamic(
  () => import("@/components/panels/panel-version-control").then((mod) => mod.PanelVersionControl),
  {
    ssr: false,
    loading: () => <AgentPanelPlaceholder />
  }
);

const PanelIntegrationRouter = dynamic(
  () => import("@/components/panels/panel-integration-router").then((mod) => mod.PanelIntegrationRouter),
  {
    ssr: false,
    loading: () => <AgentPanelPlaceholder />
  }
);

function AgentsPendingState() {
  return (
    <SurfacePageSkeleton>
      <PageHeader
        title="Agent Control Plane"
        subtitle="Operate agents, govern context, approve actions, and build skills."
        actions={<AgentsPageActions />}
      />
      <CardGridSkeleton count={6} />
    </SurfacePageSkeleton>
  );
}

export function AgentsPageClient() {
  const scope = useHubScope();
  const query = useDashboardQuery<AgentsDashboardPayload>("agents", {
    workspaceId: scope.workspaceId ?? "",
    projectId: scope.projectId
  });

  if (!scope.workspaceId) {
    return <PageHeader title="Agent Control Plane" subtitle="Workspace scope is required." />;
  }

  if (query.isPending) {
    return <AgentsPendingState />;
  }

  if (query.isError) {
    return (
      <div className="mx-auto w-full max-w-7xl space-y-6">
        <PageHeader
          title="Agent Control Plane"
          subtitle="Operate agents, govern context, approve actions, and build skills."
          actions={<AgentsPageActions />}
        />
        <DataStatePanel state={dataStateFromThrown(query.error)} title="Live state unavailable" />
      </div>
    );
  }

  const { overview, delegationInbox } = query.data.data;

  return (
    <div className="mx-auto w-full max-w-7xl space-y-6">
      <PageHeader
        title="Agent Control Plane"
        subtitle="Operate agents, govern context, approve actions, and build skills."
        actions={<AgentsPageActions />}
      />

      <PanelAutoClaim />

      <PanelAgentOnboarding />

      <div className="space-y-2">
        <h2 className="px-1 text-[11px] font-semibold uppercase tracking-wider text-muted-foreground">
          Live state
        </h2>
        <div className="grid grid-cols-1 gap-4 md:grid-cols-2 xl:grid-cols-3">
          <PanelAgentSessions
            rows={overview.agentSessions.rows}
            liveCount={overview.agentSessions.liveCount}
            total={overview.agentSessions.total}
          />
          <PanelContextBundle
            tiles={overview.contextBundle.tiles}
            scope={overview.contextBundle.scope}
          />
          <PanelApprovalQueue
            rows={overview.approvalQueue.rows}
            pendingCount={overview.approvalQueue.pendingCount}
          />
          <PanelDelegationQuestions
            rows={delegationInbox.rows}
            pendingCount={delegationInbox.pendingCount}
            error={delegationInbox.error}
          />
          <PanelReceiptLedger
            rows={overview.receiptLedger.rows}
            total={overview.receiptLedger.total}
          />
          <PanelSkillForge
            candidate={overview.skillForge.candidate}
            stats={overview.skillForge.stats}
          />
          <PanelVersionControl
            stats={overview.versionControl.stats}
            checkpoints={overview.versionControl.checkpoints}
            activity={overview.versionControl.activity}
            latestHash={overview.versionControl.latestHash}
          />
          <PanelIntegrationRouter
            rows={overview.integrationRouter.rows}
            allHealthy={overview.integrationRouter.allHealthy}
            lastCheckedMinAgo={overview.integrationRouter.lastCheckedMinAgo}
          />
        </div>
      </div>
    </div>
  );
}
