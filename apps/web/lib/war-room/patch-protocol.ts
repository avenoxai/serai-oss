import type { WarRoomEventView } from "@serai/core";

// Sequence-based patch protocol for the war-room / graph live overlay (Batch 8, LG5).
//
// `war_room_events.sequence` is global across the workspace, while broadcasts are scoped
// per project channel. A project stream is therefore sparse by design: sequence 10 and
// sequence 12 can be adjacent project events because sequence 11 belonged to a different
// project. The browser treats the number as a monotonic high-watermark, not a contiguous
// project-local counter. Dedup is by id AND sequence so a replayed broadcast or an
// idempotency-collapsed event is never double-applied.

const SEEN_EVENT_WINDOW = 500;

// Wire shape this client understands. The broadcast is produced by broadcast_war_room_event()
// (supabase/migrations/20260521000500_war_room_sequence_authority.sql) via
// realtime.broadcast_changes, which sends { operation, schema, table, record, old_record }.
// A payload that disagrees with this is a patch we cannot apply, not a patch to drop.
const PATCH_PROTOCOL_TABLE = "war_room_events";
const PATCH_PROTOCOL_OPERATION = "INSERT";

interface SeenWarRoomEvent {
  id: string;
  sequence: number;
}

export interface PatchProtocolState {
  lastSequence: number;
  // Everything at or below this is proven by a snapshot we already ingested. A broadcast under
  // it is a replay of something the snapshot already contains, never a hole.
  baseSequence: number;
  // Bounded recent seen set for replay/idempotency dedup. Not a gap buffer.
  seen: SeenWarRoomEvent[];
  // A snapshot has already been asked for and not yet ingested. Suppresses repeat requests so a
  // burst of unusable patches cannot drive a snapshot-refetch storm.
  awaitingSnapshot: boolean;
}

export interface PatchProtocolResult {
  state: PatchProtocolState;
  // Events to append to the visible stream, in ascending sequence order.
  applied: WarRoomEventView[];
  // True when the caller should fetch a catch-up snapshot.
  needsSnapshot: boolean;
}

/**
 * When `needsSnapshot` is true — the whole contract, in one table.
 *
 * | # | incoming                                          | applied | needsSnapshot | why |
 * |---|---------------------------------------------------|---------|---------------|-----|
 * | 1 | in-order patch (sequence above the head)           | [event] | false | nothing is missing |
 * | 2 | forward SEQUENCE GAP (10 → 12)                     | [event] | false | `sequence` is workspace-global while the channel is per project, so a project stream is sparse BY DESIGN. A gap is not evidence of loss and must never force a refetch. |
 * | 3 | duplicate / replayed patch (same id or sequence)    | []      | false | dedup already proves we applied it |
 * | 4 | older patch, at or below the last snapshot head     | []      | false | the snapshot already contains it |
 * | 5 | older patch, unseen, dedup window saturated+evicted | []      | true  | UNKNOWN BASE: we cannot tell a replay from a patch we never applied, so neither dropping nor applying is safe |
 * | 6 | patch with an unusable sequence                     | []      | true  | an event exists that we cannot place in the stream |
 * | 7 | envelope this protocol does not understand          | []      | true  | VERSION MISMATCH: wrong table, an operation other than INSERT, or a record that will not map — the server is speaking a shape this client cannot apply |
 * | 8 | snapshot older than what we already applied         | applies | true  | a stale read cannot prove we are caught up |
 *
 * Rows 5–8 are the only paths to true. In every one of them the browser's in-memory stream can no
 * longer be shown to match the server, and only a full snapshot can restore that.
 */
export function initPatchProtocol(latestSequence = 0): PatchProtocolState {
  const head = Math.max(0, latestSequence);
  return { lastSequence: head, baseSequence: head, seen: [], awaitingSnapshot: false };
}

/** Ask for a snapshot at most once until one is ingested (rows 5-7 above). */
function requestSnapshot(state: PatchProtocolState): PatchProtocolResult {
  return {
    state: state.awaitingSnapshot ? state : { ...state, awaitingSnapshot: true },
    applied: [],
    needsSnapshot: !state.awaitingSnapshot
  };
}

/**
 * The requested snapshot never arrived (the fetch rejected, or came back non-OK). Release the
 * suppression so the NEXT unusable patch asks again — otherwise a single failed refresh wedges
 * the view: every later unusable patch would return `needsSnapshot: false` and the panel would
 * sit on "catching up" until some unrelated refresh happened to succeed.
 */
export function releaseSnapshotRequest(state: PatchProtocolState): PatchProtocolState {
  return state.awaitingSnapshot ? { ...state, awaitingSnapshot: false } : state;
}

function hasSeenEvent(state: PatchProtocolState, event: WarRoomEventView): boolean {
  return state.seen.some((seen) => seen.id === event.id || seen.sequence === event.sequence);
}

function rememberSeenEvents(seen: SeenWarRoomEvent[], events: WarRoomEventView[]): SeenWarRoomEvent[] {
  const next = [...seen];
  for (const event of events) {
    if (!Number.isFinite(event.sequence)) continue;
    if (next.some((item) => item.id === event.id || item.sequence === event.sequence)) continue;
    next.push({ id: event.id, sequence: event.sequence });
  }
  return next.sort((a, b) => a.sequence - b.sequence).slice(-SEEN_EVENT_WINDOW);
}

export function ingestEvent(state: PatchProtocolState, event: WarRoomEventView): PatchProtocolResult {
  // Row 6: an event we know exists but cannot place.
  if (!Number.isFinite(event.sequence)) return requestSnapshot(state);
  // Row 3: replay or idempotency collapse.
  if (hasSeenEvent(state, event)) return { state, applied: [], needsSnapshot: false };
  // Row 4: below the last proven snapshot head — already in the stream we were handed.
  if (event.sequence <= state.baseSequence) return { state, applied: [], needsSnapshot: false };
  // Row 5: the dedup window is full and this patch predates its oldest entry, so the proof of
  // whether we applied it was evicted. Applying risks a duplicate, dropping risks a hole.
  if (
    state.seen.length >= SEEN_EVENT_WINDOW &&
    event.sequence < (state.seen[0]?.sequence ?? 0)
  ) {
    return requestSnapshot(state);
  }
  // Rows 1 and 2: apply. A forward gap is expected on a per-project view of a workspace-global
  // sequence and is deliberately NOT a snapshot trigger.
  return {
    state: {
      ...state,
      lastSequence: Math.max(state.lastSequence, event.sequence),
      seen: rememberSeenEvents(state.seen, [event])
    },
    applied: [event],
    needsSnapshot: false
  };
}

/**
 * Ingest one raw Supabase broadcast payload. Envelope validation lives here rather than in the
 * consumer so an unusable patch asks for a snapshot (row 7) instead of being silently dropped.
 * Absent envelope fields are permissive: only a field that is present AND disagrees is a mismatch.
 */
export function ingestBroadcast(state: PatchProtocolState, payload: unknown): PatchProtocolResult {
  if (!payload || typeof payload !== "object") return requestSnapshot(state);
  const envelope = payload as { operation?: unknown; table?: unknown; record?: unknown };
  if (typeof envelope.table === "string" && envelope.table !== PATCH_PROTOCOL_TABLE) {
    return requestSnapshot(state);
  }
  if (typeof envelope.operation === "string" && envelope.operation.toUpperCase() !== PATCH_PROTOCOL_OPERATION) {
    // The visible stream is append-only; an UPDATE or DELETE cannot be applied as a patch.
    return requestSnapshot(state);
  }
  const event = mapBroadcastRowToEventView(
    envelope.record && typeof envelope.record === "object"
      ? (envelope.record as Record<string, unknown>)
      : null
  );
  if (!event) return requestSnapshot(state);
  return ingestEvent(state, event);
}

export function ingestSnapshot(
  state: PatchProtocolState,
  events: WarRoomEventView[],
  latestSequence: number
): PatchProtocolResult {
  const ordered = [...events].sort((a, b) => a.sequence - b.sequence);
  const applied = ordered.filter((event) => event.sequence > state.lastSequence);
  const maxApplied = applied.reduce((max, event) => Math.max(max, event.sequence), state.lastSequence);
  const head = Number.isFinite(latestSequence) ? latestSequence : 0;
  const lastSequence = Math.max(maxApplied, head, state.lastSequence);
  const seen = rememberSeenEvents(state.seen, ordered);
  // Row 8: the snapshot reports a head behind events we already applied (a lagging read), so it
  // cannot prove the view is caught up. Ingesting it always clears the pending request, so the
  // next unusable patch can ask again rather than deadlocking on a stale read.
  const stale = head < state.lastSequence;
  return {
    state: {
      lastSequence,
      // Only a snapshot can prove this boundary; a prior broadcast high-watermark
      // does not prove the unseen events below it arrived.
      baseSequence: Math.max(state.baseSequence, head),
      seen,
      awaitingSnapshot: false
    },
    applied,
    needsSnapshot: stale
  };
}

// Map a Supabase broadcast `record` (snake_case columns) into a WarRoomEventView.
// The broadcast carries the SAFE envelope only — the trigger nulls payload_ref (LG9) and
// the table never stores raw input/output — so a realtime event is always `redacted: true`
// (no raw to show). Per-viewer raw expansion still flows through the snapshot/RPC path.
export function mapBroadcastRowToEventView(
  record: Record<string, unknown> | null | undefined
): WarRoomEventView | null {
  if (!record || typeof record !== "object") return null;
  const id = typeof record.id === "string" ? record.id : undefined;
  const sequence = typeof record.sequence === "number" ? record.sequence : Number(record.sequence);
  if (!id || !Number.isFinite(sequence)) return null;
  const str = (key: string): string | undefined =>
    typeof record[key] === "string" ? (record[key] as string) : undefined;
  return {
    id,
    sequence,
    workspaceId: str("workspace_id") ?? "",
    projectId: str("project_id") ?? "",
    sessionId: str("session_id"),
    actorId: str("actor_id"),
    seatOwnerId: str("seat_owner_id"),
    seatProfileId: str("seat_profile_id"),
    surface: (str("surface") ?? "web") as WarRoomEventView["surface"],
    eventType: str("event_type") as WarRoomEventView["eventType"],
    liveItemId: str("live_item_id"),
    risk: (str("risk") as WarRoomEventView["risk"]) ?? undefined,
    sensitivity: (str("sensitivity") as WarRoomEventView["sensitivity"]) ?? "internal",
    safeTitle: str("safe_title") ?? "",
    safePayload: (record.safe_payload && typeof record.safe_payload === "object"
      ? (record.safe_payload as Record<string, unknown>)
      : {}),
    approvalId: str("approval_id"),
    receiptId: str("receipt_id"),
    handoffId: str("handoff_id"),
    idempotencyKey: str("idempotency_key"),
    occurredAt: str("occurred_at") ?? new Date().toISOString(),
    redacted: true
  };
}
