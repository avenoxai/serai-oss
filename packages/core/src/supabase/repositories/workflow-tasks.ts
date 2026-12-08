import { isUniqueViolationError } from "../runtime-config.js";
import type { SupabaseQueryBuilder, SupabaseStoreContext } from "../context.js";
import {
  DELEGATE_TASK_MAX_GENERATION,
  delegateTaskGenerationCapError,
  delegateTaskGenerationFamilyKeys,
  delegateTaskGenerationKey,
  delegateTaskKeyGeneration,
  parseDelegateTaskGenerationKey
} from "../../delegation.js";
import { isTerminalWorkflowTaskStatus } from "../../workflow-runs.js";
import {
  deterministicUuid,
  getRowArray,
  getRowNumber,
  getRowObject,
  getRowString,
  isUuid,
  rowScope,
  scopedRow,
  type DbRecord,
  type SupabaseResult
} from "../row-mappers.js";
import type { WorkflowSchedule, WorkflowTask } from "../../types.js";
import { receiptDependentEnqueueOptions } from "./receipts.js";

interface WorkflowTaskIdempotencyConflict {
  id: string;
  status: WorkflowTask["status"];
  idempotency_key: string;
  created_at: string;
  generation: number;
  metadata?: Record<string, unknown>;
}

async function readWorkflowTaskIdempotencyFamily(
  ctx: SupabaseStoreContext,
  row: DbRecord,
  baseKey: string
): Promise<WorkflowTaskIdempotencyConflict[]> {
  let rows: DbRecord[];
  try {
    rows = await ctx.selectRows(
      "workflow_tasks",
      "id,status,idempotency_key,created_at,metadata",
      (query: SupabaseQueryBuilder) => {
        let scoped = query
          .eq("workspace_id", row.workspace_id as string)
          .eq("actor_id", row.actor_id as string)
          .in("idempotency_key", delegateTaskGenerationFamilyKeys(baseKey));
        scoped = row.project_id === null
          ? scoped.is("project_id", null)
          : scoped.eq("project_id", row.project_id as string);
        return scoped;
      }
    );
  } catch (error) {
    throw new Error(`workflow_tasks idempotency lookup failed: ${error instanceof Error ? error.message : String(error)}`);
  }

  return rows
    .flatMap((familyRow): WorkflowTaskIdempotencyConflict[] => {
      const id = getRowString(familyRow, "id");
      const status = getRowString(familyRow, "status") as WorkflowTask["status"] | undefined;
      const idempotencyKey = getRowString(familyRow, "idempotency_key");
      const createdAt = getRowString(familyRow, "created_at");
      const metadata = getRowObject(familyRow, "metadata");
      const generation = delegateTaskKeyGeneration(idempotencyKey, baseKey, metadata);
      if (!id || !status || !idempotencyKey || !createdAt || generation === undefined) return [];
      return [{
        id,
        status,
        idempotency_key: idempotencyKey,
        created_at: createdAt,
        generation,
        ...(metadata ? { metadata } : {})
      }];
    })
    .sort((left, right) =>
      right.generation - left.generation ||
      right.created_at.localeCompare(left.created_at) ||
      right.id.localeCompare(left.id));
}

async function resolveDelegationWorkflowTaskConflict(
  ctx: SupabaseStoreContext,
  task: WorkflowTask,
  row: DbRecord,
  initialError: { code?: unknown; message: string }
): Promise<void> {
  const parsed = parseDelegateTaskGenerationKey(task.idempotencyKey);
  if (!parsed) throw new Error(`workflow_tasks upsert failed: ${initialError.message}`);

  let conflictError = initialError;
  while (true) {
    if (!isUniqueViolationError(conflictError)) {
      throw new Error(`workflow_tasks upsert failed: ${conflictError.message}`);
    }

    const family = await readWorkflowTaskIdempotencyFamily(ctx, row, parsed.baseKey);
    const latest = family[0];
    if (!latest) throw new Error(`workflow_tasks upsert failed: ${conflictError.message}`);

    if (!isTerminalWorkflowTaskStatus(latest.status)) {
      const localTaskId = task.id;
      task.id = latest.id;
      task.idempotencyKey = latest.idempotency_key;
      ctx.idAliases.set(localTaskId, task.id);
      return;
    }

    if (latest.generation >= DELEGATE_TASK_MAX_GENERATION) {
      throw delegateTaskGenerationCapError(parsed.baseKey);
    }
    const nextKey = delegateTaskGenerationKey(parsed.baseKey, latest.generation + 1);
    task.idempotencyKey = nextKey;
    row.idempotency_key = nextKey;

    ctx.recordStoreWrite("workflow_tasks", "upsert");
    const retry = await ctx.client.from("workflow_tasks").upsert(row, { onConflict: "id" });
    if (!retry.error) return;
    conflictError = retry.error;
  }
}

export function appendWorkflowSchedule(ctx: SupabaseStoreContext, schedule: WorkflowSchedule): WorkflowSchedule {
  const index = ctx.dataset.workflowSchedules.findIndex((item) => item.id === schedule.id);
  if (index >= 0) {
    ctx.dataset.workflowSchedules[index] = schedule;
  } else {
    ctx.dataset.workflowSchedules.push(schedule);
  }
  ctx.enqueue(() => persistWorkflowSchedule(ctx, schedule));
  return schedule;
}

export function appendWorkflowTask(ctx: SupabaseStoreContext, task: WorkflowTask): WorkflowTask {
  const index = ctx.dataset.workflowTasks.findIndex((item) => item.id === task.id);
  // Receipt-less tasks stay APPENDABLE: legacy rows, alias-only receipts, and historical
  // event-log replays predate creation receipts, and refusing them here would make old JSONL
  // logs unloadable. A18 is fixed by CARRYING the FK (with its ledger dependency below) on
  // every writer that has one, not by hard-failing writers that never did.
  if (index >= 0) {
    ctx.dataset.workflowTasks[index] = task;
  } else {
    ctx.dataset.workflowTasks.push(task);
  }
  ctx.enqueue(
    () => persistWorkflowTask(ctx, task),
    receiptDependentEnqueueOptions(
      ctx,
      [task.receiptId, task.resultReceiptId],
      `workflow task ${task.id} receipt prerequisite`
    )
  );
  return task;
}

export async function persistWorkflowSchedule(ctx: SupabaseStoreContext, schedule: WorkflowSchedule) {
  const refs = await ctx.resolveActorRefs({ workspaceId: schedule.workspaceId, projectId: schedule.projectId, actorId: schedule.actorId });
  await ctx.upsert("workflow_schedules", {
    id: isUuid(schedule.id) ? schedule.id : deterministicUuid(`workflow-schedule:${schedule.id}`),
    ...scopedRow(refs, schedule),
    owner_id: refs.ownerId,
    actor_id: refs.actorId,
    surface: schedule.surface,
    name: schedule.name,
    description: schedule.description ?? null,
    status: schedule.status,
    target_kind: schedule.targetKind,
    target_recipe_id: schedule.targetRecipeId && isUuid(ctx.resolveAlias(schedule.targetRecipeId)) ? ctx.resolveAlias(schedule.targetRecipeId) : null,
    target_recipe_slug: schedule.targetRecipeSlug ?? null,
    target_tool_name: schedule.targetToolName ?? null,
    target_workflow_id: schedule.targetWorkflowId && isUuid(ctx.resolveAlias(schedule.targetWorkflowId)) ? ctx.resolveAlias(schedule.targetWorkflowId) : null,
    target_operation_id: schedule.targetOperationId
      ? isUuid(schedule.targetOperationId) ? schedule.targetOperationId : deterministicUuid(`operation:${schedule.targetOperationId}`)
      : null,
    param_values: schedule.paramValues ?? {},
    tool_input: schedule.toolInput ?? {},
    interval_minutes: schedule.intervalMinutes ?? null,
    timezone: schedule.timezone ?? null,
    next_run_at: schedule.nextRunAt,
    last_run_at: schedule.lastRunAt ?? null,
    last_run_id: schedule.lastRunId && isUuid(ctx.resolveAlias(schedule.lastRunId)) ? ctx.resolveAlias(schedule.lastRunId) : null,
    last_task_id: schedule.lastTaskId && isUuid(ctx.resolveAlias(schedule.lastTaskId)) ? ctx.resolveAlias(schedule.lastTaskId) : null,
    created_by: isUuid(ctx.resolveAlias(schedule.createdBy)) ? ctx.resolveAlias(schedule.createdBy) : null,
    created_at: schedule.createdAt,
    updated_at: schedule.updatedAt,
    version: schedule.version ?? 1,
    claimed_by_actor_id: schedule.claimedByActorId && isUuid(ctx.resolveAlias(schedule.claimedByActorId)) ? ctx.resolveAlias(schedule.claimedByActorId) : null,
    claim_token: schedule.claimToken ?? null,
    claim_lease_expires_at: schedule.claimLeaseExpiresAt ?? null,
    claim_due_at: schedule.claimDueAt ?? null,
    paused_at: schedule.pausedAt ?? null,
    archived_at: schedule.archivedAt ?? null,
    receipt_id: schedule.receiptId && isUuid(ctx.resolveAlias(schedule.receiptId)) ? ctx.resolveAlias(schedule.receiptId) : null,
    metadata: schedule.metadata ?? {}
  });
}

export async function persistWorkflowTask(ctx: SupabaseStoreContext, task: WorkflowTask) {
  const refs = await ctx.resolveActorRefs({ workspaceId: task.workspaceId, projectId: task.projectId, actorId: task.actorId });
  const durableReceiptColumn = (receiptRef: string | undefined): string | undefined => {
    if (!receiptRef) return undefined;
    const resolved = ctx.resolveAlias(receiptRef);
    return isUuid(resolved) ? resolved : undefined;
  };
  // Carry both audit links verbatim. Ordering is enforced by appendWorkflowTask's dependsOn
  // options, not by falsifying an unproven receipt row into NULL.
  const receiptId = durableReceiptColumn(task.receiptId);
  const resultReceiptId = durableReceiptColumn(task.resultReceiptId);
  const row: DbRecord = {
    id: isUuid(task.id) ? task.id : deterministicUuid(`workflow-task:${task.id}`),
    ...scopedRow(refs, task),
    owner_id: refs.ownerId,
    kind: task.kind,
    status: task.status,
    title: task.title,
    description: task.description ?? null,
    run_id: task.runId && isUuid(ctx.resolveAlias(task.runId)) ? ctx.resolveAlias(task.runId) : null,
    schedule_id: task.scheduleId && isUuid(ctx.resolveAlias(task.scheduleId)) ? ctx.resolveAlias(task.scheduleId) : null,
    recipe_run_plan_id: task.recipeRunPlanId && isUuid(ctx.resolveAlias(task.recipeRunPlanId)) ? ctx.resolveAlias(task.recipeRunPlanId) : null,
    delegation_id: task.delegationId && isUuid(ctx.resolveAlias(task.delegationId)) ? ctx.resolveAlias(task.delegationId) : null,
    // Trigger ingress linkage (T1-14): a triggered-run task points back at the inbound event
    // + trigger that materialized it so the firing origin round-trips off a reload.
    inbound_event_id: task.inboundEventId
      ? isUuid(ctx.resolveAlias(task.inboundEventId))
        ? ctx.resolveAlias(task.inboundEventId)
        : deterministicUuid(`inbound-event:${task.inboundEventId}`)
      : null,
    trigger_id: task.triggerId
      ? isUuid(ctx.resolveAlias(task.triggerId))
        ? ctx.resolveAlias(task.triggerId)
        : deterministicUuid(`trigger-registration:${task.triggerId}`)
      : null,
    // Fleet linkage (P3.R1): fan_out_group_id is a group label (plain uuid, not a row
    // ref); parent_task_id references another task so it rides resolveAlias;
    // context_snapshot_id mirrors RunRecord.contextSnapshotId verbatim.
    fan_out_group_id: task.fanOutGroupId && isUuid(task.fanOutGroupId) ? task.fanOutGroupId : null,
    parent_task_id: task.parentTaskId && isUuid(ctx.resolveAlias(task.parentTaskId)) ? ctx.resolveAlias(task.parentTaskId) : null,
    context_snapshot_id: task.contextSnapshotId && isUuid(task.contextSnapshotId) ? task.contextSnapshotId : null,
    actor_id: refs.actorId,
    assigned_actor_id: task.assignedActorId && isUuid(ctx.resolveAlias(task.assignedActorId)) ? ctx.resolveAlias(task.assignedActorId) : null,
    assigned_surface: task.assignedSurface ?? null,
    provider_adapter: task.providerAdapter ?? null,
    target_tool_name: task.targetToolName ?? null,
    target_recipe_id: task.targetRecipeId && isUuid(ctx.resolveAlias(task.targetRecipeId)) ? ctx.resolveAlias(task.targetRecipeId) : null,
    target_recipe_slug: task.targetRecipeSlug ?? null,
    target_workflow_id: task.targetWorkflowId && isUuid(ctx.resolveAlias(task.targetWorkflowId)) ? ctx.resolveAlias(task.targetWorkflowId) : null,
    approval_id: task.approvalId && isUuid(ctx.resolveAlias(task.approvalId)) ? ctx.resolveAlias(task.approvalId) : null,
    ...(receiptId ? { receipt_id: receiptId } : {}),
    ...(resultReceiptId ? { result_receipt_id: resultReceiptId } : {}),
    idempotency_key: task.idempotencyKey ?? null,
    safe_input: task.safeInput,
    safe_result: task.safeResult ?? {},
    source_receipt_ids: task.sourceReceiptIds.map((id) => ctx.resolveAlias(id)).filter(isUuid),
    lane_claims: task.laneClaims ?? [],
    version: task.version ?? 1,
    claimed_by_actor_id: task.claimedByActorId && isUuid(ctx.resolveAlias(task.claimedByActorId)) ? ctx.resolveAlias(task.claimedByActorId) : null,
    claim_token: task.claimToken ?? null,
    claim_lease_expires_at: task.claimLeaseExpiresAt ?? null,
    created_at: task.createdAt,
    updated_at: task.updatedAt,
    started_at: task.startedAt ?? null,
    completed_at: task.completedAt ?? null,
    cancelled_at: task.cancelledAt ?? null,
    cancel_reason: task.cancelReason ?? null,
    error: task.error ?? null,
    metadata: task.metadata ?? {}
  };

  // Legacy hydrated tasks can predate creation receipts, and an alias-only receipt id that
  // never resolved durable must not brick the task row. Receipt columns stay omitted in `row`,
  // preserving any durable link hidden by a cold/windowed local projection. The write still
  // flows through the ordinary idempotency conflict handlers below: replaying a receipt-less
  // delegation must adopt/advance its durable family rather than fail on the unique index.
  ctx.recordStoreWrite("workflow_tasks", "upsert");
  const { error } = await ctx.client.from("workflow_tasks").upsert(row, { onConflict: "id" });
  if (!error) return;
  if (task.kind === "delegation" && task.idempotencyKey && isUniqueViolationError(error)) {
    await resolveDelegationWorkflowTaskConflict(ctx, task, row, error);
    return;
  }
  if (!receiptId && (task.kind !== "triggered-run" || !task.idempotencyKey || !isUniqueViolationError(error))) {
    throw new Error(`workflow_tasks receipt-preserving upsert failed: ${error.message}`);
  }
  if (task.kind !== "triggered-run" || !task.idempotencyKey || !isUniqueViolationError(error)) {
    throw new Error(`workflow_tasks upsert failed: ${error.message}`);
  }

  // Concurrent trigger dispatch can race with the same stable task idempotency key while
  // each worker holds a different locally minted task id. The unique idempotency index
  // chooses one durable row; adopt it and repair only ingress linkage so a stale duplicate
  // cannot roll a completed task back to waiting_agent.
  let existingQuery = ctx.client
    .from("workflow_tasks")
    .select("id")
    .eq("workspace_id", row.workspace_id as string)
    .eq("actor_id", row.actor_id as string)
    .eq("idempotency_key", row.idempotency_key as string);
  existingQuery = row.project_id === null
    ? existingQuery.is("project_id", null)
    : existingQuery.eq("project_id", row.project_id as string);
  const existing = await existingQuery.maybeSingle() as SupabaseResult<{ id: string }>;
  if (existing.error) throw new Error(`workflow_tasks idempotency lookup failed: ${existing.error.message}`);
  if (!existing.data) throw new Error(`workflow_tasks upsert failed: ${error.message}`);
  task.id = String(existing.data.id);

  const repair: DbRecord = {
    updated_at: row.updated_at,
    metadata: row.metadata ?? {}
  };
  if (row.inbound_event_id) repair.inbound_event_id = row.inbound_event_id;
  if (row.trigger_id) repair.trigger_id = row.trigger_id;
  ctx.recordStoreWrite("workflow_tasks", "update");
  const { error: repairError } = await ctx.client
    .from("workflow_tasks")
    .update(repair)
    .eq("id", existing.data.id);
  if (repairError) throw new Error(`workflow_tasks idempotent linkage repair failed: ${repairError.message}`);
}

export function mapWorkflowScheduleRow(row: DbRecord): WorkflowSchedule {
  return {
    ...rowScope(row),
    id: String(row.id),
    name: String(row.name),
    description: getRowString(row, "description"),
    actorId: String(row.actor_id),
    surface: String(row.surface) as WorkflowSchedule["surface"],
    status: String(row.status) as WorkflowSchedule["status"],
    targetKind: String(row.target_kind) as WorkflowSchedule["targetKind"],
    targetRecipeId: getRowString(row, "target_recipe_id"),
    targetRecipeSlug: getRowString(row, "target_recipe_slug"),
    targetToolName: getRowString(row, "target_tool_name"),
    targetWorkflowId: getRowString(row, "target_workflow_id"),
    targetOperationId: getRowString(row, "target_operation_id"),
    paramValues: getRowObject(row, "param_values"),
    toolInput: getRowObject(row, "tool_input"),
    intervalMinutes: row.interval_minutes === null || row.interval_minutes === undefined ? undefined : getRowNumber(row, "interval_minutes"),
    timezone: getRowString(row, "timezone"),
    nextRunAt: String(row.next_run_at),
    lastRunAt: getRowString(row, "last_run_at"),
    lastRunId: getRowString(row, "last_run_id"),
    lastTaskId: getRowString(row, "last_task_id"),
    createdBy: String(row.created_by),
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
    version: row.version === null || row.version === undefined ? undefined : getRowNumber(row, "version"),
    claimedByActorId: getRowString(row, "claimed_by_actor_id"),
    claimToken: getRowString(row, "claim_token"),
    claimLeaseExpiresAt: getRowString(row, "claim_lease_expires_at"),
    claimDueAt: getRowString(row, "claim_due_at"),
    pausedAt: getRowString(row, "paused_at"),
    archivedAt: getRowString(row, "archived_at"),
    receiptId: getRowString(row, "receipt_id"),
    metadata: getRowObject(row, "metadata")
  };
}

export function mapWorkflowTaskRow(row: DbRecord): WorkflowTask {
  return {
    ...rowScope(row),
    id: String(row.id),
    kind: String(row.kind) as WorkflowTask["kind"],
    status: String(row.status) as WorkflowTask["status"],
    title: String(row.title),
    description: getRowString(row, "description"),
    runId: getRowString(row, "run_id"),
    scheduleId: getRowString(row, "schedule_id"),
    recipeRunPlanId: getRowString(row, "recipe_run_plan_id"),
    delegationId: getRowString(row, "delegation_id"),
    // Trigger ingress linkage (T1-14): hydrate the firing event/trigger back-links.
    inboundEventId: getRowString(row, "inbound_event_id"),
    triggerId: getRowString(row, "trigger_id"),
    fanOutGroupId: getRowString(row, "fan_out_group_id"),
    parentTaskId: getRowString(row, "parent_task_id"),
    contextSnapshotId: getRowString(row, "context_snapshot_id"),
    actorId: String(row.actor_id),
    assignedActorId: getRowString(row, "assigned_actor_id"),
    assignedSurface: getRowString(row, "assigned_surface") as WorkflowTask["assignedSurface"],
    providerAdapter: getRowString(row, "provider_adapter"),
    targetToolName: getRowString(row, "target_tool_name"),
    targetRecipeId: getRowString(row, "target_recipe_id"),
    targetRecipeSlug: getRowString(row, "target_recipe_slug"),
    targetWorkflowId: getRowString(row, "target_workflow_id"),
    approvalId: getRowString(row, "approval_id"),
    receiptId: getRowString(row, "receipt_id"),
    resultReceiptId: getRowString(row, "result_receipt_id"),
    idempotencyKey: getRowString(row, "idempotency_key"),
    safeInput: getRowObject(row, "safe_input"),
    safeResult: getRowObject(row, "safe_result"),
    sourceReceiptIds: getRowArray(row, "source_receipt_ids"),
    laneClaims: getRowArray(row, "lane_claims"),
    version: row.version === null || row.version === undefined ? undefined : getRowNumber(row, "version"),
    claimedByActorId: getRowString(row, "claimed_by_actor_id"),
    claimToken: getRowString(row, "claim_token"),
    claimLeaseExpiresAt: getRowString(row, "claim_lease_expires_at"),
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
    startedAt: getRowString(row, "started_at"),
    completedAt: getRowString(row, "completed_at"),
    cancelledAt: getRowString(row, "cancelled_at"),
    cancelReason: getRowString(row, "cancel_reason"),
    error: getRowString(row, "error"),
    metadata: getRowObject(row, "metadata")
  };
}
