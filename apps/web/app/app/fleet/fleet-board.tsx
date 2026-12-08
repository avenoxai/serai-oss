import Link from "next/link";
import { Layers, MessageCircleQuestion, Radio, TimerOff } from "lucide-react";
import type { FleetGroup, FleetOverview } from "@serai/core";
import { Badge } from "@/components/ui/badge";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { AgentIcon } from "@/components/ui-bits/agent-icon";
import { EmptyState } from "@/components/ui-bits/empty-state";
import { StatTile } from "@/components/ui-bits/stat-tile";
import { StatusPill } from "@/components/ui-bits/status-pill";
import {
  adapterLabel,
  fleetHref,
  formatWhen,
  laneStatusLabel,
  laneStatusTone,
  shortFleetKey
} from "./fleet-format";
import {
  awaitingVerifierOutputCount,
  FleetLaneBadges,
  FleetVerificationBadge,
  FleetVerificationPanel
} from "./fleet-verification";

function LaneClaims({ claims }: { claims: string[] }) {
  if (claims.length === 0) return <span className="text-xs text-muted-foreground">—</span>;
  const shown = claims.slice(0, 2);
  return (
    <div className="max-w-[220px] space-y-0.5">
      {shown.map((claim) => (
        <div key={claim} className="truncate font-mono text-[11px] text-muted-foreground" title={claim}>
          {claim}
        </div>
      ))}
      {claims.length > shown.length ? (
        <div className="text-[11px] text-muted-foreground">+{claims.length - shown.length} more</div>
      ) : null}
    </div>
  );
}

function FleetCard({
  group,
  quietAfterMinutes,
  scope
}: {
  group: FleetGroup;
  quietAfterMinutes: number;
  scope?: { workspaceId?: string | null; projectId?: string | null };
}) {
  return (
    <Card>
      <CardHeader className="flex flex-row flex-wrap items-center justify-between gap-3">
        <div className="min-w-0 space-y-1">
          <CardTitle className="truncate text-base">{group.title}</CardTitle>
          <div className="flex flex-wrap items-center gap-2 text-[11px] text-muted-foreground">
            <span className="font-mono">{shortFleetKey(group.key)}</span>
            <span>· {group.laneCount} lane{group.laneCount === 1 ? "" : "s"}</span>
            <span>· started {formatWhen(group.startedAt)}</span>
            {group.adapters.map((adapter) => (
              <Badge key={adapter} variant="outline" className="font-mono text-[10px]">
                {adapter}
              </Badge>
            ))}
          </div>
        </div>
        <div className="flex items-center gap-2">
          <FleetVerificationBadge
            verification={group.fleetVerification}
            pendingExecutorCount={awaitingVerifierOutputCount(group.lanes)}
          />
          {group.pendingQuestions > 0 ? (
            <StatusPill tone="pending" withDot>
              {group.pendingQuestions} open question{group.pendingQuestions === 1 ? "" : "s"}
            </StatusPill>
          ) : null}
          {group.quietLanes > 0 ? (
            <StatusPill tone="external">{group.quietLanes} quiet</StatusPill>
          ) : null}
          <StatusPill tone="live" withDot>
            live
          </StatusPill>
          <Link href={fleetHref(group.key, scope)} className="text-xs font-medium text-muted-foreground underline-offset-4 hover:text-foreground hover:underline">
            Details
          </Link>
        </div>
      </CardHeader>
      <CardContent>
        <FleetVerificationPanel group={group} />
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>Status</TableHead>
              <TableHead>Lane</TableHead>
              <TableHead>Tier</TableHead>
              <TableHead>Claims</TableHead>
              <TableHead>Dialogue</TableHead>
              <TableHead className="text-right">Activity</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {group.lanes.map((lane) => {
              const quiet = !lane.terminal && (lane.quietMinutes ?? 0) >= quietAfterMinutes;
              return (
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
                        <div className="max-w-[280px] truncate text-sm font-medium" title={lane.title}>
                          {lane.title}
                        </div>
                        {lane.error ? (
                          <div className="max-w-[280px] truncate text-xs text-rose-600 dark:text-rose-400" title={lane.error}>
                            {lane.error}
                          </div>
                        ) : null}
                        <FleetLaneBadges lane={lane} />
                      </div>
                    </div>
                  </TableCell>
                  <TableCell className="font-mono text-xs">
                    {lane.providerAdapter ? adapterLabel(lane.providerAdapter) : "—"}
                  </TableCell>
                  <TableCell>
                    <LaneClaims claims={lane.laneClaims} />
                  </TableCell>
                  <TableCell>
                    {lane.pendingQuestions > 0 ? (
                      <StatusPill tone="pending" withDot>
                        {lane.pendingQuestions} open
                      </StatusPill>
                    ) : lane.answeredQuestions + lane.guidanceCount > 0 ? (
                      <span className="text-xs text-muted-foreground">
                        {lane.answeredQuestions} answered
                        {lane.guidanceCount > 0 ? ` · ${lane.guidanceCount} guidance` : ""}
                      </span>
                    ) : (
                      <span className="text-xs text-muted-foreground">—</span>
                    )}
                  </TableCell>
                  <TableCell className="text-right text-xs">
                    {lane.terminal ? (
                      <span className="text-muted-foreground">{formatWhen(lane.completedAt)}</span>
                    ) : (
                      <span className={quiet ? "font-medium text-amber-600 dark:text-amber-400" : "text-muted-foreground"}>
                        {lane.quietMinutes ?? 0}m quiet
                      </span>
                    )}
                  </TableCell>
                </TableRow>
              );
            })}
          </TableBody>
        </Table>
      </CardContent>
    </Card>
  );
}

// The live half of the Fleet surface: every fleet with at least one non-terminal
// lane, most recently active first.
export function FleetBoard({
  overview,
  scope
}: {
  overview: FleetOverview;
  scope?: { workspaceId?: string | null; projectId?: string | null };
}) {
  const { stats } = overview;
  return (
    <>
      <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-4">
        <StatTile
          icon={Layers}
          label="Active fleets"
          value={String(stats.activeFleets)}
          caption={`${stats.totalFleets} total in scope`}
        />
        <StatTile
          icon={Radio}
          label="Live lanes"
          value={String(stats.liveLanes)}
          caption={`${stats.totalLanes} lanes overall`}
        />
        <StatTile
          icon={MessageCircleQuestion}
          label="Open questions"
          value={String(stats.pendingQuestions)}
          caption="Waiting on an answer"
        />
        <StatTile
          icon={TimerOff}
          label="Quiet lanes"
          value={String(stats.quietLanes)}
          caption={`Silent ≥ ${overview.quietAfterMinutes}m`}
        />
      </div>

      {overview.active.length === 0 ? (
        <EmptyState
          icon={Layers}
          title="No live fleets"
          description={
            <>
              Delegate work to spin one up: <code className="font-mono text-xs">hub delegate</code> for a single
              lane, <code className="font-mono text-xs">hub delegate-batch</code> for a fan-out.
            </>
          }
        />
      ) : (
        <div className="space-y-4">
          {overview.active.map((group) => (
            <FleetCard key={group.key} group={group} quietAfterMinutes={overview.quietAfterMinutes} scope={scope} />
          ))}
        </div>
      )}
    </>
  );
}
