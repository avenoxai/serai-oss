import Link from "next/link";
import { Activity, Database, Goal, TimerReset } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { EmptyState } from "@/components/ui-bits/empty-state";
import { CopyCommand } from "@/components/ui-bits/copy-command";
import { PageHeader } from "@/components/ui-bits/page-header";
import { StatTile } from "@/components/ui-bits/stat-tile";
import { StatusPill, type StatusPillTone } from "@/components/ui-bits/status-pill";
import { getOperationsDashboard, type OperationKpiChip, type OperationStatus } from "@/lib/dao/operations";
import { scopeFromServerCookies } from "@/lib/request-scope";

export const dynamic = "force-dynamic";

function shortDate(iso?: string) {
  if (!iso) return "not scheduled";
  return new Intl.DateTimeFormat("en", {
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit"
  }).format(new Date(iso));
}

function statusTone(status: OperationStatus): StatusPillTone {
  if (status === "active") return "healthy";
  if (status === "paused" || status === "draft") return "pending";
  return "neutral";
}

function kpiTone(kpi: OperationKpiChip): StatusPillTone {
  if (kpi.state === "insufficient-data") return "neutral";
  return kpi.state === "met" ? "healthy" : "destructive";
}

function formatKpiValue(kpi: OperationKpiChip) {
  if (kpi.lastMeasured.source === "insufficient-data" || kpi.lastMeasured.value === null) return "insufficient-data";
  return `${kpi.lastMeasured.value.toLocaleString("en")} / ${kpi.target.toLocaleString("en")} ${kpi.unit}`;
}

export default async function OperationsPage() {
  const scope = await scopeFromServerCookies();
  const dashboard = await getOperationsDashboard(scope);

  return (
    <div className="mx-auto w-full max-w-7xl space-y-6">
      <PageHeader
        title="Operations"
        subtitle="Read-only view of recurring agent operations, KPI measurements, cycle history, and linked datasets."
        actions={<StatusPill tone={dashboard.source === "supabase" ? "healthy" : "neutral"}>{dashboard.source}</StatusPill>}
      />

      <section className="grid grid-cols-1 gap-3 md:grid-cols-4">
        <StatTile icon={Goal} label="Operations" value={String(dashboard.stats.operations)} caption="Named recurring loops" />
        <StatTile icon={Activity} label="Active" value={String(dashboard.stats.active)} caption="Eligible for cycles" />
        <StatTile icon={Database} label="Insufficient data" value={String(dashboard.stats.insufficientData)} caption="No fabricated KPI zeros" />
        <StatTile icon={TimerReset} label="Stale datasets" value={String(dashboard.stats.staleDatasets)} caption="Missing observed rows" />
      </section>

      <Card className="p-4">
        <p className="mb-3 text-xs text-muted-foreground">
          This web surface is read-only. Create and update operations through the governed CLI workflow.
        </p>
        <CopyCommand command="hub operation create --help" label="CLI" />
      </Card>

      <Card>
        <CardHeader className="flex flex-row items-center justify-between gap-3">
          <CardTitle className="text-base">Operations</CardTitle>
          <Badge variant="outline" className="text-[10px]">read-only</Badge>
        </CardHeader>
        <CardContent className="overflow-x-auto">
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>Operation</TableHead>
                <TableHead>Status</TableHead>
                <TableHead>KPI vs target</TableHead>
                <TableHead>Next fire</TableHead>
                <TableHead>Dataset freshness</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {dashboard.rows.length ? dashboard.rows.map((operation) => (
                <TableRow key={operation.id}>
                  <TableCell>
                    <div className="flex max-w-[320px] flex-col gap-1">
                      <Link href={`/operations/${operation.slug}`} className="font-medium text-foreground hover:underline">
                        {operation.name}
                      </Link>
                      <code className="text-[11px] text-muted-foreground">{operation.slug}</code>
                    </div>
                  </TableCell>
                  <TableCell>
                    <StatusPill tone={statusTone(operation.status)} withDot>{operation.status}</StatusPill>
                  </TableCell>
                  <TableCell>
                    <div className="flex min-w-[260px] flex-wrap gap-1.5">
                      {operation.kpis.map((kpi) => (
                        <StatusPill key={kpi.key} tone={kpiTone(kpi)}>
                          {kpi.key}: {formatKpiValue(kpi)}
                        </StatusPill>
                      ))}
                    </div>
                  </TableCell>
                  <TableCell className="text-sm text-muted-foreground">{shortDate(operation.nextFireAt)}</TableCell>
                  <TableCell>
                    <div className="flex min-w-[220px] flex-col gap-1 text-xs text-muted-foreground">
                      <span>{operation.datasetFreshness.totalRows.toLocaleString("en")} rows</span>
                      <span>{operation.datasetFreshness.linkedDatasetCount} linked / {operation.datasetFreshness.staleDatasetCount} stale</span>
                      <span>freshest: {shortDate(operation.datasetFreshness.freshestObservedAt)}</span>
                    </div>
                  </TableCell>
                </TableRow>
              )) : (
                <TableRow>
                  <TableCell colSpan={5}>
                    <EmptyState
                      className="border-0 shadow-none"
                      title="No operations yet"
                      description="Use the governed CLI command above to create one; cycles and KPI trends will then appear here."
                    />
                  </TableCell>
                </TableRow>
              )}
            </TableBody>
          </Table>
        </CardContent>
      </Card>
    </div>
  );
}
