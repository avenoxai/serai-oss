import Link from "next/link";
import { ArrowLeft, Database, FileText, Goal, ReceiptText, TimerReset } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { EmptyState } from "@/components/ui-bits/empty-state";
import { CopyCommand } from "@/components/ui-bits/copy-command";
import { PageHeader } from "@/components/ui-bits/page-header";
import { StatTile } from "@/components/ui-bits/stat-tile";
import { StatusPill, type StatusPillTone } from "@/components/ui-bits/status-pill";
import { getOperationsDashboard, type OperationKpiMeasurementSource, type OperationStatus } from "@/lib/dao/operations";
import { scopeFromServerCookies } from "@/lib/request-scope";

export const dynamic = "force-dynamic";

type OperationsDetailPageProps = {
  params: Promise<{ slug: string }>;
};

function shortDate(iso?: string) {
  if (!iso) return "unknown";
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

function sourceTone(source: OperationKpiMeasurementSource): StatusPillTone {
  if (source === "insufficient-data") return "neutral";
  return source === "computed" ? "healthy" : "pending";
}

function measurementText(value: { value: number | null; source: OperationKpiMeasurementSource }) {
  return value.source === "insufficient-data" || value.value === null
    ? "insufficient-data"
    : value.value.toLocaleString("en");
}

function shortId(value?: string) {
  return value ? value.slice(0, 8) : "-";
}

export default async function OperationsDetailPage({ params }: OperationsDetailPageProps) {
  const { slug } = await params;
  const scope = await scopeFromServerCookies();
  const dashboard = await getOperationsDashboard({ ...scope, slug });
  const operation = dashboard.detail;
  const backLink = (
    <Link href="/operations" className="inline-flex items-center gap-1.5 text-sm text-muted-foreground hover:text-foreground">
      <ArrowLeft className="h-3.5 w-3.5" />
      Operations
    </Link>
  );

  if (!operation) {
    return (
      <div className="mx-auto w-full max-w-7xl space-y-6">
        <PageHeader title="Operation" subtitle={slug} actions={backLink} />
        <EmptyState title="Operation not found" description="The operation is not in the current workspace/project scope." />
      </div>
    );
  }

  return (
    <div className="mx-auto w-full max-w-7xl space-y-6">
      <PageHeader
        title={operation.name}
        subtitle={operation.objective}
        actions={
          <div className="flex flex-wrap items-center gap-2">
            {backLink}
            <StatusPill tone={statusTone(operation.status)} withDot>{operation.status}</StatusPill>
          </div>
        }
      />

      <section className="grid grid-cols-1 gap-3 md:grid-cols-4">
        <StatTile icon={Goal} label="KPI targets" value={String(operation.kpis.length)} caption="Targeted measurements" />
        <StatTile icon={TimerReset} label="Cycles" value={String(operation.cycles.length)} caption="Closed and open ledger" />
        <StatTile icon={Database} label="Datasets" value={String(operation.linkedDatasets.length)} caption={`${operation.datasetFreshness.totalRows.toLocaleString("en")} rows`} />
        <StatTile icon={ReceiptText} label="Receipts" value={String(operation.cycles.filter((cycle) => cycle.receipt_id).length)} caption="Cycle close evidence" />
      </section>

      <Card className="p-4">
        <p className="mb-3 text-xs text-muted-foreground">Cycle execution stays in the governed agent workflow.</p>
        <CopyCommand command={`hub operation cycle-open ${operation.slug} --json`} label="Open cycle" />
      </Card>

      <section className="grid gap-6 xl:grid-cols-[minmax(0,1fr)_360px]">
        <Card>
          <CardHeader className="flex flex-row items-center justify-between gap-3">
            <CardTitle className="text-base">KPI Trend</CardTitle>
            <Badge variant="outline" className="text-[10px]">closed cycles</Badge>
          </CardHeader>
          <CardContent className="space-y-4">
            {operation.kpiTrends.every((trend) => trend.points.length === 0) ? (
              <div className="rounded-md border border-dashed border-border px-4 py-8 text-center text-sm text-muted-foreground">
                No closed cycles yet — KPI trends appear after the first cycle closes
              </div>
            ) : operation.kpiTrends.map((trend) => (
              <div key={trend.key} className="space-y-2">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div>
                    <p className="text-sm font-medium">{trend.label}</p>
                    <p className="text-xs text-muted-foreground">{trend.direction} {trend.target.toLocaleString("en")} {trend.unit}</p>
                  </div>
                  <StatusPill tone="neutral">{trend.key}</StatusPill>
                </div>
                <div className="grid gap-2 sm:grid-cols-3">
                  {trend.points.map((point) => (
                    <div key={`${trend.key}-${point.cycle_number}`} className="rounded-md border border-border p-3">
                      <p className="text-xs text-muted-foreground">cycle {point.cycle_number}</p>
                      <p className="mt-1 text-sm font-semibold">{measurementText(point)}</p>
                      <StatusPill tone={sourceTone(point.source)}>{point.source}</StatusPill>
                    </div>
                  ))}
                </div>
              </div>
            ))}
          </CardContent>
        </Card>

        <Card>
          <CardHeader>
            <CardTitle className="text-base">Playbook Pointers</CardTitle>
          </CardHeader>
          <CardContent>
            <dl className="grid grid-cols-[120px_1fr] gap-x-3 gap-y-2 text-xs">
              <dt className="text-muted-foreground">goal</dt>
              <dd className="font-mono">{operation.playbookPointers.goalProfileId ?? "-"}</dd>
              <dt className="text-muted-foreground">recipe</dt>
              <dd className="font-mono">{operation.playbookPointers.recipeId ?? "-"}</dd>
              <dt className="text-muted-foreground">skill</dt>
              <dd className="font-mono">{operation.playbookPointers.playbookSkillSlug ?? "-"}</dd>
              <dt className="text-muted-foreground">runbook</dt>
              <dd className="font-mono">{operation.playbookPointers.runbookDocumentId ?? "-"}</dd>
            </dl>
          </CardContent>
        </Card>
      </section>

      <Card>
        <CardHeader className="flex flex-row items-center justify-between gap-3">
          <CardTitle className="text-base">Cycle Timeline</CardTitle>
          <Badge variant="outline" className="text-[10px]">operation_cycles</Badge>
        </CardHeader>
        <CardContent className="overflow-x-auto">
          {operation.cycles.length === 0 ? (
            <div className="rounded-md border border-dashed border-border px-4 py-8 text-center text-sm text-muted-foreground">
              No cycles yet
            </div>
          ) : <Table>
            <TableHeader>
              <TableRow>
                <TableHead>Cycle</TableHead>
                <TableHead>Window</TableHead>
                <TableHead>Measurements</TableHead>
                <TableHead>Outcome</TableHead>
                <TableHead>Evidence</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {operation.cycles.map((cycle) => (
                <TableRow key={cycle.cycle_number}>
                  <TableCell>
                    <div className="flex flex-col gap-1">
                      <span className="font-medium">#{cycle.cycle_number}</span>
                      <StatusPill tone={cycle.status === "completed" ? "healthy" : cycle.status === "open" ? "pending" : "neutral"}>
                        {cycle.status}
                      </StatusPill>
                    </div>
                  </TableCell>
                  <TableCell className="text-xs text-muted-foreground">
                    <div className="flex min-w-[190px] flex-col gap-1">
                      <span>{shortDate(cycle.window_start)}</span>
                      <span>{shortDate(cycle.window_end)}</span>
                    </div>
                  </TableCell>
                  <TableCell>
                    <div className="flex min-w-[280px] flex-wrap gap-1.5">
                      {Object.entries(cycle.kpi_measurements).map(([key, measurement]) => (
                        <StatusPill key={key} tone={sourceTone(measurement.source)}>
                          {key}: {measurementText(measurement)}
                        </StatusPill>
                      ))}
                    </div>
                  </TableCell>
                  <TableCell>
                    <div className="flex min-w-[300px] flex-col gap-1 text-sm">
                      <span>{cycle.outcome_summary}</span>
                      <span className="text-xs text-muted-foreground">{cycle.next_cycle_notes}</span>
                    </div>
                  </TableCell>
                  <TableCell className="font-mono text-xs text-muted-foreground">
                    <div className="flex min-w-[160px] flex-col gap-1">
                      <span>run {shortId(cycle.run_id)}</span>
                      <span>receipt {shortId(cycle.receipt_id)}</span>
                    </div>
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>}
        </CardContent>
      </Card>

      <Card>
        <CardHeader className="flex flex-row items-center justify-between gap-3">
          <CardTitle className="text-base">Linked Datasets</CardTitle>
          <Badge variant="outline" className="text-[10px]">datasets</Badge>
        </CardHeader>
        <CardContent className="grid gap-3 md:grid-cols-2">
          {operation.linkedDatasets.map((dataset) => (
            <div key={dataset.id} className="rounded-md border border-border p-4">
              <div className="flex items-center justify-between gap-3">
                <div className="min-w-0">
                  <p className="truncate text-sm font-semibold">{dataset.name}</p>
                  <p className="font-mono text-xs text-muted-foreground">{dataset.slug}</p>
                </div>
                <StatusPill tone={dataset.role === "write" ? "pending" : "neutral"}>{dataset.role}</StatusPill>
              </div>
              <div className="mt-3 grid gap-2 text-xs text-muted-foreground">
                <span>{dataset.freshness.rowCount.toLocaleString("en")} rows</span>
                <span>observed: {shortDate(dataset.freshness.lastObservedAt)}</span>
                <span>ingested: {shortDate(dataset.freshness.lastIngestAt)}</span>
              </div>
            </div>
          ))}
        </CardContent>
      </Card>

      <div className="flex items-center gap-2 text-xs text-muted-foreground">
        <FileText className="h-3.5 w-3.5" />
        Operation data is read-only on the web surface.
      </div>
    </div>
  );
}
