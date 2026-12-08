import { describe, expect, it } from "vitest";
import { computeDelegationWatchSignal } from "../src/delegation-watch.js";
import { createDemoDataset } from "../src/fixtures.js";
import {
  runEventWindowBounds,
  runEventWindowBoundsForDelta,
  runEventWindowIsTruncated,
  runEventWindowRequiresResync
} from "../src/run-events.js";
import { InMemoryHubStore } from "../src/store.js";

const SCOPE = {
  workspaceId: "ws_demo",
  projectId: "proj_serai"
};
const ORCHESTRATOR = "agent_claude_code";
const DELEGATE = "agent_codex";

function runWithFourEvents(): { store: InMemoryHubStore; runId: string } {
  const store = new InMemoryHubStore(createDemoDataset());
  const started = store.startRun({
    ...SCOPE,
    actorId: "agent_codex",
    surface: "codex",
    task: "Exercise a bounded per-run event window"
  });
  for (const eventType of ["ContextCompiled", "ToolRequested", "ToolResult"] as const) {
    store.recordRunEvent({
      ...SCOPE,
      runId: started.run.id,
      actorId: "agent_codex",
      surface: "codex",
      eventType
    });
  }
  return { store, runId: started.run.id };
}

function delegatedRun(): { store: InMemoryHubStore; runId: string; taskId: string } {
  const store = new InMemoryHubStore(createDemoDataset());
  const delegated = store.delegateTask({
    ...SCOPE,
    actorId: ORCHESTRATOR,
    surface: "claude-code",
    instructions: "Exercise the run-scoped watch continuity contract.",
    assignedActorId: DELEGATE,
    assignedSurface: "codex"
  });
  return { store, runId: delegated.run.id, taskId: delegated.task.id };
}

describe("runEventWindowBounds", () => {
  it("reports the lowest and highest sequences present for the requested run", () => {
    const { store, runId } = runWithFourEvents();
    const snapshot = store.snapshot();
    const suffixOnly = {
      ...snapshot,
      runEvents: snapshot.runEvents.filter((event) => event.runId !== runId || event.sequence >= 3)
    };

    expect(runEventWindowBounds(suffixOnly, runId)).toEqual({
      earliestAvailableSequence: 3,
      maxPresentSequence: 4,
      lastSequence: 4,
      latestInteriorMissingSequence: null
    });
  });

  it("retains durable lastSequence when every event for the run fell out of the window", () => {
    const { store, runId } = runWithFourEvents();
    const snapshot = store.snapshot();
    const emptyWindow = {
      ...snapshot,
      runEvents: snapshot.runEvents.filter((event) => event.runId !== runId)
    };

    expect(runEventWindowBounds(emptyWindow, runId)).toEqual({
      earliestAvailableSequence: null,
      maxPresentSequence: 0,
      lastSequence: 4,
      latestInteriorMissingSequence: null
    });
  });

  it("returns empty bounds and durable sequence zero when the run row is absent", () => {
    expect(runEventWindowBounds(createDemoDataset(), "run_missing")).toEqual({
      earliestAvailableSequence: null,
      maxPresentSequence: 0,
      lastSequence: 0,
      latestInteriorMissingSequence: null
    });
  });

  it("does not mix sequences from other runs into the requested bounds", () => {
    const { store, runId } = runWithFourEvents();
    const second = store.startRun({
      ...SCOPE,
      actorId: "agent_codex",
      surface: "codex",
      task: "Unrelated run"
    });

    expect(runEventWindowBounds(store.snapshot(), second.run.id)).toEqual({
      earliestAvailableSequence: 1,
      maxPresentSequence: 1,
      lastSequence: 1,
      latestInteriorMissingSequence: null
    });
    expect(runEventWindowBounds(store.snapshot(), runId).lastSequence).toBe(4);
  });

  it("is stable across consecutive reads of an unchanged snapshot", () => {
    const { store, runId } = runWithFourEvents();
    const snapshot = store.snapshot();

    expect(runEventWindowBounds(snapshot, runId)).toEqual(runEventWindowBounds(snapshot, runId));
  });

  it("detects every proven interior hole in duplicate, reverse-ordered per-run events", () => {
    const { store, runId } = runWithFourEvents();
    store.recordRunEvent({
      ...SCOPE,
      runId,
      actorId: "agent_codex",
      surface: "codex",
      eventType: "CheckpointWritten"
    });
    const snapshot = store.snapshot();
    const eventBySequence = new Map(
      snapshot.runEvents
        .filter((event) => event.runId === runId)
        .map((event) => [event.sequence, event])
    );
    const duplicateSequence = eventBySequence.get(3)!;
    const gappedUnsorted = {
      ...snapshot,
      runEvents: [
        eventBySequence.get(5)!,
        duplicateSequence,
        { ...duplicateSequence, id: "event_duplicate_sequence_3" },
        eventBySequence.get(1)!,
        ...snapshot.runEvents.filter((event) => event.runId !== runId)
      ]
    };

    const bounds = runEventWindowBounds(gappedUnsorted, runId);

    expect(bounds).toEqual({
      earliestAvailableSequence: 1,
      maxPresentSequence: 5,
      lastSequence: 5,
      latestInteriorMissingSequence: 4
    });
    expect(runEventWindowIsTruncated(bounds)).toBe(true);
    expect(runEventWindowRequiresResync(bounds, 0)).toBe(true);
    expect(runEventWindowRequiresResync(bounds, 3)).toBe(true);
    expect(runEventWindowRequiresResync(bounds, 4)).toBe(false);
  });

  it("does not mistake duplicates or reverse ordering for a hole in a contiguous run", () => {
    const { store, runId } = runWithFourEvents();
    const snapshot = store.snapshot();
    const eventBySequence = new Map(
      snapshot.runEvents
        .filter((event) => event.runId === runId)
        .map((event) => [event.sequence, event])
    );
    const duplicateSequence = eventBySequence.get(2)!;
    const contiguousUnsorted = {
      ...snapshot,
      runEvents: [
        eventBySequence.get(4)!,
        eventBySequence.get(3)!,
        duplicateSequence,
        { ...duplicateSequence, id: "event_duplicate_sequence_2" },
        eventBySequence.get(1)!,
        ...snapshot.runEvents.filter((event) => event.runId !== runId)
      ]
    };

    const bounds = runEventWindowBounds(contiguousUnsorted, runId);

    expect(bounds.latestInteriorMissingSequence).toBeNull();
    expect(runEventWindowIsTruncated(bounds)).toBe(false);
    expect(runEventWindowRequiresResync(bounds, 0)).toBe(false);
  });

  it("preserves edge-only predicate behavior for callers using legacy bounds", () => {
    const legacyBounds = {
      earliestAvailableSequence: 1,
      maxPresentSequence: 4,
      lastSequence: 4
    };

    expect(runEventWindowIsTruncated(legacyBounds)).toBe(false);
    expect(runEventWindowRequiresResync(legacyBounds, 0)).toBe(false);
  });

  it("computes independent integrity signals for every run represented in a tick delta", () => {
    const { store, runId: firstRunId } = runWithFourEvents();
    const second = store.startRun({
      ...SCOPE,
      actorId: "agent_codex",
      surface: "codex",
      task: "Second run in an all-tasks tick"
    });
    for (const eventType of ["ContextCompiled", "ToolResult"] as const) {
      store.recordRunEvent({
        ...SCOPE,
        runId: second.run.id,
        actorId: "agent_codex",
        surface: "codex",
        eventType
      });
    }
    const snapshot = store.snapshot();
    const windowed = {
      ...snapshot,
      runEvents: snapshot.runEvents.filter((event) => {
        if (event.runId === firstRunId) return event.sequence >= 3;
        if (event.runId === second.run.id) return event.sequence <= 2;
        return true;
      })
    };
    const firstDelta = windowed.runEvents.find((event) => event.runId === firstRunId && event.sequence === 4)!;
    const secondDelta = windowed.runEvents.find((event) => event.runId === second.run.id && event.sequence === 2)!;

    expect(runEventWindowBoundsForDelta(windowed, [firstDelta, secondDelta])).toEqual({
      [firstRunId]: {
        earliestAvailableSequence: 3,
        maxPresentSequence: 4,
        lastSequence: 4,
        latestInteriorMissingSequence: null,
        sinceSequence: 3,
        truncated: true,
        resyncRequired: false
      },
      [second.run.id]: {
        earliestAvailableSequence: 1,
        maxPresentSequence: 2,
        lastSequence: 3,
        latestInteriorMissingSequence: null,
        sinceSequence: 1,
        truncated: true,
        resyncRequired: true
      }
    });
  });
});

describe("run-scoped delegation watch continuity", () => {
  it("cursor-before-window: demands resync when unseen events fell before the hydrated suffix", () => {
    const { store, runId, taskId } = delegatedRun();
    store.noteDelegationProgress({
      ...SCOPE,
      actorId: DELEGATE,
      taskId,
      note: "first suffix candidate"
    });
    store.noteDelegationProgress({
      ...SCOPE,
      actorId: DELEGATE,
      taskId,
      note: "second suffix candidate"
    });
    const snapshot = store.snapshot();
    const suffixStart = 3;
    const suffixOnly = {
      ...snapshot,
      runEvents: snapshot.runEvents.filter((event) => event.runId !== runId || event.sequence >= suffixStart)
    };

    const signal = computeDelegationWatchSignal(suffixOnly, {
      ...SCOPE,
      actorId: ORCHESTRATOR,
      runId,
      sinceSequence: 0
    });

    expect(signal).toMatchObject({
      earliestAvailableSequence: suffixStart,
      latestSequence: snapshot.runs.find((run) => run.id === runId)?.lastSequence,
      truncated: true,
      resyncRequired: true
    });
  });

  it("exact-boundary: accepts earliestAvailableSequence equal to cursor plus one", () => {
    const { store, runId } = delegatedRun();
    const signal = computeDelegationWatchSignal(store.snapshot(), {
      ...SCOPE,
      actorId: ORCHESTRATOR,
      runId,
      sinceSequence: 0
    });

    expect(signal.earliestAvailableSequence).toBe(1);
    expect(signal.resyncRequired).toBe(false);
    expect(signal.truncated).toBe(false);
  });

  it("duplicate replay: a cursor at durable lastSequence stays idempotent even with an empty event window", () => {
    const { store, runId } = delegatedRun();
    const snapshot = store.snapshot();
    const lastSequence = snapshot.runs.find((run) => run.id === runId)?.lastSequence ?? 0;
    const emptyWindow = {
      ...snapshot,
      runEvents: snapshot.runEvents.filter((event) => event.runId !== runId)
    };

    const signal = computeDelegationWatchSignal(emptyWindow, {
      ...SCOPE,
      actorId: ORCHESTRATOR,
      runId,
      sinceSequence: lastSequence
    });

    expect(signal.newProgress).toHaveLength(0);
    expect(signal.latestSequence).toBe(lastSequence);
    expect(signal.resyncRequired).toBe(false);
    expect(signal.truncated).toBe(true);
  });

  it("terminal result: settles normally when the full sequence range is present", () => {
    const { store, runId, taskId } = delegatedRun();
    const before = computeDelegationWatchSignal(store.snapshot(), {
      ...SCOPE,
      actorId: ORCHESTRATOR,
      runId
    });
    store.completeWorkflowTask({
      ...SCOPE,
      actorId: DELEGATE,
      taskId,
      status: "succeeded",
      safeResult: { summary: "done" }
    });

    const signal = computeDelegationWatchSignal(store.snapshot(), {
      ...SCOPE,
      actorId: ORCHESTRATOR,
      runId,
      sinceSequence: before.latestSequence
    });

    expect(signal.reason).toBe("completion");
    expect(signal.completions.map((task) => task.id)).toEqual([taskId]);
    expect(signal.resyncRequired).toBe(false);
  });

  it("transient refresh: unchanged consecutive snapshots do not flap continuity metadata", () => {
    const { store, runId } = delegatedRun();
    const input = {
      ...SCOPE,
      actorId: ORCHESTRATOR,
      runId,
      sinceSequence: 0
    };

    const first = computeDelegationWatchSignal(store.snapshot(), input);
    const second = computeDelegationWatchSignal(store.snapshot(), input);

    expect({
      earliestAvailableSequence: second.earliestAvailableSequence,
      latestSequence: second.latestSequence,
      truncated: second.truncated,
      resyncRequired: second.resyncRequired
    }).toEqual({
      earliestAvailableSequence: first.earliestAvailableSequence,
      latestSequence: first.latestSequence,
      truncated: first.truncated,
      resyncRequired: first.resyncRequired
    });
  });
});
