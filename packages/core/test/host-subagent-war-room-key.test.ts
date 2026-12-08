import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createDemoDataset } from "../src/fixtures.js";
import { createHarnessProfile, evaluateHookEvent } from "../src/harness.js";
import { persistHookEvaluationOnHostStore } from "../src/host-integration.js";
import { isUuid } from "../src/ids.js";
import { InMemoryHubStore } from "../src/store.js";

// GPF A4 idempotency-key fix (re-ported 2026-09-26). The subagent war-room event used to be keyed
// `${fanOutGroupId}:${childSession}:subagent` for BOTH lifecycle events, so a child's Stop deduped
// against its own Start (the live row never left `running`), and every anonymous child of one parent
// session shared a single key (only the first Start of the session was ever recorded). The key is now
// `${liveItemId}:${eventName}` for an identified child: Start and Stop are two events on one row.
// Anonymous children keep main's session-shared key (review F2: per-event keys multiplied rows).
//
// NOT in scope here (deferred A4 parts): resolving an anonymous Stop to its oldest running sibling,
// and the Supabase insert-only Start. The Skill Forge aggregation deferral is also not ported.

const scope = { workspaceId: "ws_demo", projectId: "proj_serai", actorId: "agent_codex", surface: "codex" as const };
const GROUP = "fixture-fanout";

function createLifecycleStore() {
  const dataset = createDemoDataset();
  // Demo profiles subscribe only to base hooks; the real coding profile materializes lifecycle events.
  dataset.harnessProfiles.push(createHarnessProfile({ ...scope }));
  return new InMemoryHubStore(dataset);
}

function emit(
  store: InMemoryHubStore,
  eventName: "SubagentStart" | "SubagentStop",
  child: { parentSessionId?: string; subagentSessionId?: string; fanOutGroupId?: string } = {}
) {
  const parentSessionId = child.parentSessionId ?? "fixture-parent";
  const evaluation = evaluateHookEvent(store.snapshot(), {
    ...scope,
    eventName,
    sessionId: parentSessionId,
    fanOutGroupId: "fanOutGroupId" in child ? child.fanOutGroupId : GROUP,
    subagentSessionId: "subagentSessionId" in child ? child.subagentSessionId : "fixture-child"
  });
  expect(evaluation.warRoomLiveItemDescriptor).toBeDefined();
  persistHookEvaluationOnHostStore({ store, evaluation, ...scope, sessionId: parentSessionId, materializeWarRoom: true });
  return evaluation;
}

const subagentRows = (store: InMemoryHubStore) => store.snapshot().workflowLiveItems.filter((row) => row.kind === "subagent");
const lifecycleEvents = (store: InMemoryHubStore) =>
  store.snapshot().warRoomEvents.filter((event) => event.eventType === "workflow_state_changed");

describe("subagent war-room idempotency key", () => {
  beforeEach(() => { vi.useFakeTimers({ toFake: ["Date"] }); vi.setSystemTime(new Date("2026-09-26T12:00:00.000Z")); });
  afterEach(() => { vi.useRealTimers(); });

  describe("identified child (subagentSessionId present)", () => {
    it("records Start and Stop as two events on one row and closes the row", () => {
      const store = createLifecycleStore();
      emit(store, "SubagentStart");
      expect(subagentRows(store)).toHaveLength(1);
      const row = subagentRows(store)[0]!;
      expect(isUuid(row.id)).toBe(true);
      expect(row.status).toBe("running");

      vi.setSystemTime(new Date("2026-09-26T12:01:00.000Z"));
      emit(store, "SubagentStop");
      expect(subagentRows(store)).toHaveLength(1);
      expect(subagentRows(store)[0]).toMatchObject({ id: row.id, status: "succeeded", startedAt: row.startedAt });

      const events = lifecycleEvents(store).filter((event) => event.liveItemId === row.id);
      expect(events.map((event) => event.idempotencyKey)).toEqual([`${row.id}:SubagentStart`, `${row.id}:SubagentStop`]);
      expect(events.map((event) => event.safePayload.eventName)).toEqual(["SubagentStart", "SubagentStop"]);
    });

    it("dedupes a replayed Start or Stop instead of duplicating it or regressing the closed row", () => {
      const store = createLifecycleStore();
      emit(store, "SubagentStart");
      emit(store, "SubagentStop");
      vi.setSystemTime(new Date("2026-09-26T12:05:00.000Z"));
      emit(store, "SubagentStop");
      emit(store, "SubagentStart");
      expect(subagentRows(store)).toHaveLength(1);
      expect(subagentRows(store)[0]!.status).toBe("succeeded");
      expect(lifecycleEvents(store)).toHaveLength(2);
    });

    it("keeps a child that stopped before its Start was seen terminal", () => {
      const store = createLifecycleStore();
      emit(store, "SubagentStop");
      const before = structuredClone(subagentRows(store)[0]!);
      expect(before.status).toBe("succeeded");
      vi.setSystemTime(new Date("2026-09-26T12:01:00.000Z"));
      emit(store, "SubagentStart");
      expect(subagentRows(store)).toHaveLength(1);
      expect(subagentRows(store)[0]).toMatchObject({ id: before.id, status: "succeeded", title: before.title });
      // Both audit events are still recorded; only the row's terminal state is preserved.
      expect(lifecycleEvents(store).filter((event) => event.liveItemId === before.id)).toHaveLength(2);
    });

    it("keeps one row when Start and Stop disagree on the fan-out label", () => {
      const store = createLifecycleStore();
      emit(store, "SubagentStart", { fanOutGroupId: GROUP });
      emit(store, "SubagentStop", { fanOutGroupId: undefined });
      expect(subagentRows(store)).toHaveLength(1);
      expect(subagentRows(store)[0]!.status).toBe("succeeded");
      expect(lifecycleEvents(store)).toHaveLength(2);
    });

    it("separates siblings and parents even when the fan-out label is reused", () => {
      const store = createLifecycleStore();
      emit(store, "SubagentStart", { parentSessionId: "parent-a", subagentSessionId: "child-a" });
      emit(store, "SubagentStart", { parentSessionId: "parent-a", subagentSessionId: "child-b" });
      emit(store, "SubagentStart", { parentSessionId: "parent-b", subagentSessionId: "child-a" });
      emit(store, "SubagentStop", { parentSessionId: "parent-a", subagentSessionId: "child-a" });
      const rows = subagentRows(store);
      expect(new Set(rows.map((row) => row.id)).size).toBe(3);
      expect(rows.filter((row) => row.status === "succeeded")).toHaveLength(1);
      expect(rows.filter((row) => row.status === "running")).toHaveLength(2);
      expect(lifecycleEvents(store)).toHaveLength(4);
    });
  });

  describe("anonymous children (no subagentSessionId: the installed-hook default)", () => {
    // Behaviour is deliberately main's: without a child id a Stop cannot tell which sibling finished,
    // so per-event rows would only multiply rows (N Starts stuck `running` beside N orphan Stops).
    // Resolving an anonymous Stop to a running sibling is deferred with the rest of GPF A4.
    it.each([
      ["no group label", undefined],
      ["a shared group label", GROUP]
    ])("does not turn N anonymous Start/Stop pairs into 2N rows (%s)", (_label, fanOutGroupId) => {
      const store = createLifecycleStore();
      const anonymous = { subagentSessionId: undefined, fanOutGroupId };
      const pairs = 3;
      for (let index = 0; index < pairs; index += 1) {
        emit(store, "SubagentStart", anonymous);
        emit(store, "SubagentStop", anonymous);
      }
      expect(subagentRows(store).length).toBeLessThan(2 * pairs);
      // Main's session-shared key: one row and one event per parent session and group label.
      expect(subagentRows(store)).toHaveLength(1);
      expect(lifecycleEvents(store).map((event) => event.idempotencyKey))
        .toEqual([`${fanOutGroupId ?? "nogroup"}:fixture-parent:subagent`]);
    });

    it("keeps anonymous children of different parent sessions apart", () => {
      const store = createLifecycleStore();
      emit(store, "SubagentStart", { subagentSessionId: undefined, parentSessionId: "parent-a" });
      emit(store, "SubagentStart", { subagentSessionId: undefined, parentSessionId: "parent-b" });
      expect(subagentRows(store)).toHaveLength(2);
    });
  });
});
