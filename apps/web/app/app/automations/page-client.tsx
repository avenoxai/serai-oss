"use client";

import Link from "next/link";
import { useSearchParams } from "next/navigation";
import { CheckCircle2, FileText, GitBranch, TimerReset, Zap } from "lucide-react";
import type { InboundEventOutcome, InboundEventRecord, TriggerRegistration, WorkflowLeaseReadout } from "@serai/core";
import { Badge } from "@/components/ui/badge";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { EmptyState } from "@/components/ui-bits/empty-state";
import { CopyCommand } from "@/components/ui-bits/copy-command";
import { DataStatePanel } from "@/components/ui-bits/data-state-panel";
import { PageHeader } from "@/components/ui-bits/page-header";
import { CardGridSkeleton, SurfacePageSkeleton } from "@/components/ui-bits/surface-skeletons";
import { StatTile } from "@/components/ui-bits/stat-tile";
import { StatusPill, type StatusPillTone } from "@/components/ui-bits/status-pill";
import { useHubScope } from "@/components/app-shell/hub-scope-context";
import { dataStateFromErrorMessage } from "@/lib/data-state";
import type { WorkflowsDashboard } from "@/lib/dao/workflows";
import { useDashboardQuery } from "@/lib/query/hooks";
import { cn } from "@/lib/utils";
import type { AutomationKind } from "./page";
import { scheduleTargetLabel } from "./schedule-target";

type TriggerDashboard = {
  source: "demo" | "supabase";
  triggers: TriggerRegistration[];
  inboundEvents: InboundEventRecord[];
  outcomeTrail?: { outcomes: InboundEventOutcome[] };
};

type AutomationsDashboard = {
  triggers: TriggerDashboard;
  workflows: WorkflowsDashboard;
};

const KINDS: readonly AutomationKind[] = ["all", "manual", "webhook", "app-event", "schedule"];

function resolveKind(raw: string | null): AutomationKind {
  return raw && (KINDS as readonly string[]).includes(raw) && raw !== "all"
    ? (raw as AutomationKind)
    : "all";
}

const triggerTone: Record<string, StatusPillTone> = {
  active: "healthy",
  paused: "pending",
  orphaned: "external",
  archived: "neutral"
};

const eventTone: Record<string, StatusPillTone> = {
  pending: "pending",
  dispatched: "healthy",
  rejected: "destructive",
  unresolved: "external"
};

function taskTone(status: string): StatusPillTone {
  if (status === "succeeded") return "healthy";
  if (status === "failed" || status === "cancelled" || status === "blocked") return "destructive";
  if (status === "waiting_approval") return "pending";
  return "neutral";
}

function LeaseStatus({ lease }: { lease?: WorkflowLeaseReadout }) {
  if (!lease || lease.state === "unclaimed" || lease.state === "terminal") return null;
  const label = lease.state === "active" ? "Lease active"
    : lease.state === "expired" ? "Lease expired" : "Ownership unresolved";
  const coordination = {
    "process-local": "one process",
    "local-file-linearizable": "one local file",
    "durable-global-linearizable": "durable backend",
    unknown: "unknown"
  }[lease.claimAtomicity];
  return <StatusPill tone={lease.state === "active" ? "neutral" : "pending"}
    title={`Observed ${lease.observedAt}. Claim coordination: ${coordination}.`}>
    {label}
  </StatusPill>;
}

function shortDate(iso: string) {
  return new Intl.DateTimeFormat("en", {
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit"
  }).format(new Date(iso));
}

function short(value?: string) {
  return value ? value.slice(0, 8) : "-";
}

function KindTabs({ kind, counts }: { kind: AutomationKind; counts: Record<AutomationKind, number> }) {
  const label: Record<AutomationKind, string> = {
    all: "All",
    manual: "Manual",
    webhook: "Webhook",
    "app-event": "App event",
    schedule: "Schedule"
  };
  return (
    <div
      className="inline-flex flex-wrap items-center gap-1 rounded-lg border border-border bg-muted/30 p-1"
      aria-label="Initiator kinds"
    >
      {KINDS.map((id) => (
        <Link
          key={id}
          href={id === "all" ? "/automations" : `/automations?kind=${id}`}
          aria-current={id === kind ? "page" : undefined}
          className={cn(
            "rounded-md px-3 py-1.5 text-sm font-medium transition-colors",
            id === kind
              ? "bg-background text-foreground shadow-sm"
              : "text-muted-foreground hover:text-foreground"
          )}
        >
          {label[id]}
          <span className="ml-1.5 font-mono text-[11px] text-muted-foreground">{counts[id]}</span>
        </Link>
      ))}
    </div>
  );
}

function TriggerRow({ trigger }: { trigger: TriggerRegistration }) {
  return (
    <Card className="p-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="min-w-0">
          <p className="truncate text-sm font-semibold text-foreground">{trigger.displayName}</p>
          <p className="mt-1 font-mono text-xs text-muted-foreground">{trigger.sourceProvider}:{trigger.sourceEvent}</p>
        </div>
        <div className="flex flex-wrap items-center gap-1.5">
          <StatusPill tone={triggerTone[trigger.status] ?? "neutral"} withDot>{trigger.status}</StatusPill>
          <StatusPill tone="neutral">{trigger.kind}</StatusPill>
          <StatusPill tone="neutral">{trigger.managedBy}</StatusPill>
        </div>
      </div>
      <div className="mt-3 grid gap-2 text-xs text-muted-foreground sm:grid-cols-2">
        <span>surface: {trigger.surface}</span>
        <span>updated: {shortDate(trigger.updatedAt)}</span>
        {trigger.codePath && <span className="truncate">code: {trigger.codePath}</span>}
        {trigger.targetToolName && <span className="truncate">tool: {trigger.targetToolName}</span>}
      </div>
    </Card>
  );
}

function ScheduleRow({ schedule }: { schedule: WorkflowsDashboard["schedules"][number] }) {
  const target = scheduleTargetLabel(schedule);
  return (
    <Card className="p-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="min-w-0">
          <p className="truncate text-sm font-semibold text-foreground">{schedule.name}</p>
          <p className="mt-1 font-mono text-xs text-muted-foreground">{schedule.targetKind}:{target}</p>
        </div>
        <div className="flex flex-wrap items-center gap-1.5">
          <StatusPill
            tone={schedule.status === "active" ? "healthy" : schedule.status === "paused" ? "pending" : "neutral"}
            withDot
          >
            {schedule.status}
          </StatusPill>
          <StatusPill tone="neutral">schedule</StatusPill>
          <LeaseStatus lease={schedule.lease} />
        </div>
      </div>
      <div className="mt-3 grid gap-2 text-xs text-muted-foreground sm:grid-cols-2">
        <span>next: {shortDate(schedule.nextRunAt)}</span>
        {schedule.intervalMinutes ? <span>every {schedule.intervalMinutes}m</span> : null}
        {schedule.lastRunAt && <span>last: {shortDate(schedule.lastRunAt)}</span>}
        {schedule.lastTaskId && <span className="truncate">task: {short(schedule.lastTaskId)}</span>}
      </div>
    </Card>
  );
}

function EventRow({ event, outcome }: { event: InboundEventRecord; outcome?: InboundEventOutcome }) {
  const state = outcome?.state ?? "unresolved";
  return (
    <Card className="p-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="min-w-0">
          <p className="truncate font-mono text-xs text-muted-foreground">{event.sourceProvider}:{event.sourceEvent}</p>
          <p className="mt-1 truncate text-sm font-semibold text-foreground">{event.externalEventId ?? event.idempotencyKey}</p>
        </div>
        <div className="flex flex-wrap items-center gap-1.5">
          <StatusPill tone={eventTone[state] ?? "neutral"} withDot>{state}</StatusPill>
          {event.orphaned && <StatusPill tone="external">orphaned</StatusPill>}
          <StatusPill tone="neutral">{event.surface}</StatusPill>
        </div>
      </div>
      <p className="mt-2 text-xs text-muted-foreground">
        {(outcome?.reason ?? "outcome-evidence-unavailable").replaceAll("-", " ")}
        {outcome?.task && ` · task ${outcome.task.status}`}
        {outcome?.linkRepairRequired && " · event link repair pending"}
      </p>
      <div className="mt-3 grid gap-2 text-xs text-muted-foreground sm:grid-cols-2">
        <span>recorded state: {event.status}</span>
        <span>received: {shortDate(event.receivedAt)}</span>
        <span className="truncate">hash: {event.payloadHash.slice(0, 16)}</span>
        {event.triggerId && <span className="truncate">trigger: {event.triggerId}</span>}
        {event.actorId && <span className="truncate">actor: {event.actorId}</span>}
      </div>
    </Card>
  );
}

function AutomationsSkeleton() {
  return (
    <SurfacePageSkeleton>
      <PageHeader
        title="Automations"
        subtitle="Everything that starts work — webhook, app-event, manual, and scheduled initiators."
      />
      <CardGridSkeleton count={6} />
    </SurfacePageSkeleton>
  );
}

export function AutomationsPageClient() {
  const scope = useHubScope();
  const searchParams = useSearchParams();
  const kind = resolveKind(searchParams.get("kind"));
  const query = useDashboardQuery<AutomationsDashboard>(
    "automations",
    { workspaceId: scope.workspaceId ?? "", projectId: scope.projectId }
  );

  if (!scope.workspaceId) {
    return (
      <div className="mx-auto w-full max-w-7xl space-y-6">
        <PageHeader title="Automations" subtitle="Workspace scope is required." />
      </div>
    );
  }
  if (query.isPending) return <AutomationsSkeleton />;
  if (query.isError) {
    return (
      <div className="mx-auto w-full max-w-7xl space-y-6">
        <PageHeader title="Automations" subtitle="Live data unavailable" />
        <DataStatePanel
          state={dataStateFromErrorMessage(query.error.message)}
          title="Automations data could not be loaded"
        />
      </div>
    );
  }

  const { triggers: triggerDashboard, workflows } = query.data.data;
  const { triggers, inboundEvents, source, outcomeTrail } = triggerDashboard;
  const outcomesById = new Map(outcomeTrail?.outcomes.map((outcome) => [outcome.eventId, outcome]));

  const counts: Record<AutomationKind, number> = {
    all: triggers.length + workflows.schedules.length,
    manual: triggers.filter((trigger) => trigger.kind === "manual").length,
    webhook: triggers.filter((trigger) => trigger.kind === "webhook").length,
    "app-event": triggers.filter((trigger) => trigger.kind === "app-event").length,
    // Recurrence lives in two parallel tables: schedule-kind trigger
    // registrations and workflow schedules both count as schedule initiators.
    schedule:
      triggers.filter((trigger) => trigger.kind === "schedule").length + workflows.schedules.length
  };

  const visibleTriggers = kind === "all" ? triggers : triggers.filter((trigger) => trigger.kind === kind);
  const visibleSchedules = kind === "all" || kind === "schedule" ? workflows.schedules : [];

  return (
    <div className="mx-auto w-full max-w-7xl space-y-6">
      <PageHeader
        title="Automations"
        subtitle="Everything that starts work — webhook, app-event, manual, and scheduled initiators — with the queue and artifacts they materialize."
        actions={<StatusPill tone={source === "supabase" ? "healthy" : "neutral"}>{source}</StatusPill>}
      />

      <section className="grid grid-cols-1 gap-3 md:grid-cols-5">
        <StatTile icon={Zap} label="Initiators" value={String(counts.all)} caption="Triggers + schedules" />
        <StatTile icon={TimerReset} label="Active schedules" value={String(workflows.stats.activeSchedules)} caption="Eligible for due runs" />
        <StatTile icon={GitBranch} label="Open tasks" value={String(workflows.stats.openTasks)} caption="Waiting, running, or blocked" />
        <StatTile icon={CheckCircle2} label="Approvals" value={String(workflows.stats.waitingApproval)} caption="Waiting on human gate" />
        <StatTile icon={FileText} label="Artifacts" value={String(workflows.stats.compactionArtifacts)} caption="Redacted context recovery" />
      </section>

      <KindTabs kind={kind} counts={counts} />

      <p className="text-xs text-muted-foreground">
        This dashboard is bounded to 24 workflow schedules, 24 latest tasks, and 12 latest compaction artifacts.
      </p>

      <section className="grid gap-6 xl:grid-cols-[minmax(0,1fr)_minmax(360px,0.8fr)]">
        <div className="space-y-3">
          <div className="flex items-center justify-between gap-3">
            <h2 className="text-sm font-semibold text-foreground">Initiators</h2>
            <span className="text-xs text-muted-foreground">{visibleTriggers.length + visibleSchedules.length} shown</span>
          </div>
          {visibleTriggers.length === 0 && visibleSchedules.length === 0 ? (
            <div className="space-y-3">
              <EmptyState
                title="No initiators yet"
                description="Creation is currently CLI-only. Use the commands below to register a trigger or create a schedule."
              />
              <CopyCommand command="hub trigger-register --help" label="Trigger" />
              <CopyCommand command="hub schedules create --help" label="Schedule" />
            </div>
          ) : (
            <div className="space-y-3">
              {visibleSchedules.map((schedule) => <ScheduleRow key={schedule.id} schedule={schedule} />)}
              {visibleTriggers.map((trigger) => <TriggerRow key={trigger.id} trigger={trigger} />)}
            </div>
          )}
        </div>

        <aside className="space-y-3">
          <div className="flex items-center justify-between gap-3">
            <h2 className="text-sm font-semibold text-foreground">Inbound Events</h2>
            <span className="text-xs text-muted-foreground">{inboundEvents.length}</span>
          </div>
          <p className="text-xs text-muted-foreground">Outcomes cover the loaded events. Missing evidence stays unresolved.</p>
          {inboundEvents.length === 0 ? (
            <EmptyState
              title="No inbound events captured yet"
              description="When a registered initiator fires, the replay-safe event record shows up here."
            />
          ) : (
            <div className="space-y-3">
              {inboundEvents.map((event) => <EventRow key={event.id} event={event} outcome={outcomesById.get(event.id)} />)}
            </div>
          )}
        </aside>
      </section>

      <Card>
        <CardHeader className="flex flex-row items-center justify-between gap-3">
          <CardTitle className="text-base">Queue</CardTitle>
          <Badge variant="outline" className="text-[10px]">{workflows.tasks.length} shown · cap 24</Badge>
        </CardHeader>
        <CardContent className="overflow-x-auto">
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>Task</TableHead>
                <TableHead>Status</TableHead>
                <TableHead>Assignment</TableHead>
                <TableHead>Approval</TableHead>
                <TableHead>Receipts</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {workflows.tasks.length ? workflows.tasks.map((task) => (
                <TableRow key={task.id}>
                  <TableCell>
                    <div className="flex max-w-[360px] flex-col gap-1">
                      <span className="font-medium">{task.title}</span>
                      <span className="text-xs text-muted-foreground">{task.kind}</span>
                      <code className="text-[11px] text-muted-foreground">{task.id}</code>
                    </div>
                  </TableCell>
                  <TableCell><div className="flex flex-wrap gap-1.5">
                    <StatusPill tone={taskTone(task.status)} withDot>{task.status}</StatusPill>
                    <LeaseStatus lease={task.recovery?.lease} />
                  </div></TableCell>
                  <TableCell className="text-xs">
                    <div className="flex min-w-[180px] flex-col gap-1">
                      <span>{task.assignedSurface ?? task.delegation?.assignedSurface ?? "unassigned"}</span>
                      <span className="font-mono text-muted-foreground">{task.providerAdapter ?? task.delegation?.providerAdapter ?? "-"}</span>
                    </div>
                  </TableCell>
                  <TableCell className="font-mono text-xs text-muted-foreground">{short(task.approvalId)}</TableCell>
                  <TableCell className="font-mono text-xs text-muted-foreground">{task.sourceReceiptIds.map(short).join(", ")}</TableCell>
                </TableRow>
              )) : (
                <TableRow>
                  <TableCell colSpan={5} className="text-sm text-muted-foreground">No workflow tasks yet.</TableCell>
                </TableRow>
              )}
            </TableBody>
          </Table>
        </CardContent>
      </Card>

      <Card>
        <CardHeader className="flex flex-row items-center justify-between gap-3">
          <CardTitle className="text-base">Compaction Artifacts</CardTitle>
          <Badge variant="outline" className="text-[10px]">{workflows.artifacts.length} shown · cap 12</Badge>
        </CardHeader>
        <CardContent className="overflow-x-auto">
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>Artifact</TableHead>
                <TableHead>Kind</TableHead>
                <TableHead>Source run</TableHead>
                <TableHead>Receipts</TableHead>
                <TableHead>Hash</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {workflows.artifacts.length ? workflows.artifacts.map((artifact) => (
                <TableRow key={artifact.id}>
                  <TableCell>
                    <div className="flex max-w-[420px] flex-col gap-1">
                      <span className="font-medium">{artifact.title}</span>
                      <span className="text-xs text-muted-foreground">{artifact.summary}</span>
                    </div>
                  </TableCell>
                  <TableCell><StatusPill tone="neutral">{artifact.kind}</StatusPill></TableCell>
                  <TableCell className="font-mono text-xs text-muted-foreground">{short(artifact.sourceRunId)}</TableCell>
                  <TableCell className="font-mono text-xs text-muted-foreground">{artifact.sourceReceiptIds.map(short).join(", ")}</TableCell>
                  <TableCell className="font-mono text-xs text-muted-foreground">{artifact.contentHash.slice(0, 12)}</TableCell>
                </TableRow>
              )) : (
                <TableRow>
                  <TableCell colSpan={5} className="text-sm text-muted-foreground">No artifacts yet.</TableCell>
                </TableRow>
              )}
            </TableBody>
          </Table>
        </CardContent>
      </Card>
    </div>
  );
}
