import { describe, expect, it } from "vitest";
import type { RedactedWarRoomSnapshot, WarRoomEventView, WarRoomExecutionLog } from "@serai/core";
import {
  ingestBroadcast,
  ingestEvent,
  ingestSnapshot,
  initPatchProtocol,
  releaseSnapshotRequest,
  mapBroadcastRowToEventView,
  type PatchProtocolState
} from "../lib/war-room/patch-protocol";
import { createWarRoomBroadcastHandler, reconcileWarRoomSnapshot, createWarRoomSnapshotRefresher, type WarRoomRefreshScope } from "../app/app/activity/use-war-room-realtime";

function ev(sequence: number, id = `e${sequence}`): WarRoomEventView {
  return {
    id,
    sequence,
    workspaceId: "ws_demo",
    projectId: "proj_serai",
    surface: "codex",
    eventType: "tool_call_started",
    sensitivity: "internal",
    safeTitle: `event ${sequence}`,
    safePayload: {},
    occurredAt: "2026-05-21T12:00:00.000Z",
    redacted: true
  };
}

describe("initPatchProtocol", () => {
  it("seeds lastSequence from the SSR snapshot head", () => {
    // baseSequence seeds from the same head: the SSR snapshot proves everything at or below it.
    expect(initPatchProtocol(5)).toEqual({
      lastSequence: 5,
      baseSequence: 5,
      seen: [],
      awaitingSnapshot: false
    });
  });

  it("never seeds a negative head", () => {
    expect(initPatchProtocol(-3).lastSequence).toBe(0);
  });
});

describe("ingestEvent — in order", () => {
  it("applies the next consecutive event and advances the head", () => {
    const result = ingestEvent(initPatchProtocol(0), ev(1));
    expect(result.applied.map((e) => e.sequence)).toEqual([1]);
    expect(result.state.lastSequence).toBe(1);
    expect(result.needsSnapshot).toBe(false);
  });

  it("applies a run of consecutive events across calls", () => {
    let state = initPatchProtocol(0);
    const first = ingestEvent(state, ev(1));
    state = first.state;
    const second = ingestEvent(state, ev(2));
    expect(second.applied.map((e) => e.sequence)).toEqual([2]);
    expect(second.state.lastSequence).toBe(2);
  });
});

describe("ingestEvent — sparse global sequence", () => {
  it("applies a forward sequence gap without treating it as a missing project event", () => {
    let state = initPatchProtocol(0);
    state = ingestEvent(state, ev(1)).state;
    const sparse = ingestEvent(state, ev(3));
    expect(sparse.applied.map((e) => e.sequence)).toEqual([3]);
    expect(sparse.needsSnapshot).toBe(false);
    expect(sparse.state.lastSequence).toBe(3);
  });

  it("still applies late lower-sequence events that were not seen before", () => {
    let state = initPatchProtocol(0);
    state = ingestEvent(state, ev(1)).state;
    state = ingestEvent(state, ev(3)).state;
    const late = ingestEvent(state, ev(2));
    expect(late.applied.map((e) => e.sequence)).toEqual([2]);
    expect(late.state.lastSequence).toBe(3);
    expect(late.needsSnapshot).toBe(false);
  });
});

describe("ingestEvent — dedup", () => {
  it("ignores a replayed event by sequence", () => {
    let state = initPatchProtocol(0);
    state = ingestEvent(state, ev(1)).state;
    const replay = ingestEvent(state, ev(1, "different-id"));
    expect(replay.applied).toEqual([]);
    expect(replay.state.lastSequence).toBe(1);
  });

  it("ignores a replayed event by id", () => {
    let state = initPatchProtocol(0);
    state = ingestEvent(state, ev(1)).state;
    const replay = ingestEvent(state, { ...ev(5), id: "e1" });
    expect(replay.applied).toEqual([]);
    expect(replay.state.lastSequence).toBe(1);
  });
});

describe("ingestSnapshot — catch-up", () => {
  it("keeps a stale snapshot boundary below unseen delayed broadcasts", () => {
    const live = ingestEvent(initPatchProtocol(10), ev(20)).state;
    const stale = ingestSnapshot(live, [ev(11), ev(12)], 12);

    expect(stale.needsSnapshot).toBe(true);
    expect(stale.state.lastSequence).toBe(20);
    expect(stale.state.baseSequence).toBe(12);
    expect(ingestEvent(stale.state, ev(15)).applied).toEqual([ev(15)]);
    expect(ingestEvent(stale.state, ev(12)).applied).toEqual([]);
    expect(ingestEvent(stale.state, ev(20)).applied).toEqual([]);
  });

  it("applies only events newer than the head and records the snapshot as seen", () => {
    let state = initPatchProtocol(0);
    state = ingestEvent(state, ev(3)).state;
    const recovered = ingestSnapshot(state, [ev(1), ev(2), ev(3)], 3);
    expect(recovered.applied.map((e) => e.sequence)).toEqual([]);
    expect(recovered.state.lastSequence).toBe(3);
    expect(recovered.state.seen.map((e) => e.sequence)).toEqual([1, 2, 3]);
    expect(recovered.needsSnapshot).toBe(false);
  });

  it("ignores snapshot events already applied", () => {
    const recovered = ingestSnapshot(initPatchProtocol(2), [ev(1), ev(2), ev(3), ev(4)], 4);
    expect(recovered.applied.map((e) => e.sequence)).toEqual([3, 4]);
    expect(recovered.state.lastSequence).toBe(4);
  });

  it("advances the head to latestSequence even when the window is truncated", () => {
    // The snapshot window may have dropped old events but latestSequence is the true head.
    const recovered = ingestSnapshot(initPatchProtocol(0), [ev(9), ev(10)], 10);
    expect(recovered.state.lastSequence).toBe(10);
  });
});

function broadcast(record: Record<string, unknown>, envelope: Record<string, unknown> = {}) {
  return { operation: "INSERT", schema: "public", table: "war_room_events", record, ...envelope };
}

function row(sequence: number, id = `e${sequence}`): Record<string, unknown> {
  return {
    id,
    sequence,
    workspace_id: "ws_demo",
    project_id: "proj_serai",
    surface: "codex",
    event_type: "tool_call_started",
    sensitivity: "internal",
    safe_title: `event ${sequence}`,
    safe_payload: {},
    occurred_at: "2026-05-21T12:00:00.000Z"
  };
}

/** A state whose dedup window is saturated, so eviction has cost us proof of older events. */
function saturatedState(): PatchProtocolState {
  let state = initPatchProtocol(0);
  for (let sequence = 1; sequence <= 600; sequence += 1) {
    state = ingestEvent(state, ev(sequence)).state;
  }
  return state;
}

describe("ingestEvent — needsSnapshot decision table", () => {
  it.each([
    ["in-order patch", () => ingestEvent(initPatchProtocol(0), ev(1)), 1, false],
    ["forward sequence gap (sparse project stream)", () => {
      const state = ingestEvent(initPatchProtocol(0), ev(1)).state;
      return ingestEvent(state, ev(9));
    }, 1, false],
    ["duplicate by sequence", () => {
      const state = ingestEvent(initPatchProtocol(0), ev(4)).state;
      return ingestEvent(state, ev(4, "other-id"));
    }, 0, false],
    ["duplicate by id, older sequence", () => {
      const state = ingestEvent(initPatchProtocol(0), ev(4)).state;
      return ingestEvent(state, { ...ev(2), id: "e4" });
    }, 0, false],
    ["patch below the proven snapshot head", () => ingestEvent(initPatchProtocol(50), ev(20)), 0, false],
    ["unknown base: unseen patch below an evicted dedup window", () =>
      ingestEvent(saturatedState(), ev(3, "never-seen")), 0, true],
    ["unusable sequence", () => ingestEvent(initPatchProtocol(0), ev(Number.NaN, "nan-seq")), 0, true]
  ])("%s", (_label, run, appliedCount, needsSnapshot) => {
    const result = run();
    expect(result.applied).toHaveLength(appliedCount);
    expect(result.needsSnapshot).toBe(needsSnapshot);
  });

  it("never asks for a second snapshot while one is already pending", () => {
    const first = ingestEvent(initPatchProtocol(0), ev(Number.NaN, "nan-a"));
    expect(first.needsSnapshot).toBe(true);
    const second = ingestEvent(first.state, ev(Number.NaN, "nan-b"));
    expect(second.needsSnapshot).toBe(false);
    expect(second.state.awaitingSnapshot).toBe(true);
  });

  it("keeps applying clean patches while a snapshot is pending", () => {
    const pending = ingestEvent(initPatchProtocol(0), ev(Number.NaN, "nan-a")).state;
    const applied = ingestEvent(pending, ev(7));
    expect(applied.applied.map((event) => event.sequence)).toEqual([7]);
    expect(applied.needsSnapshot).toBe(false);
  });

  it("re-arms the request once a snapshot has been ingested", () => {
    const pending = ingestEvent(initPatchProtocol(0), ev(Number.NaN, "nan-a")).state;
    const recovered = ingestSnapshot(pending, [ev(1)], 1);
    expect(recovered.state.awaitingSnapshot).toBe(false);
    expect(ingestEvent(recovered.state, ev(Number.NaN, "nan-b")).needsSnapshot).toBe(true);
  });
});

describe("ingestBroadcast — envelope handling", () => {
  it("applies a well-formed INSERT patch", () => {
    const result = ingestBroadcast(initPatchProtocol(0), broadcast(row(3)));
    expect(result.applied.map((event) => event.sequence)).toEqual([3]);
    expect(result.needsSnapshot).toBe(false);
  });

  it("tolerates an envelope that omits the optional descriptors", () => {
    const result = ingestBroadcast(initPatchProtocol(0), { record: row(3) });
    expect(result.applied).toHaveLength(1);
    expect(result.needsSnapshot).toBe(false);
  });

  it.each([
    ["a non-INSERT operation the append-only view cannot apply", broadcast(row(3), { operation: "UPDATE" })],
    ["a delete", broadcast(row(3), { operation: "DELETE" })],
    ["a record from another table", broadcast(row(3), { table: "hook_events" })],
    ["a record that will not map", broadcast({ sequence: 3 } as Record<string, unknown>)],
    ["a missing record", { operation: "INSERT", table: "war_room_events" }],
    ["a non-object payload", "war_room_event"],
    ["an absent payload", undefined]
  ])("asks for a snapshot rather than silently dropping %s", (_label, payload) => {
    const result = ingestBroadcast(initPatchProtocol(0), payload);
    expect(result.applied).toEqual([]);
    expect(result.needsSnapshot).toBe(true);
  });
});

describe("ingestSnapshot — staleness", () => {
  it("reports it is still behind when the snapshot head trails applied events", () => {
    const state = ingestEvent(initPatchProtocol(0), ev(9)).state;
    // A lagging read replica: the snapshot cannot prove the view is caught up.
    const stale = ingestSnapshot(state, [ev(1), ev(2)], 2);
    expect(stale.needsSnapshot).toBe(true);
    expect(stale.state.lastSequence).toBe(9);
  });

  it("is caught up when the snapshot head matches or leads the applied stream", () => {
    const state = ingestEvent(initPatchProtocol(0), ev(9)).state;
    expect(ingestSnapshot(state, [ev(10)], 10).needsSnapshot).toBe(false);
  });

  it("advances the proven base so a later replay below it is ignored, not refetched", () => {
    const recovered = ingestSnapshot(initPatchProtocol(0), [ev(9), ev(10)], 10);
    const replay = ingestEvent(recovered.state, ev(4, "late-replay"));
    expect(replay.applied).toEqual([]);
    expect(replay.needsSnapshot).toBe(false);
  });
});

describe("releaseSnapshotRequest — the fetch never arrived", () => {
  it("re-arms the request so the next unusable patch asks again", () => {
    const saturated = saturatedState();
    const first = ingestEvent(saturated, ev(3, "never-seen"));
    expect(first.needsSnapshot).toBe(true);

    // While the fetch is in flight, a burst of unusable patches must not storm the endpoint.
    const inFlight = ingestEvent(first.state, ev(4, "also-never-seen"));
    expect(inFlight.needsSnapshot).toBe(false);

    // The fetch rejects: without releasing, every later unusable patch would be swallowed and the
    // view would sit behind forever.
    const released = releaseSnapshotRequest(inFlight.state);
    expect(released.awaitingSnapshot).toBe(false);
    expect(ingestEvent(released, ev(5, "still-never-seen")).needsSnapshot).toBe(true);
  });

  it("releases an envelope-mismatch request too", () => {
    const pending = ingestBroadcast(initPatchProtocol(0), "not-a-patch");
    expect(pending.needsSnapshot).toBe(true);
    expect(ingestBroadcast(pending.state, "not-a-patch").needsSnapshot).toBe(false);
    const released = releaseSnapshotRequest(pending.state);
    expect(ingestBroadcast(released, "not-a-patch").needsSnapshot).toBe(true);
  });

  it("is a no-op when no snapshot was pending", () => {
    const state = initPatchProtocol(4);
    expect(releaseSnapshotRequest(state)).toBe(state);
  });

  it("keeps the sequence bookkeeping untouched", () => {
    const pending = ingestEvent(initPatchProtocol(9), ev(Number.NaN, "nan")).state;
    const released = releaseSnapshotRequest(pending);
    expect(released.lastSequence).toBe(9);
    expect(released.baseSequence).toBe(9);
    expect(released.seen).toEqual(pending.seen);
  });
});

describe("useWarRoomRealtime — failed snapshot wiring", () => {
  it("releases the pending snapshot request when the catch-up fetch fails", async () => {
    const initial = snapshotFixture(10, [10]);
    const scope: WarRoomRefreshScope = { workspaceId: initial.workspaceId, projectId: initial.projectId, initialSnapshot: initial };
    const protocol = { current: { ...initPatchProtocol(10), awaitingSnapshot: true } };
    let writes = 0;
    await createWarRoomSnapshotRefresher({
      scope, activeScope: { current: scope }, protocol,
      setSnapshot: () => { writes += 1; }, setCaughtUp: () => { writes += 1; },
      fetchImpl: async () => new Response("fixture unavailable", { status: 503 })
    })();
    expect(protocol.current.awaitingSnapshot).toBe(false);
    expect(protocol.current.lastSequence).toBe(10);
    expect(writes).toBe(0);
  });
});

describe("createWarRoomBroadcastHandler — consumer wiring", () => {
  function harness(initialSequence = 0) {
    const protocol = { current: initPatchProtocol(initialSequence) };
    const applied: WarRoomEventView[][] = [];
    const calls = { reconcile: 0, snapshot: 0 };
    const handler = createWarRoomBroadcastHandler({
      protocol,
      applyEvents: (events) => applied.push(events),
      scheduleReconcile: () => { calls.reconcile += 1; },
      fetchSnapshot: () => { calls.snapshot += 1; }
    });
    return { protocol, applied, calls, handler };
  }

  it("fetches a catch-up snapshot when the protocol cannot apply the patch", () => {
    const { calls, applied, handler } = harness();
    handler({ payload: broadcast(row(3), { operation: "DELETE" }) });
    // fetchSnapshot is the hook's setCaughtUp(false) + refresh() pair.
    expect(calls.snapshot).toBe(1);
    expect(applied).toEqual([]);
  });

  it("applies a clean patch and reconciles live items without asking for a snapshot", () => {
    const { calls, applied, handler } = harness();
    handler({ payload: broadcast(row(3)) });
    expect(applied.flat().map((event) => event.sequence)).toEqual([3]);
    // tool_call_started can change a derived live item.
    expect(calls.reconcile).toBe(1);
    expect(calls.snapshot).toBe(0);
  });

  it("does not reconcile for an ambient log line", () => {
    const { calls, handler } = harness();
    handler({ payload: broadcast({ ...row(3), event_type: "log_line" }) });
    expect(calls.reconcile).toBe(0);
    expect(calls.snapshot).toBe(0);
  });

  it("advances the shared protocol state across patches", () => {
    const { protocol, handler } = harness();
    handler({ payload: broadcast(row(3)) });
    handler({ payload: broadcast(row(8)) });
    expect(protocol.current.lastSequence).toBe(8);
  });

  it("requests the snapshot once for a burst of unusable patches", () => {
    const { calls, handler } = harness();
    for (let i = 0; i < 5; i += 1) handler({ payload: "not-a-patch" });
    expect(calls.snapshot).toBe(1);
  });
});

describe("mapBroadcastRowToEventView", () => {
  it("maps a snake_case broadcast record into a redacted event view", () => {
    const view = mapBroadcastRowToEventView({
      id: "evt_1",
      sequence: 7,
      workspace_id: "ws_demo",
      project_id: "proj_serai",
      actor_id: "agent_codex",
      surface: "codex",
      event_type: "tool_call_started",
      sensitivity: "internal",
      safe_title: "Codex ran github.create_issue",
      safe_payload: { toolName: "github.create_issue" },
      occurred_at: "2026-05-21T12:00:00.000Z"
    });
    expect(view).toMatchObject({
      id: "evt_1",
      sequence: 7,
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      eventType: "tool_call_started",
      safeTitle: "Codex ran github.create_issue",
      safePayload: { toolName: "github.create_issue" },
      redacted: true
    });
  });

  it("returns null when id or sequence is missing", () => {
    expect(mapBroadcastRowToEventView({ sequence: 1 })).toBeNull();
    expect(mapBroadcastRowToEventView({ id: "x" })).toBeNull();
    expect(mapBroadcastRowToEventView(null)).toBeNull();
  });

  it("defaults a missing safe_payload to an empty object", () => {
    const view = mapBroadcastRowToEventView({
      id: "evt_2",
      sequence: 2,
      surface: "cli",
      event_type: "receipt_committed"
    });
    expect(view?.safePayload).toEqual({});
  });
});

function snapshotFixture(head: number, sequences: number[]): RedactedWarRoomSnapshot {
  return {
    workspaceId: "ws_demo", projectId: "proj_serai", generatedAt: "2026-05-21T12:00:00.000Z",
    latestSequence: head, events: sequences.map((sequence) => ev(sequence)), liveItems: [],
    executionLogs: sequences.map((sequence): WarRoomExecutionLog => ({
      id: `log:${sequence}`, eventId: `e${sequence}`, sequence,
      workspaceId: "ws_demo", projectId: "proj_serai", surface: "codex",
      eventType: "tool_call_started", lane: "execution", level: "info", sensitivity: "internal",
      message: `event ${sequence}`, safePayload: {}, occurredAt: "2026-05-21T12:00:00.000Z"
    })),
    window: { liveWindowMinutes: 60, staleAfterMinutes: 15, maxEvents: 250 }, truncated: false
  };
}

describe("snapshot reconciliation in the live view", () => {
  it("retains newer broadcasts and derived state while merging stale snapshot history", () => {
    const current = snapshotFixture(20, [10, 20]);
    current.generatedAt = "2026-05-21T12:01:00.000Z";
    current.liveItems = [{
      id: "live_fixture", workspaceId: "ws_demo", projectId: "proj_serai", surface: "codex",
      kind: "tool_call", status: "running", title: "Still running", sensitivity: "internal",
      safeSummary: {}, startedAt: current.generatedAt, updatedAt: current.generatedAt,
      expiresLiveAt: "2026-05-21T13:01:00.000Z"
    }];
    const fresh = snapshotFixture(12, [11, 12]);
    const reconciled = reconcileWarRoomSnapshot(current, fresh);
    expect(reconciled.events.map((event) => event.sequence)).toEqual([11, 12, 20]);
    expect(reconciled.executionLogs.map((log) => log.sequence)).toEqual([11, 12, 20]);
    expect(reconciled.latestSequence).toBe(20);
    expect(reconciled.liveItems).toBe(current.liveItems);
    expect(reconciled.generatedAt).toBe(current.generatedAt);
  });

  it.each([20, 21])("accepts an authoritative snapshot at head %i unchanged", (head) => {
    const fresh = snapshotFixture(head, [head]);
    expect(reconcileWarRoomSnapshot(snapshotFixture(20, [10, 20]), fresh)).toBe(fresh);
  });

  it.each(["workspaceId", "projectId"] as const)("does not merge a different %s", (key) => {
    const current = snapshotFixture(20, [20]);
    const foreign = { ...snapshotFixture(12, [12]), [key]: "foreign_fixture" };
    expect(reconcileWarRoomSnapshot(current, foreign)).toBe(current);
  });

  it("keeps merged event and log windows bounded without duplicate identities", () => {
    const current = snapshotFixture(400, Array.from({ length: 250 }, (_, index) => index + 151));
    const fresh = snapshotFixture(300, Array.from({ length: 250 }, (_, index) => index + 51));
    const reconciled = reconcileWarRoomSnapshot(current, fresh);
    expect(reconciled.events.map((event) => event.sequence)).toEqual(current.events.map((event) => event.sequence));
    expect(reconciled.executionLogs.map((log) => log.sequence)).toEqual(current.executionLogs.map((log) => log.sequence));
    expect(new Set(reconciled.events.map((event) => event.id)).size).toBe(250);
    expect(new Set(reconciled.executionLogs.map((log) => log.eventId)).size).toBe(250);
  });
});

function pendingValue<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: Error) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

describe("snapshot refresh generation", () => {
  it.each(["workspace", "project", "actor", "initialSnapshot"] as const)(
    "ignores an old response body after the %s changes", async (change) => {
      const initial = snapshotFixture(10, [10]);
      const scope: WarRoomRefreshScope = { workspaceId: initial.workspaceId, projectId: initial.projectId, actorId: "actor_old", initialSnapshot: initial };
      const activeScope = { current: scope };
      const protocol = { current: initPatchProtocol(10) };
      let visible = initial;
      const caughtUp: boolean[] = [];
      const body = pendingValue<{ snapshot: RedactedWarRoomSnapshot }>();
      const refresh = createWarRoomSnapshotRefresher({
        scope, activeScope, protocol,
        setSnapshot: (update) => { visible = update(visible); },
        setCaughtUp: (value) => { caughtUp.push(value); },
        fetchImpl: async () => {
          const response = new Response();
          response.json = () => body.promise;
          return response;
        }
      });
      const pending = refresh();
      await Promise.resolve(); // The HTTP response arrived; parsing its body is still pending.
      const replacement = { ...snapshotFixture(1, [1]),
        workspaceId: change === "workspace" ? "workspace_new" : initial.workspaceId,
        projectId: change === "project" ? "project_new" : initial.projectId };
      activeScope.current = { workspaceId: replacement.workspaceId, projectId: replacement.projectId,
        actorId: change === "actor" ? "actor_new" : scope.actorId, initialSnapshot: replacement };
      const replacementProtocol = { ...initPatchProtocol(1), awaitingSnapshot: true };
      protocol.current = replacementProtocol;
      visible = replacement;
      body.resolve({ snapshot: snapshotFixture(99, [99]) });
      await pending;
      expect(visible).toBe(replacement);
      expect(protocol.current).toBe(replacementProtocol);
      expect(caughtUp).toEqual([]);
    }
  );

  it.each([false, true])("a rejected request releases recovery only for its own generation (changed=%s)", async (changed) => {
    const initial = snapshotFixture(10, [10]);
    const scope: WarRoomRefreshScope = { workspaceId: initial.workspaceId, projectId: initial.projectId, initialSnapshot: initial };
    const activeScope = { current: scope };
    const protocol = { current: { ...initPatchProtocol(10), awaitingSnapshot: true } };
    const response = pendingValue<Response>();
    let writes = 0;
    const pending = createWarRoomSnapshotRefresher({
      scope, activeScope, protocol, setSnapshot: () => { writes += 1; }, setCaughtUp: () => { writes += 1; },
      fetchImpl: () => response.promise
    })();
    if (changed) activeScope.current = { ...scope, actorId: "replacement_viewer" };
    const before = protocol.current;
    response.reject(new Error("fixture network failure"));
    await pending;
    expect(protocol.current.awaitingSnapshot).toBe(changed);
    expect(protocol.current.lastSequence).toBe(10);
    if (changed) expect(protocol.current).toBe(before);
    expect(writes).toBe(0);
  });

  it("applies a same-generation response through the real protocol and view reconciliation", async () => {
    let visible = snapshotFixture(20, [20]);
    const scope: WarRoomRefreshScope = { workspaceId: visible.workspaceId, projectId: visible.projectId, actorId: "actor_fixture", initialSnapshot: visible };
    const protocol = { current: ingestEvent(initPatchProtocol(10), ev(20)).state };
    const caughtUp: boolean[] = [];
    const urls: string[] = [];
    await createWarRoomSnapshotRefresher({
      scope, activeScope: { current: scope }, protocol,
      setSnapshot: (update) => { visible = update(visible); }, setCaughtUp: (value) => { caughtUp.push(value); },
      fetchImpl: (async (url) => { urls.push(String(url)); return new Response(JSON.stringify({ snapshot: snapshotFixture(12, [11, 12]) })); }) as typeof fetch
    })();
    expect(urls).toEqual(["/api/war-room/snapshot?projectId=proj_serai&maxEvents=250&actorId=actor_fixture"]);
    expect(visible.events.map((event) => event.sequence)).toEqual([11, 12, 20]);
    expect(protocol.current.baseSequence).toBe(12);
    expect(caughtUp).toEqual([false]);
  });
});
