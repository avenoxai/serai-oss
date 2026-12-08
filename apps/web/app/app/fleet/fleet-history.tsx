import Link from "next/link";
import { Archive, CheckCircle2, MessageSquareText, Timer } from "lucide-react";
import type { FleetOverview } from "@serai/core";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { EmptyState } from "@/components/ui-bits/empty-state";
import { StatTile } from "@/components/ui-bits/stat-tile";
import { StatusPill } from "@/components/ui-bits/status-pill";
import {
  fleetHref,
  formatDuration,
  formatWhen,
  laneStatusLabel,
  outcomeTone,
  shortFleetKey,
  statusSummary
} from "./fleet-format";
import { awaitingVerifierOutputCount, FleetVerificationBadge } from "./fleet-verification";

// The settled half of the Fleet surface: outcomes, dialogue volume, and duration
// for every fleet whose lanes have all reached a terminal state.
export function FleetHistory({
  overview,
  scope
}: {
  overview: FleetOverview;
  scope?: { workspaceId?: string | null; projectId?: string | null };
}) {
  const settled = overview.settled;
  const lanesSucceeded = settled.reduce((sum, group) => sum + (group.statusCounts.succeeded ?? 0), 0);
  const lanesTotal = settled.reduce((sum, group) => sum + group.laneCount, 0);
  const questionsAnswered = settled.reduce((sum, group) => sum + group.answeredQuestions, 0);
  const durations = settled.map((group) => group.durationMs).filter((value): value is number => value !== undefined);
  const avgDuration = durations.length > 0 ? durations.reduce((sum, value) => sum + value, 0) / durations.length : undefined;

  return (
    <>
      <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-4">
        <StatTile
          icon={Archive}
          label="Settled fleets"
          value={String(overview.stats.settledFleets)}
          caption={settled.length < overview.stats.settledFleets ? `showing latest ${settled.length}` : "all in scope"}
        />
        <StatTile
          icon={CheckCircle2}
          label="Lane success"
          value={lanesTotal > 0 ? `${Math.round((lanesSucceeded / lanesTotal) * 100)}%` : "—"}
          caption={`${lanesSucceeded} of ${lanesTotal} lanes succeeded`}
        />
        <StatTile
          icon={MessageSquareText}
          label="Questions answered"
          value={String(questionsAnswered)}
          caption="Across settled fleets"
        />
        <StatTile
          icon={Timer}
          label="Avg fleet duration"
          value={formatDuration(avgDuration)}
          caption="First lane spawned → last lane settled"
        />
      </div>

      {settled.length === 0 ? (
        <EmptyState
          icon={Archive}
          title="No settled fleets yet"
          description="Once every lane in a fleet reaches a terminal state, the fleet lands here with its outcome and dialogue history."
        />
      ) : (
        <Card>
          <CardHeader>
            <CardTitle className="text-base">Settled fleets</CardTitle>
          </CardHeader>
          <CardContent>
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Fleet</TableHead>
                  <TableHead>Outcome</TableHead>
                  <TableHead>Verification</TableHead>
                  <TableHead>Lanes</TableHead>
                  <TableHead>Dialogue</TableHead>
                  <TableHead>Duration</TableHead>
                  <TableHead className="text-right">Completed</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {settled.map((group) => (
                  <TableRow key={group.key}>
                    <TableCell>
                      <Link href={fleetHref(group.key, scope)} className="block max-w-[280px]">
                        <span className="block truncate text-sm font-medium underline-offset-4 hover:underline" title={group.title}>
                          {group.title}
                        </span>
                        <span className="font-mono text-[11px] text-muted-foreground">{shortFleetKey(group.key)}</span>
                      </Link>
                    </TableCell>
                    <TableCell>
                      <div className="flex items-center gap-2">
                        {group.outcome ? (
                          <StatusPill tone={outcomeTone(group.outcome)}>{group.outcome}</StatusPill>
                        ) : null}
                        {group.successRate !== undefined && group.successRate < 1 ? (
                          <span className="text-xs text-muted-foreground">{Math.round(group.successRate * 100)}% ok</span>
                        ) : null}
                      </div>
                    </TableCell>
                    <TableCell>
                      <FleetVerificationBadge
                        verification={group.fleetVerification}
                        pendingExecutorCount={awaitingVerifierOutputCount(group.lanes)}
                      />
                    </TableCell>
                    <TableCell>
                      <div className="flex flex-wrap gap-1">
                        {statusSummary(group).map(({ status, count }) => (
                          <span key={status} className="text-xs text-muted-foreground">
                            {count} {laneStatusLabel(status)}
                          </span>
                        ))}
                      </div>
                    </TableCell>
                    <TableCell className="text-xs text-muted-foreground">
                      {group.answeredQuestions + group.expiredQuestions + group.guidanceCount > 0 ? (
                        <>
                          {group.answeredQuestions} answered
                          {group.expiredQuestions > 0 ? ` · ${group.expiredQuestions} expired` : ""}
                          {group.guidanceCount > 0 ? ` · ${group.guidanceCount} guidance` : ""}
                        </>
                      ) : (
                        "—"
                      )}
                    </TableCell>
                    <TableCell className="text-xs text-muted-foreground">{formatDuration(group.durationMs)}</TableCell>
                    <TableCell className="text-right text-xs text-muted-foreground">{formatWhen(group.completedAt)}</TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </CardContent>
        </Card>
      )}
    </>
  );
}
