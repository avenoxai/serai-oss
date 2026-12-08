import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import type { WarRoomEventView } from "@serai/core";
import { describe, expect, it } from "vitest";
import { appliedEventsNeedReconcile } from "../lib/war-room/reconcile-gate";

// Loose builder: the gate only reads liveItemId / eventType (as a string) / safePayload, so we feed
// arbitrary event-type strings (incl. ambient ones outside the typed enum) via an unknown cast.
function ev(partial: {
  id?: string;
  sequence?: number;
  eventType?: string;
  liveItemId?: string | null;
  safePayload?: Record<string, unknown>;
}): WarRoomEventView {
  return {
    id: "e1",
    sequence: 1,
    eventType: "log_line",
    liveItemId: null,
    safePayload: {},
    ...partial
  } as unknown as WarRoomEventView;
}

describe("appliedEventsNeedReconcile", () => {
  it("is false for a batch of purely ambient timeline/debug log lines", () => {
    const ambient = [
      ev({ eventType: "log_line", safePayload: { logLane: "timeline" } }),
      ev({ eventType: "note_added", safePayload: { debug: true } })
    ];
    expect(appliedEventsNeedReconcile(ambient)).toBe(false);
  });

  it("is true when any applied event carries a liveItemId", () => {
    expect(appliedEventsNeedReconcile([ev({ eventType: "log_line", liveItemId: "live_1" })])).toBe(true);
  });

  it.each([
    "tool_call_started",
    "tool_call_finished",
    "run_started",
    "delegation_question_asked",
    "status_changed",
    "approval_requested",
    "decision_recorded"
  ])("is true for the lifecycle event type %s", (eventType) => {
    expect(appliedEventsNeedReconcile([ev({ eventType })])).toBe(true);
  });

  it("is true when an ambient-typed event carries a status or decision in its payload", () => {
    expect(appliedEventsNeedReconcile([ev({ eventType: "log_line", safePayload: { status: "blocked" } })])).toBe(true);
    expect(appliedEventsNeedReconcile([ev({ eventType: "log_line", safePayload: { decision: "block" } })])).toBe(true);
  });

  it("is true if at least one event in a mixed batch affects live items (conservative)", () => {
    expect(appliedEventsNeedReconcile([ev({ eventType: "log_line" }), ev({ eventType: "tool_call_started" })])).toBe(true);
  });

  it("is false for an empty batch", () => {
    expect(appliedEventsNeedReconcile([])).toBe(false);
  });
});

const hook = readFileSync(
  fileURLToPath(new URL("../app/app/activity/use-war-room-realtime.ts", import.meta.url)),
  "utf8"
);
const live = readFileSync(
  fileURLToPath(new URL("../app/app/activity/war-room-live.tsx", import.meta.url)),
  "utf8"
);
const graphClient = readFileSync(
  fileURLToPath(new URL("../app/app/graph/graph-client.tsx", import.meta.url)),
  "utf8"
);

describe("realtime reconcile gating + tab quiesce wiring", () => {
  it("only schedules a reconcile when an applied event can change a live item", () => {
    expect(hook).toContain("if (appliedEventsNeedReconcile(result.applied))");
  });

  it("rate-limits sustained reconciles and quiesces the refetch while the tab is hidden", () => {
    expect(hook).toContain("MIN_RECONCILE_INTERVAL_MS");
    expect(hook).toContain("Math.max(RECONCILE_DEBOUNCE_MS, MIN_RECONCILE_INTERVAL_MS - sinceLast)");
    expect(hook).toContain("document.hidden");
  });

  it("catches the head up on returning to a visible tab instead of refetching while hidden", () => {
    expect(hook).toContain('document.visibilityState === "visible"');
    expect(hook).toContain("visibilitychange");
  });

  it("pauses the polling-fallback fetch while hidden, with a visibility catch-up", () => {
    expect(live).toContain("!document.hidden");
    expect(live).toContain("visibilitychange");
  });

  it("resets realtime state and protocol when the project snapshot changes", () => {
    expect(hook).toContain("protocol.current = initPatchProtocol(initialSnapshot.latestSequence)");
    expect(hook).toContain("setSnapshot(initialSnapshot)");
    expect(hook).toContain("setCaughtUp(true)");
    expect(hook).toContain("setRealtimeHealthy(false)");
    expect(hook).toContain("[projectId, actorId, initialSnapshot]");
  });

  it("resets the editable graph client when the server snapshot changes", () => {
    expect(graphClient).toContain("installSnapshot(initialSnapshot)");
    expect(graphClient).toContain("setGraph(base)");
    expect(graphClient).toContain("setConflict(null)");
    expect(graphClient).toContain("setError(null)");
    expect(graphClient).toContain("setBusy(false)");
    expect(graphClient).toContain("versionHeadLoadId.current += 1");
    expect(graphClient).toContain("versionHeadAbort.current?.abort()");
    expect(graphClient).toContain("[initialSnapshot, installSnapshot, projectId]");
  });
});
