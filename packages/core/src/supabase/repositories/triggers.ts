import type { SupabaseStoreContext } from "../context.js";
import {
  deterministicUuid,
  getRowObject,
  getRowString,
  isUuid,
  assertRowScopeUnchanged,
  rowScopeBindingRefusal,
  scopedRow,
  type DbRecord,
  type SupabaseResult
} from "../row-mappers.js";
import type { InboundEventRecord, TriggerRegistration } from "../../types.js";
import { inboundEventDiagnosticReceiptIds } from "../../triggers.js";
import { stableJson } from "../../receipt.js";

export function appendTriggerRegistration(
  ctx: SupabaseStoreContext,
  registration: TriggerRegistration
): TriggerRegistration {
  const index = ctx.dataset.triggerRegistrations.findIndex((item) => item.id === registration.id);
  if (index >= 0) {
    ctx.dataset.triggerRegistrations[index] = registration;
  } else {
    ctx.dataset.triggerRegistrations.push(registration);
  }
  ctx.enqueue(() => persistTriggerRegistration(ctx, registration));
  return registration;
}

export function appendInboundEvent(ctx: SupabaseStoreContext, event: InboundEventRecord): InboundEventRecord {
  const index = ctx.dataset.inboundEvents.findIndex((item) => item.id === event.id);
  if (index >= 0) {
    ctx.dataset.inboundEvents[index] = event;
  } else {
    ctx.dataset.inboundEvents.push(event);
  }
  ctx.enqueue(() => persistInboundEvent(ctx, event));
  return event;
}

export async function persistTriggerRegistration(ctx: SupabaseStoreContext, registration: TriggerRegistration) {
  const scope = await ctx.resolveScope(registration.workspaceId, registration.projectId);
  const registrationId = isUuid(registration.id)
    ? registration.id
    : deterministicUuid(`trigger-registration:${registration.id}`);
  await assertRowScopeUnchanged(ctx, {
    table: "trigger_registrations",
    id: registrationId,
    bound: { workspace_id: scope.workspaceId },
    refusal: () => rowScopeBindingRefusal("Trigger registration", registration.id, "workspace")
  });
  await ctx.upsert("trigger_registrations", {
    id: registrationId,
    ...scopedRow(scope, registration),
    owner_id: registration.ownerId && isUuid(registration.ownerId) ? registration.ownerId : scope.ownerId,
    actor_id: registration.actorId && isUuid(ctx.resolveAlias(registration.actorId)) ? ctx.resolveAlias(registration.actorId) : null,
    surface: registration.surface,
    kind: registration.kind,
    managed_by: registration.managedBy,
    status: registration.status,
    name: registration.name,
    display_name: registration.displayName,
    description: registration.description ?? null,
    source_provider: registration.sourceProvider,
    source_event: registration.sourceEvent,
    code_path: registration.codePath ?? null,
    code_symbol: registration.codeSymbol ?? null,
    code_version: registration.codeVersion ?? null,
    manual_override_enabled: registration.manualOverrideEnabled,
    target_tool_name: registration.targetToolName ?? null,
    target_workflow_id: registration.targetWorkflowId && isUuid(registration.targetWorkflowId) ? registration.targetWorkflowId : null,
    safe_config: registration.safeConfig ?? {},
    metadata: registration.metadata ?? {},
    created_at: registration.createdAt,
    updated_at: registration.updatedAt,
    orphaned_at: registration.orphanedAt ?? null
  });
}

export async function persistInboundEvent(ctx: SupabaseStoreContext, event: InboundEventRecord) {
  if (event.metadata) {
    const metadata = { ...event.metadata };
    for (const key of ["triggerIngressReceiptId", "triggerDispatchReceiptId"]) {
      if (typeof metadata[key] === "string") metadata[key] = ctx.resolveAlias(metadata[key]);
    }
    if (Array.isArray(metadata.triggerDiagnosticReceiptIds)) {
      metadata.triggerDiagnosticReceiptIds = metadata.triggerDiagnosticReceiptIds.map((id: unknown) =>
        typeof id === "string" ? ctx.resolveAlias(id) : id);
    }
    // Earlier queued receipt writes have resolved their durable IDs by this point.
    event.metadata = metadata;
  }
  const row: DbRecord = {
    id: isUuid(event.id) ? event.id : deterministicUuid(`inbound-event:${event.id}`),
    workspace_id: ctx.resolveAlias(event.workspaceId),
    project_id: event.projectId ? ctx.resolveAlias(event.projectId) : null,
    trigger_id: event.triggerId
      ? isUuid(ctx.resolveAlias(event.triggerId))
        ? ctx.resolveAlias(event.triggerId)
        : deterministicUuid(`trigger-registration:${event.triggerId}`)
      : null,
    actor_id: event.actorId && isUuid(ctx.resolveAlias(event.actorId)) ? ctx.resolveAlias(event.actorId) : null,
    surface: event.surface,
    source_provider: event.sourceProvider,
    source_event: event.sourceEvent,
    external_event_id: event.externalEventId ?? null,
    idempotency_key: event.idempotencyKey,
    payload_hash: event.payloadHash,
    payload_ref: event.payloadRef && isUuid(event.payloadRef) ? event.payloadRef : null,
    safe_payload: event.safePayload ?? {},
    status: event.status,
    orphaned: event.orphaned,
    received_at: event.receivedAt,
    queued_at: event.queuedAt ?? null,
    dispatched_at: event.dispatchedAt ?? null,
    failed_at: event.failedAt ?? null,
    // T1-14: durable back-link to the task this event materialized on dispatch. resolveAlias
    // first in case the task id is still a demo alias (mirrors trigger_id handling above).
    workflow_task_id: event.workflowTaskId
      ? isUuid(ctx.resolveAlias(event.workflowTaskId))
        ? ctx.resolveAlias(event.workflowTaskId)
        : deterministicUuid(`workflow-task:${event.workflowTaskId}`)
      : null,
    replay_of_event_id: event.replayOfEventId && isUuid(event.replayOfEventId) ? event.replayOfEventId : null,
    error: event.error ?? null,
    metadata: event.metadata ?? {}
  };

  const taskIdempotencyKey = typeof event.metadata?.workflowTaskIdempotencyKey === "string"
    ? event.metadata.workflowTaskIdempotencyKey
    : undefined;
  if (event.status === "dispatched" && taskIdempotencyKey && row.actor_id) {
    let taskQuery = ctx.client
      .from("workflow_tasks")
      .select("id")
      .eq("workspace_id", row.workspace_id as string)
      .eq("actor_id", row.actor_id as string)
      .eq("idempotency_key", taskIdempotencyKey);
    taskQuery = row.project_id === null
      ? taskQuery.is("project_id", null)
      : taskQuery.eq("project_id", row.project_id as string);
    const linkedTask = await taskQuery.maybeSingle() as SupabaseResult<{ id: string }>;
    if (linkedTask.error) throw new Error(`inbound_events workflow task lookup failed: ${linkedTask.error.message}`);
    if (linkedTask.data?.id) row.workflow_task_id = linkedTask.data.id;
  }

  const conflictTarget = "workspace_id,project_id,source_provider,source_event,idempotency_key";
  ctx.recordStoreWrite("inbound_events", "upsert");
  const inserted = await ctx.client
    .from("inbound_events")
    .upsert(row, { onConflict: conflictTarget, ignoreDuplicates: true })
    .select("id") as SupabaseResult<{ id: string }[]>;
  if (inserted.error) throw new Error(`inbound_events upsert failed: ${inserted.error.message}`);
  if (!inserted.data?.length) {
    let acceptedQuery = ctx.client.from("inbound_events").select("*")
      .eq("workspace_id", row.workspace_id as string).eq("source_provider", row.source_provider as string)
      .eq("source_event", row.source_event as string).eq("idempotency_key", row.idempotency_key as string);
    acceptedQuery = row.project_id === null ? acceptedQuery.is("project_id", null)
      : acceptedQuery.eq("project_id", row.project_id as string);
    const accepted = await acceptedQuery.maybeSingle() as SupabaseResult<DbRecord>;
    if (accepted.error) throw new Error(`inbound_events acceptance lookup failed: ${accepted.error.message}`);
    if (!accepted.data || accepted.data.id !== row.id || accepted.data.trigger_id !== row.trigger_id ||
        accepted.data.payload_hash !== row.payload_hash || stableJson(accepted.data.safe_payload) !== stableJson(row.safe_payload)) {
      throw new Error("Inbound event insert conflict cannot replace accepted input.");
    }
    // Retain the accepted binding even if a stale low-level writer supplies fresh evidence.
    const acceptedMetadata = getRowObject(accepted.data, "metadata") ?? {};
    row.metadata = { ...row.metadata as DbRecord,
      triggerIngressReceiptId: acceptedMetadata.triggerIngressReceiptId,
      ...(acceptedMetadata.triggerDispatchReceiptId ? { triggerDispatchReceiptId: acceptedMetadata.triggerDispatchReceiptId } : {}) };
    if (event.status === "dispatched" && accepted.data.status === "dispatched") {
      const diagnostics = inboundEventDiagnosticReceiptIds(event);
      const references = acceptedMetadata.triggerDiagnosticReceiptIds;
      if (references !== undefined && !Array.isArray(references)) return;
      const repair: DbRecord = {};
      if (row.workflow_task_id && row.dispatched_at) {
        if (accepted.data.workflow_task_id == null) repair.workflow_task_id = row.workflow_task_id;
        if (accepted.data.dispatched_at == null) repair.dispatched_at = row.dispatched_at;
      }
      if (!diagnostics.length && !Object.keys(repair).length) return;
      const merged = [...new Set([...(references ?? []), ...diagnostics])];
      const metadata = diagnostics.length ? { ...acceptedMetadata, triggerDiagnosticReceiptIds: merged.slice(-32),
        ...(merged.length > 32 || event.metadata?.triggerDiagnosticReceiptsTruncated === true
          ? { triggerDiagnosticReceiptsTruncated: true } : {}) } : acceptedMetadata;
      // A dispatched replay may add evidence or fill missing linkage, never clear or
      // replace a committed link/time. The RPC applies the same missing-link repair.
      // Compare the entire accepted metadata inside UPDATE: a racing dispatch/diagnostic
      // writer must win without losing its receipt pointers or diagnostic references.
      ctx.recordStoreWrite("inbound_events", "update");
      let diagnosticQuery = ctx.client.from("inbound_events").update({ ...repair, metadata })
        .eq("id", row.id as string).eq("workspace_id", row.workspace_id as string)
        .eq("status", "dispatched").eq("metadata", stableJson(acceptedMetadata));
      if (repair.workflow_task_id) diagnosticQuery = diagnosticQuery.is("workflow_task_id", null);
      if (repair.dispatched_at) diagnosticQuery = diagnosticQuery.is("dispatched_at", null);
      diagnosticQuery = row.project_id === null ? diagnosticQuery.is("project_id", null)
        : diagnosticQuery.eq("project_id", row.project_id as string);
      const { error } = await diagnosticQuery;
      if (error) throw new Error(`inbound_events diagnostic update failed: ${error.message}`);
      return;
    }
  }
  if (event.status === "received") {
    if (!inboundEventDiagnosticReceiptIds(event).length) return;
    // Accepted bytes are immutable on this path. Only hub-owned evidence references
    // need updating when a rejected replay or interruption leaves the row received.
    ctx.recordStoreWrite("inbound_events", "update");
    let metadataQuery = ctx.client.from("inbound_events").update({ metadata: row.metadata })
      .eq("id", row.id as string).eq("workspace_id", row.workspace_id as string).eq("status", "received");
    metadataQuery = row.project_id === null ? metadataQuery.is("project_id", null)
      : metadataQuery.eq("project_id", row.project_id as string);
    const { error } = await metadataQuery;
    if (error) throw new Error(`inbound_events diagnostic update failed: ${error.message}`);
    return;
  }

  // Failed/discarded are terminal in dispatch admission; successful materialization
  // consumes received/queued rows. Dispatched linkage only permits the repair above.
  const previousStatuses = event.status === "queued" ? ["received", "queued"]
    : event.status === "dispatched" ? ["received", "queued"]
    : ["received", "queued", event.status];
  const update: DbRecord = {
    status: row.status,
    orphaned: row.orphaned,
    queued_at: row.queued_at,
    dispatched_at: row.dispatched_at,
    failed_at: row.failed_at,
    workflow_task_id: row.workflow_task_id,
    replay_of_event_id: row.replay_of_event_id,
    error: row.error,
    metadata: row.metadata
  };
  ctx.recordStoreWrite("inbound_events", "update");
  let updateQuery = ctx.client
    .from("inbound_events")
    .update(update)
    // An ignored natural-key conflict never authorizes a different proposal row to
    // rewrite acceptance. Input/registration columns are immutable on lifecycle writes.
    .eq("id", row.id as string)
    .eq("workspace_id", row.workspace_id as string)
    .eq("source_provider", row.source_provider as string)
    .eq("source_event", row.source_event as string)
    .eq("idempotency_key", row.idempotency_key as string)
    .in("status", previousStatuses);
  updateQuery = row.project_id === null
    ? updateQuery.is("project_id", null)
    : updateQuery.eq("project_id", row.project_id as string);
  const { error } = await updateQuery;
  if (error) throw new Error(`inbound_events dispatch update failed: ${error.message}`);
}

export function mapInboundEventRow(row: DbRecord): InboundEventRecord {
  return {
    id: String(row.id),
    workspaceId: String(row.workspace_id),
    projectId: getRowString(row, "project_id"),
    triggerId: getRowString(row, "trigger_id"),
    actorId: getRowString(row, "actor_id"),
    surface: String(row.surface) as InboundEventRecord["surface"],
    sourceProvider: String(row.source_provider),
    sourceEvent: String(row.source_event),
    externalEventId: getRowString(row, "external_event_id"),
    idempotencyKey: String(row.idempotency_key),
    payloadHash: String(row.payload_hash),
    payloadRef: getRowString(row, "payload_ref"),
    safePayload: getRowObject(row, "safe_payload"),
    status: String(row.status) as InboundEventRecord["status"],
    orphaned: Boolean(row.orphaned),
    receivedAt: String(row.received_at),
    queuedAt: getRowString(row, "queued_at"),
    dispatchedAt: getRowString(row, "dispatched_at"),
    workflowTaskId: getRowString(row, "workflow_task_id"),
    failedAt: getRowString(row, "failed_at"),
    replayOfEventId: getRowString(row, "replay_of_event_id"),
    error: getRowString(row, "error"),
    metadata: getRowObject(row, "metadata")
  };
}
