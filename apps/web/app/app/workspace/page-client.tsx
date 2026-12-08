"use client";

import { Building2, Key, Users } from "lucide-react";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { AgentIcon } from "@/components/ui-bits/agent-icon";
import { AreaHero } from "@/components/ui-bits/area-hero";
import { DataStatePanel } from "@/components/ui-bits/data-state-panel";
import { PageHeader } from "@/components/ui-bits/page-header";
import { CardGridSkeleton, SurfacePageSkeleton } from "@/components/ui-bits/surface-skeletons";
import { StatusPill } from "@/components/ui-bits/status-pill";
import { SurfaceHero } from "@/components/ui-bits/surface-onboarding";
import { useHubScope } from "@/components/app-shell/hub-scope-context";
import { WorkspaceLifecyclePanel } from "@/components/workspace/workspace-lifecycle";
import { dataStateFromErrorMessage } from "@/lib/data-state";
import type { WorkspaceDashboard } from "@/lib/dao/dashboard";
import { useDashboardQuery } from "@/lib/query/hooks";

function WorkspaceSkeleton() {
  return (
    <SurfacePageSkeleton>
      <PageHeader
        title="Workspace"
        subtitle="Workspaces own seats and durable credentials. Projects under a workspace inherit policy and key access."
      />
      <CardGridSkeleton count={6} />
    </SurfacePageSkeleton>
  );
}

export function WorkspacePageClient() {
  const scope = useHubScope();
  const query = useDashboardQuery<WorkspaceDashboard>(
    "workspace",
    { workspaceId: scope.workspaceId ?? "", projectId: scope.projectId }
  );

  if (!scope.workspaceId) {
    return (
      <div className="mx-auto w-full max-w-7xl space-y-6">
        <PageHeader title="Workspace" subtitle="Workspace scope is required." />
      </div>
    );
  }
  if (query.isPending) return <WorkspaceSkeleton />;
  if (query.isError) {
    return (
      <div className="mx-auto w-full max-w-7xl space-y-6">
        <PageHeader title="Workspace" subtitle="Live data unavailable" />
        <DataStatePanel
          state={dataStateFromErrorMessage(query.error.message)}
          title="Workspace data could not be loaded"
        />
      </div>
    );
  }

  const data = query.data.data;
  const current = data.workspace;

  return (
    <div className="mx-auto w-full max-w-7xl space-y-6">
      <AreaHero
        title="Workspace"
        tagline="The outer envelope: people, keys, projects, and policy. Configure once, inherit everywhere."
        illustration="/illustrations/workspace.png"
        eyebrow="Serai hub"
      />

      <WorkspaceLifecyclePanel
        workspaceId={current?.id ?? null}
        workspaceName={current?.name ?? "Workspace"}
        renameEnabled={data.source === "supabase"}
      />

      <SurfaceHero
        title={current?.name ?? "Workspace"}
        subtitle="Workspaces own seats and durable credentials. Projects under a workspace inherit policy and key access."
        status={{ tone: "live", label: current?.slug ?? "—" }}
        tiles={[
          {
            icon: Building2,
            title: "One workspace",
            subtitle: `${data.projects.length} project${data.projects.length === 1 ? "" : "s"} attached.`
          },
          {
            icon: Users,
            title: "Seats",
            subtitle: "Role-based: owner, admin, editor, operator, viewer."
          },
          {
            icon: Key,
            title: "Key custody",
            subtitle: "Custody follows each key's provider; raw secrets never leave the hub boundary."
          }
        ]}
      />

      <div className="grid gap-4 lg:grid-cols-2">
        <Card>
          <CardHeader>
            <CardTitle className="text-base">Connected surfaces</CardTitle>
          </CardHeader>
          <CardContent className="space-y-2">
            {data.actors.map((actor) => (
              <div
                key={actor.id}
                className="flex items-center justify-between gap-2 rounded-md border border-border bg-muted/20 px-3 py-2"
              >
                <div className="flex min-w-0 items-center gap-3">
                  <AgentIcon surface={actor.surface} size="md" />
                  <div className="min-w-0">
                    <p className="text-sm font-medium text-foreground">{actor.displayName}</p>
                    <p className="font-mono text-[10px] text-muted-foreground">{actor.path}</p>
                  </div>
                </div>
                <StatusPill
                  tone={
                    actor.status === "primary"
                      ? "live"
                      : actor.status === "ready"
                        ? "committed"
                        : "idle"
                  }
                >
                  {actor.status}
                </StatusPill>
              </div>
            ))}
          </CardContent>
        </Card>

        <Card>
          <CardHeader>
            <CardTitle className="text-base">Key custody</CardTitle>
          </CardHeader>
          <CardContent className="space-y-2">
            {data.keyRecords.map((record) => (
              <div
                key={record.id}
                className="rounded-md border border-border bg-muted/20 px-3 py-2"
              >
                <div className="flex items-center justify-between gap-2">
                  <p className="text-sm font-medium text-foreground">{record.name}</p>
                  <StatusPill tone="committed">{record.status}</StatusPill>
                </div>
                <p className="mt-1 font-mono text-[10px] text-muted-foreground">
                  {record.scope} · {record.provider} · {record.version}
                </p>
              </div>
            ))}
            <div className="border-t border-border/60 pt-3">
              <p className="text-[10px] font-semibold uppercase tracking-wider text-muted-foreground">
                Encryption policy
              </p>
              <ul className="mt-2 space-y-1 text-xs text-muted-foreground">
                {data.encryptionPolicy.map((rule) => (
                  <li key={rule} className="flex items-start gap-1.5">
                    <span className="mt-1.5 inline-block h-1 w-1 shrink-0 rounded-full bg-muted-foreground/60" />
                    <span>{rule}</span>
                  </li>
                ))}
              </ul>
            </div>
          </CardContent>
        </Card>
      </div>
    </div>
  );
}
