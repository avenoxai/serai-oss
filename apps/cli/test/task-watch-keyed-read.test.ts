import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { CLI_TASK_KEYED_WATCH_POLL_SECTIONS, createDemoDataset, InMemoryHubStore } from "@serai/core";

import { asCliProblem } from "../src/cli-problem.js";
import { handleDelegationCommand } from "../src/handlers/delegation.js";

const WS = "ws_demo";
const PROJECT = "proj_serai";
const ACTOR = "agent_codex";
const UNSEATED_ACTOR = "00000000-0000-4000-8000-0000000000b1";

beforeEach(() => {
  vi.stubEnv("SERAI_TASK_POINT_RETRY_BACKOFF_MS", "0");
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-09-05T00:00:00.000Z"));
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.useRealTimers();
  process.exitCode = undefined;
});

interface RefreshCall {
  sections?: string[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === "object" && !Array.isArray(value));
}

/**
 * The Supabase topology without Supabase: the real in-memory store answers every keyed point
 * read, while declaring the backend kind whose point read outruns its own snapshot.
 */
function withAuthoritativePointReads(store: InMemoryHubStore): InMemoryHubStore {
  Object.defineProperty(store, "capabilities", {
    configurable: true,
    value: { ...store.capabilities, backendKind: "supabase" }
  });
  return store;
}

/** Counting seam over the REAL point read — the same shape the SP-8 core fixture uses. */
function countKeyedTaskReads(store: InMemoryHubStore): { count: number } {
  const counter = { count: 0 };
  const original = store.readWorkflowTaskPoint.bind(store);
  Object.defineProperty(store, "readWorkflowTaskPoint", {
    configurable: true,
    value: async (input: Parameters<InMemoryHubStore["readWorkflowTaskPoint"]>[0]) => {
      counter.count += 1;
      return original(input);
    }
  });
  return counter;
}

function stampHydrationDegrade(store: InMemoryHubStore, facets: string[], reason = "refresh_degraded"): void {
  Object.defineProperty(store, "lastHydrationDegrade", {
    configurable: true,
    value: { facets, reason, at: "2026-09-05T00:00:00.000Z", windowSaturated: [] }
  });
}

function delegated(store: InMemoryHubStore, instructions: string, actorId = ACTOR) {
  return store.delegateTask({
    workspaceId: WS,
    projectId: PROJECT,
    actorId,
    surface: "codex",
    instructions,
    assignedActorId: actorId,
    assignedSurface: "codex"
  });
}

function ask(store: InMemoryHubStore, taskId: string, body: string, actorId = ACTOR) {
  return store.askDelegationQuestion({
    workspaceId: WS,
    projectId: PROJECT,
    actorId,
    surface: "codex",
    taskId,
    body,
    proposedDefault: "proceed"
  });
}

function watchInput(
  store: InMemoryHubStore,
  flags: Record<string, unknown>,
  refreshes: RefreshCall[],
  overrides: Partial<Parameters<typeof handleDelegationCommand>[0]> = {}
) {
  return {
    command: "task:watch",
    flags,
    runtimeStore: store,
    workspaceId: WS,
    projectId: PROJECT,
    actorId: ACTOR,
    argv: ["node", "hub", "task", "watch"],
    flushRuntimeStore: async () => {},
    refreshRuntimeStoreForPoll: async (_input: unknown, options?: { sections?: string[] }) => {
      refreshes.push({ sections: options?.sections });
    },
    ...overrides
  } as Parameters<typeof handleDelegationCommand>[0];
}

describe("task watch --taskId rides the keyed read (SP-8-b)", () => {
  it("reads the watched task by key and never asks a tick for the execution-control window", async () => {
    const store = withAuthoritativePointReads(new InMemoryHubStore(createDemoDataset()));
    const task = delegated(store, "SP-8-b keyed watch").task;
    ask(store, task.id, "ship it?");
    const keyedReads = countKeyedTaskReads(store);
    const refreshes: RefreshCall[] = [];

    const result = await handleDelegationCommand(
      watchInput(store, { taskId: task.id, pollSeconds: 5, ttlMinutes: 1 }, refreshes)
    ) as Record<string, unknown>;

    expect(result.reason).toBe("question");
    expect(keyedReads.count).toBeGreaterThanOrEqual(1);
    expect(refreshes.length).toBeGreaterThanOrEqual(1);
    // Every tick this watch spends is the run-event window only — the workspace runs/tasks/
    // delegation_records/delegation_messages/schedules window is gone.
    for (const call of refreshes) {
      expect(call.sections).toEqual([...CLI_TASK_KEYED_WATCH_POLL_SECTIONS]);
    }
  });

  it("scopes attention to the named task: a sibling task's question does not wake it", async () => {
    const store = withAuthoritativePointReads(new InMemoryHubStore(createDemoDataset()));
    const watched = delegated(store, "SP-8-b watched lane").task;
    const sibling = delegated(store, "SP-8-b sibling lane").task;
    ask(store, sibling.id, "sibling question?");
    const refreshes: RefreshCall[] = [];

    const promise = handleDelegationCommand(
      watchInput(store, { taskId: watched.id, pollSeconds: 5, ttlMinutes: 0.001 }, refreshes)
    );
    await vi.advanceTimersByTimeAsync(1_000);
    const result = await promise as Record<string, unknown>;

    expect(result.reason).toBe("timeout");
    expect(result.pendingQuestions).toEqual([]);
  });

  it("still wakes on the named task's own question", async () => {
    const store = withAuthoritativePointReads(new InMemoryHubStore(createDemoDataset()));
    const watched = delegated(store, "SP-8-b watched lane").task;
    delegated(store, "SP-8-b sibling lane");
    ask(store, watched.id, "mine?");
    const refreshes: RefreshCall[] = [];

    const result = await handleDelegationCommand(
      watchInput(store, { taskId: watched.id, pollSeconds: 5, ttlMinutes: 1 }, refreshes)
    ) as Record<string, unknown>;

    expect(result.reason).toBe("question");
    expect((result.pendingQuestions as Array<{ body: string }>).map((message) => message.body)).toEqual(["mine?"]);
  });

  it("raises the not-found error for an unknown taskId instead of watching nothing forever", async () => {
    const store = withAuthoritativePointReads(new InMemoryHubStore(createDemoDataset()));
    const missing = "00000000-0000-4000-8000-00000000dead";
    const refreshes: RefreshCall[] = [];

    await expect(
      handleDelegationCommand(watchInput(store, { taskId: missing, pollSeconds: 5, ttlMinutes: 1 }, refreshes))
    ).rejects.toMatchObject({ message: "Workflow task not found in scope.", code: "workflow_task_not_found", taskId: missing });
  });

  it.each(["task-503", "task-timeout", "service unavailable", "ECONNRESET"])(
    "answers an unknown watched taskId %s as a non-retryable workflow_task_not_found",
    async (missing) => {
      const store = withAuthoritativePointReads(new InMemoryHubStore(createDemoDataset()));
      const thrown = await handleDelegationCommand(
        watchInput(store, { taskId: missing, pollSeconds: 5, ttlMinutes: 1 }, [])
      ).then(() => undefined, (error: unknown) => error);
      expect(asCliProblem(thrown)).toMatchObject({ code: "workflow_task_not_found", taskId: missing, retryable: false });
    }
  );

  it("refuses a task the watching actor may not read", async () => {
    const store = withAuthoritativePointReads(new InMemoryHubStore(createDemoDataset()));
    const owned = delegated(store, "SP-8-b someone else's lane").task;
    const refreshes: RefreshCall[] = [];

    // A watcher with no seat in this workspace: neither the creator, nor the assignee, nor an
    // owner/admin. Before SP-8-b the flag was ignored and this spun until its TTL printing
    // nothing; the keyed read makes the refusal explicit.
    await expect(
      handleDelegationCommand(watchInput(
        store,
        { taskId: owned.id, pollSeconds: 5, ttlMinutes: 1 },
        refreshes,
        { actorId: UNSEATED_ACTOR }
      ))
    ).rejects.toMatchObject({
      message: expect.stringContaining("Actor may not read delegation state for this task:"),
      code: "workflow_task_forbidden",
      actorId: UNSEATED_ACTOR,
      taskId: owned.id
    });
  });
});

describe("a transient keyed read is a skipped tick, not a watch death (SP-8-b)", () => {
  /** Answer `unavailable` (the retryable point-read state) for the first N calls, then defer. */
  function unavailableForFirstReads(store: InMemoryHubStore, failures: number): { calls: number } {
    const counter = { calls: 0 };
    const original = store.readWorkflowTaskPoint.bind(store);
    Object.defineProperty(store, "readWorkflowTaskPoint", {
      configurable: true,
      value: async (input: Parameters<InMemoryHubStore["readWorkflowTaskPoint"]>[0]) => {
        counter.calls += 1;
        if (counter.calls <= failures) {
          return { state: "unavailable" as const, retryable: true, failure: "hydration timeout" };
        }
        return original(input);
      }
    });
    return counter;
  }

  it("skips an unavailable tick against last-known-good state instead of dying", async () => {
    const store = withAuthoritativePointReads(new InMemoryHubStore(createDemoDataset()));
    const task = delegated(store, "SP-8-b transient keyed tick").task;
    ask(store, task.id, "ship it?");
    // One whole tick's worth of attempts fails (TASK_POINT_RETRY_ATTEMPTS = 3), then it recovers.
    const reads = unavailableForFirstReads(store, 3);
    const notices: string[] = [];
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation((chunk: unknown) => {
      notices.push(String(chunk));
      return true;
    });
    const refreshes: RefreshCall[] = [];

    try {
      const promise = handleDelegationCommand(
        watchInput(store, { taskId: task.id, pollSeconds: 5, ttlMinutes: 5 }, refreshes)
      );
      await vi.advanceTimersByTimeAsync(30_000);
      const result = await promise as Record<string, unknown>;

      // The tick was skipped, announced, and answered from what the snapshot still held for
      // this task — exactly the contract the wide per-tick refresh already has.
      expect(notices.join("")).toMatch(/\[transient\] watch tick skipped \(1\/30\)/);
      expect(reads.calls).toBe(3);
      expect(result.reason).toBe("question");
    } finally {
      stderr.mockRestore();
    }
  });

  it("keeps a skipped tick scoped to the watched task, never widening to its siblings", async () => {
    const store = withAuthoritativePointReads(new InMemoryHubStore(createDemoDataset()));
    const watched = delegated(store, "SP-8-b skipped tick scope").task;
    const sibling = delegated(store, "SP-8-b skipped tick sibling").task;
    ask(store, sibling.id, "sibling question?");
    unavailableForFirstReads(store, 3);
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    const refreshes: RefreshCall[] = [];

    try {
      const promise = handleDelegationCommand(
        watchInput(store, { taskId: watched.id, pollSeconds: 5, ttlMinutes: 0.05 }, refreshes)
      );
      await vi.advanceTimersByTimeAsync(30_000);
      const result = await promise as Record<string, unknown>;

      // Falling back to the snapshot must not turn a single-task watch into an all-tasks one.
      expect(result.reason).toBe("timeout");
      expect(result.pendingQuestions).toEqual([]);
      // The next successful keyed tick clears the fallback marker.
      expect(result.degraded).toBeUndefined();
    } finally {
      stderr.mockRestore();
    }
  });

  it("propagates the failure instead of skipping when --noRetry is set", async () => {
    const store = withAuthoritativePointReads(new InMemoryHubStore(createDemoDataset()));
    const task = delegated(store, "SP-8-b no-retry keyed tick").task;
    ask(store, task.id, "ship it?");
    unavailableForFirstReads(store, Number.MAX_SAFE_INTEGER);
    const refreshes: RefreshCall[] = [];

    await expect(
      handleDelegationCommand(
        watchInput(store, { taskId: task.id, pollSeconds: 5, ttlMinutes: 5, noRetry: true }, refreshes)
      )
    ).rejects.toThrow(/store temporarily unavailable/);
  });
  it("stops at 30 failed keyed ticks even when every event refresh succeeds", async () => {
    const store = withAuthoritativePointReads(new InMemoryHubStore(createDemoDataset()));
    const task = delegated(store, "sustained keyed failure").task;
    const reads = unavailableForFirstReads(store, Number.MAX_SAFE_INTEGER);
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    const refreshes: RefreshCall[] = [];
    const outcome = handleDelegationCommand(watchInput(store,
      { taskId: task.id, pollSeconds: 1, ttlMinutes: 1 }, refreshes
    )).catch((error: unknown) => error);

    await vi.advanceTimersByTimeAsync(61_000);
    expect(await outcome).toEqual(expect.objectContaining({ message: expect.stringMatching(/store temporarily unavailable/) }));
    expect(reads.calls).toBe(90);
    expect(refreshes).toHaveLength(30);
    expect(stderr.mock.calls.map(([chunk]) => String(chunk)).join("")).toMatch(/watch tick skipped \(29\/30\)/);
  });

  it.each([true, false])("stops at 30 failed refresh ticks with keyed=%s", async (keyed) => {
    const store = withAuthoritativePointReads(new InMemoryHubStore(createDemoDataset()));
    const task = delegated(store, "sustained refresh failure").task;
    const reads = countKeyedTaskReads(store);
    vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    let refreshCalls = 0;
    const failure = new Error("event refresh timeout");
    const outcome = handleDelegationCommand(watchInput(store,
      { ...(keyed ? { taskId: task.id } : {}), pollSeconds: 1, ttlMinutes: 1 }, [],
      { refreshRuntimeStoreForPoll: async () => { if (++refreshCalls > 1) throw failure; } }
    )).catch((error: unknown) => error);

    await vi.advanceTimersByTimeAsync(61_000);
    expect(await outcome).toBe(failure);
    expect(refreshCalls).toBe(31);
    expect(reads.count).toBe(keyed ? 30 : 0);
  });

  it("counts simultaneous outages once per incomplete tick and resets after full recovery", async () => {
    const store = withAuthoritativePointReads(new InMemoryHubStore(createDemoDataset()));
    const task = delegated(store, "whole tick recovery").task;
    const original = store.readWorkflowTaskPoint.bind(store);
    let tick = 0;
    Object.defineProperty(store, "readWorkflowTaskPoint", {
      value: async (input: Parameters<InMemoryHubStore["readWorkflowTaskPoint"]>[0]) => {
        if (tick === 30) return original(input);
        return { state: "unavailable" as const, retryable: true, failure: "hydration timeout" };
      }
    });
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    const outcome = handleDelegationCommand(watchInput(store,
      { taskId: task.id, pollSeconds: 1, ttlMinutes: 2 }, [],
      { refreshRuntimeStoreForPoll: async () => {
        tick += 1;
        if (tick !== 1 && tick !== 30) throw new Error("event refresh timeout");
      } }
    )).catch((error: unknown) => error);

    await vi.advanceTimersByTimeAsync(121_000);
    expect(await outcome).toBeInstanceOf(Error);
    expect(tick).toBe(60);
    const notices = stderr.mock.calls.map(([chunk]) => String(chunk)).join("");
    expect(notices).toContain("watch tick skipped (1/30)");
    expect(notices).toContain("watch tick skipped (29/30)");
  });

  it.each(["timeout", "question"])("marks unavailable-key snapshot fallback degraded on %s", async (reason) => {
    const store = withAuthoritativePointReads(new InMemoryHubStore(createDemoDataset()));
    const task = delegated(store, "honest keyed fallback").task;
    if (reason === "question") {
      ask(store, task.id, "snapshot question?");
      stampHydrationDegrade(store, ["executionControl", "executionEvents"]);
    }
    unavailableForFirstReads(store, Number.MAX_SAFE_INTEGER);
    vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    const promise = handleDelegationCommand(watchInput(store,
      { taskId: task.id, pollSeconds: 1, ttlMinutes: 0.001 }, []
    ));
    await vi.advanceTimersByTimeAsync(1_000);
    const result = await promise as Record<string, unknown>;
    expect(result.reason).toBe(reason);
    expect(result.degraded).toEqual({
      facets: reason === "question" ? ["executionControl", "executionEvents"] : ["executionControl"],
      reason: "keyed_read_unavailable",
      retryHint: expect.stringMatching(/snapshot.*incomplete.*[Rr]etry/)
    });
  });
});

describe("task watch without --taskId keeps the workspace window (SP-8-b)", () => {
  it("takes no keyed read and refreshes on the default poll diet", async () => {
    const store = withAuthoritativePointReads(new InMemoryHubStore(createDemoDataset()));
    const task = delegated(store, "SP-8-b all-tasks watch").task;
    ask(store, task.id, "ship it?");
    const keyedReads = countKeyedTaskReads(store);
    const refreshes: RefreshCall[] = [];

    const result = await handleDelegationCommand(
      watchInput(store, { pollSeconds: 5, ttlMinutes: 1 }, refreshes)
    ) as Record<string, unknown>;

    expect(result.reason).toBe("question");
    expect(keyedReads.count).toBe(0);
    expect(refreshes.length).toBeGreaterThanOrEqual(1);
    // `undefined` sections = the module-level POLL_REFRESH_HYDRATION_OPTIONS diet, unchanged.
    for (const call of refreshes) expect(call.sections).toBeUndefined();
  });

  it("still sees every watched task", async () => {
    const store = withAuthoritativePointReads(new InMemoryHubStore(createDemoDataset()));
    const first = delegated(store, "SP-8-b lane one").task;
    const second = delegated(store, "SP-8-b lane two").task;
    ask(store, first.id, "one?");
    ask(store, second.id, "two?");
    const refreshes: RefreshCall[] = [];

    const result = await handleDelegationCommand(
      watchInput(store, { pollSeconds: 5, ttlMinutes: 1 }, refreshes)
    ) as Record<string, unknown>;

    expect((result.pendingQuestions as Array<{ body: string }>).map((message) => message.body).sort())
      .toEqual(["one?", "two?"]);
  });

  it("keeps the documented exit payload keys identical to the task-keyed shape", async () => {
    const store = withAuthoritativePointReads(new InMemoryHubStore(createDemoDataset()));
    const task = delegated(store, "SP-8-b payload shape").task;
    ask(store, task.id, "ship it?");
    const refreshes: RefreshCall[] = [];

    const wide = await handleDelegationCommand(
      watchInput(store, { pollSeconds: 5, ttlMinutes: 1 }, refreshes)
    ) as Record<string, unknown>;
    const keyed = await handleDelegationCommand(
      watchInput(store, { taskId: task.id, pollSeconds: 5, ttlMinutes: 1 }, refreshes)
    ) as Record<string, unknown>;

    expect(Object.keys(keyed).sort()).toEqual(Object.keys(wide).sort());
    expect(keyed.sinceSequence).toEqual(wide.sinceSequence);
  });
});

describe("task watch surfaces a degraded read instead of an empty-looking payload (SP-8-b)", () => {
  it("reports a degraded execution facet on the all-tasks watch", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const task = delegated(store, "SP-8-b degraded all-tasks").task;
    ask(store, task.id, "ship it?");
    stampHydrationDegrade(store, ["executionControl"]);
    const refreshes: RefreshCall[] = [];

    const result = await handleDelegationCommand(
      watchInput(store, { pollSeconds: 5, ttlMinutes: 1 }, refreshes)
    ) as Record<string, unknown>;

    expect(isRecord(result.degraded) ? result.degraded.facets : undefined).toEqual(["executionControl"]);
    expect(String(isRecord(result.degraded) ? result.degraded.retryHint : "")).toMatch(/--taskId/);
  });

  it("does NOT label a keyed watch degraded for the control window the key replaced", async () => {
    const store = withAuthoritativePointReads(new InMemoryHubStore(createDemoDataset()));
    const task = delegated(store, "SP-8-b keyed not degraded").task;
    ask(store, task.id, "ship it?");
    stampHydrationDegrade(store, ["executionControl"]);
    const refreshes: RefreshCall[] = [];

    const result = await handleDelegationCommand(
      watchInput(store, { taskId: task.id, pollSeconds: 5, ttlMinutes: 1 }, refreshes)
    ) as Record<string, unknown>;

    expect(result.reason).toBe("question");
    expect(result).not.toHaveProperty("degraded");
  });

  it("still labels a keyed watch degraded when the RUN-EVENT window failed", async () => {
    const store = withAuthoritativePointReads(new InMemoryHubStore(createDemoDataset()));
    const task = delegated(store, "SP-8-b keyed events degraded").task;
    ask(store, task.id, "ship it?");
    // newProgress / runBounds / the liveness projection all come from run_events, which the
    // keyed task read cannot serve — so this degradation is still the caller's business.
    stampHydrationDegrade(store, ["executionControl", "executionEvents"]);
    const refreshes: RefreshCall[] = [];

    const result = await handleDelegationCommand(
      watchInput(store, { taskId: task.id, pollSeconds: 5, ttlMinutes: 1 }, refreshes)
    ) as Record<string, unknown>;

    expect(isRecord(result.degraded) ? result.degraded.facets : undefined).toEqual(["executionEvents"]);
  });

  it("labels a keyed watch degraded on a store whose snapshot IS the read", async () => {
    // No keyed authority here, so the control window really did feed this answer.
    const store = new InMemoryHubStore(createDemoDataset());
    const task = delegated(store, "SP-8-b snapshot-served keyed watch").task;
    ask(store, task.id, "ship it?");
    stampHydrationDegrade(store, ["executionControl"]);
    const refreshes: RefreshCall[] = [];

    const result = await handleDelegationCommand(
      watchInput(store, { taskId: task.id, pollSeconds: 5, ttlMinutes: 1 }, refreshes)
    ) as Record<string, unknown>;

    expect(isRecord(result.degraded) ? result.degraded.facets : undefined).toEqual(["executionControl"]);
  });

  it("stays clean when nothing degraded", async () => {
    const store = withAuthoritativePointReads(new InMemoryHubStore(createDemoDataset()));
    const task = delegated(store, "SP-8-b healthy watch").task;
    ask(store, task.id, "ship it?");
    const refreshes: RefreshCall[] = [];

    const result = await handleDelegationCommand(
      watchInput(store, { taskId: task.id, pollSeconds: 5, ttlMinutes: 1 }, refreshes)
    ) as Record<string, unknown>;

    expect(result).not.toHaveProperty("degraded");
  });
});

describe("task watch cursor semantics are unchanged by the keyed read (SP-8-b)", () => {
  it("still rejects --sinceSequence without a runId", async () => {
    const store = withAuthoritativePointReads(new InMemoryHubStore(createDemoDataset()));
    const task = delegated(store, "SP-8-b sequence cursor").task;
    const refreshes: RefreshCall[] = [];

    await expect(
      handleDelegationCommand(
        watchInput(store, { taskId: task.id, sinceSequence: 3, pollSeconds: 5, ttlMinutes: 1 }, refreshes)
      )
    ).rejects.toThrow(/sinceSequence requires runId/);
  });

  it("still rejects a non-positive --ttlMinutes before any read", async () => {
    const store = withAuthoritativePointReads(new InMemoryHubStore(createDemoDataset()));
    const task = delegated(store, "SP-8-b ttl guard").task;
    const keyedReads = countKeyedTaskReads(store);
    const refreshes: RefreshCall[] = [];

    await expect(
      handleDelegationCommand(watchInput(store, { taskId: task.id, ttlMinutes: 0 }, refreshes))
    ).rejects.toThrow(/--ttlMinutes must be a positive number of minutes\./);
    expect(keyedReads.count).toBe(0);
    expect(refreshes).toEqual([]);
  });
});
