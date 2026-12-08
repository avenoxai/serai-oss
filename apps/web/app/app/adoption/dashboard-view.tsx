import { Activity, CheckCircle2, Route, ShieldCheck, Sparkles, Zap } from "lucide-react";
import type { HubAdoptionFunnel } from "@serai/core";
import { Badge } from "@/components/ui/badge";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { PageHeader } from "@/components/ui-bits/page-header";
import { StatusPill } from "@/components/ui-bits/status-pill";
import type { HubAdoptionDashboard } from "@/lib/dao/adoption";

const FUNNEL_STAGES: Array<{
  key: keyof HubAdoptionFunnel;
  label: string;
  description: string;
  icon: typeof Activity;
}> = [
  { key: "observedDirect", label: "Observed direct", description: "Ungoverned calls observed", icon: Activity },
  { key: "nudgeOffered", label: "Nudge offered", description: "Hub route suggested", icon: Sparkles },
  { key: "routeAttempted", label: "Route attempted", description: "Governed invoke started", icon: Route },
  { key: "policyAllowed", label: "Policy allowed", description: "Policy and gates passed", icon: ShieldCheck },
  { key: "dispatched", label: "Dispatched", description: "Provider execution reached", icon: Zap },
  { key: "succeeded", label: "Succeeded", description: "Final executed receipt", icon: CheckCircle2 }
];

function countText(value: number | null): string {
  return value === null ? "No signal" : value.toLocaleString("en");
}

function rateText(value: number | null): string {
  return value === null ? "No signal" : `${Math.round(value * 100)}%`;
}

function shortDate(iso: string): string {
  return new Intl.DateTimeFormat("en", {
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit"
  }).format(new Date(iso));
}

export function AdoptionDashboardView({ dashboard }: { dashboard: HubAdoptionDashboard }) {
  const coverage = dashboard.windowCoverage;
  return (
    <div className="mx-auto w-full max-w-7xl space-y-6">
      <PageHeader
        title="Hub adoption"
        subtitle="Six-stage evidence funnel from observed direct calls through successful governed execution."
        actions={
          <div className="flex flex-wrap items-center gap-2">
            <StatusPill tone={coverage.truncated ? "pending" : "healthy"}>
              {coverage.truncated ? "bounded window" : "within snapshot caps"}
            </StatusPill>
            <StatusPill tone={dashboard.source === "supabase" ? "healthy" : "neutral"}>
              {dashboard.source}
            </StatusPill>
          </div>
        }
      />

      <Card>
        <CardHeader className="flex flex-row items-center justify-between gap-3">
          <div className="space-y-1">
            <CardTitle className="text-base">Adoption funnel</CardTitle>
            <p className="text-xs text-muted-foreground">
              Rolling {dashboard.windowDays}-day window · effective coverage {coverage.effectiveWindowDays.toLocaleString("en")} days · computed {shortDate(dashboard.computedAt)}
            </p>
          </div>
          <Badge variant="outline" className="text-[10px]">{dashboard.funnelVersion}</Badge>
        </CardHeader>
        <CardContent>
          <ol className="grid gap-3 md:grid-cols-2 xl:grid-cols-6">
            {FUNNEL_STAGES.map((stage, index) => {
              const Icon = stage.icon;
              const value = dashboard.total.funnel[stage.key];
              return (
                <li key={stage.key} className="rounded-lg border border-border p-3">
                  <div className="flex items-center justify-between gap-2 text-muted-foreground">
                    <Icon className="h-4 w-4" />
                    <span className="font-mono text-[10px]">{index + 1}/6</span>
                  </div>
                  <p className="mt-3 text-xs font-medium text-muted-foreground">{stage.label}</p>
                  <p className="mt-1 text-2xl font-semibold text-foreground">{countText(value)}</p>
                  <p className="mt-1 text-[11px] text-muted-foreground">
                    {value === null ? "Evidence not captured in this window." : stage.description}
                  </p>
                </li>
              );
            })}
          </ol>
        </CardContent>
      </Card>

      <section className="grid gap-4 md:grid-cols-3">
        <Card className="p-4">
          <p className="text-xs font-medium text-muted-foreground">Successful governed calls</p>
          <p className="mt-2 text-2xl font-semibold">{countText(dashboard.total.funnel.succeeded)}</p>
        </Card>
        <Card className="p-4">
          <p className="text-xs font-medium text-muted-foreground">Observed direct calls</p>
          <p className="mt-2 text-2xl font-semibold">{countText(dashboard.total.funnel.observedDirect)}</p>
        </Card>
        <Card className="p-4">
          <p className="text-xs font-medium text-muted-foreground">Tagged-bypass proxy</p>
          <p className="mt-2 text-2xl font-semibold">{rateText(dashboard.total.bypassRate)}</p>
        </Card>
      </section>

      <Card className="p-4">
        <p className="text-xs font-medium text-muted-foreground">Classified routing ratio</p>
        <p className="mt-2 text-sm text-foreground">
          Basis: <code>{dashboard.interpretation.ratio.contract}</code> · {dashboard.interpretation.ratio.status}
        </p>
        {dashboard.interpretation.ratio.status === "unavailable" ? (
          <p className="mt-2 text-xs text-muted-foreground">
            Unavailable: {dashboard.measurementGaps.join(" ") || "the retained evidence does not establish this ratio."}
          </p>
        ) : null}
      </Card>

      <Card>
        <CardHeader className="flex flex-row items-center justify-between gap-3">
          <div className="space-y-1">
            <CardTitle className="text-base">Evidence by agent and surface</CardTitle>
            <p className="text-xs text-muted-foreground">Bounded to 50 actor/surface rows; {dashboard.truncatedRows} additional rows omitted.</p>
          </div>
          <Badge variant="outline" className="text-[10px]">{dashboard.byActorSurface.length} shown</Badge>
        </CardHeader>
        <CardContent className="overflow-x-auto">
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>Actor / surface</TableHead>
                {FUNNEL_STAGES.map((stage) => <TableHead key={stage.key}>{stage.label}</TableHead>)}
              </TableRow>
            </TableHeader>
            <TableBody>
              {dashboard.byActorSurface.length ? dashboard.byActorSurface.map((row) => (
                <TableRow key={`${row.actorId}:${row.surface}`}>
                  <TableCell>
                    <div className="flex min-w-[180px] flex-col gap-1">
                      <code className="text-xs">{row.actorId}</code>
                      <span className="text-xs text-muted-foreground">{row.surface}</span>
                    </div>
                  </TableCell>
                  {FUNNEL_STAGES.map((stage) => (
                    <TableCell key={stage.key}>{countText(row.funnel[stage.key])}</TableCell>
                  ))}
                </TableRow>
              )) : (
                <TableRow>
                  <TableCell colSpan={7} className="py-8 text-center text-sm text-muted-foreground">
                    No actor/surface rows could be derived. Review the missing measurement signals below.
                  </TableCell>
                </TableRow>
              )}
            </TableBody>
          </Table>
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle className="text-base">Coverage and missing signals</CardTitle>
        </CardHeader>
        <CardContent className="space-y-3 text-sm">
          <p className="text-muted-foreground">
            Snapshot caps: {coverage.hookEvents.considered.toLocaleString("en")}/{coverage.hookEvents.available.toLocaleString("en")} hook events and {coverage.receipts.considered.toLocaleString("en")}/{coverage.receipts.available.toLocaleString("en")} invoke receipts considered.
          </p>
          {coverage.note ? <p className="rounded-md border border-amber-200 bg-amber-50 p-3 text-amber-950 dark:border-amber-900/60 dark:bg-amber-950/20 dark:text-amber-100">{coverage.note}</p> : null}
          {dashboard.missingSignals.length ? (
            <ul className="list-disc space-y-1 pl-5 text-muted-foreground">
              {dashboard.missingSignals.map((item) => (
                <li key={`${item.section}:${item.signal}`}>
                  <code>{item.signal}</code>: {item.reason}
                </li>
              ))}
            </ul>
          ) : null}
          {dashboard.measurementGaps.length ? (
            <ul className="list-disc space-y-1 pl-5 text-muted-foreground">
              {dashboard.measurementGaps.map((gap) => <li key={gap}>{gap}</li>)}
            </ul>
          ) : (
            <p className="text-muted-foreground">All six funnel signal families are present in this window.</p>
          )}
        </CardContent>
      </Card>
    </div>
  );
}
