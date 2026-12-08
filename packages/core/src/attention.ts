import { isHostExecutionTicketApproval } from "./approvals.js";
import { computeFleetHygiene, DEFAULT_FLEET_STALE_HOURS } from "./fleet.js";
import { isoInstantToEpochMs, isoInstantToEpochNanos } from "./iso-instant.js";
import { evaluateAutonomousSkillPromotion } from "./skill-promotion-policy.js";
import { resolveToolBindingReadiness } from "./context/tools.js";
import type { HubDataset, UUID } from "./types.js";

export interface AttentionItem {
  id: string;
  workspaceId: string;
  projectId?: string;
  domain: "approval" | "delegation-question" | "task" | "fleet" | "credential" | "schedule" | "scratchpad" | "skill-candidate" | "sync";
  title: string;
  why: string;
  urgency: "now" | "today" | "soon";
  ageMs: number;
  consequence: string;
  action: { label: string; command?: string; href?: string };
  sourceRef: { kind: string; id: string };
}

export interface AttentionScope {
  workspaceId: UUID;
  projectId?: UUID;
  now?: string;
  fleetStaleHours?: number;
}

export interface AttentionStore {
  snapshot(): HubDataset;
}

export { rankAttentionItems, type AttentionUrgencyInput } from "./attention-order.js";
import { rankAttentionItems } from "./attention-order.js";

function inScope(
  resource: { workspaceId: UUID; projectId?: UUID; scope?: string },
  scope: Pick<AttentionScope, "workspaceId" | "projectId">
): boolean {
  if (resource.workspaceId !== scope.workspaceId) return false;
  if (!scope.projectId) return !resource.projectId || resource.scope === "global";
  return !resource.projectId || resource.scope === "global" || resource.projectId === scope.projectId;
}

// The board clock and every row's source time are read through the strict instant parser, the same
// reading the overdue-schedule selection uses. A looser reading relocates an impossible date (February 30
// becomes March 2nd) and reads a zone-less string in the host's timezone, so an age would differ from one
// machine to the next.
//
// The injected clock alone may omit its zone, which the schedule selection already tolerates by falling
// back to its string order; such a clock is read as UTC, never as host-local time. Everything else the
// strict parser refuses is refused here.
function parseClock(value: string, field: string): number {
  const parsed = isoInstantToEpochMs(value) ?? isoInstantToEpochMs(`${value}Z`);
  if (parsed === null) throw new Error(`Attention ${field} must be an ISO timestamp; got ${value}.`);
  return parsed;
}

// A source time that is not a strict instant has no age to measure: 0, as an unparseable one always had.
function ageMs(value: string, nowMs: number): number {
  const parsed = isoInstantToEpochMs(value);
  return parsed === null ? 0 : Math.max(0, nowMs - parsed);
}

function item(
  scope: AttentionScope,
  nowMs: number,
  input: Omit<AttentionItem, "id" | "workspaceId" | "projectId" | "ageMs"> & { sourceAt: string }
): AttentionItem {
  return {
    id: `${input.domain}:${input.sourceRef.id}`,
    workspaceId: scope.workspaceId,
    projectId: scope.projectId,
    domain: input.domain,
    title: input.title,
    why: input.why,
    urgency: input.urgency,
    ageMs: ageMs(input.sourceAt, nowMs),
    consequence: input.consequence,
    action: input.action,
    sourceRef: input.sourceRef
  };
}

// How many cadence ticks an active schedule is behind; 0 means it is not overdue. The selection and the
// count read nextRunAt ONCE, through the strict instant parser, so a row can never be selected by one
// reading and counted by another. nextRunAt is stored as supplied, so an older row can carry an offset
// ("+03:00"): strict instants are ordered and counted by the instant. A value that is not a strict instant
// (no zone, a month name, garbage) keeps the string compare the selection always had, and an overdue one
// counts as a single tick: there is no instant to measure a cadence from, and a host-timezone or
// engine-specific reading of it would make the board differ from one machine to the next.
function overdueScheduleTicks(nextRunAt: string, intervalMinutes: number | undefined, now: string): number {
  const due = isoInstantToEpochNanos(nextRunAt);
  const clock = isoInstantToEpochNanos(now);
  if (due === null || clock === null) return nextRunAt <= now ? 1 : 0;
  if (due > clock) return 0;
  if (!intervalMinutes || !Number.isFinite(intervalMinutes) || intervalMinutes <= 0) return 1;
  // The largest doubles are integers, so a stored interval can overflow once scaled to milliseconds. One
  // that long cannot have elapsed twice; one too short to measure has no cadence to count.
  const intervalMs = Math.round(intervalMinutes * 60_000);
  if (!Number.isFinite(intervalMs) || intervalMs <= 0) return 1;
  const intervalNanos = BigInt(intervalMs) * 1_000_000n;
  return Number((clock - due) / intervalNanos) + 1;
}

/**
 * Cheap situation-board projection over the caller's already-hydrated store snapshot.
 * It performs no refreshes, writes, or local-process inspection.
 */
export async function buildAttentionItems(store: AttentionStore, scope: AttentionScope): Promise<AttentionItem[]> {
  if (!scope.workspaceId) throw new Error("Attention scope.workspaceId is required.");
  const now = scope.now ?? new Date().toISOString();
  const nowMs = parseClock(now, "scope.now");
  const dataset = store.snapshot();
  const items: AttentionItem[] = [];

  for (const approval of dataset.approvals.filter(
    (row) => row.status === "pending" && inScope(row, scope) && !isHostExecutionTicketApproval(row)
  )) {
    items.push(item(scope, nowMs, {
      domain: "approval",
      title: `Approval required: ${approval.toolName}`,
      why: approval.reason || "A governed action is waiting for an operator decision.",
      urgency: "now",
      sourceAt: approval.requestedAt,
      consequence: "The requested action remains blocked until this approval is decided.",
      action: { label: "Review approval", href: `/app/approvals?approvalId=${encodeURIComponent(approval.id)}` },
      sourceRef: { kind: "approval-request", id: approval.id }
    }));
  }

  for (const message of dataset.delegationMessages.filter(
    (row) => row.kind === "question" && row.status === "pending" && inScope(row, scope)
  )) {
    items.push(item(scope, nowMs, {
      domain: "delegation-question",
      title: "Delegate needs a decision",
      why: message.body || "A delegated lane is waiting on an operator answer.",
      urgency: "now",
      sourceAt: message.createdAt,
      consequence: message.proposedDefault
        ? `The lane will take its proposed default when the question TTL expires.`
        : "The lane cannot make an informed decision without operator input.",
      action: { label: "Answer question", href: `/app/agents?taskId=${encodeURIComponent(message.taskId)}` },
      sourceRef: { kind: "delegation-message", id: message.id }
    }));
  }

  for (const task of dataset.workflowTasks.filter(
    (row) => row.kind !== "delegation" && !["cancelled", "succeeded", "failed"].includes(row.status) && inScope(row, scope)
  )) {
    items.push(item(scope, nowMs, {
      domain: "task",
      title: task.title,
      why: task.status === "blocked"
        ? task.error || "This workflow task is blocked."
        : `This workflow task is still ${task.status.replaceAll("_", " ")}.`,
      urgency: task.status === "blocked" || task.status === "waiting_approval" ? "now" : "today",
      sourceAt: task.updatedAt,
      consequence: "The workflow cannot settle while this task remains open.",
      action: { label: "Open task", href: `/app/agents?taskId=${encodeURIComponent(task.id)}` },
      sourceRef: { kind: "workflow-task", id: task.id }
    }));
  }

  const fleetHygiene = computeFleetHygiene({
    workspaceId: scope.workspaceId,
    projectId: scope.projectId,
    tasks: dataset.workflowTasks,
    messages: dataset.delegationMessages,
    runs: dataset.runs,
    now,
    staleHours: scope.fleetStaleHours ?? DEFAULT_FLEET_STALE_HOURS
  });
  for (const candidate of fleetHygiene.candidates.filter((row) => row.kind !== "expired-question")) {
    items.push(item(scope, nowMs, {
      domain: "fleet",
      title: candidate.title ?? "Stale fleet work",
      why: candidate.reason,
      urgency: "now",
      sourceAt: new Date(nowMs - candidate.ageHours * 3_600_000).toISOString(),
      consequence: "Unsettled fleet state can hide failed or abandoned lane work.",
      action: {
        label: "Inspect fleet",
        href: `/app/agents?${candidate.taskId ? `taskId=${encodeURIComponent(candidate.taskId)}` : `runId=${encodeURIComponent(candidate.runId ?? candidate.id)}`}`
      },
      sourceRef: { kind: candidate.kind, id: candidate.id }
    }));
  }

  for (const binding of dataset.projectToolBindings.filter((row) => inScope(row, scope))) {
    const tool = dataset.tools.find((row) => row.id === binding.toolId && inScope(row, scope));
    const readiness = tool ? resolveToolBindingReadiness(dataset, tool) : undefined;
    if (binding.status !== "needs_credentials" && readiness?.status !== "needs_credentials") continue;
    items.push(item(scope, nowMs, {
      domain: "credential",
      title: `Credentials required: ${binding.toolSlug}`,
      why: readiness?.reason ?? "The project tool binding is missing required credentials.",
      urgency: "today",
      sourceAt: binding.boundAt,
      consequence: "Calls to this bound tool will remain unavailable.",
      action: { label: "Connect credentials", href: `/app/tools?bindingId=${encodeURIComponent(binding.id)}` },
      sourceRef: { kind: "project-tool-binding", id: binding.id }
    }));
  }

  for (const schedule of dataset.workflowSchedules) {
    if (schedule.status !== "active" || !inScope(schedule, scope)) continue;
    const missedTicks = overdueScheduleTicks(schedule.nextRunAt, schedule.intervalMinutes, now);
    if (missedTicks === 0) continue;
    items.push(item(scope, nowMs, {
      domain: "schedule",
      title: `Overdue schedule: ${schedule.name}`,
      why: `The schedule is ${missedTicks} cadence tick${missedTicks === 1 ? "" : "s"} overdue.`,
      urgency: missedTicks >= 3 ? "now" : "today",
      sourceAt: schedule.nextRunAt,
      consequence: "Scheduled work is not being materialized at its configured cadence.",
      action: { label: "Inspect schedule", href: `/app/schedules?scheduleId=${encodeURIComponent(schedule.id)}` },
      sourceRef: { kind: "workflow-schedule", id: schedule.id }
    }));
  }

  for (const note of dataset.scratchpadNotes.filter((row) =>
    row.status === "open"
      && row.duplicateOfId === undefined
      && (row.severity === "high" || (row.occurrenceCount ?? 1) >= 3)
      && inScope(row, scope)
  )) {
    const highSeverity = note.severity === "high";
    const occurrenceCount = note.occurrenceCount ?? 1;
    const reporterSurfaces = note.reporterSurfaces?.length ? note.reporterSurfaces : [note.surface];
    const reporterSurfaceCount = new Set(reporterSurfaces).size;
    items.push(item(scope, nowMs, {
      domain: "scratchpad",
      title: note.title,
      why: highSeverity
        ? note.body || "A high-severity scratchpad finding remains open."
        : `Reported ${occurrenceCount} times across ${reporterSurfaceCount} surface${reporterSurfaceCount === 1 ? "" : "s"}.`,
      urgency: highSeverity ? "today" : "soon",
      sourceAt: note.createdAt,
      consequence: highSeverity
        ? "A reproduced high-severity operator or agent problem remains unresolved."
        : "Repeated operator or agent friction remains unresolved and may continue recurring.",
      action: { label: "Triage finding", href: `/app/scratchpad?noteId=${encodeURIComponent(note.id)}` },
      sourceRef: { kind: "scratchpad-note", id: note.id }
    }));
  }

  for (const candidate of dataset.skills.filter((row) => {
    if (!inScope(row, scope) || row.status === "active") return false;
    if (row.status === "approved") return true;
    if (row.status !== "candidate") return false;
    return evaluateAutonomousSkillPromotion({ dataset, candidate: row, mode: "auto_bounded" }).allowed;
  })) {
    items.push(item(scope, nowMs, {
      domain: "skill-candidate",
      title: `Skill ready to promote: ${candidate.name}`,
      why: "The candidate has cleared the promotion evidence bar but is not active.",
      urgency: "today",
      sourceAt: candidate.updatedAt,
      consequence: "Agents cannot benefit from this proven workflow until it is promoted.",
      action: { label: "Review candidate", href: `/app/skills?candidateId=${encodeURIComponent(candidate.id)}` },
      sourceRef: { kind: "skill-candidate", id: candidate.id }
    }));
  }

  for (const sync of dataset.skillSyncStates.filter((row) => row.status === "conflict" && inScope(row, scope))) {
    items.push(item(scope, nowMs, {
      domain: "sync",
      title: `Sync conflict: ${sync.slug}`,
      why: "Local and hub skill revisions conflict and cannot be reconciled automatically.",
      urgency: "now",
      sourceAt: sync.updatedAt,
      consequence: "Different agent surfaces may load divergent skill instructions.",
      action: { label: "Resolve sync", href: `/app/skills?stateId=${encodeURIComponent(sync.id)}` },
      sourceRef: { kind: "skill-sync-state", id: sync.id }
    }));
  }

  return rankAttentionItems(items, now);
}
