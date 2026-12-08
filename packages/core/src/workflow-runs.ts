import { resolveWorkspaceTuningFromRecords } from "./tuning/resolve.js";
import { randomUUID } from "node:crypto";
import { resolveActorAccess } from "./access.js";
import { sweepExpiredDelegationQuestionsOnStore, type DelegationMessageStore } from "./delegation-messages.js";
import { compareIsoInstants, isoInstantToEpochMs } from "./iso-instant.js";
import { classifyWorkflowLeaseClaim, workflowClockMs } from "./decisions/workflow-lease-claim.js";
import { createReceipt, sha256 } from "./receipt.js";
import { executionReadDegradedFacet } from "./store/hydration.js";
import { StoreTemporarilyUnavailableError } from "./store/transient-retry.js";
import {
  describeFleetCompletionReadiness,
  fleetCompletionResultExample,
  fleetLaneClaimsMayOverlap,
  normalizeFleetLaneClaims,
  readFleetLaneMetadata,
  summarizeFleetJoinVerification,
  validateFleetCompletionResult,
  type FleetCompletionReadiness,
  type FleetJoinVerification
} from "./fleet-lanes.js";
import { buildSafeEnvelope } from "./war-room.js";
import { gateApprovalRequestLifetime } from "./approvals.js";
import { riskRank } from "./policy.js";
import type { ApprovalInput, ApprovalPlan } from "./approvals.js";
import {
  buildRunEventRecord,
  cancelRunOnStore,
  failRunOnStore,
  finishRunOnStore,
  isTerminalRunStatus,
  type AppendRunEventInput,
  type RunLifecycleAdmission,
  type RunLifecycleResult,
  type StartRunInput
} from "./run-events.js";
import type {
  AgentSurface,
  ApprovalRequest,
  DelegationRecord,
  DelegationRecordStatus,
  HubDataset,
  ResourceScope,
  RiskLevel,
  RunEventRecord,
  RunStatus,
  ToolCallReceipt,
  UUID,
  WorkflowTask,
  WorkflowTaskKind,
  WorkflowTaskStatus
} from "./types.js";
import type { AppendPersistOptions } from "./contracts/kernel-ledgers.js";

// Pure fan-out evidence shared by explicit run transitions and workflow join evaluation. It reads
// workflow tasks, so it lives here rather than in the run capability: the hub stores attach it to
// run transitions through RunStoreLike.runLifecycleAdmission (fanoutRunLifecycleAdmission below).
export type JoinPolicy = "all" | `quorum:${number}` | "first-success";

export function isTerminalWorkflowTaskStatus(status: WorkflowTaskStatus): boolean {
  return status === "succeeded" || status === "failed" || status === "cancelled" || status === "blocked";
}

export function validStoredJoinPolicy(value: unknown): JoinPolicy | undefined {
  if (value === "all" || value === "first-success") return value;
  if (typeof value !== "string") return undefined;
  const match = /^quorum:([1-9]\d*)$/.exec(value);
  if (!match) return undefined;
  const quorum = Number(match[1]);
  return Number.isSafeInteger(quorum) ? `quorum:${quorum}` : undefined;
}

export function declaredJoinPolicyForGroup(
  run: HubDataset["runs"][number],
  fanOutGroupId: UUID
): JoinPolicy | undefined {
  const policies = run.safeSummary?.fanOutJoinPolicies;
  if (policies && typeof policies === "object" && !Array.isArray(policies)) {
    const policy = validStoredJoinPolicy((policies as Record<string, unknown>)[fanOutGroupId]);
    if (policy) return policy;
  }
  return run.safeSummary?.fanOutGroupId === fanOutGroupId
    ? validStoredJoinPolicy(run.safeSummary.joinPolicy)
    : undefined;
}

export function declaredFanoutGroupIds(run: HubDataset["runs"][number]): UUID[] {
  const policies = run.safeSummary?.fanOutJoinPolicies;
  const ids = new Set(isRecord(policies) ? Object.keys(policies).filter((id) => validStoredJoinPolicy(policies[id])) : []);
  const currentGroup = run.safeSummary?.fanOutGroupId;
  if (typeof currentGroup === "string" && declaredJoinPolicyForGroup(run, currentGroup)) ids.add(currentGroup);
  return [...ids];
}

export function fanoutJoinEvent(
  dataset: Pick<HubDataset, "runEvents">,
  runId: UUID,
  fanOutGroupId: UUID
): RunEventRecord | undefined {
  const stableKey = `fanout:${fanOutGroupId}:joined`;
  const events = (dataset.runEvents ?? []).filter((event) =>
    event.runId === runId &&
    (event.idempotencyKey === stableKey || (
      event.eventType === "FanoutJoined" &&
      (event.safePayload as Record<string, unknown> | undefined)?.fanOutGroupId === fanOutGroupId
    ))
  );
  // A legacy collect event can predate a declaration. Its immutable audit row survives;
  // the later settlement has its own key and is the only event allowed to decide a join.
  return events.find((event) => event.safePayload?.settled === true) ?? events[0];
}

/** Neither a new batch nor a direct child may extend an immutable group decision. */
export function assertFanoutAcceptsChildren(dataset: HubDataset, run: HubDataset["runs"][number], fanOutGroupId: UUID): void {
  if (!declaredJoinPolicyForGroup(run, fanOutGroupId)) return;
  if (fanoutJoinEvent(dataset, run.id, fanOutGroupId)?.safePayload?.settled === true ||
      run.safeSummary?.fanOutGroupId === fanOutGroupId && run.safeSummary.settled === true) {
    throw new Error(`Fan-out group ${fanOutGroupId} is already settled; create a new fanOutGroupId for additional work.`);
  }
  const inventories = run.safeSummary?.fanOutInventories;
  const inventory = isRecord(inventories) ? inventories[fanOutGroupId] : undefined;
  // An in-progress batch already established the prior inventory before publishing this
  // marker. Otherwise a missing join event must not be mistaken for an open declaration.
  if (isRecord(inventory) && inventory.state === "registering") return;
  const sequences = [...new Set((dataset.runEvents ?? []).filter((event) => event.runId === run.id &&
    event.workspaceId === run.workspaceId && event.projectId === run.projectId).map((event) => event.sequence))]
    .sort((left, right) => left - right);
  if (sequences.length !== run.lastSequence || !sequences.every((sequence, index) => sequence === index + 1)) {
    throw new Error(`Fan-out group ${fanOutGroupId} has incomplete settlement history; refresh the complete run history before extending it.`);
  }
}

export function fanoutRequiresVerification(run: HubDataset["runs"][number], fanOutGroupId: UUID): boolean {
  const requirements = run.safeSummary?.fanOutVerificationRequired;
  return isRecord(requirements) && requirements[fanOutGroupId] === true;
}

/** Prove the complete group before planning a join from a possibly windowed snapshot. */
export function hasCompleteFanoutInventory(
  run: HubDataset["runs"][number],
  fanOutGroupId: UUID,
  tasks: WorkflowTask[],
  runEvents: RunEventRecord[]
): boolean {
  const inventories = run.safeSummary?.fanOutInventories;
  if (isRecord(inventories) && Object.hasOwn(inventories, fanOutGroupId)) {
    const inventory = inventories[fanOutGroupId];
    return isRecord(inventory) && inventory.state === "ready" && inventory.childCount === tasks.length &&
      tasks.length > 0 && inventory.taskIdsHash === sha256(tasks.map((task) => task.id).sort());
  }
  // Old declarations predate the inventory. One scoped batch start can establish its
  // count; absent or ambiguous history cannot establish a complete group inventory.
  const starts = runEvents.filter((event) => event.runId === run.id && event.workspaceId === run.workspaceId &&
    event.projectId === run.projectId && event.eventType === "BatchDelegationStarted" &&
    event.safePayload?.fanOutGroupId === fanOutGroupId);
  return starts.length === 1 && tasks.length > 0 && starts[0]!.safePayload?.itemCount === tasks.length;
}

export function provenFanoutSettlementStatus(payload: Record<string, unknown> | undefined): Extract<RunStatus, "succeeded" | "failed" | "cancelled"> | undefined {
  return payload?.settlementStatus === "succeeded" || payload?.settlementStatus === "failed" || payload?.settlementStatus === "cancelled"
    ? payload.settlementStatus : undefined;
}

class FanoutSettlementEvidenceError extends Error {
  constructor(readonly evidence: "missing" | "invalid", message: string) { super(message); }
}

export function assertFanoutEventIdentity(event: RunEventRecord, run: HubDataset["runs"][number], fanOutGroupId: UUID): void {
  if (event.eventType !== "FanoutJoined" || event.workspaceId !== run.workspaceId || event.projectId !== run.projectId ||
      event.safePayload?.fanOutGroupId !== fanOutGroupId) {
    throw new FanoutSettlementEvidenceError("invalid", `Fan-out group ${fanOutGroupId} has invalid settlement evidence identity; refresh the run events.`);
  }
}

export function assertFanoutSettlementEvidence(
  payload: Record<string, unknown> | undefined,
  fanOutGroupId: UUID,
  policy: JoinPolicy,
  tasks: WorkflowTask[],
  requireFleetVerification: boolean
): void {
  const recordedTaskIds = Array.isArray(payload?.taskIds) ? payload.taskIds : undefined;
  const expectedCount = payload?.childCount ?? recordedTaskIds?.length;
  if (!Number.isSafeInteger(expectedCount) || Number(expectedCount) < 1) {
    throw new FanoutSettlementEvidenceError("invalid", `Fan-out group ${fanOutGroupId} has invalid settlement evidence child inventory; refresh the run events.`);
  }
  if (expectedCount !== tasks.length || (recordedTaskIds && recordedTaskIds.some((id) => !tasks.some((task) => task.id === id)))) {
    throw new FanoutSettlementEvidenceError("missing", `Fan-out group ${fanOutGroupId} has incomplete settlement evidence; refresh every child before joining.`);
  }
  const winnerTaskIds = winnerTaskIdsFromPayload(payload);
  const taskIds = new Set(tasks.map((task) => task.id));
  if (winnerTaskIds.some((taskId) => !taskIds.has(taskId))) {
    throw new FanoutSettlementEvidenceError("invalid", `Fan-out winner does not belong to the requested group ${fanOutGroupId}; refresh its task and settlement evidence.`);
  }
  const status = provenFanoutSettlementStatus(payload);
  const verification = payload?.fleetVerification;
  if (payload?.settled !== true || payload.fanOutGroupId !== fanOutGroupId || payload.joinPolicy !== policy || !status ||
      new Set(winnerTaskIds).size !== winnerTaskIds.length ||
      (Array.isArray(payload.winnerTaskIds) && payload.winnerTaskIds.length !== winnerTaskIds.length) ||
      (payload.winnerTaskIds !== undefined && !Array.isArray(payload.winnerTaskIds)) ||
      (payload.winnerTaskId !== undefined && (winnerTaskIds.length !== 1 || payload.winnerTaskId !== winnerTaskIds[0])) ||
      (recordedTaskIds && new Set(recordedTaskIds).size !== tasks.length) ||
      (policy === "all" && winnerTaskIds.length > 0) ||
      (status === "succeeded" && policy === "first-success" && winnerTaskIds.length !== 1) ||
      (status === "succeeded" && policy.startsWith("quorum:") && winnerTaskIds.length < Number(policy.slice(7))) ||
      (requireFleetVerification && (payload.requireFleetVerification !== true ||
        (status === "succeeded" && (!isRecord(verification) || verification.ready !== true))))) {
    throw new FanoutSettlementEvidenceError("invalid", `Fan-out group ${fanOutGroupId} has invalid settlement evidence; refresh the run events before joining.`);
  }
  // Terminal task outcomes are immutable. Check only recorded winners for an early
  // success, so a late quorum loser cannot revise the admitted decision.
  const allSucceeded = tasks.every((task) => task.status === "succeeded");
  const actualVerification = requireFleetVerification ? summarizeFleetJoinVerification(tasks) : undefined;
  if (status === "succeeded" && actualVerification && !actualVerification.ready) {
    throw new FanoutSettlementEvidenceError("invalid", `Fan-out group ${fanOutGroupId} has settlement evidence unsupported by current fleet verification.`);
  }
  const expectedStatus = plannedFanoutSettlement(policy, tasks)?.status;
  const supported = status === "succeeded"
    ? policy === "all" ? allSucceeded : winnerTaskIds.every((id) => tasks.some((task) => task.id === id && task.status === "succeeded"))
    : status === expectedStatus || policy === "all" && status === "failed" && allSucceeded && actualVerification?.ready === false;
  if (!supported) {
    throw new FanoutSettlementEvidenceError("invalid", `Fan-out group ${fanOutGroupId} has settlement evidence unsupported by current child outcomes.`);
  }
}

/** Caller-authored audit input is not authority to settle a declared group. */
function assertFanoutSettlementCanBeRecorded(dataset: HubDataset, run: HubDataset["runs"][number], payload: Record<string, unknown>): void {
  const groupId = payload.fanOutGroupId;
  const policy = typeof groupId === "string" ? declaredJoinPolicyForGroup(run, groupId) : undefined;
  if (typeof groupId !== "string" || !policy) {
    throw new Error(`Run ${run.id} cannot record settlement without a declared fan-out group.`);
  }
  const tasks = (dataset.workflowTasks ?? []).filter((task) => task.runId === run.id && task.fanOutGroupId === groupId &&
    task.workspaceId === run.workspaceId && (!run.projectId || task.projectId === run.projectId));
  const requireVerification = fanoutRequiresVerification(run, groupId);
  assertFanoutSettlementEvidence(payload, groupId, policy, tasks, requireVerification);
  if (!hasCompleteFanoutInventory(run, groupId, tasks, dataset.runEvents ?? [])) {
    throw new Error(`Fan-out group ${groupId} has incomplete declaration evidence; finish registration and refresh every child before settlement.`);
  }
  if (fanoutJoinEvent(dataset, run.id, groupId)?.safePayload?.settled === true) {
    throw new Error(`Fan-out group ${groupId} already has settlement evidence; reuse its recorded decision.`);
  }
  const plan = plannedFanoutSettlement(policy, tasks);
  if (plan?.status === "succeeded" && requireVerification && !summarizeFleetJoinVerification(tasks).ready) plan.status = "failed";
  if (!plan || payload.settlementStatus !== plan.status || sha256(winnerTaskIdsFromPayload(payload)) !== sha256(plan.winnerTaskIds ?? [])) {
    throw new Error(`Fan-out group ${groupId} has settlement evidence that does not match the current child outcomes and join policy.`);
  }
}

/** Join decision and remaining task work are independent; a quorum can settle with live children. */
export interface FanoutLifecycleProjection {
  joinPolicy: JoinPolicy;
  requireFleetVerification: boolean;
  settled: boolean;
  status?: Extract<RunStatus, "succeeded" | "failed" | "cancelled">;
  evidence: "event" | "run-summary" | "pending" | "missing" | "invalid";
  winnerTaskIds: UUID[];
  openTaskIds: UUID[];
}

/** Pure, fail-closed projection. An invalid event never borrows a valid parent summary. */
export function readFanoutLifecycle(
  run: HubDataset["runs"][number],
  fanOutGroupId: UUID,
  tasks: WorkflowTask[],
  runEvents: RunEventRecord[] = []
): FanoutLifecycleProjection | undefined {
  const joinPolicy = declaredJoinPolicyForGroup(run, fanOutGroupId);
  if (!joinPolicy) return undefined;
  const children = tasks.filter((task) => task.runId === run.id && task.fanOutGroupId === fanOutGroupId &&
    task.workspaceId === run.workspaceId && (!run.projectId || task.projectId === run.projectId));
  const base = {
    joinPolicy,
    requireFleetVerification: fanoutRequiresVerification(run, fanOutGroupId),
    settled: false,
    winnerTaskIds: [] as UUID[],
    openTaskIds: children.filter((task) => !isTerminalWorkflowTaskStatus(task.status)).map((task) => task.id)
  };
  const event = fanoutJoinEvent({ runEvents }, run.id, fanOutGroupId);
  if (event) {
    try { assertFanoutEventIdentity(event, run, fanOutGroupId); }
    catch { return { ...base, evidence: "invalid" }; }
  }
  const summary = isTerminalRunStatus(run.status) && run.safeSummary?.fanOutGroupId === fanOutGroupId && run.safeSummary.settled === true
    ? run.safeSummary : undefined;
  const payload = event ? (event.safePayload?.settled === true ? event.safePayload : undefined) : summary;
  if (!payload) return { ...base, evidence: isTerminalRunStatus(run.status) ||
    !hasCompleteFanoutInventory(run, fanOutGroupId, children, runEvents) ? "missing" : "pending" };
  try { assertFanoutSettlementEvidence(payload, fanOutGroupId, joinPolicy, children, base.requireFleetVerification); }
  catch (error) { return { ...base, evidence: error instanceof FanoutSettlementEvidenceError ? error.evidence : "invalid" }; }
  return {
    ...base, settled: true, evidence: event ? "event" : "run-summary",
    status: provenFanoutSettlementStatus(payload), winnerTaskIds: winnerTaskIdsFromPayload(payload)
  };
}

export function winnerTaskIdsFromPayload(payload: Record<string, unknown> | undefined): UUID[] {
  if (!payload) return [];
  if (Array.isArray(payload.winnerTaskIds)) {
    return payload.winnerTaskIds.filter((value): value is UUID => typeof value === "string" && value.length > 0);
  }
  return typeof payload.winnerTaskId === "string" && payload.winnerTaskId.length > 0
    ? [payload.winnerTaskId]
    : [];
}

/** Public success transitions use the same admitted decisions as automatic parent closure. */
export function assertDeclaredFanoutsCanFinish(dataset: HubDataset, run: HubDataset["runs"][number]): void {
  for (const groupId of declaredFanoutGroupIds(run)) {
    const join = readFanoutLifecycle(run, groupId, dataset.workflowTasks ?? [], dataset.runEvents ?? []);
    if (!join?.settled || join.status !== "succeeded") {
      throw new Error(`Run ${run.id} cannot succeed before declared fan-out ${groupId} has a successful settlement; refresh its evidence and join the group first.`);
    }
  }
}

/** A display summary cannot replace durable declarations or manufacture settlement evidence. */
export function preserveFanoutTerminalSummary(
  dataset: HubDataset,
  run: HubDataset["runs"][number],
  requested: Record<string, unknown>
): Record<string, unknown> {
  const groupIds = declaredFanoutGroupIds(run);
  if (groupIds.length === 0) return requested;
  const summary: Record<string, unknown> = { ...run.safeSummary, ...requested };
  for (const key of ["fanOutJoinPolicies", "fanOutVerificationRequired", "fanOutInventories"] as const) {
    delete summary[key];
    if (Object.hasOwn(run.safeSummary ?? {}, key)) summary[key] = run.safeSummary![key];
  }
  const groupId = typeof requested.fanOutGroupId === "string" && groupIds.includes(requested.fanOutGroupId)
    ? requested.fanOutGroupId
    : typeof run.safeSummary?.fanOutGroupId === "string" && groupIds.includes(run.safeSummary.fanOutGroupId)
      ? run.safeSummary.fanOutGroupId : groupIds[0]!;
  summary.fanOutGroupId = groupId;
  summary.joinPolicy = declaredJoinPolicyForGroup(run, groupId);
  const join = readFanoutLifecycle(run, groupId, dataset.workflowTasks ?? [], dataset.runEvents ?? []);
  const payload = join?.settled ? fanoutJoinEvent(dataset, run.id, groupId)?.safePayload : undefined;
  for (const key of ["settled", "settlementStatus", "childCount", "taskIds", "winnerTaskId", "winnerTaskIds",
    "requireFleetVerification", "fleetVerification"] as const) {
    delete summary[key];
    if (payload && Object.hasOwn(payload, key)) summary[key] = payload[key];
  }
  return summary;
}


export function settlementStatusForTasks(tasks: WorkflowTask[]): Extract<RunStatus, "succeeded" | "failed" | "cancelled"> {
  if (tasks.some((task) => task.status === "failed" || task.status === "blocked")) return "failed";
  if (tasks.some((task) => task.status === "cancelled")) return "cancelled";
  return "succeeded";
}


function orderedSucceededTasks(tasks: WorkflowTask[]): WorkflowTask[] {
  return tasks
    .filter((task) => task.status === "succeeded")
    .sort((left, right) =>
      compareIsoInstants(left.completedAt ?? left.updatedAt, right.completedAt ?? right.updatedAt) ||
      left.id.localeCompare(right.id)
    );
}

export function plannedFanoutSettlement(
  policy: JoinPolicy,
  tasks: WorkflowTask[]
): { status: Extract<RunStatus, "succeeded" | "failed" | "cancelled">; winnerTaskIds?: UUID[] } | undefined {
  if (tasks.length === 0) return undefined;
  const succeeded = orderedSucceededTasks(tasks);
  const openCount = tasks.filter((task) => !isTerminalWorkflowTaskStatus(task.status)).length;
  if (policy === "first-success") {
    if (succeeded.length > 0) return { status: "succeeded", winnerTaskIds: [succeeded[0]!.id] };
    return openCount === 0 ? { status: "failed" } : undefined;
  }
  if (policy.startsWith("quorum:")) {
    const quorum = Number(policy.slice("quorum:".length));
    if (succeeded.length >= quorum) {
      return { status: "succeeded", winnerTaskIds: succeeded.map((task) => task.id) };
    }
    return succeeded.length + openCount < quorum ? { status: "failed" } : undefined;
  }
  return openCount === 0 ? { status: settlementStatusForTasks(tasks) } : undefined;
}

/**
 * The fan-out admission a composite store attaches to run transitions. It reads the store's
 * workflow tasks and run events at the moment of the transition; a run without a declared
 * fan-out passes through unchanged.
 */
export function fanoutRunLifecycleAdmission(dataset: HubDataset): RunLifecycleAdmission {
  return {
    assertRunCanFinish: (run) => assertDeclaredFanoutsCanFinish(dataset, run),
    assertSettlementCanBeRecorded: (run, payload) => assertFanoutSettlementCanBeRecorded(dataset, run, payload),
    terminalSummary: (run, requested) => preserveFanoutTerminalSummary(dataset, run, requested)
  };
}

export function validateBatchJoinPolicy(value: unknown, itemCount: number): JoinPolicy {
  if (value === "all" || value === "first-success") return value;
  if (typeof value === "string") {
    const match = /^quorum:([1-9]\d*)$/.exec(value);
    const quorum = match ? Number(match[1]) : Number.NaN;
    if (Number.isSafeInteger(quorum) && quorum >= 1 && quorum <= itemCount) {
      return `quorum:${quorum}`;
    }
  }
  // Invalid objects may have getters, toJSON hooks, or throwing coercion. Describe
  // their type without inspecting them, so rejection itself stays side-effect-free.
  const description = value === null || typeof value === "string" || typeof value === "number" ||
    typeof value === "boolean" || typeof value === "undefined"
    ? JSON.stringify(value)
    : `[${typeof value}]`;
  throw new Error(
    `Invalid joinPolicy ${description}: expected "all", "first-success", or "quorum:N" where N is an integer between 1 and ${itemCount}.`
  );
}

export interface WorkflowTaskStore {
  snapshot(): HubDataset;
  appendRun(run: HubDataset["runs"][number]): HubDataset["runs"][number];
  appendRunEvent(event: RunEventRecord): RunEventRecord;
  appendWorkflowTask(task: WorkflowTask): WorkflowTask;
  appendDelegationRecord?(record: DelegationRecord): DelegationRecord;
  appendReceipt(receipt: ToolCallReceipt, options?: AppendPersistOptions): ToolCallReceipt;
  requestApproval(input: ApprovalInput): ApprovalPlan;
  startRun(input: StartRunInput): RunLifecycleResult;
  recordRunEvent(input: AppendRunEventInput, options?: AppendPersistOptions): RunEventRecord;
}

export interface CreateWorkflowTaskInput {
  workspaceId: UUID;
  projectId?: UUID;
  actorId: UUID;
  surface: AgentSurface;
  kind: WorkflowTaskKind;
  title: string;
  description?: string;
  runId?: UUID;
  scheduleId?: UUID;
  recipeRunPlanId?: UUID;
  delegationId?: UUID;
  fanOutGroupId?: UUID;
  parentTaskId?: UUID;
  assignedActorId?: UUID;
  assignedSurface?: AgentSurface;
  providerAdapter?: string;
  targetToolName?: string;
  targetRecipeId?: UUID;
  targetRecipeSlug?: string;
  targetWorkflowId?: UUID;
  approvalId?: UUID;
  safeInput?: Record<string, unknown>;
  sourceReceiptIds?: UUID[];
  idempotencyKey?: string;
  requiresApproval?: boolean;
  approvalReason?: string;
  riskLevel?: RiskLevel;
  metadata?: Record<string, unknown>;
  now?: string;
}

export interface CreateWorkflowTaskResult {
  task: WorkflowTask;
  receipt: ToolCallReceipt;
  approval?: ApprovalRequest;
  approvalReceipt?: ToolCallReceipt;
  existing?: boolean;
  deduplicated?: boolean;
  /**
   * Set on a successful fleet completion whose own verification is not `passed` (issue #189): the
   * result is stored, and this names why it can never make the fleet ready.
   */
  fleetReadiness?: FleetCompletionReadiness;
}

export interface CompleteWorkflowTaskInput {
  workspaceId: UUID;
  projectId?: UUID;
  actorId: UUID;
  taskId: UUID;
  idempotencyKey?: string;
  claimToken?: string;
  expectedVersion?: number;
  status?: Extract<WorkflowTaskStatus, "succeeded" | "failed" | "blocked">;
  safeResult?: Record<string, unknown>;
  error?: string;
  receiptStatus?: ToolCallReceipt["status"];
  now?: string;
  /**
   * Internal caller attestation: the task's delegation messages were JUST loaded by a
   * successful keyed read, so the blocking-questions guard may trust the primed dataset even
   * when a stale full-hydration degraded stamp is still present. Set only by the Supabase
   * point/prime paths — never by external callers.
   */
  messagesFacetVerified?: boolean;
}

export interface CancelWorkflowTaskInput {
  workspaceId: UUID;
  projectId?: UUID;
  actorId: UUID;
  taskId: UUID;
  claimToken?: string;
  expectedVersion?: number;
  reason?: string;
  now?: string;
}

export interface WidenWorkflowTaskLaneClaimsInput {
  workspaceId: UUID;
  projectId?: UUID;
  /** Must be the task's ORCHESTRATOR (creator) — the delegate cannot widen its own lane. */
  actorId: UUID;
  taskId: UUID;
  /** Repo-relative path globs to append to the live task's laneClaims. */
  addClaims: string[];
  /** Permit a claim that overlaps a sibling lane in the same fanOutGroup; requires `reason`. */
  allowOverlap?: boolean;
  reason?: string;
  expectedVersion?: number;
  now?: string;
}

export interface ReadWorkflowTaskInput {
  workspaceId: UUID;
  projectId?: UUID;
  taskId: UUID;
}

export interface ClaimWorkflowTaskInput {
  workspaceId: UUID;
  projectId?: UUID;
  actorId: UUID;
  taskId: UUID;
  leaseSeconds?: number;
  now?: string;
}

export type WorkflowTaskClaimPlan =
  | {
      kind: "idempotent";
      task: WorkflowTask;
      receipt: ToolCallReceipt;
    }
  | {
      kind: "claim";
      previousTask: WorkflowTask;
      claimedTask: WorkflowTask;
      now: string;
      claimToken: string;
      claimLeaseExpiresAt: string;
      receipt: ToolCallReceipt;
    };

/**
 * Risk stamped on a delegated task, its approval request and the `hub_delegate_task` receipt.
 * No target is a `read` hand-off. A named target is at least `write`, and is raised to the
 * registered risk of the in-scope tool carrying that name (the highest one when a project row
 * and a global row share the name), so delegating at an `external` or `destructive` tool is not
 * recorded as a plain write. Raise-only: a tool registered `read`, or a name the catalog does
 * not carry, keeps `write`. The batch receipt and a rebuilt creation receipt use this same rule.
 */
export function delegatedTargetRiskLevel(
  dataset: Pick<HubDataset, "tools">,
  input: { workspaceId: UUID; projectId?: UUID; targetToolName?: string }
): RiskLevel {
  if (!input.targetToolName) return "read";
  let risk: RiskLevel = "write";
  for (const tool of dataset.tools ?? []) {
    if (tool.name !== input.targetToolName || !inScope(tool, input)) continue;
    if (riskRank(tool.riskLevel) > riskRank(risk)) risk = tool.riskLevel;
  }
  return risk;
}

// A rebuilt creation receipt must not under-state what the original recorded: a targeted task
// takes the same raise-only registered risk the live delegation path stamps, never a flat write.
// An untargeted task that carries an approval (a recipe-target scheduled run stamps its recipe
// approval's risk on the live receipt) is raised to that approval's risk when the snapshot holds
// the approval in the task's own scope. Raise-only: an absent approval is never guessed, and an
// approval below the kind's floor does not lower it.
function repairedWorkflowTaskRisk(dataset: Pick<HubDataset, "tools" | "approvals">, task: WorkflowTask): RiskLevel {
  if (task.targetToolName) return delegatedTargetRiskLevel(dataset, task);
  const floor: RiskLevel = task.kind === "delegation" || task.kind === "scheduled-run" ? "read" : "write";
  if (!task.approvalId) return floor;
  const approval = (dataset.approvals ?? []).find((item) =>
    item.id === task.approvalId && item.workspaceId === task.workspaceId && (item.projectId ?? undefined) === (task.projectId ?? undefined)
  );
  return approval && riskRank(approval.riskLevel) > riskRank(floor) ? approval.riskLevel : floor;
}

// A durable task row can outlive a failed deferred receipt flush, or a historical full-row
// writer can leave the task without the creation pointer while its other audit lineage survives.
// Rebuild the canonical creation receipt and, when the pointer itself is absent, attach it before
// the caller writes another task state. The repository remains tolerant for legacy/replay rows
// that never enter a governed workflow mutation.
/**
 * Why a repair ran, when it ran under a frozen lifecycle plan rather than incidentally.
 *
 * Without this the two paths are indistinguishable in the ledger: an on-touch repair that happened
 * to fire during some unrelated mutation looks exactly like a plan-authorized backfill. Governance
 * evidence has to say which authority produced it, the same way the encrypted-payload expiry
 * receipt carries its plan id, plan hash, and policy identity.
 */
export interface WorkflowTaskCreationReceiptRepairProvenance {
  planId: UUID;
  planHash: string;
  policyVersion?: string;
  policyHash?: string;
}

export function repairWorkflowTaskCreationReceipt(
  store: WorkflowTaskStore,
  task: WorkflowTask,
  provenance?: WorkflowTaskCreationReceiptRepairProvenance
): ToolCallReceipt {
  const dataset = store.snapshot();
  const loaded = task.receiptId
    ? dataset.receipts.find((receipt) => receipt.id === task.receiptId)
    : undefined;
  if (loaded) return loaded;

  const missingReceiptLink = !task.receiptId;
  const receipt = store.appendReceipt(createReceipt({
    ...(task.receiptId ? { id: task.receiptId } : {}),
    workspaceId: task.workspaceId,
    projectId: task.projectId,
    actorId: task.actorId,
    sessionId: undefined,
    toolName: "hub_create_workflow_task",
    riskLevel: repairedWorkflowTaskRisk(dataset, task),
    status: task.approvalId ? "blocked" : "planned",
    idempotencyKey: task.idempotencyKey ? `${task.idempotencyKey}:hub_create_workflow_task` : undefined,
    outputHash: sha256({ title: task.title, targetToolName: task.targetToolName, targetRecipeId: task.targetRecipeId }),
    metadata: {
      kind: task.kind,
      scheduleId: task.scheduleId,
      runId: task.runId,
      targetToolName: task.targetToolName,
      targetRecipeId: task.targetRecipeId,
      creationReceiptRepair: true,
      missingReceiptLink,
      // Always present: the rebuilt receipt is minted now, so the task's own creation instant is
      // the only thing that dates the evidence back to the row it repairs.
      taskCreatedAt: task.createdAt,
      repairAuthority: provenance ? "lifecycle-plan" : "on-touch",
      ...(provenance
        ? {
            planId: provenance.planId,
            planHash: provenance.planHash,
            policyVersion: provenance.policyVersion,
            policyHash: provenance.policyHash
          }
        : {})
    },
    input: {
      kind: task.kind,
      title: task.title,
      targetToolName: task.targetToolName,
      targetRecipeId: task.targetRecipeId,
      targetWorkflowId: task.targetWorkflowId,
      assignedActorId: task.assignedActorId,
      assignedSurface: task.assignedSurface
    }
  }));

  if (missingReceiptLink) {
    task.receiptId = receipt.id;
    task.sourceReceiptIds = [...new Set([...task.sourceReceiptIds, receipt.id])];
    store.appendWorkflowTask(task);
  }
  return receipt;
}

export interface WorkflowTaskClaimRepository extends WorkflowTaskStore {
  claimWorkflowTask(input: ClaimWorkflowTaskInput): CreateWorkflowTaskResult;
  /** Optional Supabase compare-and-swap claim. See `WorkflowTasksRepository.claimWorkflowTaskAtomic` in contracts/repositories.ts for the per-backend atomicity contract (cross-process exclusion on Supabase only). */
  claimWorkflowTaskAtomic?(input: ClaimWorkflowTaskInput): Promise<CreateWorkflowTaskResult>;
}

export interface SettleWorkflowRunInput {
  workspaceId: UUID;
  projectId?: UUID;
  runId: UUID;
  actorId?: UUID;
  surface?: AgentSurface;
  receiptId?: UUID;
  reason?: string;
  olderThanHours?: number;
  idempotencyKey?: string;
  now?: string;
}

export interface WorkflowRunSettlementResult {
  run: HubDataset["runs"][number];
  event?: RunEventRecord;
  settled: boolean;
  reason: string;
  status?: Extract<RunStatus, "succeeded" | "failed" | "cancelled">;
  taskIds: UUID[];
}

export interface ReapWorkflowRunsInput {
  workspaceId: UUID;
  projectId?: UUID;
  actorId?: UUID;
  surface?: AgentSurface;
  olderThanHours?: number;
  // Opt-in escalation: abandon provably-dead non-terminal tasks (never-claimed
  // waiting_agent lanes and running lanes with no active claim lease) that have been
  // quiet past olderThanHours, so their runs can settle. Requires olderThanHours.
  abandonStalled?: boolean;
  /** Frozen lifecycle-plan selector. When present, no run outside this set may be settled. */
  runIds?: readonly UUID[];
  dryRun?: boolean;
  now?: string;
}

export interface ReapWorkflowRunCandidate {
  runId: UUID;
  status: Extract<RunStatus, "succeeded" | "failed" | "cancelled">;
  reason: string;
  taskIds: UUID[];
}

export interface ReapWorkflowRunsResult {
  dryRun: boolean;
  scanned: number;
  reapable: number;
  reaped: number;
  ids: UUID[];
  candidates: ReapWorkflowRunCandidate[];
  settlements: WorkflowRunSettlementResult[];
  // Abandon lane (empty unless abandonStalled was set): the deadness evidence for every
  // task the invocation would abandon (dryRun) or did abandon (apply).
  abandonable: StalledWorkflowTaskEvidence[];
  abandonedTaskIds: UUID[];
  /** Open runs intentionally held because they are live or still inside the grace window. */
  held: number;
  /** Age of the oldest frozen candidate at inspection time, when timestamps are valid. */
  oldestCandidateAgeHours?: number;
}

export interface StalledWorkflowTaskEvidence {
  taskId: UUID;
  runId?: UUID;
  status: WorkflowTaskStatus;
  // Latest sign of life: max of the task's own timestamps and its delegation messages.
  lastActivityAt: string;
  ageHours: number;
  reason: string;
}

export type WorkflowTaskStallVerdict =
  | { stalled: true; evidence: StalledWorkflowTaskEvidence }
  | { stalled: false; holdReason: string };

export interface AbandonStalledWorkflowTaskInput {
  workspaceId: UUID;
  projectId?: UUID;
  actorId?: UUID;
  surface?: AgentSurface;
  taskId: UUID;
  olderThanHours: number;
  reason?: string;
  // Default true: settle the parent run when the abandonment leaves every task terminal.
  settleRun?: boolean;
  now?: string;
}

export interface AbandonStalledWorkflowTaskResult {
  task: WorkflowTask;
  receipt: ToolCallReceipt;
  evidence: StalledWorkflowTaskEvidence;
  settlement?: WorkflowRunSettlementResult;
}

function scoped(projectId?: UUID): { scope: ResourceScope; projectId?: UUID } {
  return projectId ? { scope: "project", projectId } : { scope: "global" };
}

function inScope(resource: { workspaceId: UUID; projectId?: UUID; scope?: ResourceScope }, input: { workspaceId: UUID; projectId?: UUID }): boolean {
  if (resource.workspaceId !== input.workspaceId) return false;
  if (!input.projectId) return !resource.projectId || resource.scope === "global";
  return !resource.projectId || resource.scope === "global" || resource.projectId === input.projectId;
}

function existingByIdempotency(dataset: HubDataset, input: CreateWorkflowTaskInput): WorkflowTask | undefined {
  if (!input.idempotencyKey) return undefined;
  return (dataset.workflowTasks ?? []).find(
    (task) =>
      inScope(task, input) &&
      task.actorId === input.actorId &&
      task.idempotencyKey === input.idempotencyKey &&
      !isTerminalWorkflowTaskStatus(task.status)
  );
}

function assertActorCanCancelTask(task: WorkflowTask, actorId: UUID): void {
  if (actorId === task.actorId || (task.assignedActorId && actorId === task.assignedActorId)) return;
  throw new Error(`Workflow task ${task.id} can only be cancelled by its creator or assigned actor.`);
}

// Claim and completion share one rule (the assigned actor, else the creator); only the refusal
// names the attempted action.
function assertActorCanCompleteTask(task: WorkflowTask, actorId: UUID, action: "claim" | "complete" = "complete"): void {
  const requiredActorId = task.assignedActorId ?? task.actorId;
  if (actorId === requiredActorId) return;
  if (task.assignedActorId) {
    throw new Error(`Workflow task ${task.id} is assigned to ${task.assignedActorId}; ${actorId} cannot ${action} it.`);
  }
  throw new Error(`Workflow task ${task.id} can only be ${action === "claim" ? "claimed" : "completed"} by its creator.`);
}

// Lane-claim widening is an ORCHESTRATOR action: the lane-claim write guard blocks the DELEGATE
// and tells it to "ask the orchestrator to widen the lane claim". Only the task creator (the
// orchestrator) may do so — the assigned delegate widening its own lane would defeat the guard.
function assertActorCanWidenTaskClaims(task: WorkflowTask, actorId: UUID): void {
  if (actorId === task.actorId) return;
  throw new Error(
    `Workflow task ${task.id} lane claims can only be widened by its orchestrator (creator ${task.actorId}); ` +
    `${actorId} is the assigned delegate and must ask the orchestrator to widen the lane claim.`
  );
}

function claimLeaseActive(task: WorkflowTask, now: string): boolean {
  if (!task.claimToken || !task.claimLeaseExpiresAt) return false;
  return Date.parse(task.claimLeaseExpiresAt) > Date.parse(now);
}

function clearTaskClaim(task: WorkflowTask): WorkflowTask {
  const { claimToken: _claimToken, claimLeaseExpiresAt: _claimLeaseExpiresAt, ...rest } = task;
  return rest;
}

/**
 * The form of a task row for a listing whose readers are not limited to the task's own parties. The
 * claim token is what its holder presents to complete or cancel the task, so it is left out. Who
 * holds the claim and until when (`claimedByActorId`, `claimLeaseExpiresAt`) stay readable. Returns
 * a copy; the stored row keeps its token.
 */
export function workflowTaskForListing(task: WorkflowTask): Omit<WorkflowTask, "claimToken"> {
  const { claimToken: _claimToken, ...listed } = task;
  return listed;
}

/**
 * The retry command a claim-required failure should show, rendered for the verb that
 * actually failed. A cancel caller shown a `--result` completion payload retries the
 * wrong verb (G225); each verb gets its own exact `--claimToken` retry shape.
 */
function claimRetryExample(task: WorkflowTask, verb: TerminalWriteVerb): string {
  return verb === "task-cancel"
    ? `hub task-cancel --taskId ${task.id} --claimToken <token> --reason "..." --json`
    : `hub task-complete --taskId ${task.id} --claimToken <token> ${fleetCompletionResultExample(task)} --json`;
}

type TerminalWriteVerb = "task-complete" | "task-cancel";

/**
 * The open-task half of readWorkflowTaskLease (workflow-lease.ts), on the same pure classifier:
 * a partial claim or a clock behind the row's own update is unresolved. Kept here so the
 * workflow hot path links only the classifier leaf, not the readout module.
 */
function unresolvedTaskLease(task: WorkflowTask, now: string): "invalid" | "clock-before-state" | undefined {
  const nowMs = workflowClockMs(now);
  if (isTerminalWorkflowTaskStatus(task.status)) return undefined;
  const state = classifyWorkflowLeaseClaim(task, nowMs);
  return state === "invalid" || state === "clock-before-state" ? state : undefined;
}

function assertClaimForTerminalWrite(
  task: WorkflowTask,
  input: { actorId: UUID; claimToken?: string; expectedVersion?: number; now: string },
  verb: TerminalWriteVerb
): void {
  workflowClockMs(input.now);
  if (input.expectedVersion !== undefined && (task.version ?? 1) !== input.expectedVersion) {
    throw new Error(`Workflow task ${task.id} version mismatch: expected ${input.expectedVersion}, got ${task.version ?? 1}.`);
  }
  if (!task.claimToken && task.status !== "running") {
    // Legacy unclaimed completion stays valid; a partial persisted lease must agree
    // with the public unresolved readout instead of bypassing terminal ownership checks.
    const unresolved = unresolvedTaskLease(task, input.now);
    if (unresolved) {
      throw new Error(`Workflow task ${task.id} lease is unresolved (${unresolved}); inspect the clock and stored claim before finishing.`);
    }
    return;
  }
  if (!input.claimToken) {
    throw new Error(
      `Workflow task ${task.id} is claimed; terminal writes require the active claim token. ` +
      `Retry with: ${claimRetryExample(task, verb)}. ` +
      `re-claim with: hub task-claim --taskId ${task.id} --json (recovers tasks whose claim died with their process)`
    );
  }
  if (input.claimToken !== task.claimToken) {
    throw new Error(`Workflow task ${task.id} claim token does not match the active lease.`);
  }
  if (task.claimedByActorId && task.claimedByActorId !== input.actorId) {
    throw new Error(`Workflow task ${task.id} is claimed by ${task.claimedByActorId}; ${input.actorId} cannot finish it.`);
  }
  const unresolved = unresolvedTaskLease(task, input.now);
  if (unresolved) {
    throw new Error(`Workflow task ${task.id} lease is unresolved (${unresolved}); inspect the clock and stored claim before finishing.`);
  }
  if (task.claimLeaseExpiresAt && Date.parse(task.claimLeaseExpiresAt) <= Date.parse(input.now)) {
    throw new Error(`Workflow task ${task.id} claim lease expired at ${task.claimLeaseExpiresAt}; reclaim before finishing.`);
  }
}

function taskStatusForDelegation(status: WorkflowTaskStatus): DelegationRecordStatus {
  if (status === "waiting_agent") return "waiting_agent";
  if (status === "waiting_approval") return "waiting_approval";
  if (status === "cancelled" || status === "succeeded" || status === "failed" || status === "blocked") return status;
  return "running";
}

function syncDelegationRecordForTask(input: {
  store: WorkflowTaskStore;
  task: WorkflowTask;
  status: WorkflowTaskStatus;
  resultReceiptId?: UUID;
  now: string;
}): void {
  if (!input.task.delegationId || !input.store.appendDelegationRecord) return;
  const delegation = (input.store.snapshot().delegationRecords ?? []).find((item) => item.id === input.task.delegationId);
  if (!delegation) return;
  input.store.appendDelegationRecord({
    ...delegation,
    status: taskStatusForDelegation(input.status),
    resultReceiptId: input.resultReceiptId ?? delegation.resultReceiptId,
    completedAt: ["cancelled", "succeeded", "failed", "blocked"].includes(input.status) ? input.now : delegation.completedAt,
    updatedAt: input.now
  });
}

// Risk and approval default for a task that names a target tool.
// Risk is raise-only against the catalog: when several in-scope rows carry the target name (a
// project row and a global row), the highest registered risk decides, whichever row is listed
// first, and an explicit `input.riskLevel` may raise that value but never lower it. A name the
// catalog does not carry keeps the caller's value (default `write`).
// The approval default still reads the FIRST in-scope row. Making it "any row requires it" would
// newly park a delegation in `waiting_approval`, and an approved task never becomes claimable
// again (JEVFIX-FU2), so that half waits for the claim path. An explicit `input.requiresApproval`
// keeps its meaning: triggers and schedules pass `false` on purpose, approval is enforced when
// the agent invokes the tool.
function toolRisk(dataset: HubDataset, input: CreateWorkflowTaskInput): { requiresApproval: boolean; riskLevel: RiskLevel; reason?: string } {
  const fallbackRisk = input.riskLevel ?? "write";
  if (!input.targetToolName) {
    return {
      requiresApproval: Boolean(input.requiresApproval),
      riskLevel: fallbackRisk,
      reason: input.approvalReason
    };
  }
  const tools = dataset.tools.filter((item) => inScope(item, input) && item.name === input.targetToolName);
  const tool = tools[0];
  if (!tool) {
    return {
      requiresApproval: Boolean(input.requiresApproval),
      riskLevel: fallbackRisk,
      reason: input.approvalReason
    };
  }
  let riskLevel: RiskLevel = tool.riskLevel;
  for (const row of tools) {
    if (riskRank(row.riskLevel) > riskRank(riskLevel)) riskLevel = row.riskLevel;
  }
  if (input.riskLevel && riskRank(input.riskLevel) > riskRank(riskLevel)) riskLevel = input.riskLevel;
  return {
    requiresApproval: input.requiresApproval ?? tool.requiresApproval ?? tool.riskLevel !== "read",
    riskLevel,
    reason: input.approvalReason ?? `Delegated task targets governed tool ${tool.name}.`
  };
}

export function createWorkflowTaskOnStore(store: WorkflowTaskStore, input: CreateWorkflowTaskInput): CreateWorkflowTaskResult {
  const dataset = store.snapshot();
  const linkedRun = input.runId
    ? (dataset.runs ?? []).find((item) => item.id === input.runId && inScope(item, input))
    : undefined;
  if (input.runId && !linkedRun) throw new Error(`Run ${input.runId} not found in scope.`);
  if (linkedRun && isTerminalRunStatus(linkedRun.status)) {
    throw new Error(`Run ${linkedRun.id} is already ${linkedRun.status}; cannot append workflow task ${input.kind}.`);
  }
  const existing = existingByIdempotency(dataset, input);
  if (existing) {
    const receipt = repairWorkflowTaskCreationReceipt(store, existing);
    return {
      task: existing,
      receipt,
      approval: existing.approvalId ? dataset.approvals.find((item) => item.id === existing.approvalId) : undefined,
      existing: true,
      deduplicated: true
    };
  }
  if (linkedRun && input.fanOutGroupId) assertFanoutAcceptsChildren(dataset, linkedRun, input.fanOutGroupId);

  const now = input.now ?? new Date().toISOString();
  const gate = toolRisk(dataset, input);
  const linkedApproval = input.approvalId
    ? dataset.approvals.find(
        (item) =>
          item.id === input.approvalId &&
          item.workspaceId === input.workspaceId &&
          item.projectId === input.projectId
      )
    : undefined;
  if (input.approvalId && !linkedApproval) {
    throw new Error(`Approval ${input.approvalId} not found in workflow task scope.`);
  }
  const taskRequiresApproval = gate.requiresApproval || Boolean(linkedApproval);
  const creationReceipt = store.appendReceipt(createReceipt({
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    actorId: input.actorId,
    sessionId: undefined,
    toolName: "hub_create_workflow_task",
    riskLevel: gate.riskLevel,
    status: taskRequiresApproval ? "blocked" : "planned",
    idempotencyKey: input.idempotencyKey ? `${input.idempotencyKey}:hub_create_workflow_task` : undefined,
    outputHash: sha256({ title: input.title, targetToolName: input.targetToolName, targetRecipeId: input.targetRecipeId }),
    metadata: {
      kind: input.kind,
      scheduleId: input.scheduleId,
      runId: input.runId,
      targetToolName: input.targetToolName,
      targetRecipeId: input.targetRecipeId
    },
    input: {
      kind: input.kind,
      title: input.title,
      targetToolName: input.targetToolName,
      targetRecipeId: input.targetRecipeId,
      targetWorkflowId: input.targetWorkflowId,
      assignedActorId: input.assignedActorId,
      assignedSurface: input.assignedSurface
    }
  }));

  let approval: ApprovalRequest | undefined = linkedApproval;
  let approvalReceipt: ToolCallReceipt | undefined;
  if (gate.requiresApproval && !approval) {
    // Same two lifetimes as an approval the invocation gate opens: a human must decide within
    // the wait window, and a grant is usable for the grant window after the decision, never
    // past the wait deadline (approvalLifetimeState). Without this the request had no
    // expiresAt at all, so the janitor sweep could never reach it and it stayed approvable
    // for ever. This approval names the task's target tool, so it takes the full gate marker.
    const approvalLifetime = gateApprovalRequestLifetime({
      workflowTaskKind: input.kind,
      scheduleId: input.scheduleId,
      targetToolName: input.targetToolName,
      targetRecipeId: input.targetRecipeId
    }, resolveWorkspaceTuningFromRecords(dataset.workspaceTuningOverrides, input.workspaceId));
    const plan = store.requestApproval({
      workspaceId: input.workspaceId,
      projectId: input.projectId,
      actorId: input.actorId,
      surface: input.surface,
      runId: input.runId,
      toolName: input.targetToolName ?? `workflow-task.${input.kind}`,
      riskLevel: gate.riskLevel,
      reason: gate.reason ?? input.approvalReason ?? "Workflow task requires approval before delegation can proceed.",
      inputHash: sha256(input.safeInput ?? {}),
      idempotencyKey: input.idempotencyKey ? `${input.idempotencyKey}:approval` : undefined,
      ttlMinutes: approvalLifetime.ttlMinutes,
      metadata: approvalLifetime.metadata
    });
    approval = plan.approval;
    approvalReceipt = plan.receipt;
  }

  const status: WorkflowTaskStatus = taskRequiresApproval ? "waiting_approval" : "waiting_agent";
  const task = store.appendWorkflowTask({
    id: randomUUID(),
    workspaceId: input.workspaceId,
    ...scoped(input.projectId),
    kind: input.kind,
    status,
    title: input.title,
    description: input.description,
    runId: input.runId,
    scheduleId: input.scheduleId,
    recipeRunPlanId: input.recipeRunPlanId,
    delegationId: input.delegationId,
    fanOutGroupId: input.fanOutGroupId,
    parentTaskId: input.parentTaskId,
    actorId: input.actorId,
    assignedActorId: input.assignedActorId,
    assignedSurface: input.assignedSurface,
    providerAdapter: input.providerAdapter,
    targetToolName: input.targetToolName,
    targetRecipeId: input.targetRecipeId,
    targetRecipeSlug: input.targetRecipeSlug,
    targetWorkflowId: input.targetWorkflowId,
    approvalId: approval?.id,
    receiptId: creationReceipt.id,
    idempotencyKey: input.idempotencyKey,
    // The size cap on stored input strings must be visible structurally, not only as an
    // inline suffix: `truncatedFields` names every cut path with its original length.
    safeInput: buildSafeEnvelope(input.safeInput, { markTruncations: true }),
    sourceReceiptIds: [...new Set([...(input.sourceReceiptIds ?? []), creationReceipt.id, ...(approvalReceipt ? [approvalReceipt.id] : [])])],
    createdAt: now,
    updatedAt: now,
    version: 1,
    metadata: input.metadata ? buildSafeEnvelope(input.metadata) : undefined
  });

  if (input.runId) {
    store.recordRunEvent({
      workspaceId: input.workspaceId,
      projectId: input.projectId,
      runId: input.runId,
      actorId: input.actorId,
      surface: input.surface,
      eventType: input.kind === "delegation" ? "DelegationStarted" : "CheckpointWritten",
      status: approval ? "waiting_approval" : "running",
      title: task.title,
      toolName: input.targetToolName,
      receiptId: creationReceipt.id,
      approvalId: approval?.id,
      safePayload: {
        taskId: task.id,
        kind: task.kind,
        status: task.status,
        assignedActorId: task.assignedActorId,
        assignedSurface: task.assignedSurface,
        providerAdapter: task.providerAdapter
      },
      idempotencyKey: task.idempotencyKey ? `${task.idempotencyKey}:created` : `${task.id}:created`
    });
  }

  return { task, receipt: creationReceipt, approval, approvalReceipt };
}

export function readWorkflowTaskFromDataset(dataset: HubDataset, input: ReadWorkflowTaskInput): WorkflowTask | undefined {
  return (dataset.workflowTasks ?? []).find((task) => task.id === input.taskId && inScope(task, input));
}

export function planWorkflowTaskClaim(dataset: HubDataset, input: ClaimWorkflowTaskInput, claimToken = randomUUID()): WorkflowTaskClaimPlan {
  const task = readWorkflowTaskFromDataset(dataset, input);
  if (!task) throw new Error(`Workflow task ${input.taskId} not found in scope.`);
  assertActorCanCompleteTask(task, input.actorId, "claim");
  if (isTerminalWorkflowTaskStatus(task.status)) {
    throw new Error(`Workflow task ${task.id} is already ${task.status}.`);
  }
  if (task.approvalId) {
    const approval = dataset.approvals.find((item) => item.id === task.approvalId);
    if (!approval || approval.status !== "approved") {
      throw new Error(`Workflow task ${task.id} is waiting for approval ${task.approvalId}.`);
    }
  }
  const now = input.now ?? new Date().toISOString();
  const unresolved = unresolvedTaskLease(task, now);
  if (unresolved) {
    throw new Error(`Workflow task ${task.id} lease is unresolved (${unresolved}); inspect it before reclaiming.`);
  }
  if (task.status === "running" && claimLeaseActive(task, now)) {
    if (task.claimedByActorId === input.actorId) {
      return {
        kind: "idempotent",
        task,
        receipt: createReceipt({
          workspaceId: input.workspaceId,
          projectId: input.projectId,
          actorId: input.actorId,
          toolName: "hub_claim_workflow_task",
          riskLevel: "write",
          status: "executed",
          idempotencyKey: `workflow-task:${task.id}:claim:${task.claimToken}`,
          outputHash: sha256({ taskId: task.id, status: task.status, claimLeaseExpiresAt: task.claimLeaseExpiresAt }),
          metadata: { taskId: task.id, idempotentClaim: true, claimLeaseExpiresAt: task.claimLeaseExpiresAt },
          input: { taskId: task.id }
        })
      };
    }
    throw new Error(`Workflow task ${task.id} is already claimed by ${task.claimedByActorId ?? "another actor"} until ${task.claimLeaseExpiresAt}.`);
  }
  if (task.status !== "waiting_agent" && task.status !== "running") {
    throw new Error(`Workflow task ${task.id} cannot be claimed from status ${task.status}.`);
  }

  const leaseSeconds = input.leaseSeconds ?? 900;
  if (!Number.isFinite(leaseSeconds)) throw new Error("Workflow task leaseSeconds must be finite.");
  const leaseMs = Math.max(1, Math.floor(leaseSeconds)) * 1000;
  if (!Number.isSafeInteger(leaseMs) || !Number.isFinite(new Date(Date.parse(now) + leaseMs).getTime())) {
    throw new Error("Workflow task lease exceeds the supported timestamp range.");
  }
  const claimLeaseExpiresAt = new Date(Date.parse(now) + leaseMs).toISOString();
  workflowClockMs(claimLeaseExpiresAt);
  return {
    kind: "claim",
    previousTask: task,
    now,
    claimToken,
    claimLeaseExpiresAt,
    receipt: createReceipt({
      workspaceId: input.workspaceId,
      projectId: input.projectId,
      actorId: input.actorId,
      toolName: "hub_claim_workflow_task",
      riskLevel: "write",
      status: "executed",
      idempotencyKey: `workflow-task:${task.id}:claim:${claimToken}`,
      outputHash: sha256({ taskId: task.id, claimLeaseExpiresAt }),
      metadata: {
        taskId: task.id,
        previousStatus: task.status,
        previousVersion: task.version ?? 1,
        claimLeaseExpiresAt
      },
      input: { taskId: task.id, leaseSeconds: input.leaseSeconds }
    }),
    claimedTask: {
      ...task,
      status: "running",
      startedAt: task.startedAt ?? now,
      updatedAt: now,
      version: (task.version ?? 1) + 1,
      claimedByActorId: input.actorId,
      claimToken,
      claimLeaseExpiresAt
    }
  };
}

export function commitWorkflowTaskClaimOnStore(
  store: WorkflowTaskStore,
  input: ClaimWorkflowTaskInput,
  plan: Extract<WorkflowTaskClaimPlan, { kind: "claim" }>,
  receipt: ToolCallReceipt
): WorkflowTask {
  const updated = store.appendWorkflowTask({
    ...plan.claimedTask,
    sourceReceiptIds: [...new Set([...plan.claimedTask.sourceReceiptIds, receipt.id])]
  });
  syncDelegationRecordForTask({ store, task: updated, status: "running", now: plan.now });
  // Quorum can settle a parent while another child is still running. Its expired
  // claim remains recoverable: the claim receipt and child rows retain the new
  // ownership evidence, while the terminal parent's timeline stays sealed.
  const parentRun = updated.runId ? store.snapshot().runs.find((item) => item.id === updated.runId) : undefined;
  if (updated.runId && (!parentRun || !isTerminalRunStatus(parentRun.status))) {
    store.recordRunEvent({
      workspaceId: input.workspaceId,
      projectId: input.projectId,
      runId: updated.runId,
      actorId: input.actorId,
      surface: updated.assignedSurface ?? "cli",
      eventType: "DelegationProgressNoted",
      status: "running",
      title: `${updated.title} claimed`,
      receiptId: receipt.id,
      safePayload: {
        taskId: updated.id,
        claimLeaseExpiresAt: plan.claimLeaseExpiresAt,
        version: updated.version
      },
      idempotencyKey: `${updated.id}:claim:${plan.claimToken}`
    });
  }
  return updated;
}

export async function claimWorkflowTaskViaStore(store: WorkflowTaskClaimRepository, input: ClaimWorkflowTaskInput): Promise<CreateWorkflowTaskResult> {
  if (store.claimWorkflowTaskAtomic) return store.claimWorkflowTaskAtomic(input);
  return store.claimWorkflowTask(input);
}


function reapCandidateForRun(
  dataset: HubDataset,
  run: HubDataset["runs"][number],
  input: Pick<ReapWorkflowRunsInput, "olderThanHours" | "now">
): ReapWorkflowRunCandidate | undefined {
  if (isTerminalRunStatus(run.status)) return undefined;
  const tasks = (dataset.workflowTasks ?? []).filter((task) => task.runId === run.id);
  const taskIds = tasks.map((task) => task.id);
  const hasFanoutChildren = tasks.some((task) => Boolean(task.fanOutGroupId));
  // Declared groups recover through the join evaluator. Aging cannot invent a decision
  // from child statuses, bypass a verifier, or count detached first-success losers as failure.
  const policies = run.safeSummary?.fanOutJoinPolicies;
  const groupIds = new Set(isRecord(policies) ? Object.keys(policies) : []);
  if (typeof run.safeSummary?.fanOutGroupId === "string") groupIds.add(run.safeSummary.fanOutGroupId);
  for (const task of tasks) if (task.fanOutGroupId) groupIds.add(task.fanOutGroupId);
  if ([...groupIds].some((id) => declaredJoinPolicyForGroup(run, id))) return undefined;
  if (tasks.length > 0 && !hasFanoutChildren && tasks.every((task) => isTerminalWorkflowTaskStatus(task.status))) {
    if (input.olderThanHours !== undefined) {
      const nowMs = Date.parse(input.now ?? new Date().toISOString());
      const lastActivityAt = [run.updatedAt ?? run.startedAt, ...tasks.map((task) => task.updatedAt ?? task.startedAt ?? task.createdAt)]
        .filter((value): value is string => Boolean(value))
        .sort()
        .at(-1);
      const ageHours = lastActivityAt ? (nowMs - Date.parse(lastActivityAt)) / 3_600_000 : Number.NaN;
      if (!Number.isFinite(ageHours) || ageHours < input.olderThanHours) return undefined;
    }
    const status = settlementStatusForTasks(tasks);
    return {
      runId: run.id,
      status,
      taskIds,
      reason: `all ${tasks.length} workflow task(s) are terminal`
    };
  }
  if (input.olderThanHours !== undefined && tasks.every((task) => isTerminalWorkflowTaskStatus(task.status))) {
    const nowMs = Date.parse(input.now ?? new Date().toISOString());
    const updatedMs = Date.parse(run.updatedAt ?? run.startedAt);
    const ageHours = (nowMs - updatedMs) / 3_600_000;
    if (Number.isFinite(ageHours) && ageHours >= input.olderThanHours) {
      // Reaching here with tasks present means a fan-out parent whose join never came (the
      // all-terminal branch above settles every non-fanout run age-independently). Derive the
      // status those terminal tasks earned instead of scrapping succeeded work as "cancelled";
      // joinPolicy stays unevaluated — this is garbage collection, not a merge.
      return {
        runId: run.id,
        status: tasks.length === 0 ? "cancelled" : settlementStatusForTasks(tasks),
        taskIds,
        reason: tasks.length === 0
          ? `run is older than ${input.olderThanHours}h and has no live task`
          : `run is older than ${input.olderThanHours}h; status derived from its ${tasks.length} terminal task(s)`
      };
    }
  }
  return undefined;
}

function closeRunForCandidate(
  store: WorkflowTaskStore,
  run: HubDataset["runs"][number],
  candidate: ReapWorkflowRunCandidate,
  input: Pick<SettleWorkflowRunInput, "workspaceId" | "projectId" | "actorId" | "surface" | "receiptId" | "reason" | "idempotencyKey" | "now">
): WorkflowRunSettlementResult {
  const actorId = input.actorId ?? run.actorId;
  const surface = input.surface ?? run.surface;
  const closeInput = {
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    runId: run.id,
    actorId,
    surface,
    receiptId: input.receiptId,
    summary: candidate.reason,
    safeSummary: {
      reason: input.reason ?? candidate.reason,
      settledBy: "workflow-task-terminal-state",
      taskIds: candidate.taskIds
    },
    idempotencyKey: input.idempotencyKey ?? `run:${run.id}:settled:${candidate.status}`,
    metadata: {
      reason: input.reason ?? candidate.reason,
      taskIds: candidate.taskIds
    },
    now: input.now
  };
  const result = candidate.status === "failed"
    ? failRunOnStore(store, closeInput)
    : candidate.status === "cancelled"
      ? cancelRunOnStore(store, closeInput)
      : finishRunOnStore(store, closeInput);
  if (hasExpiredDelegationQuestionForRun(store.snapshot(), input.workspaceId, input.projectId, run.id, input.now)) {
    sweepExpiredDelegationQuestionsOnStore(store as WorkflowTaskStore & DelegationMessageStore, {
      workspaceId: input.workspaceId,
      projectId: input.projectId,
      actorId,
      surface,
      runId: run.id,
      now: input.now
    });
  }
  return {
    run: result.run,
    event: result.event,
    settled: true,
    reason: input.reason ?? candidate.reason,
    status: candidate.status,
    taskIds: candidate.taskIds
  };
}

function hasExpiredDelegationQuestionForRun(
  dataset: HubDataset,
  workspaceId: UUID,
  projectId: UUID | undefined,
  runId: UUID,
  now = new Date().toISOString()
): boolean {
  const nowMs = Date.parse(now);
  return (dataset.delegationMessages ?? []).some((message) =>
    inScope(message, { workspaceId, projectId }) &&
    message.runId === runId &&
    message.kind === "question" &&
    message.status === "pending" &&
    message.expiresAt !== undefined &&
    Date.parse(message.expiresAt) <= nowMs
  );
}

export function settleWorkflowRunFromTasksOnStore(
  store: WorkflowTaskStore,
  input: SettleWorkflowRunInput
): WorkflowRunSettlementResult {
  const dataset = store.snapshot();
  const run = (dataset.runs ?? []).find((item) => item.id === input.runId && inScope(item, input));
  if (!run) throw new Error(`Run ${input.runId} not found in scope.`);
  const candidate = reapCandidateForRun(dataset, run, input);
  if (!candidate) {
    const taskIds = (dataset.workflowTasks ?? []).filter((task) => task.runId === run.id).map((task) => task.id);
    return { run, settled: false, reason: "run still has live workflow tasks", taskIds };
  }
  return closeRunForCandidate(store, run, candidate, input);
}

/**
 * Deadness evaluator for the abandon lane. A task is stalled ONLY when every hold rule
 * clears: it is non-terminal, not waiting on a human approval gate, holds no active claim
 * lease, and its latest sign of life — max(createdAt/startedAt/updatedAt, latest delegation
 * message) — is at least olderThanHours old. Everything else returns a holdReason so callers
 * (and receipts) can say WHY the conservative reaper keeps holding.
 */
export function evaluateWorkflowTaskStall(
  dataset: HubDataset,
  task: WorkflowTask,
  input: { olderThanHours: number; now?: string }
): WorkflowTaskStallVerdict {
  if (isTerminalWorkflowTaskStatus(task.status)) {
    return { stalled: false, holdReason: `task is already terminal (${task.status})` };
  }
  if (task.status === "waiting_approval") {
    return { stalled: false, holdReason: "task is waiting on a human approval gate; never abandoned automatically" };
  }
  const now = input.now ?? new Date().toISOString();
  const claimState = classifyWorkflowLeaseClaim(task, workflowClockMs(now));
  if (claimState === "invalid" || claimState === "clock-before-state") {
    return { stalled: false, holdReason: `task claim lease is unresolved (${claimState}); inspect before abandonment` };
  }
  if (claimState === "active") {
    return { stalled: false, holdReason: `task has an active claim lease until ${task.claimLeaseExpiresAt}` };
  }
  if (task.status !== "waiting_agent" && task.status !== "running") {
    return { stalled: false, holdReason: `task status ${task.status} is not abandonable` };
  }
  const messageTimes = (dataset.delegationMessages ?? [])
    .filter((message) => message.taskId === task.id)
    .map((message) => message.createdAt);
  // Progress notes mint NO message row and bump task.updatedAt only on the first
  // waiting_agent→running check-in; afterwards the delegate's ongoing liveness lives
  // solely in delegate-authored run events (DelegationProgressNoted et al). Mirror the
  // watch's stall detector: count events on this task authored by the assigned delegate
  // (or, unassigned, by anyone but the creator) — the orchestrator annotating the
  // timeline must not reset the delegate's clock.
  const delegateEventTimes = task.runId === undefined
    ? []
    : (dataset.runEvents ?? [])
        .filter((event) =>
          event.runId === task.runId &&
          (event.safePayload as Record<string, unknown> | undefined)?.taskId === task.id &&
          (task.assignedActorId ? event.actorId === task.assignedActorId : event.actorId !== task.actorId))
        .map((event) => event.occurredAt);
  const lastActivityAt = [task.createdAt, task.startedAt, task.updatedAt, ...messageTimes, ...delegateEventTimes]
    .filter((value): value is string => Boolean(value))
    .reduce((latest, value) => (compareIsoInstants(value, latest) > 0 ? value : latest));
  const ageMs = Date.parse(now) - Date.parse(lastActivityAt);
  const ageHours = Math.round((ageMs / 3_600_000) * 10) / 10;
  if (!Number.isFinite(ageHours) || ageMs < input.olderThanHours * 3_600_000) {
    return { stalled: false, holdReason: `task showed activity ${ageHours}h ago, within the ${input.olderThanHours}h threshold` };
  }
  return {
    stalled: true,
    evidence: {
      taskId: task.id,
      runId: task.runId,
      status: task.status,
      lastActivityAt,
      ageHours,
      reason: task.status === "waiting_agent"
        ? `waiting_agent with no check-in for ${ageHours}h (never claimed)`
        : `running with no active claim lease and no activity for ${ageHours}h`
    }
  };
}

/**
 * The governed abandon path for a provably-dead delegated task. This is deliberately NOT a
 * settle-with-evidence: the hub never fabricates a success the delegate did not report. The
 * task is cancelled with an `abandoned:` reason, the receipt carries the deadness evidence
 * (last activity, age, threshold), the delegation record and run event sync as usual, and —
 * unlike plain cancel — the parent run settles even when it holds fan-out children, because
 * the operator's explicit abandon instruction supersedes waiting for a join that will never
 * come. Authorization is evidence-based (the stall verdict), not actor-identity-based; a
 * task that is not stalled throws with the hold reason.
 */
export function abandonStalledWorkflowTaskOnStore(
  store: WorkflowTaskStore,
  input: AbandonStalledWorkflowTaskInput
): AbandonStalledWorkflowTaskResult {
  const dataset = store.snapshot();
  const task = readWorkflowTaskFromDataset(dataset, input);
  if (!task) throw new Error(`Workflow task ${input.taskId} not found in scope.`);
  const verdict = evaluateWorkflowTaskStall(dataset, task, input);
  if (!verdict.stalled) {
    throw new Error(`Workflow task ${task.id} is not stalled: ${verdict.holdReason}.`);
  }
  const now = input.now ?? new Date().toISOString();
  const actorId = input.actorId ?? task.actorId;
  const reason = input.reason ?? `abandoned: ${verdict.evidence.reason}`;
  const receipt = store.appendReceipt(createReceipt({
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    actorId,
    toolName: "hub_abandon_workflow_task",
    riskLevel: "write",
    status: "executed",
    idempotencyKey: `workflow-task:${task.id}:terminal`,
    outputHash: sha256({ taskId: task.id, status: "cancelled", reason }),
    metadata: {
      taskId: task.id,
      previousStatus: task.status,
      abandoned: true,
      lastActivityAt: verdict.evidence.lastActivityAt,
      ageHours: verdict.evidence.ageHours,
      olderThanHours: input.olderThanHours
    },
    input: { taskId: task.id, reason }
  }));
  const updated = store.appendWorkflowTask({
    ...clearTaskClaim(task),
    status: "cancelled",
    cancelledAt: now,
    updatedAt: now,
    version: (task.version ?? 1) + 1,
    cancelReason: reason,
    sourceReceiptIds: [...new Set([...task.sourceReceiptIds, receipt.id])]
  });
  syncDelegationRecordForTask({ store, task: updated, status: "cancelled", resultReceiptId: receipt.id, now });
  // Orphan lanes under an already-terminal run: the timeline is sealed, so writing the
  // DelegationResult event would throw after the task write. The receipt (with the full
  // deadness evidence) stays the durable audit record; only live runs get the event.
  const parentRun = task.runId ? (dataset.runs ?? []).find((item) => item.id === task.runId) : undefined;
  if (task.runId && (!parentRun || !isTerminalRunStatus(parentRun.status))) {
    store.recordRunEvent({
      workspaceId: input.workspaceId,
      projectId: input.projectId,
      runId: task.runId,
      actorId,
      surface: task.assignedSurface ?? "cli",
      eventType: "DelegationResult",
      status: "cancelled",
      title: `${task.title} abandoned`,
      receiptId: receipt.id,
      safePayload: {
        taskId: task.id,
        reason,
        abandoned: true,
        lastActivityAt: verdict.evidence.lastActivityAt,
        ageHours: verdict.evidence.ageHours
      },
      idempotencyKey: `${task.id}:cancelled`
    });
  }
  let settlement: WorkflowRunSettlementResult | undefined;
  if (task.runId && input.settleRun !== false && (!parentRun || !isTerminalRunStatus(parentRun.status))) {
    const fanout: FanoutJoinEvaluation = updated.fanOutGroupId
      ? evaluateFanoutJoinOnChildSettle(store, updated, {
          workspaceId: input.workspaceId,
          projectId: input.projectId,
          actorId,
          surface: input.surface ?? updated.assignedSurface ?? "cli",
          receiptId: receipt.id,
          now
        })
      : { declared: false, settled: false, taskIds: [] };
    if (!fanout.declared) {
      settlement = settleRunAfterAbandon(store, {
        workspaceId: input.workspaceId,
        projectId: input.projectId,
        runId: task.runId,
        actorId: input.actorId,
        surface: input.surface,
        receiptId: receipt.id,
        now
      });
    } else if (fanout.run) {
      const fanoutTasks = (store.snapshot().workflowTasks ?? []).filter((candidate) => candidate.runId === task.runId);
      const abandonedCount = fanoutTasks.filter((candidate) => candidate.cancelReason?.startsWith("abandoned:")).length;
      const parentSettled = isTerminalRunStatus(fanout.run.status);
      settlement = {
        run: fanout.run,
        event: fanout.event,
        settled: parentSettled,
        reason: fanout.status
          ? `${abandonedCount} of ${fanoutTasks.length} workflow task(s) abandoned as stalled; fan-out ${updated.fanOutGroupId} evaluated as ${fanout.status}`
          : `fan-out ${updated.fanOutGroupId} still has live workflow tasks`,
        status: parentSettled ? fanout.run.status as Extract<RunStatus, "succeeded" | "failed" | "cancelled"> : undefined,
        taskIds: fanout.taskIds
      };
    }
  }
  return { task: updated, receipt, evidence: verdict.evidence, settlement };
}

/**
 * Post-abandon settle. Bypasses reapCandidateForRun on purpose, for two reasons the normal
 * path cannot express: (1) the abandon run events just bumped run.updatedAt, so the age-based
 * branch would hold the run forever right after we abandoned its tasks; (2) fan-out children
 * no longer block — abandonment is the operator's explicit verdict that the join will never
 * come. Settles ONLY when every task on the run is terminal; otherwise reports held.
 */
function settleRunAfterAbandon(
  store: WorkflowTaskStore,
  input: Pick<SettleWorkflowRunInput, "workspaceId" | "projectId" | "runId" | "actorId" | "surface" | "receiptId" | "now">
): WorkflowRunSettlementResult | undefined {
  const dataset = store.snapshot();
  const run = (dataset.runs ?? []).find((item) => item.id === input.runId && inScope(item, input));
  if (!run || isTerminalRunStatus(run.status)) return undefined;
  const tasks = (dataset.workflowTasks ?? []).filter((task) => task.runId === run.id);
  const taskIds = tasks.map((task) => task.id);
  if (tasks.length === 0 || !tasks.every((task) => isTerminalWorkflowTaskStatus(task.status))) {
    return { run, settled: false, reason: "run still has live workflow tasks", taskIds };
  }
  const abandonedCount = tasks.filter((task) => task.cancelReason?.startsWith("abandoned:")).length;
  const candidate: ReapWorkflowRunCandidate = {
    runId: run.id,
    status: settlementStatusForTasks(tasks),
    taskIds,
    reason: `${abandonedCount} of ${tasks.length} workflow task(s) abandoned as stalled; all tasks terminal`
  };
  return closeRunForCandidate(store, run, candidate, {
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    actorId: input.actorId,
    surface: input.surface,
    receiptId: input.receiptId,
    now: input.now
  });
}

export function reapWorkflowRunsOnStore(store: WorkflowTaskStore, input: ReapWorkflowRunsInput): ReapWorkflowRunsResult {
  if (input.olderThanHours !== undefined && (!Number.isFinite(input.olderThanHours) || input.olderThanHours < 0)) {
    throw new Error("runs reap requires olderThanHours to be a finite non-negative number when provided.");
  }
  const abandonStalled = input.abandonStalled === true;
  if (abandonStalled && input.olderThanHours === undefined) {
    throw new Error("runs reap with abandonStalled requires olderThanHours to bound what counts as stalled.");
  }
  const initial = store.snapshot();
  const selectedRunIds = input.runIds ? new Set(input.runIds) : undefined;
  const initialOpenRuns = (initial.runs ?? []).filter((run) =>
    (!selectedRunIds || selectedRunIds.has(run.id)) &&
    inScope(run, input) &&
    !isTerminalRunStatus(run.status)
  );
  const openRunIds = new Set(initialOpenRuns.map((run) => run.id));
  const abandonable = abandonStalled
    ? (initial.workflowTasks ?? [])
        .filter((task) => task.runId !== undefined && openRunIds.has(task.runId) && inScope(task, input))
        .map((task) => evaluateWorkflowTaskStall(initial, task, { olderThanHours: input.olderThanHours!, now: input.now }))
        .filter((verdict): verdict is Extract<WorkflowTaskStallVerdict, { stalled: true }> => verdict.stalled)
        .map((verdict) => verdict.evidence)
    : [];
  const abandonedResults = input.dryRun
    ? []
    : abandonable.map((evidence) =>
        abandonStalledWorkflowTaskOnStore(store, {
          workspaceId: input.workspaceId,
          projectId: input.projectId,
          actorId: input.actorId,
          surface: input.surface,
          taskId: evidence.taskId,
          olderThanHours: input.olderThanHours!,
          now: input.now
        })
      );
  const abandonSettlements = abandonedResults
    .map((result) => result.settlement)
    .filter((settlement): settlement is WorkflowRunSettlementResult => Boolean(settlement?.settled));
  const abandonCandidates: ReapWorkflowRunCandidate[] = input.dryRun
    ? predictAbandonSettlements(initial, abandonable)
    : abandonSettlements.map((settlement) => ({
        runId: settlement.run.id,
        status: settlement.status!,
        reason: settlement.reason,
        taskIds: settlement.taskIds
      }));

  const dataset = abandonedResults.length > 0 ? store.snapshot() : initial;
  const runs = (dataset.runs ?? []).filter((run) =>
    (!selectedRunIds || selectedRunIds.has(run.id)) &&
    inScope(run, input) &&
    !isTerminalRunStatus(run.status)
  );
  const candidates = runs
    .map((run) => reapCandidateForRun(dataset, run, input))
    .filter((candidate): candidate is ReapWorkflowRunCandidate => Boolean(candidate));
  const settlements = input.dryRun
    ? []
    : candidates.map((candidate) =>
        settleWorkflowRunFromTasksOnStore(store, {
          workspaceId: input.workspaceId,
          projectId: input.projectId,
          runId: candidate.runId,
          actorId: input.actorId,
          surface: input.surface,
          reason: `runs reap: ${candidate.reason}`,
          olderThanHours: input.olderThanHours,
          idempotencyKey: `runs-reap:${candidate.runId}:${candidate.status}`,
          now: input.now
        })
      );
  const allCandidates = [...abandonCandidates, ...candidates];
  const allSettlements = [...abandonSettlements, ...settlements];
  const candidateRunIds = new Set(allCandidates.map((candidate) => candidate.runId));
  const candidateAges = initialOpenRuns
    .filter((run) => candidateRunIds.has(run.id))
    .map((run) => (Date.parse(input.now ?? new Date().toISOString()) - Date.parse(run.updatedAt ?? run.startedAt)) / 3_600_000)
    .filter(Number.isFinite);
  return {
    dryRun: Boolean(input.dryRun),
    scanned: initialOpenRuns.length,
    reapable: allCandidates.length,
    reaped: allSettlements.filter((item) => item.settled).length,
    ids: allCandidates.map((candidate) => candidate.runId),
    candidates: allCandidates,
    settlements: allSettlements,
    abandonable,
    abandonedTaskIds: abandonedResults.map((result) => result.task.id),
    held: Math.max(0, initialOpenRuns.length - allCandidates.length),
    oldestCandidateAgeHours: candidateAges.length > 0 ? Math.max(...candidateAges) : undefined
  };
}

// Dry-run companion to settleRunAfterAbandon: predicts which runs would settle (and how)
// if the listed tasks were abandoned, without writing anything.
function predictAbandonSettlements(dataset: HubDataset, abandonable: StalledWorkflowTaskEvidence[]): ReapWorkflowRunCandidate[] {
  const abandonByRun = new Map<UUID, Set<UUID>>();
  for (const evidence of abandonable) {
    if (!evidence.runId) continue;
    const set = abandonByRun.get(evidence.runId) ?? new Set<UUID>();
    set.add(evidence.taskId);
    abandonByRun.set(evidence.runId, set);
  }
  const candidates: ReapWorkflowRunCandidate[] = [];
  for (const [runId, abandonIds] of abandonByRun) {
    const run = (dataset.runs ?? []).find((candidate) => candidate.id === runId);
    if (!run) continue;
    const tasks = (dataset.workflowTasks ?? []).filter((task) => task.runId === runId);
    const projected = tasks.map((task) =>
      abandonIds.has(task.id) ? { ...task, status: "cancelled" as WorkflowTaskStatus } : task
    );
    if (projected.length === 0 || !projected.every((task) => isTerminalWorkflowTaskStatus(task.status))) continue;
    const declaredGroups = declaredFanoutGroupIds(run);
    if (declaredGroups.length > 0) {
      // Match sharedFanoutRunStatus: a declared group decision is not the parent
      // decision while manual/legacy work shares the run, and an already-recorded
      // decision outranks the raw terminal statuses of its losing children.
      if (projected.some((task) => !task.fanOutGroupId || !declaredJoinPolicyForGroup(run, task.fanOutGroupId))) continue;
      const decisions = declaredGroups.map((groupId) => {
        const groupTasks = projected.filter((task) => task.fanOutGroupId === groupId);
        const policy = declaredJoinPolicyForGroup(run, groupId);
        if (!policy) return undefined;
        const existing = readFanoutLifecycle(run, groupId, projected, dataset.runEvents ?? []);
        if (existing?.settled && existing.status) return existing.status;
        if (!hasCompleteFanoutInventory(run, groupId, groupTasks, dataset.runEvents ?? [])) return undefined;
        const plan = plannedFanoutSettlement(policy, groupTasks);
        if (plan?.status === "succeeded" && fanoutRequiresVerification(run, groupId) &&
            !summarizeFleetJoinVerification(groupTasks).ready) plan.status = "failed";
        return plan?.status;
      });
      if (decisions.some((decision) => !decision)) continue;
      const status = decisions.includes("failed") ? "failed"
        : decisions.includes("cancelled") ? "cancelled" : "succeeded";
      candidates.push({
        runId,
        status,
        taskIds: projected.map((task) => task.id),
        reason: `${abandonIds.size} of ${projected.length} workflow task(s) would be abandoned as stalled; all declared groups would then settle`
      });
      continue;
    }
    candidates.push({
      runId,
      status: settlementStatusForTasks(projected),
      taskIds: projected.map((task) => task.id),
      reason: `${abandonIds.size} of ${projected.length} workflow task(s) would be abandoned as stalled; all tasks then terminal`
    });
  }
  return candidates;
}

export interface ListWorkflowTasksInput {
  workspaceId: UUID;
  projectId?: UUID;
  // REQUIRED privacy boundary: an agent pulls only the queue assigned to it.
  // The ONLY way to drop it is the explicit `allAssignedActors` opt-in below, so
  // an omitted actor can never silently widen a read.
  assignedActorId?: UUID;
  /** G227: workspace-wide inspection ("what tasks are open?"). */
  allAssignedActors?: boolean;
  /** Authenticated actor requesting a workspace-wide inspection. */
  requestingActorId?: UUID;
  status?: WorkflowTaskStatus[];
  /** Case-insensitive substring across title and description, applied before limit. */
  text?: string;
  /** Task-kind filter, applied before limit. */
  source?: WorkflowTaskKind[];
  /** Inclusive ISO timestamp lower bound on updatedAt, applied before limit. */
  updatedSince?: string;
  limit?: number;
}

/**
 * P3.R3 — the claimable-task read. A pure HubDataset query (no receipt/event/mutation)
 * scoped by assignedActorId AND status[] (default [waiting_agent]). This is distinct from
 * the hub_list_workflow_schedules task sub-filter, which scopes by workspace/project and then by
 * delegation readership (creator, assigned delegate, or an owner/admin seat):
 * here a worker agent pulls *its own* queue, then claims a task via complete_workflow_task.
 */
export function listWorkflowTasksFromDataset(dataset: HubDataset, input: ListWorkflowTasksInput): WorkflowTask[] {
  if (!input.assignedActorId && input.allAssignedActors !== true) {
    throw new Error("listWorkflowTasks requires assignedActorId, or an explicit allAssignedActors: true for a workspace-wide read.");
  }
  if (input.allAssignedActors === true) {
    if (!input.requestingActorId) {
      throw new Error("Workspace-wide workflow task inspection requires an authenticated requestingActorId.");
    }
    const role = resolveActorAccess(dataset, input.workspaceId, input.requestingActorId).role;
    if (role !== "owner" && role !== "admin") {
      throw new Error(
        `Workspace-wide workflow task inspection requires an owner/admin actor; got ${role ?? "no active role"}.`
      );
    }
  }
  const statuses = input.status && input.status.length > 0
    ? new Set<WorkflowTaskStatus>(input.status)
    : new Set<WorkflowTaskStatus>(["waiting_agent"]);
  const needle = input.text?.trim().toLowerCase();
  const sources = input.source && input.source.length > 0 ? new Set(input.source) : undefined;
  // A strict, zoned instant only. A looser reading would take a month name or a zone-less value and
  // resolve it in the host's timezone, so the same filter would cut at a different instant per machine.
  const updatedSinceMs = input.updatedSince === undefined ? undefined : isoInstantToEpochMs(input.updatedSince);
  if (updatedSinceMs === null) {
    throw new Error(`listWorkflowTasks updatedSince must be an ISO-8601 timestamp with a zone; got ${JSON.stringify(input.updatedSince)}.`);
  }
  const limit = input.limit === undefined ? 50 : Math.max(0, Math.floor(input.limit));
  const matchesActor = (task: WorkflowTask): boolean =>
    input.assignedActorId ? task.assignedActorId === input.assignedActorId : true;
  return (dataset.workflowTasks ?? [])
    .filter((task) =>
      inScope(task, input)
      && matchesActor(task)
      && statuses.has(task.status)
      && (!needle || `${task.title} ${task.description ?? ""}`.toLowerCase().includes(needle))
      && (!sources || sources.has(task.kind))
      && (updatedSinceMs === undefined || Date.parse(task.updatedAt) >= updatedSinceMs)
    )
    .sort((left, right) => compareIsoInstants(left.createdAt, right.createdAt) || left.id.localeCompare(right.id))
    .slice(0, limit);
}

export function claimWorkflowTaskOnStore(store: WorkflowTaskStore, input: ClaimWorkflowTaskInput): CreateWorkflowTaskResult {
  const plan = planWorkflowTaskClaim(store.snapshot(), input);
  if (plan.kind === "idempotent") {
    return {
      task: plan.task,
      receipt: store.appendReceipt(plan.receipt),
      existing: true,
      deduplicated: true
    };
  }
  const receipt = store.appendReceipt(plan.receipt);
  return { task: commitWorkflowTaskClaimOnStore(store, input, plan, receipt), receipt };
}

export function cancelWorkflowTaskOnStore(store: WorkflowTaskStore, input: CancelWorkflowTaskInput): CreateWorkflowTaskResult {
  const dataset = store.snapshot();
  const task = readWorkflowTaskFromDataset(dataset, input);
  if (!task) throw new Error(`Workflow task ${input.taskId} not found in scope.`);
  assertActorCanCancelTask(task, input.actorId);
  if (isTerminalWorkflowTaskStatus(task.status)) {
    throw new Error(`Workflow task ${task.id} is already ${task.status}.`);
  }
  const now = input.now ?? new Date().toISOString();
  assertClaimForTerminalWrite(task, { ...input, now }, "task-cancel");
  const receipt = store.appendReceipt(createReceipt({
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    actorId: input.actorId,
    toolName: "hub_cancel_workflow_task",
    riskLevel: "write",
    status: "executed",
    idempotencyKey: `workflow-task:${task.id}:terminal`,
    outputHash: sha256({ taskId: task.id, status: "cancelled", reason: input.reason }),
    metadata: { taskId: task.id, previousStatus: task.status },
    input: { taskId: task.id, reason: input.reason }
  }));
  const updated = store.appendWorkflowTask({
    ...clearTaskClaim(task),
    status: "cancelled",
    cancelledAt: now,
    updatedAt: now,
    version: (task.version ?? 1) + 1,
    cancelReason: input.reason,
    sourceReceiptIds: [...new Set([...task.sourceReceiptIds, receipt.id])]
  });
  syncDelegationRecordForTask({ store, task: updated, status: "cancelled", resultReceiptId: receipt.id, now });
  // Orphan lanes: a terminal run's timeline is sealed — recordRunEvent would throw AFTER
  // the task write above, reporting failure for a cancel that already happened. The receipt
  // stays the durable evidence; only live runs get the event + settle attempt.
  const parentRun = task.runId ? (dataset.runs ?? []).find((item) => item.id === task.runId) : undefined;
  if (task.runId && (!parentRun || !isTerminalRunStatus(parentRun.status))) {
    store.recordRunEvent({
      workspaceId: input.workspaceId,
      projectId: input.projectId,
      runId: task.runId,
      actorId: input.actorId,
      surface: task.assignedSurface ?? "cli",
      eventType: "DelegationResult",
      status: "cancelled",
      title: `${task.title} cancelled`,
      receiptId: receipt.id,
      safePayload: { taskId: task.id, reason: input.reason },
      idempotencyKey: `${task.id}:cancelled`
    });
    const fanout: FanoutJoinEvaluation = updated.fanOutGroupId
      ? evaluateFanoutJoinOnChildSettle(store, updated, {
          workspaceId: input.workspaceId,
          projectId: input.projectId,
          actorId: input.actorId,
          surface: task.assignedSurface ?? "cli",
          receiptId: receipt.id,
          now
        })
      : { declared: false, settled: false, taskIds: [] };
    if (!fanout.declared) {
      settleWorkflowRunFromTasksOnStore(store, {
        workspaceId: input.workspaceId,
        projectId: input.projectId,
        runId: task.runId,
        actorId: input.actorId,
        surface: task.assignedSurface ?? "cli",
        receiptId: receipt.id,
        reason: `workflow task ${task.id} cancelled`,
        now
      });
    }
  }
  return { task: updated, receipt };
}

// A widened claim is repo-relative: no absolute path and no `..` escape past the repo root.
// The fleet path normalizer collapses `.`/`..` and preserves a leading `/`, so an absolute or
// escaping input survives normalization as a `/…` or `..`-prefixed claim we can reject cleanly.
function validateWidenClaimPaths(addClaims: string[]): string[] {
  const validated: string[] = [];
  for (const raw of addClaims) {
    const trimmed = typeof raw === "string" ? raw.trim() : "";
    if (!trimmed) throw new Error("claims-widen requires non-empty --add paths.");
    const [normalized] = normalizeFleetLaneClaims([trimmed]);
    if (!normalized) throw new Error(`claims-widen path "${raw}" normalizes to empty; provide a repo-relative path.`);
    if (normalized.startsWith("/")) {
      throw new Error(`claims-widen path "${raw}" is absolute; lane claims must be repo-relative.`);
    }
    if (normalized === ".." || normalized.startsWith("../")) {
      throw new Error(`claims-widen path "${raw}" escapes the repository root; lane claims must stay inside the repo.`);
    }
    validated.push(normalized);
  }
  if (validated.length === 0) throw new Error("claims-widen requires at least one --add path.");
  return validated;
}

/**
 * Append lane claims to a LIVE (non-terminal) delegated task. This is the write path behind the
 * lane-claim guard's "ask the orchestrator to widen the lane claim" instruction: orchestrator-gated,
 * receipted (WORM), path-validated (repo-relative, no `..`/absolute escapes), and it rejects a claim
 * that overlaps a sibling lane in the same fanOutGroup unless `allowOverlap` is set with a `reason`.
 * Routes through the standard `appendWorkflowTask` seam so every backend persists identically.
 */
export function widenWorkflowTaskLaneClaimsOnStore(
  store: WorkflowTaskStore,
  input: WidenWorkflowTaskLaneClaimsInput
): CreateWorkflowTaskResult {
  const dataset = store.snapshot();
  const task = readWorkflowTaskFromDataset(dataset, input);
  if (!task) throw new Error(`Workflow task ${input.taskId} not found in scope.`);
  assertActorCanWidenTaskClaims(task, input.actorId);
  if (isTerminalWorkflowTaskStatus(task.status)) {
    throw new Error(`Workflow task ${task.id} is already ${task.status}; lane claims cannot be widened on a terminal task.`);
  }
  if (input.expectedVersion !== undefined && (task.version ?? 1) !== input.expectedVersion) {
    throw new Error(`Workflow task ${task.id} version mismatch: expected ${input.expectedVersion}, got ${task.version ?? 1}.`);
  }
  if (input.allowOverlap && !input.reason?.trim()) {
    throw new Error("claims-widen --allowOverlap requires a --reason explaining why the sibling overlap is intentional.");
  }
  const addedClaims = validateWidenClaimPaths(input.addClaims);
  const previousClaims = normalizeFleetLaneClaims(task.laneClaims);
  const mergedClaims = normalizeFleetLaneClaims([...(task.laneClaims ?? []), ...addedClaims]);
  const isNoOp = mergedClaims.length === previousClaims.length && mergedClaims.every((claim, index) => claim === previousClaims[index]);
  if (isNoOp) {
    throw new Error(`Workflow task ${task.id} already claims ${addedClaims.join(", ")}; nothing to widen.`);
  }

  // Sibling collision: a writable, non-terminal lane in the SAME fan-out group holding a claim that
  // may overlap a newly-added claim. Read-only siblings never write, so they cannot collide.
  if (!input.allowOverlap && task.fanOutGroupId) {
    const siblings = (dataset.workflowTasks ?? []).filter(
      (candidate) =>
        candidate.id !== task.id &&
        candidate.fanOutGroupId === task.fanOutGroupId &&
        inScope(candidate, input) &&
        !isTerminalWorkflowTaskStatus(candidate.status) &&
        !readFleetLaneMetadata(candidate.metadata)?.readOnly &&
        (candidate.laneClaims?.length ?? 0) > 0
    );
    for (const sibling of siblings) {
      for (const siblingClaim of normalizeFleetLaneClaims(sibling.laneClaims)) {
        const collidingAdd = addedClaims.find((added) => fleetLaneClaimsMayOverlap(added, siblingClaim));
        if (collidingAdd) {
          throw new Error(
            `claims-widen would overlap sibling lane ${sibling.id} (${siblingClaim}) with ${collidingAdd} in fan-out group ${task.fanOutGroupId}. ` +
            "Split the claim, hand the edit to the owning lane, or re-run with --allowOverlap and a --reason when the overlap is intentional."
          );
        }
      }
    }
  }

  const now = input.now ?? new Date().toISOString();
  const receipt = store.appendReceipt(createReceipt({
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    actorId: input.actorId,
    toolName: "hub_widen_workflow_task_lane_claims",
    riskLevel: "write",
    status: "executed",
    outputHash: sha256({ taskId: task.id, mergedClaims }),
    metadata: {
      taskId: task.id,
      previousClaims,
      addedClaims,
      mergedClaims,
      allowOverlap: input.allowOverlap === true,
      reason: input.reason?.trim() || undefined
    },
    input: { taskId: task.id, add: addedClaims, allowOverlap: input.allowOverlap === true, reason: input.reason?.trim() || undefined }
  }));
  // When an overlap is explicitly permitted, durably record the intent on the task's claim policy
  // so the batch preflight and downstream checks honor it the same way batch fan-out does.
  const metadata = input.allowOverlap
    ? {
        ...(task.metadata ?? {}),
        fleetClaimPolicy: {
          ...(isRecord(task.metadata?.fleetClaimPolicy) ? task.metadata!.fleetClaimPolicy : {}),
          allowOverlap: true,
          reason: input.reason?.trim()
        }
      }
    : task.metadata;
  const updated = store.appendWorkflowTask({
    ...task,
    laneClaims: mergedClaims,
    metadata,
    updatedAt: now,
    version: (task.version ?? 1) + 1,
    sourceReceiptIds: [...new Set([...task.sourceReceiptIds, receipt.id])]
  });
  // Keep the advisory delegation-record mirror of laneClaims honest.
  if (task.delegationId && store.appendDelegationRecord) {
    const delegation = (store.snapshot().delegationRecords ?? []).find((item) => item.id === task.delegationId);
    if (delegation) {
      store.appendDelegationRecord({ ...delegation, laneClaims: mergedClaims, updatedAt: now });
    }
  }
  return { task: updated, receipt };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

/**
 * Refuse a SUCCESS claim while the task's delegate still has an explicitly blocking question.
 *
 * This is deliberately shared by every backend. Supabase primes the task + messages through its
 * keyed point read before entering here; in-memory/JSONL already own an authoritative dataset.
 * A degraded execution projection is never evidence that the message set is empty — but a
 * caller that JUST completed a successful keyed message read (messagesFacetVerified) may trust
 * the primed dataset over a stale full-hydration degraded stamp. Honest terminal `failed` /
 * `blocked` writes are never gated: the guard exists to stop premature success claims, and a
 * pending blocking question on a failed task still resolves through its own TTL sweep.
 */
export function workflowTaskCompletionQuestionGuardError(
  dataset: HubDataset,
  task: WorkflowTask,
  now: string,
  options: { status?: WorkflowTask["status"]; messagesFacetVerified?: boolean } = {}
): Error | undefined {
  if ((options.status ?? "succeeded") !== "succeeded") return undefined;
  const degradedFacet = options.messagesFacetVerified ? undefined : executionReadDegradedFacet(dataset);
  if (degradedFacet || !Array.isArray(dataset.delegationMessages)) {
    const facet = degradedFacet ?? "delegation_messages";
    return new StoreTemporarilyUnavailableError(
      `workflow task ${task.id} completion could not verify blocking questions because the ${facet} facet failed to hydrate — retry; completion was refused`
    );
  }

  const nowMs = Date.parse(now);
  const pending = dataset.delegationMessages
    .filter((message) => {
      if (message.taskId !== task.id || message.kind !== "question" || message.status !== "pending") return false;
      if (message.blocking !== true) return false;
      if (!message.expiresAt) return true;
      const expiresAtMs = Date.parse(message.expiresAt);
      // A malformed expiry is not proof of expiry. Only a finite deadline at/before `now`
      // releases the guard; the existing run-settlement sweep records that TTL resolution.
      return !Number.isFinite(expiresAtMs) || expiresAtMs > nowMs;
    })
    .sort((left, right) => compareIsoInstants(left.createdAt, right.createdAt) || left.id.localeCompare(right.id));
  if (pending.length === 0) return undefined;

  const questions = pending
    .map((message) => `${message.id} (${message.expiresAt ? `expires ${message.expiresAt}` : "no TTL; answer required"})`)
    .join(", ");
  return new Error(
    `Workflow task ${task.id} has pending blocking questions: ${questions}. ` +
    "Answer each question from a distinct seat with 'hub task answer --messageId <question-id> --answer <answer>', " +
    "or wait for each TTL-backed question to expire to its proposed default, then retry 'hub task-complete'."
  );
}

export function completeWorkflowTaskOnStore(store: WorkflowTaskStore, input: CompleteWorkflowTaskInput): CreateWorkflowTaskResult {
  const dataset = store.snapshot();
  const task = readWorkflowTaskFromDataset(dataset, input);
  if (!task) throw new Error(`Workflow task ${input.taskId} not found in scope.`);
  assertActorCanCompleteTask(task, input.actorId);
  if (task.status === "cancelled") throw new Error(`Workflow task ${task.id} is cancelled; it cannot later write a success result.`);
  if (isTerminalWorkflowTaskStatus(task.status)) throw new Error(`Workflow task ${task.id} is already ${task.status}.`);
  if (task.approvalId) {
    const approval = dataset.approvals.find((item) => item.id === task.approvalId);
    if (!approval || approval.status !== "approved") {
      throw new Error(`Workflow task ${task.id} is waiting for approval ${task.approvalId}.`);
    }
  }
  const now = input.now ?? new Date().toISOString();
  const questionGuardError = workflowTaskCompletionQuestionGuardError(dataset, task, now, {
    status: input.status,
    messagesFacetVerified: input.messagesFacetVerified
  });
  if (questionGuardError) throw questionGuardError;
  assertClaimForTerminalWrite(task, { ...input, now }, "task-complete");
  const status = input.status ?? "succeeded";
  validateFleetCompletionResult({ task, status, safeResult: input.safeResult });
  // Accepted as a record, never as readiness: the caller, the receipt and the run event all carry
  // the stable code so the conductor and operator see why the join will refuse it.
  const fleetReadiness = describeFleetCompletionReadiness({ task, status, safeResult: input.safeResult });
  // Terminal completion is the full-row writer that exposed A18: historical/orphan tasks
  // arrived here without receiptId, then the result receipt landed while receipt_id stayed
  // NULL. Attach a canonical creation receipt before writing the terminal state.
  const creationReceiptId = task.receiptId ?? repairWorkflowTaskCreationReceipt(store, task).id;
  const receipt = store.appendReceipt(createReceipt({
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    actorId: input.actorId,
    toolName: "hub_complete_workflow_task",
    riskLevel: "write",
    status: input.receiptStatus ?? (status === "succeeded" ? "executed" : status === "failed" ? "failed" : "blocked"),
    // The terminal receipt key is ALWAYS task-scoped and verb-scoped: `appendReceipt` dedupes on
    // (workspace, project, actor, session, key) and nothing else, so a bare caller key would collapse
    // receipts across tasks and across verbs (task A's receipt returned for task B). A caller key
    // narrows the task-scoped key, it never replaces it — and when none is supplied the task-scoped
    // key is what makes a plain replay after an ambiguous failure converge on ONE terminal receipt.
    idempotencyKey: input.idempotencyKey
      ? `workflow-task:${task.id}:terminal:${input.idempotencyKey}`
      : `workflow-task:${task.id}:terminal`,
    outputHash: sha256(input.safeResult ?? { status, error: input.error }),
    metadata: {
      taskId: task.id,
      previousStatus: task.status,
      resultStatus: status,
      ...(fleetReadiness ? { fleetReadinessReasonCode: fleetReadiness.reasonCode } : {})
    },
    input: { taskId: task.id, status, resultHash: sha256(input.safeResult ?? {}) }
  }));
  const updated = store.appendWorkflowTask({
    ...clearTaskClaim(task),
    receiptId: creationReceiptId,
    status,
    // G226: a lane hands us the result it believes is stored verbatim. The raw-key strip
    // stays, but it must be VISIBLE — `redactedKeys` names every dropped path (e.g. a
    // reachability entry's `output`) so a completion contract requiring verbatim evidence
    // sees a truncation marker instead of a silently shorter object.
    // The 800-unit string cap is the other silent shortening: `truncatedFields` names it too,
    // because the stored result is the only copy a reviewer or orchestrator can read.
    safeResult: buildSafeEnvelope(input.safeResult, { markRedactions: true, markTruncations: true }),
    resultReceiptId: receipt.id,
    error: input.error,
    completedAt: now,
    updatedAt: now,
    version: (task.version ?? 1) + 1,
    sourceReceiptIds: [...new Set([...task.sourceReceiptIds, receipt.id])]
  });
  syncDelegationRecordForTask({ store, task: updated, status, resultReceiptId: receipt.id, now });
  const parentRun = task.runId ? (dataset.runs ?? []).find((item) => item.id === task.runId) : undefined;
  if (task.runId && (!parentRun || !isTerminalRunStatus(parentRun.status))) {
    store.recordRunEvent({
      workspaceId: input.workspaceId,
      projectId: input.projectId,
      runId: task.runId,
      actorId: input.actorId,
      surface: task.assignedSurface ?? "cli",
      eventType: "DelegationResult",
      status,
      title: `${task.title} ${status}`,
      receiptId: receipt.id,
      approvalId: task.approvalId,
      safePayload: {
        taskId: task.id,
        status,
        result: input.safeResult,
        error: input.error,
        ...(fleetReadiness ? { fleetReadiness } : {})
      },
      idempotencyKey: `${task.id}:result:${status}`
    });
    const fanout: FanoutJoinEvaluation = updated.fanOutGroupId
      ? evaluateFanoutJoinOnChildSettle(store, updated, {
          workspaceId: input.workspaceId,
          projectId: input.projectId,
          actorId: input.actorId,
          surface: task.assignedSurface ?? "cli",
          receiptId: receipt.id,
          now
        })
      : { declared: false, settled: false, taskIds: [] };
    if (!fanout.declared) {
      settleWorkflowRunFromTasksOnStore(store, {
        workspaceId: input.workspaceId,
        projectId: input.projectId,
        runId: task.runId,
        actorId: input.actorId,
        surface: task.assignedSurface ?? "cli",
        receiptId: receipt.id,
        reason: `workflow task ${task.id} ${status}`,
        now
      });
    }
  }
  return { task: updated, receipt, ...(fleetReadiness ? { fleetReadiness } : {}) };
}

export interface JoinFanoutStore extends WorkflowTaskStore {}

export interface JoinFanoutInput {
  workspaceId: UUID;
  projectId?: UUID;
  // Optional — defaults to the parent run's actorId when omitted.
  actorId?: UUID;
  runId: UUID;
  fanOutGroupId: UUID;
  joinPolicy: JoinPolicy;
  requireFleetVerification?: boolean;
  idempotencyKey?: string;
  now?: string;
}

export interface ChildFanoutSummary {
  taskId: UUID;
  status: WorkflowTaskStatus;
  safeResult?: Record<string, unknown>;
  resultReceiptId?: UUID;
  error?: string;
}

export interface JoinFanoutResult {
  fanOutGroupId: UUID;
  joinPolicy: JoinPolicy;
  children: ChildFanoutSummary[];
  fleetVerification?: FleetJoinVerification;
  event: RunEventRecord;
  winnerTaskId?: UUID;
  winnerTaskIds?: UUID[];
  settled?: boolean;
}

interface EvaluateFanoutJoinInput {
  workspaceId: UUID;
  projectId?: UUID;
  runId: UUID;
  fanOutGroupId: UUID;
  actorId?: UUID;
  surface?: AgentSurface;
  receiptId?: UUID;
  now?: string;
}

export interface FanoutJoinEvaluation {
  declared: boolean;
  settled: boolean;
  status?: Extract<RunStatus, "succeeded" | "failed" | "cancelled">;
  joinPolicy?: JoinPolicy;
  event?: RunEventRecord;
  run?: HubDataset["runs"][number];
  taskIds: UUID[];
  winnerTaskId?: UUID;
  winnerTaskIds?: UUID[];
}

/** Apply the same immutable winner set to join enforcement and fleet readiness views. */
export function fanoutVerificationTasks(tasks: WorkflowTask[], winnerTaskIds: UUID[]): WorkflowTask[] {
  const winners = new Set(winnerTaskIds);
  return winners.size === 0 ? tasks : tasks.filter((task) => {
    const fleet = readFleetLaneMetadata(task.metadata);
    return winners.has(task.id) || fleet?.laneRole === "code-reviewer" || fleet?.laneRole === "gate-reviewer";
  });
}

function detachOpenFirstSuccessSiblings(
  store: WorkflowTaskStore,
  input: EvaluateFanoutJoinInput,
  winnerTaskId: UUID,
  now: string
): void {
  const reason = "detached:join-first-success";
  const dataset = store.snapshot();
  const run = (dataset.runs ?? []).find((item) => item.id === input.runId && inScope(item, input));
  if (!run || isTerminalRunStatus(run.status)) return;
  const siblings = (dataset.workflowTasks ?? []).filter((task) =>
    task.runId === input.runId &&
    task.fanOutGroupId === input.fanOutGroupId &&
    task.id !== winnerTaskId &&
    inScope(task, input) &&
    !isTerminalWorkflowTaskStatus(task.status)
  );
  for (const sibling of siblings) {
    const receipt = store.appendReceipt(createReceipt({
      workspaceId: input.workspaceId,
      projectId: input.projectId,
      actorId: input.actorId ?? run.actorId,
      toolName: "hub_evaluate_fanout_join",
      riskLevel: "write",
      status: "executed",
      idempotencyKey: `workflow-task:${sibling.id}:terminal`,
      outputHash: sha256({ taskId: sibling.id, status: "cancelled", reason, fanOutGroupId: input.fanOutGroupId }),
      metadata: {
        taskId: sibling.id,
        previousStatus: sibling.status,
        detachedByFanout: input.fanOutGroupId,
        winnerTaskId
      },
      input: { taskId: sibling.id, reason, fanOutGroupId: input.fanOutGroupId }
    }));
    const updated = store.appendWorkflowTask({
      ...clearTaskClaim(sibling),
      status: "cancelled",
      cancelledAt: now,
      updatedAt: now,
      version: (sibling.version ?? 1) + 1,
      cancelReason: reason,
      metadata: {
        ...(sibling.metadata ?? {}),
        detachedByFanout: input.fanOutGroupId
      },
      sourceReceiptIds: [...new Set([...sibling.sourceReceiptIds, receipt.id])]
    });
    syncDelegationRecordForTask({ store, task: updated, status: "cancelled", resultReceiptId: receipt.id, now });
    store.recordRunEvent({
      workspaceId: input.workspaceId,
      projectId: input.projectId,
      runId: input.runId,
      actorId: input.actorId ?? run.actorId,
      surface: sibling.assignedSurface ?? input.surface ?? run.surface,
      eventType: "DelegationResult",
      status: "cancelled",
      title: `${sibling.title} detached`,
      receiptId: receipt.id,
      safePayload: {
        taskId: sibling.id,
        status: "cancelled",
        reason,
        detachedByFanout: input.fanOutGroupId,
        winnerTaskId
      },
      idempotencyKey: `${sibling.id}:cancelled`
    });
  }
}

function closeFanoutRun(
  store: WorkflowTaskStore,
  input: EvaluateFanoutJoinInput,
  run: HubDataset["runs"][number],
  policy: JoinPolicy,
  status: Extract<RunStatus, "succeeded" | "failed" | "cancelled">,
  taskIds: UUID[],
  event: RunEventRecord,
  winnerTaskIds: UUID[],
  now: string,
  parentStatus = status
): HubDataset["runs"][number] {
  const { winnerTaskId: _priorWinner, winnerTaskIds: _priorWinners, requireFleetVerification: _priorRequired,
    fleetVerification: _priorVerification, ...priorSummary } = run.safeSummary ?? {};
  const winnerFields = winnerTaskIds.length === 1
    ? { winnerTaskId: winnerTaskIds[0], winnerTaskIds }
    : winnerTaskIds.length > 1
      ? { winnerTaskIds }
      : {};
  const closeInput = {
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    runId: run.id,
    actorId: input.actorId ?? run.actorId,
    surface: input.surface ?? run.surface,
    receiptId: input.receiptId,
    summary: `Fan-out ${input.fanOutGroupId} ${status} under ${policy}`,
    safeSummary: {
      ...priorSummary,
      fanOutGroupId: input.fanOutGroupId,
      joinPolicy: policy,
      settled: true,
      settlementStatus: status,
      childCount: taskIds.length,
      taskIds,
      ...(fanoutRequiresVerification(run, input.fanOutGroupId)
        ? { requireFleetVerification: true, fleetVerification: event.safePayload?.fleetVerification } : {}),
      ...winnerFields
    },
    idempotencyKey: `fanout:${input.fanOutGroupId}:run:${parentStatus}`,
    metadata: {
      ...(run.metadata ?? {}),
      fanOutGroupId: input.fanOutGroupId,
      joinPolicy: policy,
      settlementEventId: event.id,
      ...winnerFields
    },
    now
  };
  const result = parentStatus === "failed"
    ? failRunOnStore(store, closeInput)
    : parentStatus === "cancelled"
      ? cancelRunOnStore(store, closeInput)
      : finishRunOnStore(store, closeInput);
  if (hasExpiredDelegationQuestionForRun(store.snapshot(), input.workspaceId, input.projectId, run.id, now)) {
    sweepExpiredDelegationQuestionsOnStore(store as WorkflowTaskStore & DelegationMessageStore, {
      workspaceId: input.workspaceId,
      projectId: input.projectId,
      actorId: input.actorId ?? run.actorId,
      surface: input.surface ?? run.surface,
      runId: run.id,
      now
    });
  }
  return result.run;
}

function fanoutSettlementStatus(payload: Record<string, unknown> | undefined): Extract<RunStatus, "succeeded" | "failed" | "cancelled"> {
  const status = provenFanoutSettlementStatus(payload);
  if (!status) throw new Error("Fan-out has invalid settlement evidence; refresh the run events before joining.");
  return status;
}

/** A settled group is not evidence that the other groups sharing its run have settled. */
function sharedFanoutRunStatus(
  dataset: HubDataset,
  run: HubDataset["runs"][number],
  input: EvaluateFanoutJoinInput
): Extract<RunStatus, "succeeded" | "failed" | "cancelled"> | undefined {
  const policies = run.safeSummary?.fanOutJoinPolicies;
  const groupIds = new Set(isRecord(policies)
    ? Object.keys(policies).filter((id) => validStoredJoinPolicy(policies[id]))
    : []);
  groupIds.add(input.fanOutGroupId);
  for (const task of dataset.workflowTasks ?? []) {
    if (task.runId !== run.id || task.workspaceId !== run.workspaceId ||
        (run.projectId && task.projectId !== run.projectId)) continue;
    // A mixed legacy/manual run still belongs to its caller, not one declared group.
    if (!task.fanOutGroupId || !declaredJoinPolicyForGroup(run, task.fanOutGroupId)) return undefined;
    groupIds.add(task.fanOutGroupId);
  }
  const statuses: Array<Extract<RunStatus, "succeeded" | "failed" | "cancelled">> = [];
  for (const groupId of groupIds) {
    const event = fanoutJoinEvent(dataset, run.id, groupId);
    if (!event || event.safePayload?.settled !== true) return undefined;
    const projection = readFanoutLifecycle(run, groupId, dataset.workflowTasks ?? [], dataset.runEvents ?? []);
    if (!projection?.settled || !projection.status) return undefined;
    statuses.push(projection.status);
  }
  // Aggregate group outcomes, not child statuses: first-success cancels its losing children.
  return statuses.includes("failed") ? "failed" : statuses.includes("cancelled") ? "cancelled" : "succeeded";
}

/**
 * One implementation for every backend. The stable FanoutJoined event is the winner CAS:
 * Supabase serializes append_run_event per run and returns the existing row for a duplicate
 * `(run_id, idempotency_key)` before checking terminal state; in-memory/event stores mirror
 * the same first-write-wins contract.
 */
export function evaluateFanoutJoinForGroupOnStore(
  store: WorkflowTaskStore,
  input: EvaluateFanoutJoinInput
): FanoutJoinEvaluation {
  let dataset = store.snapshot();
  let run = (dataset.runs ?? []).find((item) => item.id === input.runId && inScope(item, input));
  if (!run) throw new Error(`Run ${input.runId} not found in scope.`);
  const policy = declaredJoinPolicyForGroup(run, input.fanOutGroupId);
  let tasks = (dataset.workflowTasks ?? []).filter((task) =>
    task.runId === input.runId && task.fanOutGroupId === input.fanOutGroupId && inScope(task, input)
  );
  const taskIds = tasks.map((task) => task.id);
  if (!policy) return { declared: false, settled: false, taskIds };

  const previousEvent = fanoutJoinEvent(dataset, input.runId, input.fanOutGroupId);
  if (previousEvent) assertFanoutEventIdentity(previousEvent, run, input.fanOutGroupId);
  let event = previousEvent?.safePayload?.settled === true ? previousEvent : undefined;
  const requireFleetVerification = fanoutRequiresVerification(run, input.fanOutGroupId);
  if (event) assertFanoutSettlementEvidence(event.safePayload, input.fanOutGroupId, policy, tasks, requireFleetVerification);
  if (!event && !hasCompleteFanoutInventory(run, input.fanOutGroupId, tasks, dataset.runEvents ?? [])) {
    return { declared: true, settled: false, joinPolicy: policy, run, taskIds };
  }
  const plan = event ? undefined : plannedFanoutSettlement(policy, tasks);
  if (!event && !plan) return { declared: true, settled: false, joinPolicy: policy, run, taskIds };

  const now = input.now ?? new Date().toISOString();
  if (!event) {
    const fleetVerification = requireFleetVerification ? summarizeFleetJoinVerification(tasks, dataset.actors) : undefined;
    // The opt-in all contract waits for every terminal child. A blocked/failed/uncovered
    // verification then fails the group; it does not keep immutable children waiting forever.
    if (plan!.status === "succeeded" && fleetVerification && !fleetVerification.ready) plan!.status = "failed";
    const winnerTaskIds = plan?.winnerTaskIds ?? [];
    const winnerFields = winnerTaskIds.length === 1
      ? { winnerTaskId: winnerTaskIds[0], winnerTaskIds }
      : winnerTaskIds.length > 1
        ? { winnerTaskIds }
        : {};
    event = store.recordRunEvent({
      workspaceId: input.workspaceId,
      projectId: input.projectId,
      runId: input.runId,
      actorId: input.actorId ?? run.actorId,
      surface: input.surface ?? run.surface,
      eventType: "FanoutJoined",
      status: plan!.status,
      title: `Fan-out ${input.fanOutGroupId} settled`,
      receiptId: input.receiptId,
      idempotencyKey: `fanout:${input.fanOutGroupId}:${previousEvent ? "settled" : "joined"}`,
      occurredAt: now,
      safePayload: {
        fanOutGroupId: input.fanOutGroupId,
        joinPolicy: policy,
        settled: true,
        settlementStatus: plan!.status,
        childCount: tasks.length,
        taskIds,
        childStatuses: tasks.map((task) => task.status),
        receiptIds: tasks.map((task) => task.resultReceiptId).filter((id): id is UUID => Boolean(id)),
        ...(fleetVerification ? { requireFleetVerification: true, fleetVerification } : {}),
        ...winnerFields
      }
    });
    // A durable duplicate is the winner, never a proposal. Legacy collections cannot
    // acquire settlement semantics through receipt/event replay.
    assertFanoutEventIdentity(event, run, input.fanOutGroupId);
    assertFanoutSettlementEvidence(event.safePayload, input.fanOutGroupId, policy, tasks, requireFleetVerification);
  }

  const payload = event.safePayload as Record<string, unknown> | undefined;
  const recordedStatus = fanoutSettlementStatus(payload);
  const winnerTaskIds = winnerTaskIdsFromPayload(payload);
  const winnerTaskId = winnerTaskIds.length === 1 ? winnerTaskIds[0] : undefined;
  if (policy === "first-success" && recordedStatus === "succeeded" && winnerTaskId) {
    detachOpenFirstSuccessSiblings(store, input, winnerTaskId, now);
  }

  dataset = store.snapshot();
  run = (dataset.runs ?? []).find((item) => item.id === input.runId && inScope(item, input));
  tasks = (dataset.workflowTasks ?? []).filter((task) =>
    task.runId === input.runId && task.fanOutGroupId === input.fanOutGroupId && inScope(task, input)
  );
  const parentStatus = run ? sharedFanoutRunStatus(dataset, run, input) : undefined;
  const settledRun = run && !isTerminalRunStatus(run.status) && parentStatus
    ? closeFanoutRun(store, input, run, policy, recordedStatus, tasks.map((task) => task.id), event, winnerTaskIds, now, parentStatus)
    : run;
  return {
    declared: true,
    settled: true,
    status: recordedStatus,
    joinPolicy: policy,
    event,
    run: settledRun,
    taskIds: tasks.map((task) => task.id),
    ...(winnerTaskId ? { winnerTaskId } : {}),
    ...(winnerTaskIds.length > 0 ? { winnerTaskIds } : {})
  };
}

export function evaluateFanoutJoinOnChildSettle(
  store: WorkflowTaskStore,
  task: WorkflowTask,
  input: Omit<EvaluateFanoutJoinInput, "runId" | "fanOutGroupId">
): FanoutJoinEvaluation {
  if (!task.runId || !task.fanOutGroupId) return { declared: false, settled: false, taskIds: [] };
  try {
    return evaluateFanoutJoinForGroupOnStore(store, {
      ...input,
      runId: task.runId,
      fanOutGroupId: task.fanOutGroupId
    });
  } catch (error) {
    // The child's terminal write is already admitted. Windowed sibling evidence must
    // not turn that success into an exception or skip a hosted flush. Explicit joins
    // still refuse missing evidence through evaluateFanoutJoinForGroupOnStore.
    if (!(error instanceof FanoutSettlementEvidenceError) || error.evidence !== "missing") throw error;
    return { declared: true, settled: false, taskIds: [task.id] };
  }
}

function childSummary(task: WorkflowTask): ChildFanoutSummary {
  return {
    taskId: task.id,
    status: task.status,
    safeResult: task.safeResult,
    resultReceiptId: task.resultReceiptId,
    error: task.error
  };
}

function synthesizedJoinedEvent(
  run: HubDataset["runs"][number],
  fanOutGroupId: UUID,
  policy: JoinPolicy,
  children: ChildFanoutSummary[]
): RunEventRecord {
  const winnerTaskIds = winnerTaskIdsFromPayload(run.safeSummary);
  return buildRunEventRecord({
    workspaceId: run.workspaceId,
    projectId: run.projectId,
    runId: run.id,
    actorId: run.actorId,
    surface: run.surface,
    sessionId: run.sessionId,
    eventType: "FanoutJoined",
    status: fanoutSettlementStatus(run.safeSummary),
    title: `Fan-out ${fanOutGroupId} settled`,
    idempotencyKey: `fanout:${fanOutGroupId}:joined`,
    occurredAt: run.updatedAt,
    sequence: Math.max(1, run.lastSequence),
    safePayload: {
      fanOutGroupId,
      joinPolicy: policy,
      settled: true,
      settlementStatus: fanoutSettlementStatus(run.safeSummary),
      childCount: children.length,
      taskIds: children.map((child) => child.taskId),
      childStatuses: children.map((child) => child.status),
      ...(fanoutRequiresVerification(run, fanOutGroupId)
        ? { requireFleetVerification: true, fleetVerification: run.safeSummary?.fleetVerification } : {}),
      ...(winnerTaskIds.length === 1 ? { winnerTaskId: winnerTaskIds[0], winnerTaskIds } : {}),
      ...(winnerTaskIds.length > 1 ? { winnerTaskIds } : {})
    },
    metadata: { synthesizedFromRunRow: true, reason: "fanout-join-event-windowed-out" }
  });
}

/**
 * Explicit collect + verification. Declared policies are evaluated by terminal writes; this
 * call returns their recorded winner even when quorum children remain open or first-success
 * siblings were detached. Old runs with no declaration retain the original all-terminal
 * guard and verbatim policy label behavior.
 */
export function joinFanoutOnStore(store: JoinFanoutStore, input: JoinFanoutInput): JoinFanoutResult {
  let dataset = store.snapshot();
  let run = (dataset.runs ?? []).find((item) => item.id === input.runId && inScope(item, input));
  if (!run) throw new Error(`Run ${input.runId} not found in scope.`);
  const declaredPolicy = declaredJoinPolicyForGroup(run, input.fanOutGroupId);
  if (declaredPolicy && !isTerminalRunStatus(run.status)) {
    evaluateFanoutJoinForGroupOnStore(store, input);
    dataset = store.snapshot();
    run = (dataset.runs ?? []).find((item) => item.id === input.runId && inScope(item, input));
    if (!run) throw new Error(`Run ${input.runId} not found in scope.`);
  }

  const childTasks = (dataset.workflowTasks ?? []).filter((task) =>
    task.runId === input.runId && task.fanOutGroupId === input.fanOutGroupId && inScope(task, input)
  );
  const children = childTasks.map(childSummary);
  const recordedEvent = fanoutJoinEvent(dataset, input.runId, input.fanOutGroupId);
  if (recordedEvent) assertFanoutEventIdentity(recordedEvent, run, input.fanOutGroupId);
  const recordedPayload = recordedEvent?.safePayload as Record<string, unknown> | undefined;
  const matchingSummary = run.safeSummary?.fanOutGroupId === input.fanOutGroupId && run.safeSummary.settled === true
    ? run.safeSummary
    : undefined;
  const settlementPayload = recordedEvent ? (recordedPayload?.settled === true ? recordedPayload : undefined) : matchingSummary;
  if (declaredPolicy && settlementPayload) {
    assertFanoutSettlementEvidence(settlementPayload, input.fanOutGroupId, declaredPolicy, childTasks, fanoutRequiresVerification(run, input.fanOutGroupId));
  }
  if (declaredPolicy && !settlementPayload && !hasCompleteFanoutInventory(run, input.fanOutGroupId, childTasks, dataset.runEvents ?? [])) {
    throw new Error(`Fan-out group ${input.fanOutGroupId} has incomplete declaration evidence; finish batch registration and refresh every child before joining.`);
  }
  const winnerTaskIds = winnerTaskIdsFromPayload(settlementPayload);
  const childIds = new Set(childTasks.map((task) => task.id));
  if (winnerTaskIds.some((taskId) => !childIds.has(taskId))) {
    throw new Error(`Fan-out winner does not belong to the requested group ${input.fanOutGroupId}; refresh its task and settlement evidence.`);
  }
  const winnerTaskId = winnerTaskIds.length === 1 ? winnerTaskIds[0] : undefined;
  const settled = Boolean(declaredPolicy && settlementPayload);
  const openChildren = children.filter((child) => !isTerminalWorkflowTaskStatus(child.status));
  if (openChildren.length > 0 && !settled) {
    throw new Error(
      `Fan-out group ${input.fanOutGroupId} cannot be joined until all children are terminal; open children: ${openChildren.map((child) => `${child.taskId}:${child.status}`).join(", ")}.`
    );
  }
  if (declaredPolicy && isTerminalRunStatus(run.status) && !settled) {
    throw new Error(`Fan-out group ${input.fanOutGroupId} has no matching settlement evidence; refresh the run events before joining.`);
  }

  const verificationTasks = fanoutVerificationTasks(childTasks, winnerTaskIds);
  const fleetVerification = summarizeFleetJoinVerification(verificationTasks, dataset.actors);
  const shouldRecordFleetVerification = input.requireFleetVerification === true ||
    fleetVerification.required ||
    fleetVerification.approvedVerifierTaskIds.length > 0 ||
    fleetVerification.rejectedVerifierTaskIds.length > 0 ||
    fleetVerification.verificationNotPassedTaskIds.length > 0;
  if (input.requireFleetVerification === true && !fleetVerification.ready) {
    throw new Error(`Fan-out group ${input.fanOutGroupId} is not fleet-verified: ${fleetVerification.notes.join(" ")}`);
  }

  const joinPolicy = declaredPolicy ?? input.joinPolicy;
  const event = recordedEvent ?? (settled
    ? synthesizedJoinedEvent(run, input.fanOutGroupId, joinPolicy, children)
    : store.recordRunEvent({
        workspaceId: input.workspaceId,
        projectId: input.projectId,
        runId: input.runId,
        actorId: input.actorId,
        eventType: "FanoutJoined",
        idempotencyKey: input.idempotencyKey ?? `fanout:${input.fanOutGroupId}:joined`,
        occurredAt: input.now,
        safePayload: {
          fanOutGroupId: input.fanOutGroupId,
          joinPolicy: input.joinPolicy,
          childCount: children.length,
          childStatuses: children.map((child) => child.status),
          receiptIds: children.map((child) => child.resultReceiptId).filter((id): id is UUID => Boolean(id)),
          ...(shouldRecordFleetVerification ? { fleetVerification } : {})
        }
      }));

  return {
    fanOutGroupId: input.fanOutGroupId,
    joinPolicy,
    children,
    ...(shouldRecordFleetVerification ? { fleetVerification } : {}),
    event,
    ...(winnerTaskId ? { winnerTaskId } : {}),
    ...(winnerTaskIds.length > 0 ? { winnerTaskIds } : {}),
    ...(declaredPolicy ? { settled } : {})
  };
}
