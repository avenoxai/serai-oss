// Harness hook events: append/persist/hydrate for the hook_events spine.
import type { SupabaseStoreContext } from "../context.js";
import {
  deterministicUuid,
  getRowObject,
  getRowString,
  isUuid,
  rowScope,
  scopedRow,
  type DbRecord,
  type SupabaseResult
} from "../row-mappers.js";
import type { HookEventRecord } from "../../types.js";

export function appendHookEvent(ctx: SupabaseStoreContext, event: HookEventRecord): HookEventRecord {
  const index = ctx.dataset.hookEvents.findIndex((item) => item.id === event.id);
  if (index >= 0) {
    ctx.dataset.hookEvents[index] = event;
  } else {
    ctx.dataset.hookEvents.push(event);
  }
  ctx.enqueue(() => persistHookEvent(ctx, event));
  return event;
}

export async function persistHookEvent(ctx: SupabaseStoreContext, event: HookEventRecord) {
  const refs = await ctx.resolveActorRefs(event);
  const sessionId = await ctx.resolveSessionId(refs, refs.actorId, event.sessionId);
  const receiptId = event.receiptId ? ctx.resolveAlias(event.receiptId) : undefined;
  const approvalId = event.approvalId ? ctx.resolveAlias(event.approvalId) : undefined;
  ctx.recordStoreWrite("hook_events", "upsert");
  const { data, error } = await ctx.client
    .from("hook_events")
    .upsert({
      id: isUuid(event.id) ? event.id : deterministicUuid(`hook-event:${event.id}`),
      ...scopedRow(refs, event),
      owner_id: refs.ownerId,
      actor_id: refs.actorId,
      surface: event.surface,
      session_id: sessionId ?? null,
      event_name: event.eventName,
      tool_name: event.toolName ?? null,
      decision: event.decision,
      reason: event.reason,
      receipt_id: receiptId && isUuid(receiptId) ? receiptId : null,
      approval_id: approvalId && isUuid(approvalId) ? approvalId : null,
      payload_hash: event.payloadHash ?? null,
      metadata: event.metadata ?? {},
      created_at: event.createdAt
    }, { onConflict: "id" })
    .select("*")
    .single() as SupabaseResult<DbRecord>;
  if (error) throw new Error(`hook_events upsert failed: ${error.message}`);
  if (data) mutateHookEvent(ctx, event, data);
}

function mutateHookEvent(ctx: SupabaseStoreContext, event: HookEventRecord, row: DbRecord) {
  const previousId = event.id;
  const stored = mapHookEventRow(row);
  Object.assign(event, stored);
  ctx.idAliases.set(previousId, stored.id);
  const index = ctx.dataset.hookEvents.findIndex((item) => item.id === previousId || item.id === stored.id);
  if (index >= 0) {
    ctx.dataset.hookEvents[index] = event;
  } else {
    ctx.dataset.hookEvents.push(event);
  }
}

export function mapHookEventRow(row: DbRecord): HookEventRecord {
  return {
    ...rowScope(row),
    id: String(row.id),
    actorId: String(row.actor_id),
    surface: String(row.surface ?? "cli") as HookEventRecord["surface"],
    sessionId: getRowString(row, "session_id"),
    eventName: String(row.event_name) as HookEventRecord["eventName"],
    toolName: getRowString(row, "tool_name"),
    decision: String(row.decision) as HookEventRecord["decision"],
    reason: String(row.reason),
    receiptId: getRowString(row, "receipt_id"),
    approvalId: getRowString(row, "approval_id"),
    payloadHash: getRowString(row, "payload_hash"),
    createdAt: String(row.created_at),
    metadata: getRowObject(row, "metadata")
  };
}
