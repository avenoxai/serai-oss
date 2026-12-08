import {
  buildWarRoomSnapshot,
  redactWarRoomSnapshotForViewer,
  warRoomEventTypes,
  workflowLiveKinds,
  workflowLiveStatuses,
  type RedactedWarRoomSnapshot,
  type RiskLevel,
  type WarRoomEvent,
  type WarRoomEventType,
  type WorkflowLiveItem,
  type WorkflowLiveKind,
  type WorkflowLiveStatus
} from "@serai/core";
import { getRequestDbClient } from "../request-context";
import { authorizeWebViewer } from "../actor-auth";
import { flushRuntimeStore, loadRuntimeStore, loadRuntimeStoreSnapshot, type RuntimeRefreshOptions } from "../runtime-store";
import { requireWebScope } from "../scope-resolver";

export function isWarRoomEventType(value: unknown): value is WarRoomEventType {
  return typeof value === "string" && warRoomEventTypes.includes(value as WarRoomEventType);
}

export function isWorkflowLiveKind(value: unknown): value is WorkflowLiveKind {
  return typeof value === "string" && workflowLiveKinds.includes(value as WorkflowLiveKind);
}

export function isWorkflowLiveStatus(value: unknown): value is WorkflowLiveStatus {
  return typeof value === "string" && workflowLiveStatuses.includes(value as WorkflowLiveStatus);
}

// Build the runtime store and hydrate it from the durable backend before use.
// createRuntimeStore selects SupabaseHubStore / JsonlHubStore / InMemoryHubStore by
// env. The durable backends expose refresh(); without calling it the DAO would write
// to one fresh seed and snapshot another (state vanishing between requests). For the
// in-memory demo backend refresh is absent and behavior is intentionally stateless.
const WAR_ROOM_EMIT_SECTIONS: RuntimeRefreshOptions["sections"] = ["execution"];
const WAR_ROOM_SNAPSHOT_SECTIONS: RuntimeRefreshOptions["sections"] = ["execution", "resourceAudience"];

// Emit path MUTATES (store.emitWarRoomEvent + flush), so it keeps a per-request store — a shared
// snapshot instance would let one request's event append race another's read.
async function loadEmitStore(scope: { workspaceId?: string; projectId?: string }) {
  return loadRuntimeStore(scope, { sections: WAR_ROOM_EMIT_SECTIONS });
}

// Read-only: warRoomSnapshotRecord builds its view via the pure buildWarRoomSnapshot over the
// snapshot and never flushes, so it is served from the shared read snapshot (short TTL). See
// lib/runtime-snapshot-cache.ts.
async function loadSnapshotStore(scope: { workspaceId?: string; projectId?: string }) {
  return loadRuntimeStoreSnapshot(scope, { sections: WAR_ROOM_SNAPSHOT_SECTIONS });
}

export type EmitWarRoomEventDaoInput = {
  workspaceId?: string;
  projectId?: string;
  actorId?: string;
  sessionId?: string;
  eventType: WarRoomEventType;
  title: string;
  safePayload?: Record<string, unknown>;
  risk?: RiskLevel;
  receiptId?: string;
  payloadRef?: string;
  idempotencyKey?: string;
  liveItem?: { id?: string; kind: WorkflowLiveKind; status: WorkflowLiveStatus; title?: string };
};

export type WarRoomSnapshotDaoInput = {
  workspaceId?: string;
  projectId?: string;
  actorId?: string;
  sinceSequence?: number;
  maxEvents?: number;
};

export async function emitWarRoomEventRecord(
  input: EmitWarRoomEventDaoInput
): Promise<{ source: "demo" | "supabase"; event: WarRoomEvent; liveItem?: WorkflowLiveItem }> {
  const db = await getRequestDbClient();
  const scope = await requireWebScope(db, input);
  const { workspaceId, projectId } = scope;
  if (!projectId) throw new Error("Project not found.");
  const store = await loadEmitStore({ workspaceId, projectId });
  // Emitting a war-room event is a durable write — require a write-capable role (in supabase mode),
  // not just workspace membership, so a read-only operator/viewer seat cannot inject telemetry.
  const { actorId } = await authorizeWebViewer(db, store.snapshot(), { workspaceId, projectId, requestedActorId: input.actorId, requireWrite: true });
  const { event, liveItem } = store.emitWarRoomEvent({
    workspaceId,
    projectId,
    actorId,
    sessionId: input.sessionId,
    eventType: input.eventType,
    surface: "web",
    title: input.title,
    safePayload: input.safePayload,
    risk: input.risk,
    receiptId: input.receiptId,
    payloadRef: input.payloadRef,
    idempotencyKey: input.idempotencyKey,
    liveItem: input.liveItem
  });
  await flushRuntimeStore(store);
  return { source: db.kind === "supabase" ? "supabase" : "demo", event, liveItem };
}

export async function warRoomSnapshotRecord(
  input: WarRoomSnapshotDaoInput
): Promise<{
  source: "demo" | "supabase";
  snapshot: RedactedWarRoomSnapshot;
  actorId: string;
  ownedSeatId: string | null;
}> {
  const db = await getRequestDbClient();
  const scope = await requireWebScope(db, input);
  const { workspaceId, projectId } = scope;
  if (!projectId) throw new Error("Project not found.");
  const store = await loadSnapshotStore({ workspaceId, projectId });
  const dataset = store.snapshot();
  const snapshot = buildWarRoomSnapshot(dataset, {
    workspaceId,
    projectId,
    sinceSequence: input.sinceSequence,
    maxEvents: input.maxEvents
  });
  const { viewer, actorId, ownedSeatId } = await authorizeWebViewer(db, dataset, {
    workspaceId,
    projectId,
    requestedActorId: input.actorId
  });
  const redacted = redactWarRoomSnapshotForViewer(snapshot, viewer, { grants: dataset.resourceShareGrants });
  return {
    source: db.kind === "supabase" ? "supabase" : "demo",
    snapshot: redacted,
    actorId,
    ownedSeatId: ownedSeatId ?? null
  };
}
