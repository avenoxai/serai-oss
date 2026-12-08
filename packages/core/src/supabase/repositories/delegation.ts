import type { SupabaseQueryBuilder, SupabaseStoreContext } from "../context.js";
import type { ReadDelegationMessageInput } from "../../delegation-messages.js";
import { receiptDependentEnqueueOptions } from "./receipts.js";
import {
  POINT_OPERATION_MESSAGES,
  isPointOperationUnavailableError,
  type PointOpResult
} from "../../point-operations.js";
import {
  deterministicUuid,
  getRowArray,
  getRowObject,
  getRowString,
  isUuid,
  rowScope,
  scopedRow,
  type DbRecord
} from "../row-mappers.js";
import type {
  DelegationMessage,
  DelegationRecord,
  WorkflowTask,
  UUID
} from "../../types.js";

export function appendDelegationRecord(ctx: SupabaseStoreContext, record: DelegationRecord): DelegationRecord {
  const index = ctx.dataset.delegationRecords.findIndex((item) => item.id === record.id);
  if (index >= 0) {
    ctx.dataset.delegationRecords[index] = record;
  } else {
    ctx.dataset.delegationRecords.push(record);
  }
  ctx.enqueue(
    () => persistDelegationRecord(ctx, record),
    receiptDependentEnqueueOptions(
      ctx,
      [record.receiptId, record.resultReceiptId],
      `delegation record ${record.id} receipt prerequisite`
    )
  );
  return record;
}

export function appendDelegationMessage(ctx: SupabaseStoreContext, message: DelegationMessage): DelegationMessage {
  const index = ctx.dataset.delegationMessages.findIndex((item) => item.id === message.id);
  if (index >= 0) {
    ctx.dataset.delegationMessages[index] = message;
  } else {
    ctx.dataset.delegationMessages.push(message);
  }
  // Defer behind the request/resolution receipts' own writes: if one of those inserts fails,
  // the message is SKIPPED rather than dying on delegation_messages_request_receipt_id_fkey,
  // and the caller's retry re-enqueues both in order.
  ctx.enqueue(
    () => persistDelegationMessage(ctx, message),
    receiptDependentEnqueueOptions(
      ctx,
      [message.requestReceiptId, message.resolutionReceiptId],
      `delegation message ${message.id} receipt prerequisite`
    )
  );
  return message;
}

function scopedDelegationMessagePointQuery(
  ctx: SupabaseStoreContext,
  query: SupabaseQueryBuilder,
  input: Pick<ReadDelegationMessageInput, "workspaceId" | "projectId">
): SupabaseQueryBuilder {
  let scoped = query.eq("workspace_id", ctx.resolveAlias(input.workspaceId));
  if (!input.projectId) return scoped.is("project_id", null);
  const projectId = ctx.resolveAlias(input.projectId);
  return scoped.or(`project_id.is.null,project_id.eq.${projectId}`);
}

/** Authoritative keyed read used only after the hydrated message projection misses. */
export async function readDelegationMessagePoint(
  ctx: SupabaseStoreContext,
  input: ReadDelegationMessageInput
): Promise<PointOpResult<DelegationMessage>> {
  try {
    const rows = await ctx.selectRows("delegation_messages", "*", (query: SupabaseQueryBuilder) =>
      scopedDelegationMessagePointQuery(ctx, query.eq("id", ctx.resolveAlias(input.messageId)), input).limit(1)
    );
    const row = rows[0];
    if (!row) return { state: "absent" };
    const message = mapDelegationMessageRow(row);
    const index = ctx.dataset.delegationMessages.findIndex((item) => item.id === message.id);
    if (index >= 0) ctx.dataset.delegationMessages[index] = message;
    else ctx.dataset.delegationMessages.push(message);
    return { state: "found", value: message };
  } catch (error) {
    if (!isPointOperationUnavailableError(error)) throw error;
    return {
      state: "unavailable",
      committed: false,
      retryable: true,
      failure: `${POINT_OPERATION_MESSAGES.taskUnavailable} ${error instanceof Error ? error.message : String(error)}`
    };
  }
}

export async function persistDelegationRecord(ctx: SupabaseStoreContext, record: DelegationRecord) {
  const refs = await ctx.resolveActorRefs({ workspaceId: record.workspaceId, projectId: record.projectId, actorId: record.actorId });
  await ctx.upsert("delegation_records", {
    id: isUuid(record.id) ? record.id : deterministicUuid(`delegation-record:${record.id}`),
    ...scopedRow(refs, record),
    owner_id: refs.ownerId,
    task_id: isUuid(ctx.resolveAlias(record.taskId)) ? ctx.resolveAlias(record.taskId) : null,
    run_id: record.runId && isUuid(ctx.resolveAlias(record.runId)) ? ctx.resolveAlias(record.runId) : null,
    // Fleet linkage (P3.R1) — mirror persistWorkflowTask so the fan-out group is
    // traceable from the delegation record without joining back to the task.
    fan_out_group_id: record.fanOutGroupId && isUuid(record.fanOutGroupId) ? record.fanOutGroupId : null,
    parent_task_id: record.parentTaskId && isUuid(ctx.resolveAlias(record.parentTaskId)) ? ctx.resolveAlias(record.parentTaskId) : null,
    context_snapshot_id: record.contextSnapshotId && isUuid(record.contextSnapshotId) ? record.contextSnapshotId : null,
    actor_id: refs.actorId,
    assigned_actor_id: record.assignedActorId && isUuid(ctx.resolveAlias(record.assignedActorId)) ? ctx.resolveAlias(record.assignedActorId) : null,
    assigned_surface: record.assignedSurface ?? null,
    provider_adapter: record.providerAdapter ?? null,
    target_tool_name: record.targetToolName ?? null,
    target_recipe_id: record.targetRecipeId && isUuid(ctx.resolveAlias(record.targetRecipeId)) ? ctx.resolveAlias(record.targetRecipeId) : null,
    target_workflow_id: record.targetWorkflowId && isUuid(ctx.resolveAlias(record.targetWorkflowId)) ? ctx.resolveAlias(record.targetWorkflowId) : null,
    status: record.status,
    approval_id: record.approvalId && isUuid(ctx.resolveAlias(record.approvalId)) ? ctx.resolveAlias(record.approvalId) : null,
    receipt_id: record.receiptId && isUuid(ctx.resolveAlias(record.receiptId)) ? ctx.resolveAlias(record.receiptId) : null,
    result_receipt_id: record.resultReceiptId && isUuid(ctx.resolveAlias(record.resultReceiptId)) ? ctx.resolveAlias(record.resultReceiptId) : null,
    instructions: record.instructions,
    safe_context: record.safeContext,
    lane_claims: record.laneClaims ?? [],
    created_at: record.createdAt,
    updated_at: record.updatedAt,
    completed_at: record.completedAt ?? null,
    metadata: record.metadata ?? {}
  });
}

export async function persistDelegationMessage(ctx: SupabaseStoreContext, message: DelegationMessage) {
  // Author can be a web user (no actor), so resolve the scope directly instead of
  // through resolveActorRefs and alias-resolve each actor reference individually.
  const scope = await ctx.resolveScope(message.workspaceId, message.projectId);
  const resolveActorColumn = (actorId?: UUID) => {
    if (!actorId) return null;
    const resolved = ctx.resolveAlias(actorId);
    return isUuid(resolved) ? resolved : null;
  };
  const row: DbRecord = {
    id: isUuid(message.id) ? message.id : deterministicUuid(`delegation-message:${message.id}`),
    ...scopedRow(scope, message),
    owner_id: scope.ownerId,
    delegation_id: message.delegationId && isUuid(ctx.resolveAlias(message.delegationId)) ? ctx.resolveAlias(message.delegationId) : null,
    task_id: isUuid(ctx.resolveAlias(message.taskId)) ? ctx.resolveAlias(message.taskId) : null,
    run_id: isUuid(ctx.resolveAlias(message.runId)) ? ctx.resolveAlias(message.runId) : null,
    kind: message.kind,
    status: message.status,
    author_actor_id: resolveActorColumn(message.authorActorId),
    author_surface: message.authorSurface ?? null,
    author_user_id: message.authorUserId && isUuid(message.authorUserId) ? message.authorUserId : null,
    body: message.body,
    options: message.options,
    proposed_default: message.proposedDefault ?? null,
    expires_at: message.expiresAt ?? null,
    answer: message.answer ?? null,
    resolution: message.resolution ?? null,
    resolved_by_actor_id: resolveActorColumn(message.resolvedByActorId),
    resolved_by_user_id: message.resolvedByUserId && isUuid(message.resolvedByUserId) ? message.resolvedByUserId : null,
    resolved_surface: message.resolvedSurface ?? null,
    resolved_at: message.resolvedAt ?? null,
    request_receipt_id: message.requestReceiptId && isUuid(ctx.resolveAlias(message.requestReceiptId)) ? ctx.resolveAlias(message.requestReceiptId) : null,
    resolution_receipt_id: message.resolutionReceiptId && isUuid(ctx.resolveAlias(message.resolutionReceiptId)) ? ctx.resolveAlias(message.resolutionReceiptId) : null,
    safe_body: message.safeBody,
    created_at: message.createdAt,
    updated_at: message.updatedAt,
    // `blocking` is a typed entity field, persisted inside the existing metadata JSON so REC-1
    // needs no schema change. Hydration extracts it back out instead of exposing a free-form
    // metadata switch to callers.
    metadata: {
      ...(message.metadata ?? {}),
      ...(message.kind === "question" && message.blocking !== undefined ? { blocking: message.blocking } : {})
    }
  };
  if (message.status === "pending") {
    await ctx.upsert("delegation_messages", row);
    return;
  }
  // First resolution wins across processes (web answer vs CLI expire are genuinely
  // concurrent writers — one step beyond decideApproval's in-memory-only guard).
  // Only overwrite a row that is still pending or already carries OUR resolution
  // (idempotent re-flush); a peer's different resolution stands. Reconcile the local
  // result before flush settles so callers can report the winning resolution.
  ctx.recordStoreWrite("delegation_messages", "update");
  const { data, error } = await ctx.client
    .from("delegation_messages")
    .update(row)
    .eq("id", row.id)
    .eq("workspace_id", scope.workspaceId)
    .or(`status.eq.pending,resolution.eq.${message.resolution}`)
    .select("id");
  if (error) throw new Error(`delegation_messages resolution update failed: ${error.message}`);
  if (Array.isArray(data) && data.length > 0) return;
  // Zero rows: either the insert never landed before resolution (flush ordering) or a
  // peer resolution won. Insert-if-missing; never overwrite the winner.
  ctx.recordStoreWrite("delegation_messages", "upsert");
  const { error: insertError } = await ctx.client
    .from("delegation_messages")
    .upsert(row, { onConflict: "id", ignoreDuplicates: true });
  if (insertError) throw new Error(`delegation_messages insert failed: ${insertError.message}`);
  // The row now exists and is either ours (the insert-if-missing landed) or a peer's winning
  // resolution. Read it back so this process reports the resolution that actually stands.
  //
  // An unconfirmed read-back must NOT fail this write. Nothing was lost: the durable row is
  // already settled. A failed resolution write, however, runs the resolver's compensation
  // (see finalizeExpiredDelegationQuestionOnStore), which restores the question to pending,
  // and that restore is an unconditional upsert that would overwrite the peer's answer. So on
  // a transient read failure the local copy keeps its own resolution, as before, and the next
  // refresh reconciles it.
  let committed: Awaited<ReturnType<typeof readDelegationMessagePoint>>;
  try {
    committed = await readDelegationMessagePoint(ctx, {
      workspaceId: message.workspaceId,
      projectId: message.projectId,
      messageId: message.id
    });
  } catch {
    return;
  }
  if (committed.state !== "found") return;
  // appendDelegationMessage returned this object before its queued write settled, and callers
  // (the CLI's expiry result, an answerer's result) still hold it.
  Object.assign(message, committed.value);
}

export const mapDelegationRecordRow = (row: DbRecord): DelegationRecord => ({
  ...rowScope(row),
  id: String(row.id),
  taskId: String(row.task_id),
  runId: getRowString(row, "run_id"),
  fanOutGroupId: getRowString(row, "fan_out_group_id"),
  parentTaskId: getRowString(row, "parent_task_id"),
  contextSnapshotId: getRowString(row, "context_snapshot_id"),
  actorId: String(row.actor_id),
  assignedActorId: getRowString(row, "assigned_actor_id"),
  assignedSurface: getRowString(row, "assigned_surface") as DelegationRecord["assignedSurface"],
  providerAdapter: getRowString(row, "provider_adapter"),
  targetToolName: getRowString(row, "target_tool_name"),
  targetRecipeId: getRowString(row, "target_recipe_id"),
  targetWorkflowId: getRowString(row, "target_workflow_id"),
  status: String(row.status) as DelegationRecord["status"],
  approvalId: getRowString(row, "approval_id"),
  receiptId: getRowString(row, "receipt_id"),
  resultReceiptId: getRowString(row, "result_receipt_id"),
  instructions: String(row.instructions),
  safeContext: getRowObject(row, "safe_context"),
  laneClaims: getRowArray(row, "lane_claims"),
  createdAt: String(row.created_at),
  updatedAt: String(row.updated_at),
  completedAt: getRowString(row, "completed_at"),
  metadata: getRowObject(row, "metadata")
});

/**
 * executionControl does not transfer the delegation payload copies. They are written from the
 * same DelegateTaskInput as workflow_tasks.description and workflow_tasks.safe_input.context,
 * so rehydrate them from the paired task while full-row point reads remain authoritative.
 */
export function mapDelegationRecordHydrationRow(row: DbRecord, task?: WorkflowTask): DelegationRecord {
  const record = mapDelegationRecordRow(row);
  const safeInputContext = task?.safeInput.context;
  return {
    ...record,
    instructions: getRowString(row, "instructions") ?? task?.description ?? task?.title ?? "",
    safeContext: Object.hasOwn(row, "safe_context")
      ? getRowObject(row, "safe_context")
      : safeInputContext && typeof safeInputContext === "object" && !Array.isArray(safeInputContext)
        ? safeInputContext as Record<string, unknown>
        : {}
  };
}

export const mapDelegationMessageRow = (row: DbRecord): DelegationMessage => {
  const kind = String(row.kind) as DelegationMessage["kind"];
  const storedMetadata = getRowObject(row, "metadata");
  const blocking = storedMetadata.blocking;
  const metadata = Object.fromEntries(
    Object.entries(storedMetadata).filter(([key]) => kind !== "question" || key !== "blocking")
  );
  return {
    ...rowScope(row),
    id: String(row.id),
    delegationId: getRowString(row, "delegation_id"),
    taskId: String(row.task_id),
    runId: String(row.run_id),
    kind,
    status: String(row.status) as DelegationMessage["status"],
    authorActorId: getRowString(row, "author_actor_id"),
    authorSurface: getRowString(row, "author_surface") as DelegationMessage["authorSurface"],
    authorUserId: getRowString(row, "author_user_id"),
    body: String(row.body),
    options: getRowArray(row, "options"),
    proposedDefault: getRowString(row, "proposed_default"),
    ...(kind === "question" && typeof blocking === "boolean" ? { blocking } : {}),
    expiresAt: getRowString(row, "expires_at"),
    answer: getRowString(row, "answer"),
    resolution: getRowString(row, "resolution") as DelegationMessage["resolution"],
    resolvedByActorId: getRowString(row, "resolved_by_actor_id"),
    resolvedByUserId: getRowString(row, "resolved_by_user_id"),
    resolvedSurface: getRowString(row, "resolved_surface") as DelegationMessage["resolvedSurface"],
    resolvedAt: getRowString(row, "resolved_at"),
    requestReceiptId: getRowString(row, "request_receipt_id"),
    resolutionReceiptId: getRowString(row, "resolution_receipt_id"),
    safeBody: getRowObject(row, "safe_body"),
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
    ...(Object.keys(metadata).length > 0 ? { metadata } : {})
  };
};
