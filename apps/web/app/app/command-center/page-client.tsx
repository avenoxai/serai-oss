"use client";

import Link from "next/link";

import { AreaLandingPage } from "@/components/app-shell/area-landing";
import { useHubScope } from "@/components/app-shell/hub-scope-context";
import { PanelAutoClaim } from "@/components/panels/panel-auto-claim";
import { DataStatePanel } from "@/components/ui-bits/data-state-panel";
import { PageHeader } from "@/components/ui-bits/page-header";
import { CardGridSkeleton, SurfacePageSkeleton } from "@/components/ui-bits/surface-skeletons";
import { dataStateFromThrown } from "@/lib/data-state";
import type { AgentsDashboard } from "@/lib/dao/agents";
import type { WorkspaceSetupProgressDashboard } from "@/lib/dao/workspace-setup-progress";
import { APP_BASE } from "@/lib/nav";
import { useDashboardQuery } from "@/lib/query/hooks";
import { CommandCenterHealthCard } from "./health-card";
import { WorkspaceSetupWizard } from "./workspace-setup-wizard";

type CommandCenterDashboard = {
  agents: AgentsDashboard;
  setup: WorkspaceSetupProgressDashboard;
};

function CommandCenterPendingState() {
  return (
    <SurfacePageSkeleton>
      <PageHeader title="Command Center" subtitle="Your workspace at a glance, with every area one click away." />
      <CardGridSkeleton count={6} />
    </SurfacePageSkeleton>
  );
}

function CommandCenterFirstRun() {
  return (
    <div className="mx-auto w-full max-w-7xl space-y-6">
      <PageHeader
        title="Connect your first agent"
        subtitle={"Your workspace is ready \u2014 it just has no agents reporting in yet. Install the hub CLI, run hub connect, and claim the code it prints."}
      />

      <PanelAutoClaim />

      <p className="px-1 text-sm text-muted-foreground">
        Once the agent is claimed, restart its client so the hooks and MCP server load {"\u2014"} from then on
        every governed call it makes lands in your{" "}
        <Link href={`${APP_BASE}/receipts`} className="font-medium text-foreground underline underline-offset-4">
          receipt ledger
        </Link>
        , auditable from the very first one. The full control plane lives under{" "}
        <Link href={`${APP_BASE}/agents`} className="font-medium text-foreground underline underline-offset-4">
          Agents
        </Link>
        .
      </p>
    </div>
  );
}

export function CommandCenterPageClient() {
  const scope = useHubScope();
  const query = useDashboardQuery<CommandCenterDashboard>("command-center", {
    workspaceId: scope.workspaceId ?? "",
    projectId: scope.projectId
  });

  if (!scope.workspaceId) {
    return <PageHeader title="Command Center" subtitle="Workspace scope is required." />;
  }

  if (query.isPending) {
    return <CommandCenterPendingState />;
  }

  if (query.isError) {
    return (
      <div className="mx-auto w-full max-w-7xl space-y-6">
        <PageHeader title="Command Center" subtitle="Your workspace at a glance, with every area one click away." />
        <DataStatePanel state={dataStateFromThrown(query.error)} title="Command Center unavailable" />
      </div>
    );
  }

  const data = query.data.data;
  const setupData = data?.setup ?? null;
  // Route into the wizard while activation is incomplete on a real backend. Demo mode bypasses it
  // (dogfood), mirroring the prior first-run gate's `source === "supabase"` guard.
  if (setupData?.source === "supabase" && !setupData.activationComplete) {
    return <WorkspaceSetupWizard dashboard={setupData} />;
  }

  // Fallback first-run gate when the setup read is unavailable: preserve the prior behavior.
  const agentsData = data?.agents ?? null;
  const firstRun = agentsData?.source === "supabase" && agentsData.agents.length === 0;
  if (firstRun) {
    return <CommandCenterFirstRun />;
  }

  return (
    <AreaLandingPage areaId="command-center">
      <CommandCenterHealthCard />
    </AreaLandingPage>
  );
}
