import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createDemoDataset, InMemoryHubStore } from "@serai/core";

import { handleDelegationCommand } from "../src/handlers/delegation.js";

const WS = "ws_demo";
const PROJECT = "proj_serai";
const ACTOR = "agent_codex";

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-10-02T00:00:00.000Z"));
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  process.exitCode = undefined;
});

function watchInput(
  store: InMemoryHubStore,
  runId: string,
  cursors: Array<number | undefined>,
  refresh?: (call: number) => Promise<void>
): Parameters<typeof handleDelegationCommand>[0] {
  let calls = 0;
  return {
    command: "task:watch",
    flags: { runId, sinceSequence: 0, pollSeconds: 1, ttlMinutes: 0.05 },
    runtimeStore: store,
    workspaceId: WS,
    projectId: PROJECT,
    actorId: ACTOR,
    argv: ["node", "hub", "task", "watch"],
    flushRuntimeStore: async () => {},
    refreshRuntimeStoreForPoll: async (input) => {
      cursors.push(input.sinceSequence);
      calls += 1;
      await refresh?.(calls);
    }
  } as Parameters<typeof handleDelegationCommand>[0];
}

function progressFixture(): { store: InMemoryHubStore; runId: string; taskId: string; latestSequence: number } {
  const store = new InMemoryHubStore(createDemoDataset());
  const delegated = store.delegateTask({
    workspaceId: WS,
    projectId: PROJECT,
    actorId: ACTOR,
    surface: "codex",
    instructions: "Measure quiet watch cursor work.",
    assignedActorId: ACTOR,
    assignedSurface: "codex"
  });
  for (const notePreview of ["one", "two", "three"]) {
    store.recordRunEvent({
      workspaceId: WS,
      projectId: PROJECT,
      runId: delegated.run.id,
      actorId: ACTOR,
      surface: "codex",
      eventType: "DelegationProgressNoted",
      safePayload: { taskId: delegated.task.id, notePreview }
    });
  }
  const latestSequence = Math.max(...store.snapshot().runEvents
    .filter((event) => event.runId === delegated.run.id)
    .map((event) => event.sequence));
  return { store, runId: delegated.run.id, taskId: delegated.task.id, latestSequence };
}

describe("task watch cursor advancement", () => {
  it("returns and consumes the supplemental task cursor after a quorum seals the run sequence", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const group = store.delegateBatch({ workspaceId: WS, projectId: PROJECT, actorId: ACTOR, surface: "codex",
      joinPolicy: "quorum:1", items: [{ instructions: "Winner" }, { instructions: "Late result" }] });
    store.completeWorkflowTask({ workspaceId: WS, projectId: PROJECT, actorId: ACTOR, taskId: group.items[0]!.task.id });
    const runId = group.parentRun.id;
    const sinceSequence = store.snapshot().runs.find((run) => run.id === runId)!.lastSequence;
    store.completeWorkflowTask({ workspaceId: WS, projectId: PROJECT, actorId: ACTOR, taskId: group.items[1]!.task.id, status: "failed" });
    const input = watchInput(store, runId, []);
    input.flags = { ...input.flags, sinceSequence };
    const result = await handleDelegationCommand(input) as Record<string, unknown>;
    expect(result).toMatchObject({ reason: "completion", sinceSequence, unsequencedCompletionCount: 1,
      completions: [{ id: group.items[1]!.task.id, status: "failed" }] });
    expect(result.sinceTaskCompletion).toMatch(/^[a-f0-9]{64}$/);
    const resumed = handleDelegationCommand({ ...input, flags: { ...input.flags, sinceTaskCompletion: result.sinceTaskCompletion } });
    await vi.advanceTimersByTimeAsync(4_000);
    await expect(resumed).resolves.toMatchObject({ reason: "timeout", completions: [], sinceTaskCompletion: result.sinceTaskCompletion });
  });

  it("advances a complete quiet tick before the next refresh", async () => {
    const { store, runId, latestSequence } = progressFixture();
    const cursors: Array<number | undefined> = [];

    const pending = handleDelegationCommand(watchInput(store, runId, cursors));
    await vi.advanceTimersByTimeAsync(4_000);
    const result = await pending as Record<string, unknown>;

    expect(result.reason).toBe("timeout");
    expect(result.resyncCount).toBe(0);
    expect(cursors.length).toBeGreaterThanOrEqual(2);
    expect(cursors[0]).toBe(0);
    const progressSequences = store.snapshot().runEvents
      .filter((event) => event.runId === runId && event.eventType === "DelegationProgressNoted")
      .map((event) => event.sequence);
    const progressRows = cursors.reduce<number>((total, cursor) => total
      + progressSequences.filter((sequence) => sequence > (cursor ?? 0)).length, 0);
    if (process.env.DBPERF_PRINT_BASELINE === "1") {
      console.log("C3_WATCH_BASELINE", JSON.stringify({ refreshes: cursors.length, cursors, progressRows }));
    }
    expect(progressRows).toBe(3);
    expect(cursors.slice(1)).toEqual(cursors.slice(1).map(() => latestSequence));
  });

  it("does not advance across an incomplete refresh tick", async () => {
    const { store, runId, taskId, latestSequence } = progressFixture();
    const cursors: Array<number | undefined> = [];
    const pending = handleDelegationCommand(watchInput(store, runId, cursors, async (call) => {
      if (call === 2) {
        store.recordRunEvent({
          workspaceId: WS,
          projectId: PROJECT,
          runId,
          actorId: ACTOR,
          surface: "codex",
          eventType: "DelegationProgressNoted",
          safePayload: { taskId, notePreview: "arrived during incomplete tick" }
        });
        throw new Error("transient timeout");
      }
    }));

    await vi.advanceTimersByTimeAsync(4_000);
    await expect(pending).resolves.toMatchObject({ reason: "timeout" });
    expect(cursors.slice(0, 3)).toEqual([0, latestSequence, latestSequence]);
  });

  it.each(["executionEvents", "executionControl", "execution"])("retains the cursor when hydration returns degraded %s without throwing", async (facet) => {
    const { store, runId, latestSequence } = progressFixture();
    const cursors: Array<number | undefined> = [];
    const pending = handleDelegationCommand(watchInput(store, runId, cursors, async (call) => {
      Object.defineProperty(store, "lastHydrationDegrade", { configurable: true, value: call < 3
        ? { facets: [facet], reason: "refresh_degraded" }
        : undefined });
    }));
    await vi.advanceTimersByTimeAsync(4_000);
    await expect(pending).resolves.toMatchObject({ reason: "timeout" });
    expect(cursors.slice(0, 4)).toEqual([0, 0, 0, latestSequence]);
  });

  it.each(["thrown", "degraded"])("preserves an unseen completion across a %s refresh until task state catches up", async (failure) => {
    const { store, runId, taskId, latestSequence } = progressFixture();
    const cursors: Array<number | undefined> = [];
    const pending = handleDelegationCommand(watchInput(store, runId, cursors, async (call) => {
      if (call === 2) {
        store.recordRunEvent({ workspaceId: WS, projectId: PROJECT, runId, actorId: ACTOR,
          surface: "codex", eventType: "DelegationResult", safePayload: { taskId } });
        if (failure === "thrown") throw new Error("transient timeout");
        Object.defineProperty(store, "lastHydrationDegrade", { configurable: true,
          value: { facets: ["executionControl"], reason: "refresh_degraded" } });
      }
      if (call === 3) {
        Object.defineProperty(store, "lastHydrationDegrade", { configurable: true, value: undefined });
        const task = store.snapshot().workflowTasks.find((row) => row.id === taskId)!;
        task.status = "succeeded";
        task.completedAt = new Date().toISOString();
      }
    }));
    await vi.advanceTimersByTimeAsync(4_000);
    await expect(pending).resolves.toMatchObject({ reason: "completion",
      sinceSequence: latestSequence + 1, completions: [expect.objectContaining({ id: taskId })] });
    expect(cursors).toEqual([0, latestSequence, latestSequence]);
  });

  it.each(["question", "completion"])("sees an interleaved %s after advancing past quiet progress", async (attention) => {
    const { store, runId, taskId, latestSequence } = progressFixture();
    const cursors: Array<number | undefined> = [];
    const pending = handleDelegationCommand(watchInput(store, runId, cursors, async (call) => {
      if (call !== 2) return;
      if (attention === "question") {
        store.askDelegationQuestion({ workspaceId: WS, projectId: PROJECT, actorId: ACTOR,
          surface: "codex", taskId, body: "Can I continue?", proposedDefault: "continue" });
      } else {
        const task = store.snapshot().workflowTasks.find((row) => row.id === taskId)!;
        task.status = "succeeded";
        task.completedAt = new Date().toISOString();
        store.recordRunEvent({ workspaceId: WS, projectId: PROJECT, runId, actorId: ACTOR,
          surface: "codex", eventType: "DelegationResult", safePayload: { taskId } });
      }
    }));
    await vi.advanceTimersByTimeAsync(4_000);
    const result = await pending as Record<string, unknown>;
    expect(result.reason).toBe(attention);
    expect(cursors).toEqual([0, latestSequence]);
    expect(attention === "question" ? result.pendingQuestions : result.completions)
      .toEqual([expect.objectContaining(attention === "question" ? { taskId } : { id: taskId })]);
  });

  it("advances again for later quiet progress and returns the covered timeout cursor", async () => {
    const { store, runId, taskId, latestSequence } = progressFixture();
    const cursors: Array<number | undefined> = [];
    const pending = handleDelegationCommand(watchInput(store, runId, cursors, async (call) => {
      if (call === 2) store.recordRunEvent({ workspaceId: WS, projectId: PROJECT, runId,
        actorId: ACTOR, surface: "codex", eventType: "DelegationProgressNoted",
        safePayload: { taskId, notePreview: "later progress" } });
    }));
    await vi.advanceTimersByTimeAsync(4_000);
    await expect(pending).resolves.toMatchObject({ reason: "timeout", sinceSequence: latestSequence + 1 });
    expect(cursors.slice(0, 3)).toEqual([0, latestSequence, latestSequence + 1]);
  });

  it("never regresses when a later snapshot reports an older sequence", async () => {
    const { store, runId, latestSequence } = progressFixture();
    const cursors: Array<number | undefined> = [];
    const pending = handleDelegationCommand(watchInput(store, runId, cursors, async (call) => {
      if (call !== 2) return;
      const dataset = store.snapshot();
      dataset.runEvents = dataset.runEvents.filter((event) => event.runId !== runId || event.sequence < latestSequence);
      dataset.runs.find((run) => run.id === runId)!.lastSequence = latestSequence - 1;
    }));
    await vi.advanceTimersByTimeAsync(4_000);
    await expect(pending).resolves.toMatchObject({ reason: "timeout" });
    expect(cursors.slice(1)).toEqual(cursors.slice(1).map(() => latestSequence));
  });

  // Maintainer follow-up to #497: `resyncCount` counts proven gaps, not poll ticks. A gap is
  // reconciled once and the cursor moves past it, so the quiet ticks that follow add nothing; a
  // second gap that opens later is a second count.
  describe("resyncCount", () => {
    function dropRunEvents(store: InMemoryHubStore, runId: string, drop: (sequence: number) => boolean): void {
      const snapshot = store.snapshot();
      snapshot.runEvents = snapshot.runEvents.filter((event) => event.runId !== runId || !drop(event.sequence));
    }

    it("counts one gap once across every later quiet tick", async () => {
      const { store, runId, latestSequence } = progressFixture();
      dropRunEvents(store, runId, (sequence) => sequence < latestSequence);
      const cursors: Array<number | undefined> = [];
      const stderrWrite = vi.spyOn(process.stderr, "write").mockImplementation(() => true);

      const pending = handleDelegationCommand(watchInput(store, runId, cursors));
      await vi.advanceTimersByTimeAsync(4_000);
      const result = await pending as Record<string, unknown>;

      expect(result.reason).toBe("timeout");
      // Initial refresh, the reconciliation's own refresh, then at least two quiet ticks.
      expect(cursors.length).toBeGreaterThanOrEqual(4);
      expect(result.resyncCount).toBe(1);
      expect(result.resyncRequired).toBe(false);
      expect(result.sinceSequence).toBe(latestSequence);
      expect(stderrWrite.mock.calls.filter(([chunk]) => String(chunk).includes("[resync]"))).toHaveLength(1);
    });

    it("counts a second gap that opens after the first was reconciled", async () => {
      const { store, runId, taskId, latestSequence } = progressFixture();
      dropRunEvents(store, runId, (sequence) => sequence < latestSequence);
      const cursors: Array<number | undefined> = [];
      const stderrWrite = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
      let opened = false;

      const pending = handleDelegationCommand(watchInput(store, runId, cursors, async () => {
        // Once the first gap is behind the cursor, two events land and the older one is lost.
        if (opened || cursors.at(-1) !== latestSequence) return;
        opened = true;
        for (const notePreview of ["lost", "kept"]) {
          store.recordRunEvent({ workspaceId: WS, projectId: PROJECT, runId, actorId: ACTOR,
            surface: "codex", eventType: "DelegationProgressNoted", safePayload: { taskId, notePreview } });
        }
        dropRunEvents(store, runId, (sequence) => sequence === latestSequence + 1);
      }));
      await vi.advanceTimersByTimeAsync(4_000);
      const result = await pending as Record<string, unknown>;

      expect(opened).toBe(true);
      expect(result.reason).toBe("timeout");
      expect(result.resyncCount).toBe(2);
      expect(result.sinceSequence).toBe(latestSequence + 2);
      // The stderr notice stays one-shot; the counter is what carries the incidence.
      expect(stderrWrite.mock.calls.filter(([chunk]) => String(chunk).includes("[resync]"))).toHaveLength(1);
    });
  });
});
