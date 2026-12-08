import { randomUUID } from "node:crypto";
import { isShareGrantActive, permissionCovers } from "./sharing.js";
import { parseIsoInstant } from "./iso-instant.js";
import type {
  AgentSurface,
  HubDataset,
  ResourceShareGrant,
  RiskLevel,
  SeatRole,
  SensitivityLevel,
  UUID,
  WarRoomConnectionState,
  WarRoomEvent,
  WarRoomEventType,
  WarRoomEventView,
  WarRoomExecutionLog,
  WarRoomExecutionLogLane,
  WarRoomExecutionLogLevel,
  WarRoomSnapshot,
  WorkflowLiveItem,
  WorkflowLiveKind,
  WorkflowLiveStatus
} from "./types.js";
import { buildSafeEnvelope, sanitizeWarRoomText } from "./safe-envelope.js";
// Shared redaction remains available at the historical war-room entrypoint.
export {
  buildSafeEnvelope,
  sanitizeWarRoomText,
  readSafeEnvelopeTruncation,
  SAFE_ENVELOPE_REDACTED_KEYS_FIELD,
  SAFE_ENVELOPE_TRUNCATED_FIELDS_FIELD
} from "./safe-envelope.js";
export type { BuildSafeEnvelopeOptions, SafeEnvelopeTruncatedField } from "./safe-envelope.js";
import type { AppendPersistOptions } from "./contracts/kernel-ledgers.js";

export const warRoomEventTypes: WarRoomEventType[] = [
  "agent_presence_changed",
  "workflow_state_changed",
  "tool_call_started",
  "tool_call_finished",
  "approval_requested",
  "approval_decided",
  "handoff_offered",
  "receipt_committed",
  "agent_liveness_escalated",
  "coach_suggestion_offered",
  "coach_suggestion_accepted",
  "coach_suggestion_dismissed",
  "delegation_question_asked",
  "delegation_question_answered",
  "delegation_guidance_issued",
  "delegation_progress_noted"
];

export const workflowLiveKinds: WorkflowLiveKind[] = ["session", "tool_call", "approval", "handoff", "checkpoint", "subagent"];

export const warRoomExecutionLogLanes: WarRoomExecutionLogLane[] = ["timeline", "execution", "debug"];

export const warRoomExecutionLogLevels: WarRoomExecutionLogLevel[] = ["debug", "info", "warn", "error"];

export const workflowLiveStatuses: WorkflowLiveStatus[] = [
  "open",
  "running",
  "waiting_approval",
  "blocked",
  "succeeded",
  "failed",
  "cancelled",
  "stale",
  "archived"
];

const MINUTE_MS = 60 * 1000;

// Live window + staleness locked in the B4 brief: 60-minute live window, items go
// stale after 15 minutes without progress.
export const WAR_ROOM_LIVE_WINDOW_MS = 60 * MINUTE_MS;
export const WAR_ROOM_STALE_MS = 15 * MINUTE_MS;
export const WAR_ROOM_SNAPSHOT_MAX_EVENTS = 250;

// Graceful-degradation polling: 5s for the first minute, then 15s with jitter.
export const warRoomPollingConfig = {
  fastIntervalMs: 5 * 1000,
  slowIntervalMs: 15 * 1000,
  fastWindowMs: 60 * 1000,
  jitterMs: 1000
} as const;

function sameProject(left?: UUID, right?: UUID): boolean {
  return (left ?? "") === (right ?? "");
}

function inExactProjectScope(resource: { workspaceId: UUID; projectId?: UUID }, input: { workspaceId: UUID; projectId?: UUID }): boolean {
  return resource.workspaceId === input.workspaceId && sameProject(resource.projectId, input.projectId);
}

const terminalStatuses: WorkflowLiveStatus[] = ["succeeded", "failed", "cancelled", "archived"];

export function isTerminalLiveStatus(status: WorkflowLiveStatus): boolean {
  return terminalStatuses.includes(status);
}

function warRoomClockNanos(now: Date): bigint {
  const millis = now.getTime();
  if (!Number.isFinite(millis)) throw new Error("War Room clock must be a valid Date instant.");
  return BigInt(millis) * 1_000_000n;
}

function warRoomInstant(now: string) {
  const instant = parseIsoInstant(now);
  if (!instant) throw new Error("War Room clock must be an ISO timestamp instant.");
  return instant;
}

export function isLiveItemInWindow(item: WorkflowLiveItem, now: Date = new Date()): boolean {
  const clock = warRoomClockNanos(now);
  if (item.archivedAt) return false;
  const expiry = parseIsoInstant(item.expiresLiveAt);
  return expiry !== null && expiry.epochNanos > clock;
}

// An item is stale when it is still live but has made no progress for 15 minutes.
export function isLiveItemStale(item: WorkflowLiveItem, now: Date = new Date()): boolean {
  const clock = warRoomClockNanos(now);
  if (isTerminalLiveStatus(item.status)) return false;
  const progressAt = item.lastProgressAt ?? item.updatedAt ?? item.startedAt;
  const progress = parseIsoInstant(progressAt);
  // Unknown progress withholds a stale assertion; it does not prove freshness.
  return progress !== null && clock - progress.epochNanos > BigInt(WAR_ROOM_STALE_MS) * 1_000_000n;
}

export function nextWarRoomSequence(events: WarRoomEvent[]): number {
  return events.reduce((max, event) => Math.max(max, event.sequence), 0) + 1;
}

function resolveSeatOwnerId(dataset: HubDataset, workspaceId: UUID, actorId?: UUID): UUID | undefined {
  if (!actorId) return undefined;
  return dataset.actors.find((actor) => actor.workspaceId === workspaceId && actor.id === actorId)?.ownerId;
}

// ---------------------------------------------------------------------------
// Per-viewer redaction. Same-seat (owner match) or an active raw-io grant on the
// referenced receipt sees raw input/output; everyone else sees the safe envelope.
// ---------------------------------------------------------------------------

export interface WarRoomViewer {
  workspaceId: UUID;
  projectId?: UUID;
  ownerId?: UUID;
  role?: SeatRole;
}

function viewerHasRawGrant(event: WarRoomEvent, viewer: WarRoomViewer, grants: ResourceShareGrant[], now: Date): boolean {
  if (!event.receiptId) return false;
  return grants.some(
    (grant) =>
      grant.workspaceId === event.workspaceId &&
      grant.resourceKind === "receipt" &&
      grant.resourceId === event.receiptId &&
      isShareGrantActive(grant, now) &&
      grant.granteeWorkspaceId === viewer.workspaceId &&
      (!grant.granteeOwnerId || grant.granteeOwnerId === viewer.ownerId) &&
      permissionCovers(grant.permission, "raw-io")
  );
}

export function viewerCanSeeRawWarRoomEvent(
  event: WarRoomEvent,
  viewer: WarRoomViewer,
  options?: { grants?: ResourceShareGrant[]; now?: Date }
): boolean {
  const now = options?.now ?? new Date();
  if (event.seatOwnerId && viewer.ownerId && event.seatOwnerId === viewer.ownerId) return true;
  return viewerHasRawGrant(event, viewer, options?.grants ?? [], now);
}

export interface RedactWarRoomEventOptions {
  input?: unknown;
  output?: unknown;
  grants?: ResourceShareGrant[];
  now?: Date;
}

export function redactWarRoomEventForViewer(
  event: WarRoomEvent,
  viewer: WarRoomViewer,
  options?: RedactWarRoomEventOptions
): WarRoomEventView {
  const authorized = viewerCanSeeRawWarRoomEvent(event, viewer, options);
  if (authorized) {
    return {
      ...event,
      redacted: false,
      input: options?.input,
      output: options?.output
    };
  }
  // Cross-seat: drop the raw payload reference so a viewer cannot even request it.
  const { payloadRef: _payloadRef, ...safe } = event;
  return {
    ...safe,
    redacted: true
  };
}

// ---------------------------------------------------------------------------
// Builders (pure).
// ---------------------------------------------------------------------------

export interface WarRoomLiveItemInput {
  id?: UUID;
  workspaceId: UUID;
  projectId: UUID;
  sessionId?: UUID;
  actorId?: UUID;
  seatOwnerId?: UUID;
  seatProfileId?: UUID;
  surface: AgentSurface;
  kind: WorkflowLiveKind;
  status: WorkflowLiveStatus;
  title: string;
  risk?: RiskLevel;
  sensitivity?: SensitivityLevel;
  safeSummary?: Record<string, unknown>;
  toolInvocationAttemptId?: UUID;
  approvalId?: UUID;
  receiptId?: UUID;
  handoffId?: UUID;
  // P3.R5: groups a subagent live item into its parent's fan-out lane.
  fanOutGroupId?: UUID;
  payloadRef?: UUID;
  now?: string;
}

export function buildWorkflowLiveItem(input: WarRoomLiveItemInput, existing?: WorkflowLiveItem): WorkflowLiveItem {
  const now = input.now ?? new Date().toISOString();
  const instant = warRoomInstant(now);
  const startedAt = existing?.startedAt ?? now;
  const expiry = new Date(instant.epochMs + WAR_ROOM_LIVE_WINDOW_MS).toISOString();
  const expiresLiveAt = instant.fractionNanos % 1_000_000 === 0 ? expiry
    : expiry.replace(/\.\d{3}Z$/, `.${instant.fractionNanos.toString().padStart(9, "0")}Z`);
  return {
    id: input.id ?? existing?.id ?? randomUUID(),
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    sessionId: input.sessionId ?? existing?.sessionId,
    actorId: input.actorId ?? existing?.actorId,
    seatOwnerId: input.seatOwnerId ?? existing?.seatOwnerId,
    seatProfileId: input.seatProfileId ?? existing?.seatProfileId,
    surface: input.surface,
    kind: input.kind,
    status: input.status,
    title: sanitizeWarRoomText(input.title),
    risk: input.risk ?? existing?.risk,
    sensitivity: input.sensitivity ?? existing?.sensitivity ?? "internal",
    safeSummary: buildSafeEnvelope(input.safeSummary ?? existing?.safeSummary),
    toolInvocationAttemptId: input.toolInvocationAttemptId ?? existing?.toolInvocationAttemptId,
    approvalId: input.approvalId ?? existing?.approvalId,
    receiptId: input.receiptId ?? existing?.receiptId,
    handoffId: input.handoffId ?? existing?.handoffId,
    fanOutGroupId: input.fanOutGroupId ?? existing?.fanOutGroupId,
    payloadRef: input.payloadRef ?? existing?.payloadRef,
    startedAt,
    updatedAt: now,
    lastProgressAt: now,
    expiresLiveAt,
    archivedAt: isTerminalLiveStatus(input.status) ? existing?.archivedAt ?? undefined : undefined
  };
}

export interface WarRoomEventInput {
  sequence: number;
  workspaceId: UUID;
  projectId: UUID;
  sessionId?: UUID;
  actorId?: UUID;
  seatOwnerId?: UUID;
  seatProfileId?: UUID;
  surface: AgentSurface;
  eventType: WarRoomEventType;
  liveItemId?: UUID;
  risk?: RiskLevel;
  sensitivity?: SensitivityLevel;
  safeTitle: string;
  safePayload?: Record<string, unknown>;
  payloadRef?: UUID;
  approvalId?: UUID;
  receiptId?: UUID;
  handoffId?: UUID;
  idempotencyKey?: string;
  now?: string;
}

export function buildWarRoomEvent(input: WarRoomEventInput): WarRoomEvent {
  const now = input.now ?? new Date().toISOString();
  warRoomInstant(now);
  return {
    id: randomUUID(),
    sequence: input.sequence,
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    sessionId: input.sessionId,
    actorId: input.actorId,
    seatOwnerId: input.seatOwnerId,
    seatProfileId: input.seatProfileId,
    surface: input.surface,
    eventType: input.eventType,
    liveItemId: input.liveItemId,
    risk: input.risk,
    sensitivity: input.sensitivity ?? "internal",
    safeTitle: sanitizeWarRoomText(input.safeTitle),
    safePayload: buildSafeEnvelope(input.safePayload),
    payloadRef: input.payloadRef,
    approvalId: input.approvalId,
    receiptId: input.receiptId,
    handoffId: input.handoffId,
    idempotencyKey: input.idempotencyKey,
    occurredAt: now
  };
}

function safePayloadFlag(payload: Record<string, unknown>, key: string): boolean {
  return payload[key] === true;
}

function safePayloadString(payload: Record<string, unknown>, key: string): string | undefined {
  const value = payload[key];
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

export function classifyWarRoomExecutionLogLane(event: Pick<WarRoomEvent, "eventType" | "safePayload">): WarRoomExecutionLogLane {
  const explicitLane = safePayloadString(event.safePayload, "logLane");
  if (explicitLane && warRoomExecutionLogLanes.includes(explicitLane as WarRoomExecutionLogLane)) {
    return explicitLane as WarRoomExecutionLogLane;
  }
  if (safePayloadFlag(event.safePayload, "debug")) return "debug";
  if (event.eventType === "tool_call_started" || event.eventType === "tool_call_finished") return "execution";
  return "timeline";
}

export function classifyWarRoomExecutionLogLevel(event: Pick<WarRoomEvent, "eventType" | "safePayload">): WarRoomExecutionLogLevel {
  const explicitLevel = safePayloadString(event.safePayload, "logLevel");
  if (explicitLevel && warRoomExecutionLogLevels.includes(explicitLevel as WarRoomExecutionLogLevel)) {
    return explicitLevel as WarRoomExecutionLogLevel;
  }
  const status = safePayloadString(event.safePayload, "status");
  const decision = safePayloadString(event.safePayload, "decision");
  // The only production emitter of tool-call events (tool-router/run-events-projection) writes
  // NO `status` key and a `decision` drawn from executed | blocked | failed | needs_approval, so
  // the table must classify on those strings or a blocked/failed governed call renders as `info`.
  // The legacy strings (`status`, `block`, `rejected`) stay so hand-written emitters and the
  // client-supplied payloads of hub.emit_war_room_event keep classifying exactly as before.
  // This table is mirrored in apps/web/app/app/activity/use-war-room-realtime.ts (the realtime
  // merge path cannot import core at runtime); the two must stay behaviourally identical.
  if (event.eventType === "tool_call_finished" && (status === "failed" || status === "error" || decision === "failed")) {
    return "error";
  }
  // A delegate blocked on a question, or a human being waited on, is live attention.
  if (event.eventType === "delegation_question_asked") return "warn";
  if (event.eventType === "approval_requested" || decision === "needs_approval") return "warn";
  if (
    status === "blocked" ||
    status === "failed" ||
    decision === "blocked" ||
    decision === "block" ||
    decision === "rejected" ||
    decision === "failed"
  ) {
    return "warn";
  }
  if (classifyWarRoomExecutionLogLane(event) === "debug") return "debug";
  return "info";
}

export function buildWarRoomExecutionLog(event: WarRoomEvent): WarRoomExecutionLog {
  return {
    id: `${event.id}:log`,
    eventId: event.id,
    sequence: event.sequence,
    workspaceId: event.workspaceId,
    projectId: event.projectId,
    sessionId: event.sessionId,
    actorId: event.actorId,
    seatOwnerId: event.seatOwnerId,
    surface: event.surface,
    lane: classifyWarRoomExecutionLogLane(event),
    level: classifyWarRoomExecutionLogLevel(event),
    eventType: event.eventType,
    liveItemId: event.liveItemId,
    risk: event.risk,
    sensitivity: event.sensitivity,
    message: sanitizeWarRoomText(event.safeTitle),
    safePayload: buildSafeEnvelope(event.safePayload),
    occurredAt: event.occurredAt
  };
}

export function buildWarRoomExecutionLogs(events: readonly WarRoomEvent[]): WarRoomExecutionLog[] {
  return [...events]
    .sort((left, right) => left.sequence - right.sequence)
    .map((event) => buildWarRoomExecutionLog(event));
}

// ---------------------------------------------------------------------------
// Snapshot (reconnect reconciliation): active live items + bounded recent events.
// ---------------------------------------------------------------------------

export interface BuildWarRoomSnapshotInput {
  workspaceId: UUID;
  projectId: UUID;
  sinceSequence?: number;
  maxEvents?: number;
  now?: Date;
}

export function buildWarRoomSnapshot(dataset: HubDataset, input: BuildWarRoomSnapshotInput): WarRoomSnapshot {
  const now = input.now ?? new Date();
  const clock = warRoomClockNanos(now);
  const maxEvents = input.maxEvents ?? WAR_ROOM_SNAPSHOT_MAX_EVENTS;
  const windowFloor = clock - BigInt(WAR_ROOM_LIVE_WINDOW_MS) * 1_000_000n;

  const scopedItems = (dataset.workflowLiveItems ?? []).filter(
    (item) => item.workspaceId === input.workspaceId && item.projectId === input.projectId
  );
  const liveItems = scopedItems
    .filter((item) => isLiveItemInWindow(item, now))
    .sort((left, right) => {
      const a = parseIsoInstant(left.updatedAt);
      const b = parseIsoInstant(right.updatedAt);
      if (!a || !b) return a ? -1 : b ? 1 : 0;
      return a.epochNanos > b.epochNanos ? -1 : a.epochNanos < b.epochNanos ? 1 : 0;
    });

  const scopedEvents = (dataset.warRoomEvents ?? []).filter(
    (event) =>
      event.workspaceId === input.workspaceId &&
      event.projectId === input.projectId &&
      !event.archivedAt
  );
  const latestSequence = scopedEvents.reduce((max, event) => Math.max(max, event.sequence), 0);

  const windowed = scopedEvents
    .filter((event) => {
      const occurredAt = parseIsoInstant(event.occurredAt);
      return occurredAt !== null && occurredAt.epochNanos >= windowFloor;
    })
    .filter((event) => (input.sinceSequence === undefined ? true : event.sequence > input.sinceSequence))
    .sort((left, right) => left.sequence - right.sequence);

  // Keep the most-recent maxEvents (last 250 or 60 minutes, whichever is smaller).
  const truncated = windowed.length > maxEvents;
  const events = truncated ? windowed.slice(windowed.length - maxEvents) : windowed;

  return {
    generatedAt: now.toISOString(),
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    liveItems,
    events,
    executionLogs: buildWarRoomExecutionLogs(events),
    latestSequence,
    sinceSequence: input.sinceSequence,
    window: {
      liveWindowMinutes: WAR_ROOM_LIVE_WINDOW_MS / MINUTE_MS,
      staleAfterMinutes: WAR_ROOM_STALE_MS / MINUTE_MS,
      maxEvents
    },
    truncated
  };
}

export type RedactedWarRoomSnapshot = Omit<WarRoomSnapshot, "events"> & { events: WarRoomEventView[] };

// Drop the raw payload reference from a live item for any viewer that is not the owning
// seat, mirroring the event-level treatment so a cross-seat viewer cannot even request
// the raw payload. Live items never carry raw input/output; safeSummary is deep-stripped.
function redactLiveItemForViewer(item: WorkflowLiveItem, viewer: WarRoomViewer): WorkflowLiveItem {
  const sameSeat = Boolean(item.seatOwnerId && viewer.ownerId && item.seatOwnerId === viewer.ownerId);
  if (sameSeat || !item.payloadRef) return item;
  const { payloadRef: _payloadRef, ...rest } = item;
  return rest;
}

export function redactWarRoomSnapshotForViewer(
  snapshot: WarRoomSnapshot,
  viewer: WarRoomViewer,
  options?: { grants?: ResourceShareGrant[]; now?: Date }
): RedactedWarRoomSnapshot {
  return {
    ...snapshot,
    liveItems: snapshot.liveItems.map((item) => redactLiveItemForViewer(item, viewer)),
    events: snapshot.events.map((event) => redactWarRoomEventForViewer(event, viewer, options))
  };
}

// Map a transport channel error / missed heartbeat to the next connection state.
export function nextWarRoomConnectionState(input: {
  realtimeHealthy: boolean;
  caughtUp: boolean;
}): WarRoomConnectionState {
  if (!input.realtimeHealthy) return "delayed";
  return input.caughtUp ? "live" : "catching-up";
}

export function warRoomChannelName(projectId: UUID): string {
  return `warroom:project:${projectId}`;
}

// ---------------------------------------------------------------------------
// Store orchestration. Shared by InMemoryHubStore and SupabaseHubStore so the
// emit logic lives in one place; each store supplies its own append primitives.
// ---------------------------------------------------------------------------

export interface WarRoomMutableStore {
  snapshot(): HubDataset;
  appendWorkflowLiveItem(item: WorkflowLiveItem): WorkflowLiveItem;
  appendWarRoomEvent(event: WarRoomEvent): WarRoomEvent;
}

export interface EmitWarRoomEventInput {
  workspaceId: UUID;
  projectId: UUID;
  eventType: WarRoomEventType;
  surface: AgentSurface;
  actorId?: UUID;
  sessionId?: UUID;
  seatProfileId?: UUID;
  seatOwnerId?: UUID;
  title: string;
  safePayload?: Record<string, unknown>;
  risk?: RiskLevel;
  sensitivity?: SensitivityLevel;
  approvalId?: UUID;
  receiptId?: UUID;
  handoffId?: UUID;
  payloadRef?: UUID;
  idempotencyKey?: string;
  liveItem?: {
    id?: UUID;
    kind: WorkflowLiveKind;
    status: WorkflowLiveStatus;
    title?: string;
    toolInvocationAttemptId?: UUID;
    safeSummary?: Record<string, unknown>;
    fanOutGroupId?: UUID;
  };
  now?: string;
}

export interface EmitWarRoomEventResult {
  event: WarRoomEvent;
  liveItem?: WorkflowLiveItem;
}

// A same-store forced replay must retain the exact projection it originally queued,
// even when persistence rolls it back out of the readable snapshot. Keep this only
// in process, keyed by the store and event, so it cannot masquerade as durable state.
const replayLiveItems = new WeakMap<WarRoomMutableStore, WeakMap<WarRoomEvent, {
  item: WorkflowLiveItem;
  previous?: WorkflowLiveItem;
}>>();

function findMutableLiveItemById(
  dataset: HubDataset,
  input: { workspaceId: UUID; projectId: UUID; liveItemId: UUID }
): WorkflowLiveItem | undefined {
  const existing = (dataset.workflowLiveItems ?? []).find((item) => item.id === input.liveItemId);
  if (!existing) return undefined;
  if (!inExactProjectScope(existing, input)) {
    throw new Error(`Workflow live item ${input.liveItemId} was not found in project scope.`);
  }
  return existing;
}

function assertPayloadRefInProjectScope(
  dataset: HubDataset,
  input: { workspaceId: UUID; projectId: UUID; payloadRef?: UUID }
): void {
  if (!input.payloadRef) return;
  const payload = (dataset.encryptedPayloads ?? []).find((item) => item.id === input.payloadRef);
  if (!payload) return;
  if (!inExactProjectScope(payload, input)) {
    throw new Error(`Encrypted payload ${input.payloadRef} was not found in project scope.`);
  }
}

export function emitWarRoomEventOnStore(
  store: WarRoomMutableStore,
  input: EmitWarRoomEventInput,
  options: AppendPersistOptions = {}
): EmitWarRoomEventResult {
  const dataset = store.snapshot();
  const now = input.now ?? new Date().toISOString();
  warRoomInstant(now);
  const seatOwnerId = input.seatOwnerId ?? resolveSeatOwnerId(dataset, input.workspaceId, input.actorId);

  // Idempotent emit: an event already keyed for this (workspace, project, key) wins.
  if (input.idempotencyKey) {
    const existing = (dataset.warRoomEvents ?? []).find(
      (event) =>
        event.workspaceId === input.workspaceId &&
        event.projectId === input.projectId &&
        event.idempotencyKey === input.idempotencyKey
    );
    if (existing) {
      let liveItem = existing.liveItemId
        ? (dataset.workflowLiveItems ?? []).find((item) => item.id === existing.liveItemId)
        : undefined;
      if (options.forcePersist) {
        // Live-item persistence is fatal while the broadcast event is explicitly
        // best-effort/non-fatal. Re-enqueue both through their native append
        // primitives so a same-store mirror retry preserves those semantics. An
        // audit-only retry deliberately omits input.liveItem after a live-kind
        // rejection, so do not resurrect the existing live projection in that case.
        if (input.liveItem) {
          const queued = replayLiveItems.get(store)?.get(existing);
          // Missing means a failed insert; the previous object means a failed update.
          // Any other current object is a later projection and must keep winning.
          if (queued && (!liveItem || liveItem === queued.previous)) liveItem = queued.item;
          if (liveItem) store.appendWorkflowLiveItem(liveItem);
        }
        store.appendWarRoomEvent(existing);
      }
      return { event: existing, liveItem };
    }
  }

  let liveItem: WorkflowLiveItem | undefined;
  let previousLiveItem: WorkflowLiveItem | undefined;
  if (input.liveItem) {
    const existing = input.liveItem.id
      ? findMutableLiveItemById(dataset, {
          workspaceId: input.workspaceId,
          projectId: input.projectId,
          liveItemId: input.liveItem.id
        })
      : undefined;
    previousLiveItem = existing;
    assertPayloadRefInProjectScope(dataset, {
      workspaceId: input.workspaceId,
      projectId: input.projectId,
      payloadRef: input.payloadRef ?? existing?.payloadRef
    });
    liveItem = store.appendWorkflowLiveItem(
      buildWorkflowLiveItem(
        {
          id: input.liveItem.id,
          workspaceId: input.workspaceId,
          projectId: input.projectId,
          sessionId: input.sessionId,
          actorId: input.actorId,
          seatOwnerId,
          seatProfileId: input.seatProfileId,
          surface: input.surface,
          kind: input.liveItem.kind,
          status: input.liveItem.status,
          title: input.liveItem.title ?? input.title,
          risk: input.risk,
          sensitivity: input.sensitivity,
          safeSummary: input.liveItem.safeSummary ?? input.safePayload,
          toolInvocationAttemptId: input.liveItem.toolInvocationAttemptId,
          approvalId: input.approvalId,
          receiptId: input.receiptId,
          handoffId: input.handoffId,
          fanOutGroupId: input.liveItem.fanOutGroupId,
          payloadRef: input.payloadRef,
          now
        },
        existing
      )
    );
  }
  assertPayloadRefInProjectScope(dataset, {
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    payloadRef: input.payloadRef
  });

  const event = store.appendWarRoomEvent(
    buildWarRoomEvent({
      // Provisional sequence for local ordering. The in-memory and JSONL backends keep
      // this value (single-process, no race). The Supabase backend ignores it: its
      // persist path omits the column so the Postgres sequence assigns the authoritative
      // value and reconciles it back onto this event (LG4). See buildWarRoomEventRow.
      sequence: nextWarRoomSequence(dataset.warRoomEvents ?? []),
      workspaceId: input.workspaceId,
      projectId: input.projectId,
      sessionId: input.sessionId,
      actorId: input.actorId,
      seatOwnerId,
      seatProfileId: input.seatProfileId,
      surface: input.surface,
      eventType: input.eventType,
      liveItemId: liveItem?.id,
      risk: input.risk,
      sensitivity: input.sensitivity,
      safeTitle: input.title,
      safePayload: input.safePayload,
      payloadRef: input.payloadRef,
      approvalId: input.approvalId,
      receiptId: input.receiptId,
      handoffId: input.handoffId,
      idempotencyKey: input.idempotencyKey,
      now
    })
  );

  if (liveItem) {
    let projections = replayLiveItems.get(store);
    if (!projections) {
      projections = new WeakMap();
      replayLiveItems.set(store, projections);
    }
    projections.set(event, { item: liveItem, previous: previousLiveItem });
  }

  return { event, liveItem };
}
