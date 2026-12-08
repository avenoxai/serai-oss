import Link from "next/link";
import { ArrowLeft, Layers, MessageCircleQuestion, MessagesSquare, Timer } from "lucide-react";
import { PageHeader } from "@/components/ui-bits/page-header";
import { DataStatePanel } from "@/components/ui-bits/data-state-panel";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { AgentIcon } from "@/components/ui-bits/agent-icon";
import { EmptyState } from "@/components/ui-bits/empty-state";
import { StatTile } from "@/components/ui-bits/stat-tile";
import { StatusPill, type StatusPillTone } from "@/components/ui-bits/status-pill";
import { getFleetDetail, type FleetDialogueRow } from "@/lib/dao/fleet";
import { WebAuthError } from "@/lib/actor-auth";
import { scopeFromServerCookies } from "@/lib/request-scope";
import {
  adapterLabel,
  formatDuration,
  formatWhen,
  laneStatusLabel,
  laneStatusTone,
  outcomeTone,
  shortFleetKey
} from "../fleet-format";
import { FleetLaneBadges, FleetVerificationPanel } from "../fleet-verification";

export const dynamic = "force-dynamic";

function dialogueTone(row: FleetDialogueRow): StatusPillTone {
  if (row.kind === "guidance") return row.status === "acknowledged" ? "committed" : "pending";
  if (row.effectiveStatus === "pending") return "pending";
  if (row.effectiveStatus === "answered") return "committed";
  return "idle";
}

function dialogueLabel(row: FleetDialogueRow): string {
  return row.kind === "guidance" ? `guidance · ${row.status}` : `question · ${row.effectiveStatus}`;
}

function DialogueItem({ row }: { row: FleetDialogueRow }) {
  return (
    <div className="space-y-2 rounded-lg border border-border p-3">
      <div className="flex flex-wrap items-center gap-2">
        <StatusPill tone={dialogueTone(row)}>{dialogueLabel(row)}</StatusPill>
        {row.authorSurface ? <AgentIcon surface={row.authorSurface} size="sm" /> : null}
        <span className="text-[11px] text-muted-foreground">{formatWhen(row.createdAt)}</span>
        <span className="ml-auto font-mono text-[11px] text-muted-foreground">task {row.taskId.slice(0, 8)}</span>
      </div>
      <p className="text-sm">{row.body}</p>
      {row.options.length > 0 ? (
        <div className="flex flex-wrap gap-1">
          {row.options.map((option) => (
            <span
              key={option}
              className={
                option === row.proposedDefault
                  ? "rounded border border-border bg-muted px-1.5 py-0.5 font-mono text-[11px] font-medium"
                  : "rounded border border-border px-1.5 py-0.5 font-mono text-[11px] text-muted-foreground"
              }
            >
              {option}
              {option === row.proposedDefault ? " (default)" : ""}
            </span>
          ))}
        </div>
      ) : null}
      {row.answer ? (
        <p className="border-l-2 border-emerald-500/60 pl-2 text-sm text-muted-foreground">
          <span className="font-medium text-foreground">Answer:</span> {row.answer}
          {row.resolvedAt ? <span className="ml-1 text-[11px]">({formatWhen(row.resolvedAt)})</span> : null}
        </p>
      ) : null}
    </div>
  );
}

function firstParam(raw: string | string[] | undefined): string | undefined {
  const value = Array.isArray(raw) ? raw[0] : raw;
  return value && value.trim() ? value : undefined;
}

function fleetAuthErrorState(error: WebAuthError): { kind: "unauthorized" | "forbidden"; message: string } {
  if (error.status === 401) {
    return { kind: "unauthorized", message: "Authentication required." };
  }
  if (
    error.message === "Workspace not found." ||
    error.message === "Project not found." ||
    error.message === "You do not have access to this workspace." ||
    error.message === "This action requires a write-capable role."
  ) {
    return { kind: "forbidden", message: error.message };
  }
  return { kind: "forbidden", message: "Access denied." };
}

export default async function FleetDetailPage({
  params,
  searchParams
}: {
  params: Promise<{ key: string }>;
  searchParams?: Promise<Record<string, string | string[] | undefined>>;
}) {
  const { key: rawKey } = await params;
  const query = (await searchParams) ?? {};
  const cookieScope = await scopeFromServerCookies();
  const workspaceId = firstParam(query.workspaceId) ?? cookieScope.workspaceId;
  const projectId = firstParam(query.projectId) ?? cookieScope.projectId;
  const key = decodeURIComponent(rawKey);
  const backLink = (
    <Link
      href={
        workspaceId || projectId
          ? `/fleet?${new URLSearchParams({
            ...(workspaceId ? { workspaceId } : {}),
            ...(projectId ? { projectId } : {})
          }).toString()}`
          : "/fleet"
      }
      className="inline-flex items-center gap-1 text-xs font-medium text-muted-foreground hover:text-foreground"
    >
      <ArrowLeft className="h-3.5 w-3.5" /> All fleets
    </Link>
  );

  try {
    const detail = await getFleetDetail({ key, workspaceId, projectId });
    if (!detail.fleet) {
      return (
        <div className="space-y-8">
          <PageHeader title="Fleet" subtitle={shortFleetKey(key)} actions={backLink} />
          <EmptyState
            icon={Layers}
            title="Fleet not found"
            description="No delegation lane in the active scope matches this fleet key. It may belong to another project or workspace."
          />
        </div>
      );
    }

    const fleet = detail.fleet;
    return (
      <div className="space-y-8">
        <PageHeader title={fleet.title} subtitle={shortFleetKey(fleet.key)} actions={backLink} />

        <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-4">
          <StatTile
            icon={Layers}
            label="Lanes"
            value={String(fleet.laneCount)}
            caption={fleet.surfaces.length > 0 ? `surfaces: ${fleet.surfaces.join(", ")}` : undefined}
          />
          <StatTile
            icon={MessagesSquare}
            label="Status"
            value={fleet.status === "live" ? "live" : fleet.outcome ?? "settled"}
            caption={
              fleet.successRate !== undefined ? `${Math.round(fleet.successRate * 100)}% lanes succeeded` : undefined
            }
          />
          <StatTile
            icon={MessageCircleQuestion}
            label="Open questions"
            value={String(fleet.pendingQuestions)}
            caption={`${fleet.answeredQuestions} answered · ${fleet.expiredQuestions} expired`}
          />
          <StatTile
            icon={Timer}
            label="Duration"
            value={fleet.status === "live" ? "running" : formatDuration(fleet.durationMs)}
            caption={`started ${formatWhen(fleet.startedAt)}`}
          />
        </div>

        <FleetVerificationPanel group={fleet} />

        <Card>
          <CardHeader className="flex flex-row items-center justify-between gap-3">
            <CardTitle className="text-base">Lanes</CardTitle>
            {fleet.status === "live" ? (
              <StatusPill tone="live" withDot>
                live
              </StatusPill>
            ) : fleet.outcome ? (
              <StatusPill tone={outcomeTone(fleet.outcome)}>{fleet.outcome}</StatusPill>
            ) : null}
          </CardHeader>
          <CardContent>
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Status</TableHead>
                  <TableHead>Lane</TableHead>
                  <TableHead>Tier</TableHead>
                  <TableHead>Claims</TableHead>
                  <TableHead>Run</TableHead>
                  <TableHead className="text-right">Duration</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {fleet.lanes.length === 0 ? (
                  <TableRow>
                    <TableCell colSpan={6} className="py-8 text-center text-sm text-muted-foreground">
                      No lanes recorded for this fleet.
                    </TableCell>
                  </TableRow>
                ) : (
                  fleet.lanes.map((lane) => (
                    <TableRow key={lane.taskId}>
                      <TableCell>
                        <StatusPill tone={laneStatusTone(lane.status)} withDot={lane.status === "running"}>
                          {laneStatusLabel(lane.status)}
                        </StatusPill>
                      </TableCell>
                      <TableCell>
                        <div className="flex items-center gap-2">
                          {lane.assignedSurface ? <AgentIcon surface={lane.assignedSurface} size="sm" /> : null}
                          <div className="min-w-0">
                            <div className="max-w-[260px] truncate text-sm font-medium" title={lane.title}>
                              {lane.title}
                            </div>
                            <div className="font-mono text-[11px] text-muted-foreground">{lane.taskId}</div>
                            <FleetLaneBadges lane={lane} />
                            {lane.error ? (
                              <div className="max-w-[260px] truncate text-xs text-rose-600 dark:text-rose-400" title={lane.error}>
                                {lane.error}
                              </div>
                            ) : null}
                            {lane.cancelReason ? (
                              <div className="max-w-[260px] truncate text-xs text-muted-foreground" title={lane.cancelReason}>
                                {lane.cancelReason}
                              </div>
                            ) : null}
                          </div>
                        </div>
                      </TableCell>
                      <TableCell className="font-mono text-xs">
                        {lane.providerAdapter ? adapterLabel(lane.providerAdapter) : "—"}
                      </TableCell>
                      <TableCell>
                        {lane.laneClaims.length > 0 ? (
                          <div className="max-w-[220px] space-y-0.5">
                            {lane.laneClaims.map((claim) => (
                              <div key={claim} className="truncate font-mono text-[11px] text-muted-foreground" title={claim}>
                                {claim}
                              </div>
                            ))}
                          </div>
                        ) : (
                          <span className="text-xs text-muted-foreground">—</span>
                        )}
                      </TableCell>
                      <TableCell className="font-mono text-[11px] text-muted-foreground">
                        {lane.runId ? lane.runId.slice(0, 8) : "—"}
                      </TableCell>
                      <TableCell className="text-right text-xs text-muted-foreground">
                        {lane.terminal ? formatDuration(lane.durationMs) : `${lane.quietMinutes ?? 0}m quiet`}
                      </TableCell>
                    </TableRow>
                  ))
                )}
              </TableBody>
            </Table>
          </CardContent>
        </Card>

        <Card>
          <CardHeader>
            <CardTitle className="text-base">Dialogue</CardTitle>
          </CardHeader>
          <CardContent className="space-y-3">
            {detail.dialogue.length === 0 ? (
              <p className="py-4 text-center text-sm text-muted-foreground">
                No questions or guidance were exchanged on this fleet.
              </p>
            ) : (
              detail.dialogue.map((row) => <DialogueItem key={row.id} row={row} />)
            )}
          </CardContent>
        </Card>
      </div>
    );
  } catch (error) {
    if (error instanceof WebAuthError) {
      return (
        <div className="space-y-8">
          <PageHeader title="Fleet" subtitle={shortFleetKey(key)} actions={backLink} />
          <DataStatePanel
            title="Fleet data unavailable"
            state={fleetAuthErrorState(error)}
          />
        </div>
      );
    }
    throw error;
  }
}
