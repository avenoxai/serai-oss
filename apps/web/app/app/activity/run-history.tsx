"use client";

import Link from "next/link";
import { useMemo } from "react";
import { GitBranch, ListTree, TimerReset } from "lucide-react";
import type { RunTimeline, RunTimelineItem } from "@serai/core";
import { Badge } from "@/components/ui/badge";
import { DiagnosticsExportButton } from "./diagnostics-export-button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { AgentIcon } from "@/components/ui-bits/agent-icon";
import { StatusPill } from "@/components/ui-bits/status-pill";
import { SurfaceHero } from "@/components/ui-bits/surface-onboarding";
import { useHubScope } from "@/components/app-shell/hub-scope-context";
import type { WorkspaceDashboard } from "@/lib/dao/dashboard";
import { useDashboardQuery } from "@/lib/query/hooks";
import { runEventLabel, runEventNeedsAttention } from "@/lib/run-event-display";

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function inspectionSummary(payload: unknown): { recommendedAction: string; maxSeverity: string; resultCount: number } | undefined {
  if (!isRecord(payload) || !isRecord(payload.summary)) return undefined;
  const { summary } = payload;
  return {
    recommendedAction: typeof summary.recommendedAction === "string" ? summary.recommendedAction : "allow",
    maxSeverity: typeof summary.maxSeverity === "string" ? summary.maxSeverity : "info",
    resultCount: typeof summary.resultCount === "number" ? summary.resultCount : 0
  };
}

function inspectionReasons(payload: unknown): Array<{ inspector: string; reason: string; signal: string }> {
  if (!isRecord(payload) || !Array.isArray(payload.results)) return [];
  return payload.results
    .filter(isRecord)
    .map((item) => ({
      inspector: typeof item.inspector === "string" ? item.inspector : "unknown",
      reason: typeof item.reason === "string" ? item.reason : "No reason recorded.",
      signal: typeof item.signal === "string" ? item.signal : "allow"
    }));
}

/**
 * Agent identities for row attribution. History is workspace-scoped — every agent's events
 * interleave in one table — so a bare `actorId` leaves the operator unable to tell whose work a
 * row is. The workspace dashboard already carries the connected identities for this scope, so this
 * reuses that cached payload instead of adding an endpoint, and degrades to the raw id (never an
 * error state, never a blank cell) when it is unavailable or the actor is not in the directory.
 */
function useActorNames(): Map<string, string> {
  const scope = useHubScope();
  const query = useDashboardQuery<WorkspaceDashboard>("workspace", {
    workspaceId: scope.workspaceId ?? "",
    projectId: scope.projectId
  });
  const actors = query.data?.data.actors;
  return useMemo(
    () => new Map((actors ?? []).map((actor) => [actor.id, actor.displayName] as const)),
    [actors]
  );
}

/**
 * The run's own title, read off its `RunStarted` payload — the only place in the timeline payload
 * that carries it. `safePayload.title` is the run title verbatim (absent when the run was started
 * without one), unlike the event `title`, which falls back to the literal "Run started".
 */
function runTitles(items: readonly RunTimelineItem[]): Map<string, string> {
  const titles = new Map<string, string>();
  for (const item of items) {
    if (item.eventType !== "RunStarted") continue;
    const title = isRecord(item.safePayload) ? item.safePayload.title : undefined;
    if (typeof title === "string" && title.trim()) titles.set(item.runId, title);
  }
  return titles;
}

function shortId(value: string): string {
  return value.length > 8 ? `${value.slice(0, 8)}…` : value;
}

function AgentCell({ item, names }: { item: RunTimelineItem; names: Map<string, string> }) {
  if (!item.actorId) {
    return <span className="text-xs text-muted-foreground" title="This event carries no actor id.">unattributed</span>;
  }
  const name = names.get(item.actorId);
  return (
    <div className="flex min-w-0 items-center gap-2">
      {item.surface ? <AgentIcon surface={item.surface} size="sm" /> : null}
      <span className={name ? "truncate text-xs font-medium" : "truncate font-mono text-xs"} title={item.actorId}>
        {name ?? item.actorId}
      </span>
    </div>
  );
}

function RunCell({ item, titles }: { item: RunTimelineItem; titles: Map<string, string> }) {
  const title = titles.get(item.runId);
  return (
    <Link
      href={`/activity?view=history&runId=${encodeURIComponent(item.runId)}`}
      className="block max-w-[180px] truncate text-xs text-foreground underline-offset-2 hover:underline"
      title={title ? `${title} (${item.runId})` : item.runId}
    >
      {title ?? <span className="font-mono">{shortId(item.runId)}</span>}
    </Link>
  );
}

// The durable half of the Activity surface (view=history): the per-run event
// timeline that the live room reconstructs from. Extracted verbatim from the
// retired /runs page.
export function RunHistory({ timeline }: { timeline: RunTimeline }) {
  const items = timeline.items;
  const latestSequence = timeline.cursors.latestSequence ?? 0;
  const names = useActorNames();
  const titles = useMemo(() => runTitles(items), [items]);
  const totalEvents = useMemo(() => {
    // The timeline reaches this component as deserialized JSON from the dashboard cache, so a
    // partial envelope must degrade the badge rather than throw inside the page.
    const counts: Record<string, number> | undefined = timeline.counts;
    return Object.values(counts ?? {}).reduce((sum, count) => sum + count, 0);
  }, [timeline.counts]);

  return (
    <>
      <SurfaceHero
        title="One spine per agent run"
        subtitle="The live room can flicker; this timeline is the durable reconstruction layer."
        status={{ tone: latestSequence > 0 ? "live" : "idle", label: `${items.length} events` }}
        tiles={[
          {
            icon: ListTree,
            title: "Sequenced",
            subtitle: "Each run counts its own events; the page itself is ordered by when they happened."
          },
          {
            icon: GitBranch,
            title: "Linked",
            subtitle: "Receipts, approvals, hooks, and context hashes stay attached."
          },
          {
            icon: TimerReset,
            title: "Replayable",
            subtitle: "A run can be reconstructed from events plus receipts."
          }
        ]}
      />

      <Card>
        <CardHeader className="flex flex-row items-center justify-between gap-3">
          <CardTitle className="text-base">Timeline</CardTitle>
          {/* Without a runId this page spans every run in scope, so a global "#N" would read as an
              order these rows do not share. Report the window instead; the single-run view keeps
              the run's own head sequence. */}
          <Badge variant="outline" className="text-[10px]">
            {timeline.runId
              ? `latest #${latestSequence}`
              : timeline.truncated
                ? `newest ${items.length} of ${totalEvents}`
                : `${items.length} events`}
          </Badge>
        </CardHeader>
        <CardContent>
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead className="w-[180px]">Run</TableHead>
                <TableHead className="w-[84px]" title="Position within its own run, not a global order">
                  Run seq
                </TableHead>
                <TableHead className="w-[160px]">Agent</TableHead>
                <TableHead>Event</TableHead>
                <TableHead>Tool</TableHead>
                <TableHead>Status</TableHead>
                <TableHead>Receipt</TableHead>
                <TableHead className="text-right">Occurred</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {items.length === 0 ? (
                <TableRow>
                  <TableCell colSpan={8} className="py-8 text-center text-sm text-muted-foreground">
                    No run events in scope.
                  </TableCell>
                </TableRow>
              ) : (
                items.map((item) => {
                  const summary = item.eventType === "ToolInspectionCompleted" ? inspectionSummary(item.safePayload) : undefined;
                  const reasons = item.eventType === "ToolInspectionCompleted" ? inspectionReasons(item.safePayload) : [];
                  return (
                    <TableRow key={item.id}>
                      <TableCell>
                        <RunCell item={item} titles={titles} />
                      </TableCell>
                      <TableCell className="font-mono text-xs" title={`Event ${item.sequence} of its run`}>
                        #{item.sequence}
                      </TableCell>
                      <TableCell>
                        <AgentCell item={item} names={names} />
                      </TableCell>
                      <TableCell>
                        <div className={runEventNeedsAttention(item.eventType) ? "font-medium text-amber-600 dark:text-amber-400" : "font-medium"}>
                          {runEventLabel(item.eventType)}
                        </div>
                        {item.title ? <div className="text-xs text-muted-foreground">{item.title}</div> : null}
                        {summary ? (
                          <div className="mt-2 space-y-1 text-[11px] text-muted-foreground">
                            <div>inspection: {summary.recommendedAction} / {summary.maxSeverity} / {summary.resultCount} signals</div>
                            {reasons.slice(0, 2).map((reason) => (
                              <div key={`${item.id}-${reason.inspector}-${reason.signal}`} className="truncate">
                                {reason.inspector}: {reason.reason}
                              </div>
                            ))}
                          </div>
                        ) : null}
                      </TableCell>
                      <TableCell className="font-mono text-xs">{item.toolName ?? "-"}</TableCell>
                      <TableCell>
                        {item.status ? (
                          <StatusPill tone={item.status === "succeeded" ? "committed" : item.status === "failed" || item.status === "blocked" ? "destructive" : "pending"}>
                            {item.status}
                          </StatusPill>
                        ) : (
                          <span className="text-xs text-muted-foreground">-</span>
                        )}
                      </TableCell>
                      <TableCell className="font-mono text-xs">{item.receiptId ?? "-"}</TableCell>
                      <TableCell className="text-right text-xs text-muted-foreground">
                        {new Date(item.occurredAt).toLocaleString("en")}
                      </TableCell>
                    </TableRow>
                  );
                })
              )}
            </TableBody>
          </Table>
        </CardContent>
      </Card>

      <Card>
        <CardHeader className="flex flex-row items-center justify-between gap-3">
          <CardTitle className="text-base">Diagnostics</CardTitle>
          <DiagnosticsExportButton />
        </CardHeader>
        <CardContent className="grid gap-3 text-sm sm:grid-cols-3">
          <div>
            <div className="text-xs uppercase text-muted-foreground">Policy</div>
            <div className="font-medium">hooks / decisions / approvals</div>
          </div>
          <div>
            <div className="text-xs uppercase text-muted-foreground">Proof</div>
            <div className="font-medium">receipts / versions / hashes</div>
          </div>
          <div>
            <div className="text-xs uppercase text-muted-foreground">Boundary</div>
            <div className="font-medium">support_safe redaction</div>
          </div>
        </CardContent>
      </Card>
    </>
  );
}
