import { isIsoInstant, isoInstantToEpochMs } from "../iso-instant.js";
import { buildSafeEnvelope } from "../safe-envelope.js";
import type { AgentSurface, HubDataset, ToolCallReceipt, UUID, WorkflowSchedule } from "../types.js";
import { classifyWorkflowLeaseClaim } from "./workflow-lease-claim.js";

/** The claim decision reads these three collections; it cannot consult another capability. */
export type WorkflowScheduleRunDataset = Pick<HubDataset, "workflowSchedules" | "workflowTasks" | "receipts">;

export interface RunWorkflowScheduleInput {
  workspaceId: UUID;
  projectId?: UUID;
  actorId: UUID;
  surface: AgentSurface;
  scheduleId: UUID;
  dueAt?: string;
  idempotencyKey?: string;
  /**
   * Trusted runtime configuration supplied by the HOST process, never by request input.
   *
   * Core never reads `process.env` (see harness-enforcement.ts), so the only way a scheduled
   * janitor can reach the four SQL-global lifecycle steps is for the host runtime that owns the
   * ticker to read `SERAI_SYSTEM_MAINTENANCE_ACTOR_ID` and pass it here. It names an actor, not a
   * permission: elevation still requires the schedule row itself to belong to that actor
   * (`scheduleSystemMaintenanceAuthority`), and the authorityId is always derived, never accepted.
   * Absent or non-matching, every janitor run stays on `tenant-lifecycle`.
   */
  trustedSystemMaintenanceActorId?: UUID;
  now?: string;
}

type ScheduleTask = NonNullable<HubDataset["workflowTasks"]>[number];

export type WorkflowScheduleRunPlan =
  | { kind: "skipped"; schedule: WorkflowSchedule; existing?: boolean }
  | { kind: "existing"; schedule: WorkflowSchedule; task: ScheduleTask; receipt: ToolCallReceipt }
  | { kind: "missing-receipt"; schedule: WorkflowSchedule; task: ScheduleTask }
  | {
      kind: "claim";
      schedule: WorkflowSchedule;
      claimedSchedule: WorkflowSchedule;
      key: string;
      now: string;
      claimToken: string;
      claimLeaseExpiresAt: string;
    };

/** Hosts supply clock and entropy as data. Neither is acquired by a passive decision. */
export interface WorkflowScheduleRunFacts {
  now: string;
  claimToken: string;
}

type ScheduleRunPreparation =
  | { kind: "ready"; schedule: WorkflowSchedule }
  | Extract<WorkflowScheduleRunPlan, { kind: "skipped" }>;

function sameProject(left?: UUID, right?: UUID): boolean {
  return (left ?? "") === (right ?? "");
}

function inExecutionScope(schedule: WorkflowSchedule, input: { workspaceId: UUID; projectId?: UUID }): boolean {
  return schedule.workspaceId === input.workspaceId && sameProject(schedule.projectId, input.projectId);
}

function scheduleClaimActive(schedule: WorkflowSchedule, nowMs: number): boolean {
  // Same classifier as the public lease readout: a partial claim or a clock behind the row's own
  // update is unresolved, and planning refuses it instead of treating it as free to reclaim.
  const state = classifyWorkflowLeaseClaim(schedule, nowMs);
  if (state === "invalid" || state === "clock-before-state") {
    throw new Error(`Workflow schedule ${schedule.id} lease is unresolved (${state}); inspect it before reclaiming.`);
  }
  return state === "active";
}

function scheduleKey(input: RunWorkflowScheduleInput, schedule: WorkflowSchedule): string {
  return input.idempotencyKey ?? `schedule:${schedule.id}:${input.dueAt ?? input.now ?? schedule.nextRunAt}`;
}

/** @internal Shared preflight preserves the legacy wrapper's lazy clock acquisition. */
export function prepareWorkflowScheduleRun(dataset: WorkflowScheduleRunDataset, input: RunWorkflowScheduleInput): ScheduleRunPreparation {
  // Every run-now backend plans here first; a clock that is not a strict instant would otherwise be
  // written into the row (updatedAt, lastRunAt, the claim lease) and compared as a string by the sweep.
  // Same rule as nextRunAt and the sweep clock: Date.parse also accepts "10/05/2026" and "Dec 2026".
  if (input.now !== undefined && !isIsoInstant(input.now)) {
    throw new Error(`Workflow schedule run now must be an ISO timestamp; got ${JSON.stringify(input.now)}.`);
  }
  const schedule = (dataset.workflowSchedules ?? []).find((item) => item.id === input.scheduleId && inExecutionScope(item, input));
  // dueAt becomes the idempotency key, claimDueAt and activeRunClaim.dueAt, and the run-now guards compare
  // it to nextRunAt; hold it to the same strict instant. The one exception is the row's own stored
  // nextRunAt, which the due sweeps replay as dueAt: a row written before nextRunAt was validated can
  // carry a value that is not strict, and refusing it here would stop that schedule from ever running
  // again. Planning writes nothing, so a refusal after the lookup still leaves the store untouched.
  if (input.dueAt !== undefined && input.dueAt !== schedule?.nextRunAt && !isIsoInstant(input.dueAt)) {
    throw new Error(`Workflow schedule run dueAt must be an ISO timestamp; got ${JSON.stringify(input.dueAt)}.`);
  }
  if (!schedule) throw new Error(`Workflow schedule ${input.scheduleId} not found in scope.`);
  if (schedule.status !== "active") return { kind: "skipped", schedule };
  return { kind: "ready", schedule };
}

/** @internal Both public decision and compatibility wrapper use this one claim implementation. */
export function finishWorkflowScheduleRunPlan(
  dataset: WorkflowScheduleRunDataset,
  input: RunWorkflowScheduleInput,
  schedule: WorkflowSchedule,
  facts: WorkflowScheduleRunFacts
): WorkflowScheduleRunPlan {
  const now = input.now ?? facts.now;
  const nowMs = isoInstantToEpochMs(now);
  if (nowMs === null) {
    throw new Error(`Workflow schedule run now must be an ISO timestamp; got ${JSON.stringify(now)}.`);
  }
  const key = scheduleKey(input, schedule);
  const existingTask = (dataset.workflowTasks ?? []).find(
    (task) =>
      task.workspaceId === schedule.workspaceId &&
      sameProject(task.projectId, schedule.projectId) &&
      task.scheduleId === schedule.id &&
      task.idempotencyKey === key
  );
  if (existingTask) {
    const receipt = dataset.receipts.find((item) => item.id === existingTask.receiptId);
    if (!receipt) return { kind: "missing-receipt", schedule, task: existingTask };
    return { kind: "existing", schedule, task: existingTask, receipt };
  }

  const latest = (dataset.workflowSchedules ?? []).find((item) => item.id === schedule.id && inExecutionScope(item, input));
  if (!latest || latest.status !== "active") return { kind: "skipped", schedule };
  if (scheduleClaimActive(latest, nowMs)) return { kind: "skipped", schedule: latest, existing: true };

  // Past the four-digit-year range an expiry serializes in extended-year form, which no strict
  // reader parses back: that claim could never read as active or expired again.
  const expiry = new Date(nowMs + 15 * 60_000);
  const claimLeaseExpiresAt = Number.isFinite(expiry.getTime()) ? expiry.toISOString() : "";
  if (isoInstantToEpochMs(claimLeaseExpiresAt) === null) {
    throw new Error("Workflow schedule claim lease expiry is past the representable ISO-8601 instant range.");
  }
  return {
    kind: "claim",
    schedule: latest,
    key,
    now,
    claimToken: facts.claimToken,
    claimLeaseExpiresAt,
    claimedSchedule: {
      ...latest,
      updatedAt: now,
      version: (latest.version ?? 1) + 1,
      claimedByActorId: input.actorId,
      claimToken: facts.claimToken,
      claimLeaseExpiresAt,
      claimDueAt: input.dueAt ?? latest.nextRunAt,
      metadata: buildSafeEnvelope({
        ...(latest.metadata ?? {}),
        activeRunClaim: {
          key,
          dueAt: input.dueAt ?? latest.nextRunAt,
          claimedAt: now,
          claimLeaseExpiresAt
        }
      })
    }
  };
}

/**
 * A deterministic claim proposal over supplied rows, clock and token. The host/store owns
 * acquiring those facts, the compare-and-swap claim, materialization and every scheduler tick.
 */
export function decideWorkflowScheduleRun(
  dataset: WorkflowScheduleRunDataset,
  input: RunWorkflowScheduleInput,
  facts: WorkflowScheduleRunFacts
): WorkflowScheduleRunPlan {
  const prepared = prepareWorkflowScheduleRun(dataset, input);
  return prepared.kind === "skipped" ? prepared : finishWorkflowScheduleRunPlan(dataset, input, prepared.schedule, facts);
}
