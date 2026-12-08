"use client";

import { AreaLandingPage } from "@/components/app-shell/area-landing";
import { useHubScope } from "@/components/app-shell/hub-scope-context";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { DataStatePanel } from "@/components/ui-bits/data-state-panel";
import { PageHeader } from "@/components/ui-bits/page-header";
import { CardGridSkeleton, SurfacePageSkeleton } from "@/components/ui-bits/surface-skeletons";
import { dataStateFromThrown } from "@/lib/data-state";
import { useDashboardQuery } from "@/lib/query/hooks";
import type { ContextDashboard } from "@/lib/dao/control-plane-overview";

function KnowledgePending() {
  return (
    <SurfacePageSkeleton>
      <PageHeader title="Knowledge" subtitle="Memory, documents, and context the hub serves to every agent." />
      <CardGridSkeleton count={6} />
    </SurfacePageSkeleton>
  );
}

export function KnowledgePageClient() {
  const scope = useHubScope();
  const query = useDashboardQuery<ContextDashboard>("knowledge", {
    workspaceId: scope.workspaceId ?? "",
    projectId: scope.projectId
  });

  if (!scope.workspaceId) return <PageHeader title="Knowledge" subtitle="Workspace scope is required." />;
  if (query.isPending) return <KnowledgePending />;

  const bundle = query.data?.data.contextBundle;

  return (
    <AreaLandingPage areaId="knowledge">
      <Card>
        <CardHeader className="flex flex-row items-center justify-between gap-3">
          <CardTitle className="text-base">Compiled context bundle</CardTitle>
          {bundle ? (
            <span className="font-mono text-[11px] text-muted-foreground">{bundle.scope}</span>
          ) : null}
        </CardHeader>
        <CardContent>
          {bundle ? (
            <>
              <dl className="grid gap-3 sm:grid-cols-2 lg:grid-cols-5">
                {bundle.tiles.map((tile) => (
                  <div key={tile.id} className="rounded-lg border border-border bg-muted/20 p-3">
                    <dt className="text-[10px] font-semibold uppercase tracking-wider text-muted-foreground">
                      {tile.label}
                    </dt>
                    <dd className="mt-1 text-lg font-semibold text-foreground">{tile.value}</dd>
                    <dd className="mt-0.5 text-[10px] text-muted-foreground">
                      {tile.updatedMinAgo > 0 ? `Updated ${tile.updatedMinAgo}m ago` : "No updates yet"}
                    </dd>
                  </div>
                ))}
              </dl>
              <p className="mt-3 text-xs text-muted-foreground">
                Every surface reads this one envelope — the stores below compiled per workspace +
                project + surface, with a per-session intent lens. Pull it with{" "}
                <code className="rounded bg-muted px-1 py-0.5 text-[11px]">
                  hub context --surface codex --json
                </code>
                .
              </p>
            </>
          ) : (
            <DataStatePanel state={dataStateFromThrown(query.error)} title="Context bundle unavailable" />
          )}
        </CardContent>
      </Card>
    </AreaLandingPage>
  );
}
