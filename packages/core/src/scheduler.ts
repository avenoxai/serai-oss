import { randomUUID } from "node:crypto";
import { resolveActorAccess } from "./access.js";
import { compareIsoInstants, isIsoInstant, isoInstantToEpochMs } from "./iso-instant.js";
import { canonicalTargetToolName } from "./context/tools.js";
import { createReceipt, sha256 } from "./receipt.js";
import { buildSafeEnvelope } from "./war-room.js";
import type { RecipePlanRunResult, RecipeStore } from "./recipes.js";
import type { SkillLifecycleStore } from "./skill-forge.js";
import type { JanitorStore, RunJanitorResult } from "./janitor.js";
import type { LifecycleExecution, LifecyclePlan } from "./data-lifecycle/plan.js";
import type { LedgerWindowCounts, MetricRegression, MetricSnapshotStore } from "./metric-snapshots.js";
import type { CreateWorkflowTaskResult, WorkflowTaskStore } from "./workflow-runs.js";
import type {
  AgentSurface,
  DelegationRecord,
  ForgeActionEvent,
  HubDataset,
  OperationCycleRecord,
  ResourceScope,
  SkillImprovementRecommendation,
  ToolCallReceipt,
  UUID,
  WorkflowSchedule,
  WorkflowScheduleStatus,
  WorkflowScheduleTargetKind
} from "./types.js";
import { registerInMemoryScheduleOperations } from "./store/scheduler-adapter.js";
import { finishWorkflowScheduleRunPlan, prepareWorkflowScheduleRun, type RunWorkflowScheduleInput, type WorkflowScheduleRunPlan } from "./decisions/schedule-run.js";

export type { RunWorkflowScheduleInput, WorkflowScheduleRunPlan } from "./decisions/schedule-run.js";

// SkillLifecycleStore is folded in so a materialized gardener schedule can drive the D3
// promotion + hygiene actuation (candidate/usage/tombstone appends + versioning) through the
// same store. All real callers pass a full HubStore, so this is satisfied everywhere.
export interface ScheduleStore extends RecipeStore, WorkflowTaskStore, SkillLifecycleStore, MetricSnapshotStore, JanitorStore {
  appendDelegationRecord(record: DelegationRecord): DelegationRecord;
  appendForgeActionEvent(event: ForgeActionEvent): ForgeActionEvent;
  appendSkillImprovement(recommendation: SkillImprovementRecommendation): SkillImprovementRecommendation;
  appendSkillForgeCluster(cluster: HubDataset["skillForgeClusters"][number]): HubDataset["skillForgeClusters"][number];
  appendWorkflowSchedule(schedule: WorkflowSchedule): WorkflowSchedule;
  // Operations Layer v1: an `operation` schedule opens a cycle when it fires.
  appendOperationCycle(cycle: OperationCycleRecord): OperationCycleRecord;
  appendHealthScoreSnapshot(snapshot: HubDataset["healthScoreSnapshots"][number]): HubDataset["healthScoreSnapshots"][number];
}

export interface CreateWorkflowScheduleInput {
  workspaceId: UUID;
  projectId?: UUID;
  actorId: UUID;
  surface: AgentSurface;
  name: string;
  description?: string;
  targetKind: WorkflowScheduleTargetKind;
  targetRecipeId?: UUID;
  targetRecipeSlug?: string;
  targetToolName?: string;
  targetWorkflowId?: UUID;
  targetOperationId?: UUID;
  paramValues?: Record<string, unknown>;
  toolInput?: Record<string, unknown>;
  intervalMinutes?: number;
  timezone?: string;
  nextRunAt: string;
  idempotencyKey?: string;
  metadata?: Record<string, unknown>;
  now?: string;
}

export interface CreateWorkflowScheduleResult {
  schedule: WorkflowSchedule;
  receipt: ToolCallReceipt;
  existing?: boolean;
}

export interface ListWorkflowSchedulesInput {
  workspaceId: UUID;
  projectId?: UUID;
  status?: WorkflowScheduleStatus;
  limit?: number;
}

export interface PauseWorkflowScheduleInput {
  workspaceId: UUID;
  projectId?: UUID;
  actorId: UUID;
  scheduleId: UUID;
  paused?: boolean;
  now?: string;
}


export interface RunWorkflowScheduleResult {
  schedule: WorkflowSchedule;
  task?: CreateWorkflowTaskResult["task"];
  receipt?: CreateWorkflowTaskResult["receipt"];
  recipeRun?: RecipePlanRunResult;
  janitorRun?: RunJanitorResult;
  lifecyclePlan?: LifecyclePlan;
  lifecycleExecution?: LifecycleExecution;
  skipped?: boolean;
  existing?: boolean;
  regressions?: MetricRegression[];
  /** Materialization evidence survives lost ownership; it never grants another worker's lease. */
  recovery?: {
    state: "claim-lost" | "lease-expired" | "lease-invalid" | "clock-before-state";
    materialized: boolean;
  };
}


export interface WorkflowScheduleRunRepository extends ScheduleStore {
  runWorkflowScheduleNow(input: RunWorkflowScheduleInput): RunWorkflowScheduleResult;
  /** Optional Supabase compare-and-swap due-run claim. See `SchedulesRepository.runWorkflowScheduleNowAtomic` in contracts/repositories.ts for the per-backend atomicity contract (cross-process exclusion on Supabase only). */
  runWorkflowScheduleNowAtomic?(input: RunWorkflowScheduleInput): Promise<RunWorkflowScheduleResult>;
}

export interface RunDueWorkflowSchedulesInput {
  workspaceId: UUID;
  projectId?: UUID;
  actorId: UUID;
  surface: AgentSurface;
  /** See {@link RunWorkflowScheduleInput.trustedSystemMaintenanceActorId}; forwarded per due schedule. */
  trustedSystemMaintenanceActorId?: UUID;
  now?: string;
}

export interface RunDueWorkflowSchedulesResult {
  ran: RunWorkflowScheduleResult[];
  skipped: WorkflowSchedule[];
}

export { SCHEDULE_WATCHDOG_MISSED_TICKS, readScheduleWatchdogState, type ScheduleWatchdogState } from "./scheduler-watchdog.js";

function scoped(projectId?: UUID): { scope: ResourceScope; projectId?: UUID } {
  return projectId ? { scope: "project", projectId } : { scope: "global" };
}

function inScope(resource: { workspaceId: UUID; projectId?: UUID; scope?: ResourceScope }, input: { workspaceId: UUID; projectId?: UUID }): boolean {
  if (resource.workspaceId !== input.workspaceId) return false;
  if (!input.projectId) return !resource.projectId || resource.scope === "global";
  return !resource.projectId || resource.scope === "global" || resource.projectId === input.projectId;
}

function sameProject(left?: UUID, right?: UUID): boolean {
  return (left ?? "") === (right ?? "");
}

/** Compatibility entry: the passive planner receives the clock and token from this shell. */
export function planWorkflowScheduleRun(dataset: HubDataset, input: RunWorkflowScheduleInput, claimToken = randomUUID()): WorkflowScheduleRunPlan {
  const prepared = prepareWorkflowScheduleRun(dataset, input);
  if (prepared.kind === "skipped") return prepared;
  return finishWorkflowScheduleRunPlan(dataset, input, prepared.schedule, {
    now: input.now ?? new Date().toISOString(),
    claimToken
  });
}

function existingScheduleByIdempotency(dataset: HubDataset, input: CreateWorkflowScheduleInput): WorkflowSchedule | undefined {
  if (!input.idempotencyKey) return undefined;
  return (dataset.workflowSchedules ?? []).find(
    (schedule) =>
      schedule.workspaceId === input.workspaceId &&
      sameProject(schedule.projectId, input.projectId) &&
      schedule.metadata?.idempotencyKey === input.idempotencyKey
  );
}

/**
 * A creation key names one schedule, and that schedule's target is part of what the key names: a
 * replay that asks for a different target is a conflict, not a request for the stored schedule.
 * The actor is deliberately not compared (template installs and bench seeding replay one key from
 * several actors). A stored null and an absent field are the same unset target.
 */
function scheduleTargetMatchesInput(schedule: WorkflowSchedule, input: CreateWorkflowScheduleInput): boolean {
  const same = (stored: unknown, requested: unknown) => (stored ?? undefined) === (requested ?? undefined);
  return schedule.targetKind === input.targetKind
    && same(schedule.targetRecipeId, input.targetRecipeId)
    && same(schedule.targetRecipeSlug, input.targetRecipeSlug)
    && same(schedule.targetToolName, input.targetToolName)
    && same(schedule.targetWorkflowId, input.targetWorkflowId)
    && same(schedule.targetOperationId, input.targetOperationId);
}

export function listWorkflowSchedules(dataset: HubDataset, input: ListWorkflowSchedulesInput): WorkflowSchedule[] {
  const limit = input.limit !== undefined && Number.isFinite(input.limit)
    ? Math.max(0, Math.floor(input.limit))
    : undefined;
  const schedules = (dataset.workflowSchedules ?? [])
    .filter((schedule) => inScope(schedule, input))
    .filter((schedule) => !input.status || schedule.status === input.status)
    .sort((left, right) => compareIsoInstants(left.nextRunAt, right.nextRunAt));
  return limit === undefined ? schedules : schedules.slice(0, limit);
}

/**
 * The form of a schedule row that a listing returns. The run claim token is what lets its holder
 * finish or release the run, so it is never part of a listing, for any caller. Who holds the claim
 * and until when (`claimedByActorId`, `claimLeaseExpiresAt`, `claimDueAt`) stay readable. Returns a
 * copy; the stored row keeps its token.
 */
export function workflowScheduleForListing(schedule: WorkflowSchedule): Omit<WorkflowSchedule, "claimToken"> {
  const { claimToken: _claimToken, ...listed } = schedule;
  return listed;
}

/**
 * The form of a schedule create, pause or run result that an agent-facing edge (the CLI handler,
 * the governed native tool) returns: the same result with its schedule row in listing form. These
 * results echo the stored row, which holds a live run claim token whenever a run is in flight, and
 * the caller is not necessarily the claim holder. Callers inside the hub that drive a run (the
 * schedule ticker) keep the raw result from the core functions.
 */
export function workflowScheduleResultForCaller<T extends { schedule: WorkflowSchedule }>(
  result: T
): Omit<T, "schedule"> & { schedule: Omit<WorkflowSchedule, "claimToken"> } {
  return { ...result, schedule: workflowScheduleForListing(result.schedule) };
}

/** {@link workflowScheduleResultForCaller} for a due-run batch: every ran and skipped schedule row. */
export function workflowSchedulesDueResultForCaller(result: RunDueWorkflowSchedulesResult): {
  ran: Array<Omit<RunWorkflowScheduleResult, "schedule"> & { schedule: Omit<WorkflowSchedule, "claimToken"> }>;
  skipped: Array<Omit<WorkflowSchedule, "claimToken">>;
} {
  return {
    ...result,
    ran: result.ran.map(workflowScheduleResultForCaller),
    skipped: result.skipped.map(workflowScheduleForListing)
  };
}

export function createWorkflowScheduleOnStore(store: ScheduleStore, input: CreateWorkflowScheduleInput): CreateWorkflowScheduleResult {
  const dataset = store.snapshot();
  if (
    input.intervalMinutes !== undefined
    && (!Number.isInteger(input.intervalMinutes) || input.intervalMinutes <= 0)
  ) {
    throw new Error("Workflow schedule intervalMinutes must be a positive integer when provided.");
  }
  if (input.targetKind === "janitor") {
    if (input.projectId) {
      throw new Error(
        "Project schedules cannot target the global janitor. Use tenant lifecycle planning or a system-owned maintenance runner."
      );
    }
    const access = resolveActorAccess(dataset, input.workspaceId, input.actorId);
    if (access.role !== "owner" && access.role !== "admin") {
      throw new Error(
        `Workspace-global janitor schedule creation requires an owner or admin actor; got ${access.role ?? "no active role"}.`
      );
    }
  }
  // Store the catalog's own name for a resolvable alias; an unresolved name is kept verbatim.
  const targetToolName = input.targetKind === "tool"
    ? canonicalTargetToolName(dataset, input, input.targetToolName) ?? input.targetToolName
    : input.targetToolName;
  const existing = existingScheduleByIdempotency(dataset, input);
  if (existing) {
    const storedTargetToolName = existing.targetKind === "tool"
      ? canonicalTargetToolName(dataset, input, existing.targetToolName) ?? existing.targetToolName
      : existing.targetToolName;
    if (!scheduleTargetMatchesInput(
      { ...existing, targetToolName: storedTargetToolName },
      { ...input, targetToolName }
    )) {
      throw new Error("Workflow schedule idempotency key conflicts with a different target.");
    }
    const receipt = repairWorkflowScheduleCreationReceipt(store, existing);
    return { schedule: existing, receipt, existing: true };
  }

  if (input.targetKind === "recipe" && !input.targetRecipeId && !input.targetRecipeSlug) {
    throw new Error("Workflow schedule targeting a recipe requires targetRecipeId or targetRecipeSlug.");
  }
  if (input.targetKind === "tool" && !input.targetToolName) {
    throw new Error("Workflow schedule targeting a tool requires targetToolName.");
  }
  if (input.targetKind === "workflow" && !input.targetWorkflowId) {
    throw new Error("Workflow schedule targeting a workflow requires targetWorkflowId.");
  }
  if (input.targetKind === "operation" && !input.targetOperationId) {
    throw new Error("Workflow schedule targeting an operation requires targetOperationId.");
  }
  // The due sweep compares nextRunAt to its clock as a string: a value that is not a timestamp
  // would be stored as an active schedule that no sweep ever selects. Date.parse is not the test:
  // it also accepts shapes such as "10/05/2026" that sort below every ISO clock, so the schedule
  // would read as due at once.
  if (!isIsoInstant(input.nextRunAt)) {
    throw new Error(`Workflow schedule nextRunAt must be an ISO timestamp; got ${JSON.stringify(input.nextRunAt)}.`);
  }
  // Store the canonical UTC form so every plain string compare of nextRunAt (sweeps, listings, the web
  // ticker) orders by instant: "2026-10-04T12:00:00+03:00" is 09:00Z, not a value that sorts after 10:00Z.
  const nextRunAt = new Date(isoInstantToEpochMs(input.nextRunAt) as number).toISOString();
  const now = input.now ?? new Date().toISOString();
  const receipt = store.appendReceipt(createReceipt({
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    actorId: input.actorId,
    toolName: "hub_create_workflow_schedule",
    riskLevel: "write",
    status: "planned",
    idempotencyKey: input.idempotencyKey ? `${input.idempotencyKey}:hub_create_workflow_schedule` : undefined,
    outputHash: sha256({
      name: input.name,
      targetKind: input.targetKind,
      targetRecipeId: input.targetRecipeId,
      targetRecipeSlug: input.targetRecipeSlug,
      targetToolName,
      targetWorkflowId: input.targetWorkflowId,
      targetOperationId: input.targetOperationId
    }),
    input: {
      name: input.name,
      targetKind: input.targetKind,
      nextRunAt,
      intervalMinutes: input.intervalMinutes
    },
    metadata: { targetKind: input.targetKind }
  }));

  const schedule = store.appendWorkflowSchedule({
    id: randomUUID(),
    workspaceId: input.workspaceId,
    ...scoped(input.projectId),
    name: input.name,
    description: input.description,
    actorId: input.actorId,
    surface: input.surface,
    status: "active",
    targetKind: input.targetKind,
    targetRecipeId: input.targetRecipeId,
    targetRecipeSlug: input.targetRecipeSlug,
    targetToolName,
    targetWorkflowId: input.targetWorkflowId,
    targetOperationId: input.targetOperationId,
    paramValues: input.paramValues ? buildSafeEnvelope(input.paramValues) : undefined,
    toolInput: input.toolInput ? buildSafeEnvelope(input.toolInput) : undefined,
    intervalMinutes: input.intervalMinutes,
    timezone: input.timezone,
    nextRunAt,
    createdBy: input.actorId,
    createdAt: now,
    updatedAt: now,
    version: 1,
    receiptId: receipt.id,
    metadata: buildSafeEnvelope({ ...input.metadata, idempotencyKey: input.idempotencyKey })
  });

  return { schedule, receipt };
}

function repairWorkflowScheduleCreationReceipt(
  store: ScheduleStore,
  schedule: WorkflowSchedule
): ToolCallReceipt {
  // Same failure-atomic repair as workflow tasks: preserve the row's original receipt pointer
  // and let the store's receipt ledger sequence/persist it normally.
  const loaded = store.snapshot().receipts.find((receipt) => receipt.id === schedule.receiptId);
  if (loaded) return loaded;
  if (!schedule.receiptId) throw new Error(`Workflow schedule ${schedule.id} is missing its creation receipt.`);
  const idempotencyKey = typeof schedule.metadata?.idempotencyKey === "string"
    ? schedule.metadata.idempotencyKey
    : undefined;

  return store.appendReceipt(createReceipt({
    id: schedule.receiptId,
    workspaceId: schedule.workspaceId,
    projectId: schedule.projectId,
    actorId: schedule.createdBy,
    toolName: "hub_create_workflow_schedule",
    riskLevel: "write",
    status: "planned",
    idempotencyKey: idempotencyKey ? `${idempotencyKey}:hub_create_workflow_schedule` : undefined,
    outputHash: sha256({
      name: schedule.name,
      targetKind: schedule.targetKind,
      targetRecipeId: schedule.targetRecipeId,
      targetRecipeSlug: schedule.targetRecipeSlug,
      targetToolName: schedule.targetToolName,
      targetWorkflowId: schedule.targetWorkflowId,
      targetOperationId: schedule.targetOperationId
    }),
    input: {
      name: schedule.name,
      targetKind: schedule.targetKind,
      nextRunAt: schedule.nextRunAt,
      intervalMinutes: schedule.intervalMinutes
    },
    metadata: { targetKind: schedule.targetKind, creationReceiptRepair: true }
  }));
}

export function pauseWorkflowScheduleOnStore(store: ScheduleStore, input: PauseWorkflowScheduleInput): CreateWorkflowScheduleResult {
  const schedule = (store.snapshot().workflowSchedules ?? []).find((item) => item.id === input.scheduleId && inScope(item, input));
  if (!schedule) throw new Error(`Workflow schedule ${input.scheduleId} not found in scope.`);
  const now = input.now ?? new Date().toISOString();
  const paused = input.paused ?? true;
  const receipt = store.appendReceipt(createReceipt({
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    actorId: input.actorId,
    toolName: "hub_pause_workflow_schedule",
    riskLevel: "write",
    status: "executed",
    outputHash: sha256({ scheduleId: schedule.id, paused }),
    input: { scheduleId: schedule.id, paused },
    metadata: { previousStatus: schedule.status }
  }));
  const updated = store.appendWorkflowSchedule({
    ...schedule,
    status: paused ? "paused" : "active",
    pausedAt: paused ? now : undefined,
    updatedAt: now,
    version: (schedule.version ?? 1) + 1,
    metadata: buildSafeEnvelope({ ...(schedule.metadata ?? {}), pauseReceiptId: receipt.id })
  });
  return { schedule: updated, receipt };
}

export interface ScheduleRunners {
  materializeClaimedWorkflowScheduleRunOnStore(
    store: ScheduleStore,
    input: RunWorkflowScheduleInput,
    claimedSchedule: WorkflowSchedule,
    key: string,
    now: string,
    windowAuthorityCounts?: LedgerWindowCounts
  ): RunWorkflowScheduleResult;
  materializeClaimedWorkflowScheduleRunViaStore(
    store: WorkflowScheduleRunRepository,
    input: RunWorkflowScheduleInput,
    claimedSchedule: WorkflowSchedule,
    key: string,
    now: string,
    admissionClock?: () => string
  ): Promise<RunWorkflowScheduleResult>;
  runWorkflowScheduleNowOnStore(store: ScheduleStore, input: RunWorkflowScheduleInput): RunWorkflowScheduleResult;
  runWorkflowScheduleNowViaStore(store: WorkflowScheduleRunRepository, input: RunWorkflowScheduleInput): Promise<RunWorkflowScheduleResult>;
  runDueWorkflowSchedulesOnStore(store: ScheduleStore, input: RunDueWorkflowSchedulesInput): RunDueWorkflowSchedulesResult;
  runDueWorkflowSchedulesViaStore(store: WorkflowScheduleRunRepository, input: RunDueWorkflowSchedulesInput): Promise<RunDueWorkflowSchedulesResult>;
}

let scheduleRunners: ScheduleRunners | undefined;

/** Installs the execution layer without putting it on the slim hook's eager import graph. */
export function registerScheduleRunners(runners: ScheduleRunners): void {
  scheduleRunners = runners;
}

function loadedScheduleRunners(): ScheduleRunners {
  if (!scheduleRunners) {
    throw new Error("schedule runners not loaded; import @serai/core/scheduler-runners");
  }
  return scheduleRunners;
}

export function materializeClaimedWorkflowScheduleRunOnStore(
  store: ScheduleStore,
  input: RunWorkflowScheduleInput,
  claimedSchedule: WorkflowSchedule,
  key: string,
  now: string,
  windowAuthorityCounts?: LedgerWindowCounts
): RunWorkflowScheduleResult {
  return loadedScheduleRunners().materializeClaimedWorkflowScheduleRunOnStore(store, input, claimedSchedule, key, now, windowAuthorityCounts);
}

export async function materializeClaimedWorkflowScheduleRunViaStore(
  store: WorkflowScheduleRunRepository,
  input: RunWorkflowScheduleInput,
  claimedSchedule: WorkflowSchedule,
  key: string,
  now: string,
  /** Host-internal clock spanning asynchronous claim acquisition; never a request field. */
  admissionClock?: () => string
): Promise<RunWorkflowScheduleResult> {
  return loadedScheduleRunners().materializeClaimedWorkflowScheduleRunViaStore(store, input, claimedSchedule, key, now, admissionClock);
}

export function runWorkflowScheduleNowOnStore(store: ScheduleStore, input: RunWorkflowScheduleInput): RunWorkflowScheduleResult {
  return loadedScheduleRunners().runWorkflowScheduleNowOnStore(store, input);
}

export async function runWorkflowScheduleNowViaStore(store: WorkflowScheduleRunRepository, input: RunWorkflowScheduleInput): Promise<RunWorkflowScheduleResult> {
  return loadedScheduleRunners().runWorkflowScheduleNowViaStore(store, input);
}

// A due sweep compares schedule.nextRunAt to `now` as strings; an unparseable clock sorts above every
// ISO timestamp, so every active schedule is selected and its failure is persisted with that clock.
// Date.parse is not the test: "Dec 2026" parses and still sorts above every stored nextRunAt.
function assertDueSweepClock(now: string | undefined): void {
  if (now !== undefined && !isIsoInstant(now)) {
    throw new Error(`Workflow schedule sweep now must be an ISO timestamp; got ${JSON.stringify(now)}.`);
  }
}

export function runDueWorkflowSchedulesOnStore(store: ScheduleStore, input: RunDueWorkflowSchedulesInput): RunDueWorkflowSchedulesResult {
  assertDueSweepClock(input.now);
  return loadedScheduleRunners().runDueWorkflowSchedulesOnStore(store, input);
}

export async function runDueWorkflowSchedulesViaStore(store: WorkflowScheduleRunRepository, input: RunDueWorkflowSchedulesInput): Promise<RunDueWorkflowSchedulesResult> {
  assertDueSweepClock(input.now);
  return loadedScheduleRunners().runDueWorkflowSchedulesViaStore(store, input);
}

registerInMemoryScheduleOperations({
  listWorkflowSchedules,
  createWorkflowScheduleOnStore,
  pauseWorkflowScheduleOnStore,
  runWorkflowScheduleNowOnStore,
  runDueWorkflowSchedulesOnStore
});
