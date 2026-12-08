import type { SupabaseStoreContext } from "../context.js";
import {
  cloneRow,
  deterministicUuid,
  getRowNumber,
  getRowObject,
  getRowOptionalObject,
  getRowString,
  isUuid,
  rowScope,
  scopedRow,
  type DbRecord,
  type SupabaseResult
} from "../row-mappers.js";
import {
  RUN_EVENT_APPEND_MAX_ATTEMPTS,
  isTransientRunEventAppendError,
  runEventAppendRetryDelayMs
} from "../run-event-retries.js";
import { receiptDependentEnqueueOptions } from "./receipts.js";
import type { RunEventRecord, RunRecord } from "../../types.js";

export function appendRun(ctx: SupabaseStoreContext, run: RunRecord): RunRecord {
  if (run.idempotencyKey) {
    const existing = ctx.dataset.runs.find(
      (item) =>
        item.workspaceId === run.workspaceId &&
        item.projectId === run.projectId &&
        item.actorId === run.actorId &&
        item.sessionId === run.sessionId &&
        item.idempotencyKey === run.idempotencyKey
    );
    if (existing && existing.id !== run.id) return existing;
  }
  const index = ctx.dataset.runs.findIndex((item) => item.id === run.id);
  if (index >= 0) {
    ctx.dataset.runs[index] = run;
  } else {
    ctx.dataset.runs.push(run);
  }
  const record = cloneRow(run);
  ctx.enqueue(() => persistRun(ctx, run, record));
  return run;
}

export function appendRunEvent(ctx: SupabaseStoreContext, event: RunEventRecord): RunEventRecord {
  if (event.idempotencyKey) {
    const existing = ctx.dataset.runEvents.find(
      (item) => item.runId === event.runId && item.idempotencyKey === event.idempotencyKey
    );
    if (existing && existing.id !== event.id) return existing;
  }
  const index = ctx.dataset.runEvents.findIndex((item) => item.id === event.id);
  if (index >= 0) {
    ctx.dataset.runEvents[index] = event;
  } else {
    ctx.dataset.runEvents.push(event);
  }
  const run = ctx.dataset.runs.find((item) => item.id === event.runId);
  if (run) {
    run.lastSequence = Math.max(run.lastSequence, event.sequence);
    run.updatedAt = event.occurredAt;
  }
  const record = cloneRow(event);
  // run_events.receipt_id carries the same FK (20260525000300_run_events.sql:77), so the run
  // timeline defers behind its receipt too — otherwise the ask path lands the question and the
  // war-room entry while append_run_event dies on run_events_receipt_id_fkey.
  ctx.enqueue(
    () => persistRunEvent(ctx, event, record),
    receiptDependentEnqueueOptions(ctx, [event.receiptId], `run event ${event.id} receipt prerequisite`)
  );
  return event;
}

export async function persistRun(ctx: SupabaseStoreContext, run: RunRecord, snapshot: RunRecord = run) {
  const refs = await ctx.resolveActorRefs(snapshot);
  const sessionId = await ctx.resolveSessionId(refs, refs.actorId, snapshot.sessionId);
  const persistedRunId = isUuid(snapshot.id) ? snapshot.id : deterministicUuid(`run:${snapshot.id}`);
  if (snapshot.idempotencyKey) {
    let existingQuery = ctx.client
      .from("runs")
      .select("*")
      .eq("workspace_id", refs.workspaceId)
      .eq("actor_id", refs.actorId)
      .eq("idempotency_key", snapshot.idempotencyKey);
    existingQuery = refs.projectId ? existingQuery.eq("project_id", refs.projectId) : existingQuery.is("project_id", null);
    existingQuery = sessionId ? existingQuery.eq("session_id", sessionId) : existingQuery.is("session_id", null);
    const existing = await existingQuery.maybeSingle() as SupabaseResult<DbRecord>;
    if (existing.error) throw new Error(`runs idempotency lookup failed: ${existing.error.message}`);
    if (existing.data && getRowString(existing.data, "id") !== persistedRunId) {
      mutateRun(ctx, run, existing.data);
      return;
    }
  }
  const existingSequence = await ctx.client
    .from("runs")
    .select("last_sequence")
    .eq("id", persistedRunId)
    .maybeSingle() as SupabaseResult<DbRecord>;
  if (existingSequence.error) throw new Error(`runs last_sequence lookup failed: ${existingSequence.error.message}`);
  const lastSequence = Math.max(
    snapshot.lastSequence ?? 0,
    existingSequence.data ? getRowNumber(existingSequence.data, "last_sequence") : 0
  );
  ctx.recordStoreWrite("runs", "upsert");
  const { data, error } = await ctx.client
    .from("runs")
    .upsert({
      id: persistedRunId,
      ...scopedRow(refs, snapshot),
      owner_id: refs.ownerId,
      session_id: sessionId ?? null,
      actor_id: refs.actorId,
      surface: snapshot.surface,
      status: snapshot.status,
      title: snapshot.title ?? null,
      task: snapshot.task ?? null,
      idempotency_key: snapshot.idempotencyKey ?? null,
      safe_summary: snapshot.safeSummary ?? {},
      context_snapshot_id: snapshot.contextSnapshotId && isUuid(snapshot.contextSnapshotId) ? snapshot.contextSnapshotId : null,
      contract_hash: snapshot.contractHash ?? null,
      state_hash: snapshot.stateHash ?? null,
      last_sequence: lastSequence,
      session_budget: snapshot.sessionBudget ?? null,
      session_budget_spend: snapshot.sessionBudgetSpend ?? null,
      metadata: snapshot.metadata ?? {},
      started_at: snapshot.startedAt,
      updated_at: snapshot.updatedAt,
      finished_at: snapshot.finishedAt ?? null,
      cancelled_at: snapshot.cancelledAt ?? null
    }, { onConflict: "id" })
    .select("*")
    .single() as SupabaseResult<DbRecord>;
  if (error) throw new Error(`runs upsert failed: ${error.message}`);
  if (data) mutateRun(ctx, run, data);
}

export async function persistRunEvent(ctx: SupabaseStoreContext, event: RunEventRecord, snapshot: RunEventRecord = event) {
  const workspaceId = ctx.resolveAlias(snapshot.workspaceId);
  const projectId = snapshot.projectId ? ctx.resolveAlias(snapshot.projectId) : undefined;
  const scope = snapshot.actorId
    ? await ctx.resolveActorRefs({ workspaceId, projectId, actorId: snapshot.actorId })
    : await ctx.resolveScope(workspaceId, projectId);
  const actorId = "actorId" in scope && typeof (scope as { actorId?: unknown }).actorId === "string"
    ? (scope as { actorId: string }).actorId
    : undefined;
  const sessionId = snapshot.sessionId && actorId ? await ctx.resolveSessionId(scope, actorId, snapshot.sessionId) : undefined;
  const runId = ctx.resolveAlias(snapshot.runId);
  const params = {
    p_id: isUuid(snapshot.id) ? snapshot.id : deterministicUuid(`run-event:${snapshot.id}`),
    p_run_id: isUuid(runId) ? runId : deterministicUuid(`run:${runId}`),
    p_workspace_id: workspaceId,
    p_project_id: projectId ?? null,
    p_owner_id: scope.ownerId,
    p_scope: snapshot.scope,
    p_session_id: sessionId ?? null,
    p_actor_id: actorId && isUuid(actorId) ? actorId : null,
    p_surface: snapshot.surface ?? null,
    p_event_type: snapshot.eventType,
    p_status: snapshot.status ?? null,
    p_title: snapshot.title ?? null,
    p_safe_payload: snapshot.safePayload ?? {},
    p_payload_ref: snapshot.payloadRef && isUuid(snapshot.payloadRef) ? snapshot.payloadRef : null,
    p_risk: snapshot.risk ?? null,
    p_sensitivity: snapshot.sensitivity ?? "internal",
    p_tool_name: snapshot.toolName ?? null,
    p_receipt_id: snapshot.receiptId && isUuid(ctx.resolveAlias(snapshot.receiptId)) ? ctx.resolveAlias(snapshot.receiptId) : null,
    p_approval_id: snapshot.approvalId && isUuid(ctx.resolveAlias(snapshot.approvalId)) ? ctx.resolveAlias(snapshot.approvalId) : null,
    p_policy_decision_event_id: snapshot.policyDecisionEventId && isUuid(snapshot.policyDecisionEventId) ? snapshot.policyDecisionEventId : null,
    p_hook_event_id: snapshot.hookEventId && isUuid(snapshot.hookEventId) ? snapshot.hookEventId : null,
    p_war_room_event_id: snapshot.warRoomEventId && isUuid(snapshot.warRoomEventId) ? snapshot.warRoomEventId : null,
    p_context_snapshot_id: snapshot.contextSnapshotId && isUuid(snapshot.contextSnapshotId) ? snapshot.contextSnapshotId : null,
    p_contract_hash: snapshot.contractHash ?? null,
    p_state_hash: snapshot.stateHash ?? null,
    p_idempotency_key: snapshot.idempotencyKey ?? null,
    p_occurred_at: snapshot.occurredAt,
    p_metadata: snapshot.metadata ?? {}
  };
  for (let attempt = 0; attempt < RUN_EVENT_APPEND_MAX_ATTEMPTS; attempt += 1) {
    ctx.recordStoreWrite("append_run_event", "rpc");
    const { data, error } = await ctx.client.rpc("append_run_event", params) as SupabaseResult<DbRecord>;
    if (!error) {
      const row = Array.isArray(data) ? data[0] : data;
      if (row) mutateRunEvent(ctx, event, row);
      return;
    }
    if (attempt === RUN_EVENT_APPEND_MAX_ATTEMPTS - 1 || !isTransientRunEventAppendError(error)) {
      throw new Error(`append_run_event failed: ${error.message}`);
    }
    await new Promise((resolve) => setTimeout(resolve, runEventAppendRetryDelayMs(attempt)));
  }
}

export function mutateRun(ctx: SupabaseStoreContext, run: RunRecord, row: DbRecord) {
  const previousId = run.id;
  const stored = mapRunRow(row);
  Object.assign(run, stored);
  ctx.idAliases.set(previousId, stored.id);
  const index = ctx.dataset.runs.findIndex((item) => item.id === previousId || item.id === stored.id);
  if (index >= 0) {
    ctx.dataset.runs[index] = run;
  } else {
    ctx.dataset.runs.push(run);
  }
}

export function mutateRunEvent(ctx: SupabaseStoreContext, event: RunEventRecord, row: DbRecord) {
  const previousId = event.id;
  const stored = mapRunEventRow(row);
  Object.assign(event, stored);
  ctx.idAliases.set(previousId, stored.id);
  const index = ctx.dataset.runEvents.findIndex((item) => item.id === previousId || item.id === stored.id);
  if (index >= 0) {
    ctx.dataset.runEvents[index] = event;
  } else {
    ctx.dataset.runEvents.push(event);
  }
  const run = ctx.dataset.runs.find((item) => item.id === event.runId);
  if (run) {
    run.lastSequence = Math.max(run.lastSequence, event.sequence);
    run.updatedAt = event.occurredAt;
  }
}

export function mapRunRow(row: DbRecord): RunRecord {
  return {
    ...rowScope(row),
    id: String(row.id),
    sessionId: getRowString(row, "session_id"),
    actorId: String(row.actor_id),
    surface: String(row.surface) as RunRecord["surface"],
    status: String(row.status) as RunRecord["status"],
    title: getRowString(row, "title"),
    task: getRowString(row, "task"),
    idempotencyKey: getRowString(row, "idempotency_key"),
    safeSummary: getRowObject(row, "safe_summary"),
    contextSnapshotId: getRowString(row, "context_snapshot_id"),
    contractHash: getRowString(row, "contract_hash"),
    stateHash: getRowString(row, "state_hash"),
    sessionBudget: getRowOptionalObject(row, "session_budget") as RunRecord["sessionBudget"],
    sessionBudgetSpend: getRowOptionalObject(row, "session_budget_spend") as RunRecord["sessionBudgetSpend"],
    lastSequence: getRowNumber(row, "last_sequence"),
    startedAt: String(row.started_at),
    updatedAt: String(row.updated_at),
    finishedAt: getRowString(row, "finished_at"),
    cancelledAt: getRowString(row, "cancelled_at"),
    metadata: getRowObject(row, "metadata")
  };
}

export function mapRunEventRow(row: DbRecord): RunEventRecord {
  return {
    ...rowScope(row),
    id: String(row.id),
    runId: String(row.run_id),
    sequence: getRowNumber(row, "sequence"),
    sessionId: getRowString(row, "session_id"),
    actorId: getRowString(row, "actor_id"),
    surface: getRowString(row, "surface") as RunEventRecord["surface"],
    eventType: String(row.event_type) as RunEventRecord["eventType"],
    status: getRowString(row, "status") as RunEventRecord["status"],
    title: getRowString(row, "title"),
    safePayload: getRowObject(row, "safe_payload"),
    payloadRef: getRowString(row, "payload_ref"),
    risk: getRowString(row, "risk") as RunEventRecord["risk"],
    sensitivity: getRowString(row, "sensitivity") as RunEventRecord["sensitivity"],
    toolName: getRowString(row, "tool_name"),
    receiptId: getRowString(row, "receipt_id"),
    approvalId: getRowString(row, "approval_id"),
    policyDecisionEventId: getRowString(row, "policy_decision_event_id"),
    hookEventId: getRowString(row, "hook_event_id"),
    warRoomEventId: getRowString(row, "war_room_event_id"),
    contextSnapshotId: getRowString(row, "context_snapshot_id"),
    contractHash: getRowString(row, "contract_hash"),
    stateHash: getRowString(row, "state_hash"),
    idempotencyKey: getRowString(row, "idempotency_key"),
    occurredAt: String(row.occurred_at),
    metadata: getRowObject(row, "metadata")
  };
}
