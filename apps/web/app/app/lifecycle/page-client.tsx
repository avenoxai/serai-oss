"use client";

import { AlertTriangle, ArchiveRestore, Database, ShieldCheck } from "lucide-react";
import { useHubScope } from "@/components/app-shell/hub-scope-context";
import { Badge } from "@/components/ui/badge";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { DataStatePanel } from "@/components/ui-bits/data-state-panel";
import { PageHeader } from "@/components/ui-bits/page-header";
import { StatusPill, type StatusPillTone } from "@/components/ui-bits/status-pill";
import { SurfacePageSkeleton, TableSkeleton } from "@/components/ui-bits/surface-skeletons";
import type { LifecycleDashboard } from "@/lib/dao/dashboard";
import { dataStateFromThrown } from "@/lib/data-state";
import { useDashboardQuery } from "@/lib/query/hooks";

function bytes(value: number | null | undefined): string {
  if (value === null || value === undefined) return "Unavailable";
  if (value < 1024) return `${value} B`;
  const units = ["KiB", "MiB", "GiB", "TiB"];
  let scaled = value;
  let unit = -1;
  do {
    scaled /= 1024;
    unit += 1;
  } while (scaled >= 1024 && unit < units.length - 1);
  return `${scaled.toFixed(scaled >= 10 ? 1 : 2)} ${units[unit]}`;
}

function count(value: number): string {
  return value.toLocaleString("en-US");
}

function lifecycleTone(status: LifecycleDashboard["status"]): StatusPillTone {
  if (status === "healthy") return "committed";
  if (status === "degraded") return "pending";
  return "destructive";
}

function alertTone(severity: LifecycleDashboard["alerts"][number]["severity"]): StatusPillTone {
  if (severity === "critical") return "destructive";
  if (severity === "warning") return "pending";
  return "committed";
}

function LifecyclePendingState() {
  return (
    <SurfacePageSkeleton>
      <PageHeader title="Data lifecycle" subtitle="Retention, compaction, holds, and cold restore health." />
      <TableSkeleton rows={6} cols={4} />
    </SurfacePageSkeleton>
  );
}

export function LifecycleErrorState({ error }: { error: unknown }) {
  return (
    <div className="mx-auto w-full max-w-7xl space-y-6">
      <PageHeader title="Data lifecycle" subtitle="Retention, compaction, holds, and cold restore health." />
      <DataStatePanel state={dataStateFromThrown(error)} title="Lifecycle health unavailable" />
    </div>
  );
}

/**
 * "Blocked rows" counts frozen per-row candidate ids only, so an item the plan refused
 * SQL-globally (no candidate ids to freeze) contributes zero to it. Rendering that number alone
 * told the operator "Blocked rows: 0" for a plan that refused a whole relation outright. This
 * line carries the refusal count and its reason next to it instead.
 */
export function refusedPlanOnlyNote(data: LifecycleDashboard): string {
  const latestPlan = data.recentPlans[0];
  if (!latestPlan) return "No frozen plan in scope";
  const refusals = latestPlan.totals.refusedItems;
  // Plans frozen before the field existed cannot claim zero refusals — say so rather than lie.
  if (refusals === undefined) return "Refused (plan-only): unrecorded on this plan";
  if (refusals.length === 0) return "Refused (plan-only): 0";
  const detail = refusals
    .map((refusal) => {
      const rows = refusal.planOnlyRows > 0 ? `, ${count(refusal.planOnlyRows)} row(s)` : "";
      return `${refusal.registryId} (${refusal.reason}${rows})`;
    })
    .join("; ");
  return `Refused (plan-only): ${count(refusals.length)} — ${detail}`;
}

export function LifecycleDashboardView({ data }: { data: LifecycleDashboard }) {
  const refusedNote = refusedPlanOnlyNote(data);
  return (
    <div className="mx-auto w-full max-w-7xl space-y-6">
      <PageHeader
        title="Data lifecycle"
        subtitle="Read-only production health for frozen plans, legal holds, bounded state, and recoverable evidence."
        actions={<StatusPill tone={lifecycleTone(data.status)}>{data.status}</StatusPill>}
      />

      <div className="grid gap-4 md:grid-cols-2 xl:grid-cols-4">
        {([
          { label: "Due rows", value: count(data.summary.dueRows), detail: bytes(data.summary.estimatedBytes), icon: Database },
          { label: "Blocked rows", value: count(data.summary.blockedRows), detail: `${count(data.summary.activeHolds)} active hold(s)`, note: refusedNote, icon: ShieldCheck },
          { label: "Cold manifests", value: count(data.summary.coldManifests), detail: `${count(data.summary.verifiedRestores)} restore(s) verified`, icon: ArchiveRestore },
          { label: "Active alerts", value: count(data.summary.activeAlerts), detail: `${count(data.summary.criticalAlerts)} critical`, icon: AlertTriangle }
        ] as Array<{ label: string; value: string; detail: string; note?: string; icon: typeof Database }>).map((item) => (
          <Card key={item.label}>
            <CardHeader className="flex flex-row items-center justify-between pb-2">
              <CardTitle className="text-sm font-medium">{item.label}</CardTitle>
              <item.icon className="h-4 w-4 text-muted-foreground" />
            </CardHeader>
            <CardContent>
              <p className="text-2xl font-semibold">{item.value}</p>
              <p className="text-xs text-muted-foreground">{item.detail}</p>
              {item.note ? (
                <p className="mt-1 break-words text-xs text-muted-foreground" title={item.note}>
                  {item.note}
                </p>
              ) : null}
            </CardContent>
          </Card>
        ))}
      </div>

      <div className="grid gap-6 xl:grid-cols-[1.25fr_0.75fr]">
        <Card>
          <CardHeader className="flex flex-row items-center justify-between">
            <CardTitle className="text-base">Active alerts</CardTitle>
            <Badge variant="outline">{data.alerts.length}</Badge>
          </CardHeader>
          <CardContent>
            {data.alerts.length === 0 ? (
              <p className="py-8 text-center text-sm text-muted-foreground">
                No lifecycle alert is active in this scope.
              </p>
            ) : (
              <div className="space-y-3">
                {data.alerts.map((alert) => (
                  <div key={alert.id} className="rounded-lg border border-border p-3">
                    <div className="flex items-start justify-between gap-3">
                      <div>
                        <p className="text-sm font-medium">{alert.title}</p>
                        <p className="mt-1 text-xs text-muted-foreground">{alert.detail}</p>
                      </div>
                      <StatusPill tone={alertTone(alert.severity)}>{alert.severity}</StatusPill>
                    </div>
                    <p className="mt-2 font-mono text-[10px] text-muted-foreground">{alert.source}</p>
                  </div>
                ))}
              </div>
            )}
          </CardContent>
        </Card>

        <Card>
          <CardHeader>
            <CardTitle className="text-base">Lifecycle SLOs</CardTitle>
          </CardHeader>
          <CardContent className="space-y-3">
            {data.slos.map((slo) => (
              <div key={slo.id} className="rounded-lg border border-border p-3">
                <div className="flex items-center justify-between gap-3">
                  <p className="text-sm font-medium">{slo.label}</p>
                  <StatusPill tone={slo.met ? "committed" : "destructive"}>
                    {slo.met ? "Met" : "Missed"}
                  </StatusPill>
                </div>
                <p className="mt-1 text-xs text-muted-foreground">{slo.target} · {slo.detail}</p>
              </div>
            ))}
          </CardContent>
        </Card>
      </div>

      <Card>
        <CardHeader className="flex flex-row items-center justify-between">
          <div>
            <CardTitle className="text-base">Cold evidence and restore history</CardTitle>
            <p className="mt-1 text-xs text-muted-foreground">
              Manifests expose safe counts and hashes only. Archive payloads and apply controls are never rendered here.
            </p>
          </div>
          <Badge variant="outline">{data.registry.durableTables} tables classified</Badge>
        </CardHeader>
        <CardContent>
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>Partition</TableHead>
                <TableHead>Rows</TableHead>
                <TableHead>Status</TableHead>
                <TableHead>Restore</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {data.coldManifests.length === 0 ? (
                <TableRow>
                  <TableCell colSpan={4} className="py-8 text-center text-sm text-muted-foreground">
                    No cold manifest is visible in this scope yet.
                  </TableCell>
                </TableRow>
              ) : data.coldManifests.map((manifest) => (
                <TableRow key={manifest.id}>
                  <TableCell>
                    <p className="font-mono text-xs">{manifest.registryId}</p>
                    <p className="text-xs text-muted-foreground">{manifest.partitionKey}</p>
                  </TableCell>
                  <TableCell>{count(manifest.rowCount)}</TableCell>
                  <TableCell><StatusPill tone={manifest.status.includes("failed") ? "destructive" : "committed"}>{manifest.status}</StatusPill></TableCell>
                  <TableCell className="text-xs text-muted-foreground">
                    {manifest.lastRestore?.status ?? "Not run"}
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </CardContent>
      </Card>
    </div>
  );
}

export function LifecyclePageClient() {
  const scope = useHubScope();
  const query = useDashboardQuery<LifecycleDashboard>("lifecycle", {
    workspaceId: scope.workspaceId ?? "",
    projectId: scope.projectId
  });
  if (!scope.workspaceId) {
    return <PageHeader title="Data lifecycle" subtitle="Workspace scope is required." />;
  }
  if (query.isPending) return <LifecyclePendingState />;
  if (query.isError) return <LifecycleErrorState error={query.error} />;
  return <LifecycleDashboardView data={query.data.data} />;
}
