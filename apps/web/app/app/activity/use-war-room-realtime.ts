"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { RedactedWarRoomSnapshot, WarRoomEventView, WarRoomExecutionLog } from "@serai/core";
import {
  ingestBroadcast,
  ingestSnapshot,
  initPatchProtocol,
  releaseSnapshotRequest,
  type PatchProtocolState
} from "@/lib/war-room/patch-protocol";
import { appliedEventsNeedReconcile } from "@/lib/war-room/reconcile-gate";

// Inlined to avoid importing the @serai/core barrel (it drags node:fs via the hub store
// into the browser bundle). Mirrors warRoomChannelName(projectId) in core.
function channelName(projectId: string): string {
  return `warroom:project:${projectId}`;
}

const SNAPSHOT_MAX_EVENTS = 250;
// Debounce live-item reconciliation: realtime applies the event stream instantly, then a
// short, event-triggered snapshot fetch reconciles derived live items + per-viewer raw.
const RECONCILE_DEBOUNCE_MS = 1200;
// Hard ceiling on reconcile cadence: even a sustained live-item event stream refetches the full
// 250-event snapshot at most once per this window, instead of once per debounce gap.
const MIN_RECONCILE_INTERVAL_MS = 5000;

export interface WarRoomBroadcastHandlerDeps {
  protocol: { current: PatchProtocolState };
  applyEvents: (applied: WarRoomEventView[]) => void;
  scheduleReconcile: () => void;
  fetchSnapshot: () => void;
}

/**
 * The broadcast handler, extracted from the effect so its decisions are testable without a DOM.
 * The protocol owns the "can this patch be applied consistently?" question; this only carries the
 * verdict out: apply, maybe reconcile derived live items, and — when the protocol says the stream
 * can no longer be shown to match the server — mark the view behind and fetch a catch-up snapshot.
 */
export function createWarRoomBroadcastHandler(
  deps: WarRoomBroadcastHandlerDeps
): (message: { payload?: unknown }) => void {
  return (message) => {
    const result = ingestBroadcast(deps.protocol.current, message.payload);
    deps.protocol.current = result.state;
    if (result.applied.length > 0) {
      deps.applyEvents(result.applied);
      // Reconcile derived live items shortly after the instant event apply — but only when an
      // applied event can actually change one. Ambient timeline/debug log bursts no longer
      // trigger a full snapshot refetch; the instant in-memory apply already showed them.
      if (appliedEventsNeedReconcile(result.applied)) {
        deps.scheduleReconcile();
      }
    }
    if (result.needsSnapshot) {
      deps.fetchSnapshot();
    }
  };
}

export interface WarRoomRealtime {
  snapshot: RedactedWarRoomSnapshot;
  // True while the private channel is subscribed. When false the caller must poll (LG5).
  realtimeHealthy: boolean;
  // False while realtime is waiting for a catch-up snapshot after protocol recovery.
  caughtUp: boolean;
  refresh: () => Promise<void>;
}

function mergeEvents(existing: WarRoomEventView[], applied: WarRoomEventView[]): WarRoomEventView[] {
  if (applied.length === 0) return existing;
  const byId = new Map(existing.map((event) => [event.id, event]));
  for (const event of applied) byId.set(event.id, event);
  return [...byId.values()]
    .sort((a, b) => a.sequence - b.sequence)
    .slice(-SNAPSHOT_MAX_EVENTS);
}

function payloadString(payload: Record<string, unknown>, key: string): string | undefined {
  const value = payload[key];
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

/**
 * Mirror of classifyWarRoomExecutionLogLevel in packages/core/src/war-room.ts. This file is a
 * client component and imports core for TYPES ONLY (the core barrel drags node:fs into the
 * browser bundle), so the table is duplicated here on purpose. The two copies must stay
 * behaviourally identical; apps/web/test/war-room-execution-log-level.test.ts runs one shared
 * case table through both and fails the moment they diverge.
 *
 * The only production emitter of tool-call events writes NO `status` key and a `decision` of
 * executed | blocked | failed | needs_approval; the legacy strings (`status`, `block`,
 * `rejected`) stay so hand-written emitters keep classifying as before.
 */
export function warRoomEventLogLevel(
  event: Pick<WarRoomEventView, "eventType" | "safePayload">,
  lane: WarRoomExecutionLog["lane"]
): WarRoomExecutionLog["level"] {
  const explicitLevel = payloadString(event.safePayload, "logLevel");
  if (explicitLevel === "debug" || explicitLevel === "info" || explicitLevel === "warn" || explicitLevel === "error") {
    return explicitLevel;
  }
  const status = payloadString(event.safePayload, "status");
  const decision = payloadString(event.safePayload, "decision");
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
  if (lane === "debug") return "debug";
  return "info";
}

export function eventToExecutionLog(event: WarRoomEventView): WarRoomExecutionLog {
  const explicitLane = payloadString(event.safePayload, "logLane");
  const lane =
    explicitLane === "timeline" || explicitLane === "execution" || explicitLane === "debug"
      ? explicitLane
      : event.safePayload.debug === true
        ? "debug"
        : event.eventType === "tool_call_started" || event.eventType === "tool_call_finished"
          ? "execution"
          : "timeline";
  const level = warRoomEventLogLevel(event, lane);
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
    lane,
    level,
    eventType: event.eventType,
    liveItemId: event.liveItemId,
    risk: event.risk,
    sensitivity: event.sensitivity,
    message: event.safeTitle,
    safePayload: event.safePayload,
    occurredAt: event.occurredAt
  };
}

function mergeExecutionLogs(existing: WarRoomExecutionLog[], applied: WarRoomEventView[]): WarRoomExecutionLog[] {
  if (applied.length === 0) return existing;
  const byEventId = new Map(existing.map((log) => [log.eventId, log]));
  for (const event of applied) byEventId.set(event.id, eventToExecutionLog(event));
  return [...byEventId.values()]
    .sort((a, b) => a.sequence - b.sequence)
    .slice(-SNAPSHOT_MAX_EVENTS);
}

/** Reconcile snapshots from the same authorized viewer; foreign scopes must never merge. */
export function reconcileWarRoomSnapshot(
  current: RedactedWarRoomSnapshot,
  fresh: RedactedWarRoomSnapshot
): RedactedWarRoomSnapshot {
  if (current.workspaceId !== fresh.workspaceId || current.projectId !== fresh.projectId) return current;
  if (fresh.latestSequence >= current.latestSequence) return fresh;
  // The read began before newer broadcasts arrived. Keep those events (and the latest derived
  // live state), while the snapshot remains authoritative for its own historical window.
  const newerEvents = current.events.filter((event) => event.sequence > fresh.latestSequence);
  const logs = new Map(fresh.executionLogs.map((log) => [log.eventId, log]));
  for (const log of current.executionLogs) {
    if (log.sequence > fresh.latestSequence) logs.set(log.eventId, log);
  }
  return {
    ...current,
    events: mergeEvents(fresh.events, newerEvents),
    executionLogs: [...logs.values()].sort((a, b) => a.sequence - b.sequence).slice(-SNAPSHOT_MAX_EVENTS)
  };
}

export interface WarRoomRefreshScope {
  workspaceId: string;
  projectId: string;
  actorId?: string;
  initialSnapshot: RedactedWarRoomSnapshot;
}

/** A refresh belongs to one viewer/snapshot generation for its entire asynchronous lifetime. */
export function createWarRoomSnapshotRefresher(deps: {
  scope: WarRoomRefreshScope;
  activeScope: { current: WarRoomRefreshScope };
  protocol: { current: PatchProtocolState };
  setSnapshot: (update: (current: RedactedWarRoomSnapshot) => RedactedWarRoomSnapshot) => void;
  setCaughtUp: (caughtUp: boolean) => void;
  fetchImpl?: typeof fetch;
}): () => Promise<void> {
  const { scope } = deps;
  return async () => {
    if (deps.activeScope.current !== scope) return;
    try {
      const params = new URLSearchParams({ projectId: scope.projectId, maxEvents: String(SNAPSHOT_MAX_EVENTS) });
      if (scope.actorId) params.set("actorId", scope.actorId);
      const response = await (deps.fetchImpl ?? fetch)(`/api/war-room/snapshot?${params.toString()}`, { cache: "no-store" });
      if (deps.activeScope.current !== scope) return;
      if (!response.ok) throw new Error(`snapshot ${response.status}`);
      const body = (await response.json()) as { snapshot: RedactedWarRoomSnapshot };
      if (deps.activeScope.current !== scope) return;
      const fresh = body.snapshot;
      if (fresh.workspaceId !== scope.workspaceId || fresh.projectId !== scope.projectId) {
        throw new Error("snapshot scope mismatch");
      }
      const result = ingestSnapshot(deps.protocol.current, fresh.events, fresh.latestSequence);
      deps.protocol.current = result.state;
      deps.setSnapshot((current) => deps.activeScope.current === scope
        ? reconcileWarRoomSnapshot(current, fresh)
        : current);
      deps.setCaughtUp(!result.needsSnapshot);
    } catch {
      // A rejected old request must not release the NEW viewer's pending recovery request.
      if (deps.activeScope.current === scope) {
        deps.protocol.current = releaseSnapshotRequest(deps.protocol.current);
      }
    }
  };
}

export function useWarRoomRealtime(input: {
  projectId: string;
  actorId?: string;
  initialSnapshot: RedactedWarRoomSnapshot;
}): WarRoomRealtime {
  const { projectId, actorId, initialSnapshot } = input;
  const refreshScope = useMemo<WarRoomRefreshScope>(() => ({
    workspaceId: initialSnapshot.workspaceId, projectId, actorId, initialSnapshot
  }), [projectId, actorId, initialSnapshot]);
  const activeScope = useRef(refreshScope);
  const [snapshot, setSnapshot] = useState<RedactedWarRoomSnapshot>(initialSnapshot);
  const [realtimeHealthy, setRealtimeHealthy] = useState(false);
  const [caughtUp, setCaughtUp] = useState(true);
  const protocol = useRef<PatchProtocolState>(initPatchProtocol(initialSnapshot.latestSequence));
  const reconcileTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const lastReconcileAt = useRef(0);

  useEffect(() => {
    activeScope.current = refreshScope;
    if (reconcileTimer.current) {
      clearTimeout(reconcileTimer.current);
      reconcileTimer.current = null;
    }
    protocol.current = initPatchProtocol(initialSnapshot.latestSequence);
    lastReconcileAt.current = 0;
    setSnapshot(initialSnapshot);
    setCaughtUp(true);
    setRealtimeHealthy(false);
  }, [projectId, actorId, initialSnapshot, refreshScope]);

  // Fetch a full, viewer-redacted snapshot and reconcile it through the patch protocol.
  // Used for the initial catch-up, protocol recovery, and debounced live-item reconciliation.
  const refresh = useMemo(() => createWarRoomSnapshotRefresher({
    scope: refreshScope, activeScope, protocol, setSnapshot, setCaughtUp
  }), [refreshScope]);

  // One reconcile refetch — skipped while the tab is hidden (the visibilitychange handler does a
  // single catch-up on return), and stamped so the scheduler can rate-limit sustained streams.
  const runReconcile = useCallback(() => {
    if (typeof document !== "undefined" && document.hidden) return;
    lastReconcileAt.current = Date.now();
    void refresh();
  }, [refresh]);

  const scheduleReconcile = useCallback(() => {
    if (reconcileTimer.current) clearTimeout(reconcileTimer.current);
    // Debounce the burst, but never refetch more than once per MIN_RECONCILE_INTERVAL_MS so a
    // steady live-item event stream can't drive a perpetual 250-event snapshot refetch.
    const sinceLast = Date.now() - lastReconcileAt.current;
    const delay = Math.max(RECONCILE_DEBOUNCE_MS, MIN_RECONCILE_INTERVAL_MS - sinceLast);
    reconcileTimer.current = setTimeout(runReconcile, delay);
  }, [runReconcile]);

  // Catch the head up once when the tab becomes visible again, rather than refetching in the
  // background while hidden (runReconcile and the polling fallback both quiesce while hidden).
  useEffect(() => {
    const onVisible = () => {
      if (document.visibilityState === "visible") void refresh();
    };
    document.addEventListener("visibilitychange", onVisible);
    return () => document.removeEventListener("visibilitychange", onVisible);
  }, [refresh]);

  useEffect(() => {
    let cancelled = false;
    let cleanup: (() => void) | undefined;

    void import("@/lib/supabase-browser").then(({ getBrowserSupabaseClient }) => {
      if (cancelled) return;
      const client = getBrowserSupabaseClient();
      if (!client) {
        // Demo mode / no public env: realtime unavailable, caller falls back to polling.
        setRealtimeHealthy(false);
        return;
      }

      const channel = client
        .channel(channelName(projectId), { config: { private: true } })
        .on("broadcast", { event: "war_room_event" }, createWarRoomBroadcastHandler({
          protocol,
          applyEvents: (applied) => {
            setSnapshot((current) => ({
              ...current,
              events: mergeEvents(current.events, applied),
              executionLogs: mergeExecutionLogs(current.executionLogs, applied),
              latestSequence: Math.max(current.latestSequence, protocol.current.lastSequence)
            }));
          },
          scheduleReconcile,
          fetchSnapshot: () => {
            setCaughtUp(false);
            void refresh();
          }
        }))
        .subscribe((status) => {
          if (status === "SUBSCRIBED") {
            setRealtimeHealthy(true);
            // Bridge the gap between the SSR snapshot and the moment we subscribed.
            void refresh();
          } else if (status === "CHANNEL_ERROR" || status === "TIMED_OUT" || status === "CLOSED") {
            setRealtimeHealthy(false);
          }
        });

      cleanup = () => {
        void client.removeChannel(channel);
      };
      if (cancelled) cleanup();
    });

    return () => {
      cancelled = true;
      if (reconcileTimer.current) clearTimeout(reconcileTimer.current);
      cleanup?.();
    };
  }, [projectId, refresh, scheduleReconcile]);

  return { snapshot, realtimeHealthy, caughtUp, refresh };
}
