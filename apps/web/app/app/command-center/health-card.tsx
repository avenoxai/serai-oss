"use client";

import type { HubHealthAxisName } from "@serai/core";
import { Activity, AlertTriangle, Gauge } from "lucide-react";

import { useHubScope } from "@/components/app-shell/hub-scope-context";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import type { HealthDashboard } from "@/lib/dao/dashboard";
import { useDashboardQuery } from "@/lib/query/hooks";

const axisNames: HubHealthAxisName[] = ["retrieval", "skills", "governance", "reliability"];

function scoreLabel(score: number | null | undefined): string {
  return typeof score === "number" ? `${Math.round(score * 100)}%` : "insufficient-data";
}

function scoreWidth(score: number | null | undefined): string {
  return `${Math.round(Math.max(0, Math.min(1, score ?? 0)) * 100)}%`;
}

export function CommandCenterHealthCard() {
  const scope = useHubScope();
  const query = useDashboardQuery<HealthDashboard>("health", {
    workspaceId: scope.workspaceId ?? "",
    projectId: scope.projectId
  });

  if (!scope.workspaceId) return null;

  const dashboard = query.data?.data;
  const missingCount = dashboard?.missingSignals.length ?? 0;

  return (
    <Card>
      <CardHeader className="flex flex-row items-start justify-between gap-3 pb-3">
        <div className="space-y-1">
          <CardTitle className="flex items-center gap-2 text-base">
            <Gauge className="h-4 w-4 text-muted-foreground" />
            Hub health
          </CardTitle>
          <p className="text-xs text-muted-foreground">{dashboard?.computedAt ?? "Loading health projection"}</p>
        </div>
        <span className="inline-flex items-center gap-1 rounded-md border border-border px-2 py-1 text-xs text-muted-foreground">
          {missingCount > 0 ? <AlertTriangle className="h-3.5 w-3.5" /> : <Activity className="h-3.5 w-3.5" />}
          {missingCount} missing
        </span>
      </CardHeader>
      <CardContent>
        {query.isError ? (
          <p className="text-sm text-muted-foreground">Unable to load health projection.</p>
        ) : (
          <div className="grid gap-3 md:grid-cols-2 xl:grid-cols-4">
            {axisNames.map((axisName) => {
              const axis = dashboard?.axes[axisName];
              return (
                <div key={axisName} className="rounded-md border border-border bg-background p-3">
                  <div className="flex items-center justify-between gap-3">
                    <span className="text-sm font-medium capitalize text-foreground">{axisName}</span>
                    <span className="font-mono text-xs text-muted-foreground">{scoreLabel(axis?.score)}</span>
                  </div>
                  <div className="mt-2 h-1.5 overflow-hidden rounded-full bg-muted" aria-hidden>
                    <div className="h-full rounded-full bg-foreground/70 transition-[width] duration-500" style={{ width: scoreWidth(axis?.score) }} />
                  </div>
                  <p className="mt-2 min-h-10 text-xs leading-5 text-muted-foreground">{axis?.strongestEvidence ?? "No signal rows in scope"}</p>
                  {axis?.missingSignals.length ? (
                    <p className="mt-1 text-[11px] text-muted-foreground">{axis.missingSignals[0]?.signal}: {axis.missingSignals[0]?.reason}</p>
                  ) : null}
                </div>
              );
            })}
          </div>
        )}
      </CardContent>
    </Card>
  );
}
