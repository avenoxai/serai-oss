import { Activity, AlarmClockOff, CircleDashed, MessageCircleOff, Sparkles } from "lucide-react";
import type { FleetHygieneReport } from "@serai/core";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { EmptyState } from "@/components/ui-bits/empty-state";
import { StatTile } from "@/components/ui-bits/stat-tile";
import { StatusPill, type StatusPillTone } from "@/components/ui-bits/status-pill";
import type { FleetReapPreview } from "@/lib/dao/fleet";
import { FleetReapButton } from "./fleet-reap-button";

const CANDIDATE_TONE: Record<string, StatusPillTone> = {
  "stale-run": "pending",
  "stuck-lane": "external",
  "orphan-lane": "destructive",
  "expired-question": "idle"
};

// The optimization half of the Fleet surface: what is accumulating, what is
// stale, and the one real cleanup action — the core run reaper — behind a
// dry-run-first, write-gated button.
export function FleetHygiene({
  hygiene,
  reapPreview,
  staleHours,
  scope
}: {
  hygiene: FleetHygieneReport;
  reapPreview: FleetReapPreview;
  staleHours: number;
  scope?: { workspaceId?: string | null; projectId?: string | null };
}) {
  const { totals } = hygiene;
  const staleLanes = hygiene.candidates.filter(
    (candidate) => candidate.kind === "stuck-lane" || candidate.kind === "orphan-lane"
  ).length;

  return (
    <>
      <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-5">
        <StatTile
          icon={CircleDashed}
          label="Open runs"
          value={String(totals.openRuns)}
          caption={`${totals.runs} runs in scope`}
        />
        <StatTile
          icon={Sparkles}
          label="Reapable now"
          value={String(reapPreview.reapable)}
          caption={`dry-run over ${reapPreview.scanned} open run${reapPreview.scanned === 1 ? "" : "s"}`}
        />
        <StatTile
          icon={AlarmClockOff}
          label="Stale lanes"
          value={String(staleLanes)}
          caption={`Quiet ≥ ${hygiene.staleHours}h or orphaned`}
        />
        <StatTile
          icon={MessageCircleOff}
          label="Expired questions"
          value={String(totals.expiredPendingQuestions)}
          caption="TTL passed, still pending"
        />
        <StatTile
          icon={Activity}
          label="Recorded events"
          value={totals.recordedEvents.toLocaleString("en")}
          caption="Sum of run event sequences"
        />
      </div>

      <Card>
        <CardHeader className="flex flex-row flex-wrap items-center justify-between gap-3">
          <div className="space-y-1">
            <CardTitle className="text-base">Run reaper</CardTitle>
            <p className="text-sm text-muted-foreground">
              Settles open runs whose lanes are all terminal and cancels runs with no live lane that have been
              quiet for {staleHours}h+. Dry-run first; applying requires an editor seat and writes receipts.
            </p>
          </div>
          <FleetReapButton reapable={reapPreview.reapable} staleHours={staleHours} scope={scope} />
        </CardHeader>
      </Card>

      {hygiene.candidates.length === 0 ? (
        <EmptyState
          icon={Sparkles}
          title="Nothing stale"
          description="Every run is settled or actively worked, no lane is orphaned, and no question outlived its TTL."
        />
      ) : (
        <Card>
          <CardHeader>
            <CardTitle className="text-base">Cleanup candidates</CardTitle>
          </CardHeader>
          <CardContent>
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Kind</TableHead>
                  <TableHead>Target</TableHead>
                  <TableHead>Reason</TableHead>
                  <TableHead className="text-right">Age</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {hygiene.candidates.map((candidate) => (
                  <TableRow key={`${candidate.kind}-${candidate.id}`}>
                    <TableCell>
                      <StatusPill tone={CANDIDATE_TONE[candidate.kind] ?? "neutral"}>{candidate.kind}</StatusPill>
                    </TableCell>
                    <TableCell>
                      <div className="max-w-[320px] truncate text-sm font-medium" title={candidate.title}>
                        {candidate.title ?? "Untitled"}
                      </div>
                      <div className="font-mono text-[11px] text-muted-foreground">{candidate.id}</div>
                    </TableCell>
                    <TableCell className="max-w-[360px] text-xs text-muted-foreground">{candidate.reason}</TableCell>
                    <TableCell className="text-right text-xs text-muted-foreground">{candidate.ageHours}h</TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </CardContent>
        </Card>
      )}

      {hygiene.heaviestRuns.length > 0 ? (
        <Card>
          <CardHeader>
            <CardTitle className="text-base">Heaviest runs</CardTitle>
          </CardHeader>
          <CardContent>
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Run</TableHead>
                  <TableHead>Status</TableHead>
                  <TableHead className="text-right">Events</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {hygiene.heaviestRuns.map((run) => (
                  <TableRow key={run.runId}>
                    <TableCell>
                      <div className="max-w-[320px] truncate text-sm font-medium" title={run.title}>
                        {run.title ?? "Untitled run"}
                      </div>
                      <div className="font-mono text-[11px] text-muted-foreground">{run.runId}</div>
                    </TableCell>
                    <TableCell>
                      <StatusPill tone={run.status === "running" ? "live" : run.status === "failed" ? "destructive" : "idle"}>
                        {run.status}
                      </StatusPill>
                    </TableCell>
                    <TableCell className="text-right font-mono text-xs">{run.eventCount.toLocaleString("en")}</TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </CardContent>
        </Card>
      ) : null}
    </>
  );
}
