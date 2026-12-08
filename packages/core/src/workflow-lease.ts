import { classifyWorkflowLeaseClaim, workflowClockMs } from "./decisions/workflow-lease-claim.js";
import type { StoreBackendCapabilities } from "./contracts/backend-capabilities.js";
import type { HubDataset, WorkflowSchedule, WorkflowTask } from "./types.js";

export type WorkflowLeaseState = "unclaimed" | "active" | "expired" | "invalid" | "clock-before-state" | "terminal";

/** A snapshot read, never a worker-liveness assertion or permission to perform an effect. */
export interface WorkflowLeaseReadout {
  state: WorkflowLeaseState;
  observedAt: string;
  owned: boolean | null;
  recoveryAction: "claim" | "reclaim" | "rerun-same-slot" | "wait" | "inspect" | "none";
  expiresAt: string | null;
  holderActorId: string | null;
  claimAtomicity: StoreBackendCapabilities["workflowClaimAtomicity"] | "unknown";
}

export interface WorkflowLeaseReadOptions {
  now?: string;
  capabilities?: Pick<StoreBackendCapabilities, "workflowClaimAtomicity">;
}

export { workflowClockMs };

function readLease(
  row: Pick<WorkflowTask, "claimToken" | "claimLeaseExpiresAt" | "claimedByActorId" | "updatedAt">,
  terminal: boolean,
  unclaimedAction: WorkflowLeaseReadout["recoveryAction"],
  expiredAction: WorkflowLeaseReadout["recoveryAction"],
  options: WorkflowLeaseReadOptions
): WorkflowLeaseReadout {
  const now = options.now ?? new Date().toISOString();
  const nowMs = workflowClockMs(now);
  const common = {
    observedAt: new Date(nowMs).toISOString(),
    expiresAt: row.claimLeaseExpiresAt ?? null,
    holderActorId: row.claimedByActorId ?? null,
    claimAtomicity: options.capabilities?.workflowClaimAtomicity ?? "unknown" as const
  };
  if (terminal) return { ...common, state: "terminal", owned: false, recoveryAction: "none" };
  const state = classifyWorkflowLeaseClaim(row, nowMs);
  switch (state) {
    case "unclaimed": return { ...common, state, owned: false, recoveryAction: unclaimedAction };
    case "invalid":
    case "clock-before-state": return { ...common, state, owned: null, recoveryAction: "inspect" };
    case "active": return { ...common, state, owned: true, recoveryAction: "wait" };
    case "expired": return { ...common, state, owned: false, recoveryAction: expiredAction };
  }
}

export function readWorkflowTaskLease(task: WorkflowTask, options: WorkflowLeaseReadOptions = {}): WorkflowLeaseReadout {
  const terminal = ["succeeded", "failed", "blocked", "cancelled"].includes(task.status);
  const action = task.status === "waiting_agent" ? "claim" : task.status === "running" ? "reclaim" : "none";
  return readLease(task, terminal, action, action === "none" ? "none" : "reclaim", options);
}

export function readWorkflowScheduleLease(schedule: WorkflowSchedule, options: WorkflowLeaseReadOptions = {}): WorkflowLeaseReadout {
  const action = schedule.status === "active" ? "rerun-same-slot" : "none";
  return readLease(schedule, schedule.status === "archived", action, action, options);
}

/** Linked statuses describe independent durable rows; a terminal parent does not erase an open child. */
export function describeWorkflowTaskRecovery(
  dataset: Pick<HubDataset, "runs" | "delegationRecords">,
  task: WorkflowTask,
  options: WorkflowLeaseReadOptions = {}
) {
  const sameScope = (row: { workspaceId: string; projectId?: string }) =>
    row.workspaceId === task.workspaceId && (row.projectId ?? "") === (task.projectId ?? "");
  // A workspace-global parent run may host project child groups (fan-out lifecycle); a run
  // in another project or workspace stays unavailable.
  const parentScope = (row: { workspaceId: string; projectId?: string }) =>
    sameScope(row) || (row.workspaceId === task.workspaceId && !row.projectId);
  const run = task.runId ? dataset.runs.find((row) => row.id === task.runId && parentScope(row)) : undefined;
  const delegation = task.delegationId
    ? dataset.delegationRecords.find((row) => row.id === task.delegationId && row.taskId === task.id && sameScope(row))
    : undefined;
  return {
    lease: readWorkflowTaskLease(task, options),
    taskStatus: task.status,
    ...(task.runId ? { run: { id: task.runId, status: run?.status ?? "unavailable" } } : {}),
    ...(task.delegationId ? { delegation: { id: task.delegationId, status: delegation?.status ?? "unavailable" } } : {})
  };
}

export type WorkflowTaskRecoveryReadout = ReturnType<typeof describeWorkflowTaskRecovery>;
