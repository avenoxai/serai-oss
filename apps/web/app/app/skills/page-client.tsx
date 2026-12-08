"use client";

import { DataStatePanel } from "@/components/ui-bits/data-state-panel";
import { PageHeader } from "@/components/ui-bits/page-header";
import { useHubScope } from "@/components/app-shell/hub-scope-context";
import { NoWorkspaceState } from "@/components/workspace/no-workspace-state";
import { dataStateFromErrorMessage } from "@/lib/data-state";
import type { SkillDashboardData } from "@/lib/dao/skills";
import { useDashboardQuery } from "@/lib/query/hooks";
import SkillsLoading from "./loading";
import { SkillsClient } from "./skills-client";

function SkillsUnavailable({ message }: { message: string }) {
  return (
    <div className="space-y-6">
      <PageHeader title="Skill Forge" subtitle="Live data unavailable" />
      <DataStatePanel
        state={dataStateFromErrorMessage(message)}
        title="Skill Forge data could not be loaded from Supabase"
      />
    </div>
  );
}

export function SkillsPageClient() {
  const scope = useHubScope();
  const query = useDashboardQuery<SkillDashboardData>("skills", {
    workspaceId: scope.workspaceId ?? "",
    projectId: scope.projectId
  });

  if (!scope.workspaceId) return <NoWorkspaceState title="Skill Forge" />;
  if (query.isPending) return <SkillsLoading />;
  if (query.isError) return <SkillsUnavailable message={query.error.message} />;

  return <SkillsClient initialData={query.data.data} />;
}
