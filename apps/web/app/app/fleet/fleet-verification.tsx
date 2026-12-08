import type { FleetGroup, FleetJoinVerification, FleetLane } from "@serai/core";
import { Badge } from "@/components/ui/badge";
import { StatusPill, type StatusPillTone } from "@/components/ui-bits/status-pill";

function shortTaskId(id: string): string {
  return id.slice(0, 8);
}

function awaitingVerifierOutput(lane: FleetLane): boolean {
  return lane.externalVerifierRequired === true && lane.readOnly === false && lane.status !== "succeeded" && !lane.terminal;
}

export function awaitingVerifierOutputCount(lanes: readonly FleetLane[]): number {
  return lanes.filter(awaitingVerifierOutput).length;
}

function verificationTone(verification: FleetJoinVerification, pendingExecutorCount = 0): StatusPillTone {
  if (verification.rejectedVerifierTaskIds.length > 0) return "destructive";
  if (verification.verificationNotPassedTaskIds.length > 0) return "destructive";
  if (verification.unanchoredVerifierTaskIds.length > 0) return "pending";
  if (verification.required && !verification.ready) return "pending";
  if (verification.required && verification.ready) return "committed";
  if (pendingExecutorCount > 0) return "pending";
  return "idle";
}

function verificationLabel(verification: FleetJoinVerification, pendingExecutorCount = 0): string {
  if (verification.rejectedVerifierTaskIds.length > 0) return "verifier rejected";
  // Outranks every approval: a failed or blocked verification is never "ready" (issue #189).
  if (verification.verificationNotPassedTaskIds.length > 0) return "verification not passed";
  if (verification.unanchoredVerifierTaskIds.length > 0) return "verifier unanchored";
  if (verification.required && !verification.ready) return "verifier pending";
  if (verification.required && verification.ready) return "verifier ready";
  if (pendingExecutorCount > 0) return "executor pending";
  return "verifier idle";
}

export function FleetVerificationBadge({
  verification,
  pendingExecutorCount = 0
}: {
  verification?: FleetJoinVerification;
  pendingExecutorCount?: number;
}) {
  if (!verification) return null;
  return (
    <StatusPill tone={verificationTone(verification, pendingExecutorCount)} withDot={verification.required || pendingExecutorCount > 0}>
      {verificationLabel(verification, pendingExecutorCount)}
    </StatusPill>
  );
}

export function FleetLaneBadges({ lane }: { lane: FleetLane }) {
  if (!lane.laneRole && !lane.fleetCategory && lane.readOnly === undefined && !lane.externalVerifierRequired) {
    return null;
  }
  return (
    <div className="mt-1 flex flex-wrap gap-1">
      {lane.laneRole ? (
        <Badge variant="outline" className="font-mono text-[10px]">
          {lane.laneRole}
        </Badge>
      ) : null}
      {lane.fleetCategory ? (
        <Badge variant="outline" className="font-mono text-[10px]">
          {lane.fleetCategory}
        </Badge>
      ) : null}
      {lane.readOnly === true ? (
        <StatusPill tone="read">read-only</StatusPill>
      ) : lane.readOnly === false ? (
        <StatusPill tone="write">write lane</StatusPill>
      ) : null}
      {lane.externalVerifierRequired ? (
        <StatusPill tone="pending">{awaitingVerifierOutput(lane) ? "verifier after success" : "needs verifier"}</StatusPill>
      ) : null}
    </div>
  );
}

export function FleetVerificationPanel({ group }: { group: FleetGroup }) {
  const verification = group.fleetVerification;
  if (!verification) return null;
  const independence = verification.independence;
  const pendingExecutorCount = awaitingVerifierOutputCount(group.lanes);
  const executorReviewCopy =
    verification.requiredExecutorTaskIds.length > 0
      ? `${verification.requiredExecutorTaskIds.length} executor lane${verification.requiredExecutorTaskIds.length === 1 ? "" : "s"} require review evidence`
      : pendingExecutorCount > 0
      ? `${pendingExecutorCount} executor lane${pendingExecutorCount === 1 ? "" : "s"} awaiting output before review evidence`
      : "0 executor lanes require review evidence";
  const notes = verification.notes.slice(0, 2);
  return (
    <div className="mb-4 rounded-md border border-border bg-muted/30 p-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="space-y-1">
          <div className="text-xs font-medium text-foreground">External verifier gate</div>
          <div className="text-xs text-muted-foreground">{executorReviewCopy}</div>
        </div>
        <FleetVerificationBadge verification={verification} pendingExecutorCount={pendingExecutorCount} />
      </div>

      <div className="mt-3 grid gap-2 text-xs text-muted-foreground sm:grid-cols-5">
        <div>
          <span className="font-medium text-foreground">Approved</span>
          <div className="font-mono">
            {verification.approvedVerifierTaskIds.length > 0
              ? verification.approvedVerifierTaskIds.map(shortTaskId).join(", ")
              : "none"}
          </div>
        </div>
        <div>
          <span className="font-medium text-foreground">Unverified</span>
          <div className="font-mono">
            {verification.unverifiedExecutorTaskIds.length > 0
              ? verification.unverifiedExecutorTaskIds.map(shortTaskId).join(", ")
              : "none"}
          </div>
        </div>
        <div>
          <span className="font-medium text-foreground">Unanchored</span>
          <div className="font-mono">
            {verification.unanchoredVerifierTaskIds.length > 0
              ? verification.unanchoredVerifierTaskIds.map(shortTaskId).join(", ")
              : "none"}
          </div>
        </div>
        <div>
          <span className="font-medium text-foreground">Rejected</span>
          <div className="font-mono">
            {verification.rejectedVerifierTaskIds.length > 0
              ? verification.rejectedVerifierTaskIds.map(shortTaskId).join(", ")
              : "none"}
          </div>
        </div>
        <div>
          <span className="font-medium text-foreground">Not passed</span>
          <div className="font-mono">
            {verification.verificationNotPassedTaskIds.length > 0
              ? verification.verificationNotPassedTaskIds.map(shortTaskId).join(", ")
              : "none"}
          </div>
        </div>
      </div>

      {independence ? (
        <div className="mt-3 border-t border-border pt-3 text-xs text-muted-foreground">
          <div className="font-medium text-foreground">Reviewer independence (advisory; does not change readiness)</div>
          <div className="mt-2 grid gap-2 sm:grid-cols-3">
            {([
              ["Same actor", independence.sameActorVerifierTaskIds],
              ["Same owner", independence.sameOwnerVerifierTaskIds],
              ["Owner unresolved", independence.ownerUnresolvedTaskIds]
            ] as const).map(([label, taskIds]) => (
              <div key={label}>
                <span>{label}</span>
                <div className="font-mono">{taskIds.length > 0 ? taskIds.map(shortTaskId).join(", ") : "none"}</div>
              </div>
            ))}
          </div>
        </div>
      ) : null}

      {notes.length > 0 ? (
        <ul className="mt-3 space-y-1 text-xs text-muted-foreground">
          {notes.map((note) => (
            <li key={note}>{note}</li>
          ))}
        </ul>
      ) : null}
    </div>
  );
}
