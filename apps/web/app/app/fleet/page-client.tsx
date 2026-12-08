"use client";

import Link from "next/link";
import { useSearchParams } from "next/navigation";
import { DataStatePanel } from "@/components/ui-bits/data-state-panel";
import { PageHeader } from "@/components/ui-bits/page-header";
import { CardGridSkeleton, SurfacePageSkeleton } from "@/components/ui-bits/surface-skeletons";
import { useHubScope } from "@/components/app-shell/hub-scope-context";
import { dataStateFromErrorMessage } from "@/lib/data-state";
import type { FleetDashboard } from "@/lib/dao/fleet";
import { useDashboardQuery } from "@/lib/query/hooks";
import type { HubScopeKey } from "@/lib/query/keys";
import { cn } from "@/lib/utils";
import { FleetBoard } from "./fleet-board";
import { FleetHistory } from "./fleet-history";
import { FleetHygiene } from "./fleet-hygiene";
import type { FleetView } from "./page";

const SUBTITLE =
  "Delegation fleets across every connected agent: live lanes, settled outcomes, and the hygiene report that keeps stale runs from piling up.";

function resolveView(raw: string | null): FleetView {
  return raw === "history" || raw === "hygiene" ? raw : "active";
}

function optionalIntegerParam(raw: string | null): number | undefined {
  if (!raw || raw.trim() === "") return undefined;
  const parsed = Number(raw);
  return Number.isFinite(parsed) ? parsed : undefined;
}

function ViewTabs({ view }: { view: FleetView }) {
  const tabs: Array<{ id: FleetView; label: string; href: string }> = [
    { id: "active", label: "Active", href: "/fleet" },
    { id: "history", label: "History", href: "/fleet?view=history" },
    { id: "hygiene", label: "Hygiene", href: "/fleet?view=hygiene" }
  ];
  return (
    <div
      className="inline-flex items-center gap-1 rounded-lg border border-border bg-muted/30 p-1"
      aria-label="Fleet views"
    >
      {tabs.map((tab) => (
        <Link
          key={tab.id}
          href={tab.href}
          aria-current={tab.id === view ? "page" : undefined}
          className={cn(
            "rounded-md px-3 py-1.5 text-sm font-medium transition-colors",
            tab.id === view
              ? "bg-background text-foreground shadow-sm"
              : "text-muted-foreground hover:text-foreground"
          )}
        >
          {tab.label}
        </Link>
      ))}
    </div>
  );
}

function Frame({ view, children }: { view: FleetView; children: React.ReactNode }) {
  return (
    <div className="space-y-8">
      <PageHeader title="Fleet" subtitle={SUBTITLE} />
      <ViewTabs view={view} />
      {children}
    </div>
  );
}

function FleetSkeleton() {
  return (
    <SurfacePageSkeleton>
      <CardGridSkeleton count={4} />
    </SurfacePageSkeleton>
  );
}

export function FleetPageClient() {
  const scope = useHubScope();
  const searchParams = useSearchParams();
  const view = resolveView(searchParams.get("view"));
  const staleHours = optionalIntegerParam(searchParams.get("staleHours"));
  const queryScope: HubScopeKey = { workspaceId: scope.workspaceId ?? "", projectId: scope.projectId };
  const query = useDashboardQuery<FleetDashboard>("fleet", queryScope, { staleHours });

  if (!scope.workspaceId) {
    return (
      <Frame view={view}>
        <DataStatePanel
          title="Fleet data unavailable"
          state={dataStateFromErrorMessage("Workspace scope is required.")}
        />
      </Frame>
    );
  }

  if (query.isPending) {
    return (
      <Frame view={view}>
        <FleetSkeleton />
      </Frame>
    );
  }

  if (query.isError) {
    return (
      <Frame view={view}>
        <DataStatePanel
          title="Fleet data unavailable"
          state={dataStateFromErrorMessage(query.error.message)}
        />
      </Frame>
    );
  }

  const dashboard = query.data.data;
  return (
    <Frame view={view}>
      {view === "active" ? (
        <FleetBoard overview={dashboard.overview} scope={queryScope} />
      ) : view === "history" ? (
        <FleetHistory overview={dashboard.overview} scope={queryScope} />
      ) : (
        <FleetHygiene
          hygiene={dashboard.hygiene}
          reapPreview={dashboard.reapPreview}
          staleHours={dashboard.staleHours}
          scope={queryScope}
        />
      )}
    </Frame>
  );
}
