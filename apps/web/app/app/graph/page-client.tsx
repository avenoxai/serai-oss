"use client";

import dynamic from "next/dynamic";
import { PageHeader } from "@/components/ui-bits/page-header";
import { CanvasSkeleton, SurfacePageSkeleton } from "@/components/ui-bits/surface-skeletons";
import { useHubScope } from "@/components/app-shell/hub-scope-context";
import { useDashboardQuery } from "@/lib/query/hooks";
import type { GraphSnapshot } from "@/lib/dao/graph";

const GraphClient = dynamic(() => import("./graph-client").then((mod) => mod.GraphClient), {
  loading: () => <CanvasSkeleton />
});

function GraphPending() {
  return (
    <SurfacePageSkeleton>
      <PageHeader title="Logic Graph" subtitle="A live, derived map of governed capability across the hub." />
      <CanvasSkeleton />
    </SurfacePageSkeleton>
  );
}

export function GraphPageClient() {
  const scope = useHubScope();
  const query = useDashboardQuery<{ snapshot: GraphSnapshot; actorId?: string }>("graph", {
    workspaceId: scope.workspaceId ?? "",
    projectId: scope.projectId
  });

  if (!scope.workspaceId) return <PageHeader title="Logic Graph" subtitle="Workspace scope is required." />;
  if (query.isPending) return <GraphPending />;

  if (query.isError || !query.data) {
    return (
      <div className="flex h-full flex-col gap-6">
        <PageHeader
          title="Logic Graph"
          subtitle={query.error instanceof Error ? query.error.message : "Graph data unavailable."}
        />
      </div>
    );
  }

  const { snapshot, actorId } = query.data.data;

  return (
    <div className="flex h-full flex-col gap-6">
      <PageHeader
        title="Logic Graph"
        subtitle="A live, derived map of governed capability — seats, agents, connectors, tools, gates, approvals, context, skills, and handoffs. This is the hub's enforced state, not a drawing: it updates as agents act, and edits go through governed graph mutations."
      />
      <GraphClient initialSnapshot={snapshot} projectId={snapshot.projectId} actorId={actorId} />
    </div>
  );
}
