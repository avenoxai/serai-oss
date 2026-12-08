import type { SupabaseStoreContext } from "../context.js";
import {
  assertRowScopeUnchanged,
  buildWarRoomEventRow,
  deterministicUuid,
  isUuid,
  rowScopeBindingRefusal,
  type SupabaseResult
} from "../row-mappers.js";
import { receiptDependentEnqueueOptions } from "./receipts.js";
import { enqueueOptimisticWrite, trackOptimisticRecord } from "./workspace.js";
import type { WarRoomEvent, WorkflowLiveItem } from "../../types.js";

export function appendWorkflowLiveItem(ctx: SupabaseStoreContext, item: WorkflowLiveItem): WorkflowLiveItem {
  const index = ctx.dataset.workflowLiveItems.findIndex((existing) => existing.id === item.id);
  const previous = index >= 0 ? ctx.dataset.workflowLiveItems[index] : undefined;
  if (index >= 0) {
    ctx.dataset.workflowLiveItems[index] = item;
  } else {
    ctx.dataset.workflowLiveItems.push(item);
  }
  trackOptimisticRecord(item, previous);
  enqueueOptimisticWrite(
    ctx,
    ctx.dataset.workflowLiveItems,
    item,
    () => persistWorkflowLiveItem(ctx, item),
    receiptDependentEnqueueOptions(ctx, [item.receiptId], `workflow live item ${item.id} receipt prerequisite`)
  );
  return item;
}

export async function persistWorkflowLiveItem(ctx: SupabaseStoreContext, item: WorkflowLiveItem) {
  const persistedId = isUuid(item.id) ? item.id : deterministicUuid(`live-item:${item.id}`);
  const workspaceId = ctx.resolveAlias(item.workspaceId);
  // A live item id that is not a UUID was chosen by a caller (`harness-report:<workspace>:<project|global>:<session label>`, or the legacy
  // `harness-report:<workspace>:<session label>` / `harness-report:<session label>`,
  // `--resourceId`, `liveItemId`, `liveItem.id`) and the seed has no workspace, so two workspaces
  // can present the same row id; the upsert conflicts on `id` and would move the row. The read is
  // skipped only for an id this store already verified or wrote FOR THIS WORKSPACE: one store can
  // serve many workspaces (the sync daemon), so a bare-id "already persisted" set proves nothing.
  // UUID ids skip the read as well: the hub mints those at random or from a scope-salted hash, and
  // the governed-invoke request budget (dbperf-operation-diets) has no room for a read per live
  // item. That leaves a caller who deliberately passes another workspace's UUID UNGUARDED today;
  // only the proposed immutable-scope trigger (docs/DB_PLAN.md, not applied) would stop it.
  const verifiedKey = `${workspaceId}:${persistedId}`;
  if (!isUuid(item.id) && !ctx.persistedWorkflowLiveItemIds.has(verifiedKey)) {
    await assertRowScopeUnchanged(ctx, {
      table: "workflow_live_items",
      id: persistedId,
      bound: { workspace_id: workspaceId },
      refusal: () => rowScopeBindingRefusal("Live item", item.id, "workspace")
    });
  }
  await ctx.upsert("workflow_live_items", {
    id: persistedId,
    workspace_id: workspaceId,
    project_id: ctx.resolveAlias(item.projectId),
    session_id: item.sessionId && isUuid(ctx.resolveAlias(item.sessionId)) ? ctx.resolveAlias(item.sessionId) : null,
    actor_id: item.actorId && isUuid(ctx.resolveAlias(item.actorId)) ? ctx.resolveAlias(item.actorId) : null,
    seat_owner_id: item.seatOwnerId && isUuid(item.seatOwnerId) ? item.seatOwnerId : null,
    seat_profile_id: item.seatProfileId && isUuid(item.seatProfileId) ? item.seatProfileId : null,
    surface: item.surface,
    kind: item.kind,
    status: item.status,
    title: item.title,
    risk: item.risk ?? null,
    sensitivity: item.sensitivity,
    safe_summary: item.safeSummary ?? {},
    tool_invocation_attempt_id:
      item.toolInvocationAttemptId && isUuid(item.toolInvocationAttemptId) ? item.toolInvocationAttemptId : null,
    approval_id: item.approvalId && isUuid(ctx.resolveAlias(item.approvalId)) ? ctx.resolveAlias(item.approvalId) : null,
    receipt_id: item.receiptId && isUuid(ctx.resolveAlias(item.receiptId)) ? ctx.resolveAlias(item.receiptId) : null,
    handoff_id: item.handoffId && isUuid(ctx.resolveAlias(item.handoffId)) ? ctx.resolveAlias(item.handoffId) : null,
    payload_ref: item.payloadRef && isUuid(item.payloadRef) ? item.payloadRef : null,
    started_at: item.startedAt,
    updated_at: item.updatedAt,
    last_progress_at: item.lastProgressAt ?? null,
    expires_live_at: item.expiresLiveAt,
    archived_at: item.archivedAt ?? null
  });
  ctx.idAliases.set(item.id, persistedId);
  ctx.persistedWorkflowLiveItemIds.add(persistedId);
  // Workspace-qualified marker for the binding-read skip above; never a valid row id.
  if (!isUuid(item.id)) ctx.persistedWorkflowLiveItemIds.add(verifiedKey);
}

export function appendWarRoomEvent(ctx: SupabaseStoreContext, event: WarRoomEvent): WarRoomEvent {
  const index = ctx.dataset.warRoomEvents.findIndex((existing) => existing.id === event.id);
  if (index >= 0) {
    ctx.dataset.warRoomEvents[index] = event;
  } else {
    ctx.dataset.warRoomEvents.push(event);
  }
  ctx.enqueue(() => persistWarRoomEvent(ctx, event), {
    nonFatal: true,
    ...receiptDependentEnqueueOptions(ctx, [event.receiptId], `war room event ${event.id} receipt prerequisite`)
  });
  return event;
}

export async function persistWarRoomEvent(ctx: SupabaseStoreContext, event: WarRoomEvent) {
  // Insert WITHOUT an explicit sequence so the Postgres sequence default assigns it
  // (LG4 — race-free across processes), then read the assigned value back and
  // reconcile it onto the in-memory event. `event` is the same object reference held
  // in ctx.dataset.warRoomEvents and returned to the caller, so mutating its sequence
  // here propagates the authoritative value everywhere once flush() resolves.
  // On an id-conflict re-persist (idempotent flush) the default does not fire, so the
  // previously assigned sequence is returned unchanged.
  const sourceEventId = event.id;
  const row = buildWarRoomEventRow(
    event,
    (value) => ctx.resolveAlias(value),
    (value) => ctx.resolvePersistedWorkflowLiveItemId(value)
  );
  if (row.live_item_id && !ctx.dataset.workflowLiveItems.some((item) => ctx.resolveAlias(item.id) === row.live_item_id)) {
    row.live_item_id = null;
  }

  // Idempotency-safe persist: the in-memory dedup in emitWarRoomEventOnStore only sees the
  // hydrated snapshot, so on a cold cache (fresh per-request store, post-restart, or beyond
  // the load window) a retried emit can carry a NEW id but the SAME (workspace, project,
  // idempotencyKey). A plain id-keyed insert would then violate the war_room_events
  // idempotency unique constraint and throw. Treat it as the idempotent no-op it is:
  // keep the existing row and reconcile its id + sequence onto the in-memory event.
  if (event.idempotencyKey) {
    ctx.recordStoreWrite("war_room_events", "upsert");
    const inserted = (await ctx.client
      .from("war_room_events")
      .upsert(row, { onConflict: "workspace_id,project_id,idempotency_key", ignoreDuplicates: true })
      .select("id, workspace_id, project_id, sequence")) as SupabaseResult<PersistedWarRoomIdentity[]>;
    if (inserted.error) throw new Error(`war_room_events upsert failed: ${inserted.error.message}`);
    const persisted = inserted.data?.[0];
    if (persisted) {
      adoptPersistedWarRoomIdentity(ctx, event, sourceEventId, row, persisted, true);
      return;
    }
    // Duplicate idempotency key: an event with this key already exists — adopt it.
    const existing = (await ctx.client
      .from("war_room_events")
      .select("id, workspace_id, project_id, sequence")
      .eq("workspace_id", row.workspace_id as string)
      .eq("project_id", row.project_id as string)
      .eq("idempotency_key", row.idempotency_key as string)
      .maybeSingle()) as SupabaseResult<PersistedWarRoomIdentity>;
    if (existing.error) throw new Error(`war_room_events lookup failed: ${existing.error.message}`);
    if (!existing.data) throw new Error("war_room_events replay lookup returned no row");
    adoptPersistedWarRoomIdentity(ctx, event, sourceEventId, row, existing.data, false);
    return;
  }

  // No idempotency key -> insert by primary key and make a same-id replay a no-op. A normal
  // upsert takes the DO UPDATE branch on conflict, which the database WORM trigger correctly
  // rejects even when every value is byte-identical. The no-op branch returns no row, so read
  // the exact id back and refuse missing/cross-scope/malformed identities instead of guessing.
  ctx.recordStoreWrite("war_room_events", "upsert");
  const inserted = (await ctx.client
    .from("war_room_events")
    .upsert(row, { onConflict: "id", ignoreDuplicates: true })
    .select("id, workspace_id, project_id, sequence")) as SupabaseResult<PersistedWarRoomIdentity[]>;
  if (inserted.error) throw new Error(`war_room_events upsert failed: ${inserted.error.message}`);
  const persisted = inserted.data?.[0];
  if (persisted) {
    adoptPersistedWarRoomIdentity(ctx, event, sourceEventId, row, persisted, true);
    return;
  }
  const existing = (await ctx.client
    .from("war_room_events")
    .select("id, workspace_id, project_id, sequence")
    .eq("id", row.id as string)
    .maybeSingle()) as SupabaseResult<PersistedWarRoomIdentity>;
  if (existing.error) throw new Error(`war_room_events replay lookup failed: ${existing.error.message}`);
  if (!existing.data) throw new Error("war_room_events replay lookup returned no row");
  adoptPersistedWarRoomIdentity(ctx, event, sourceEventId, row, existing.data, true);
}

interface PersistedWarRoomIdentity {
  id: string;
  workspace_id: string;
  project_id: string;
  sequence: number;
}

function adoptPersistedWarRoomIdentity(
  ctx: SupabaseStoreContext,
  event: WarRoomEvent,
  sourceEventId: string,
  expected: Record<string, unknown>,
  persisted: PersistedWarRoomIdentity,
  requireExpectedId: boolean
): void {
  if (
    typeof persisted.id !== "string" ||
    !isUuid(persisted.id) ||
    (requireExpectedId && persisted.id !== expected.id) ||
    persisted.workspace_id !== expected.workspace_id ||
    persisted.project_id !== expected.project_id ||
    typeof persisted.sequence !== "number" ||
    !Number.isSafeInteger(persisted.sequence) ||
    persisted.sequence < 1
  ) {
    throw new Error("war_room_events replay lookup returned a conflicting identity");
  }
  event.id = persisted.id;
  event.sequence = persisted.sequence;
  ctx.idAliases.set(sourceEventId, persisted.id);
}
