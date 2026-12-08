import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createDemoDataset, InMemoryHubStore } from "@serai/core";

import { handleDelegationCommand } from "../src/handlers/delegation.js";

const WS = "ws_demo";
const PROJECT = "proj_serai";
const ACTOR = "agent_codex";

beforeEach(() => {
  vi.stubEnv("SERAI_TASK_POINT_RETRY_BACKOFF_MS", "0");
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.useRealTimers();
  process.exitCode = undefined;
});

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === "object" && !Array.isArray(value));
}

function handlerInput(
  store: InMemoryHubStore,
  command: string,
  flags: Record<string, unknown>,
  overrides: Partial<Parameters<typeof handleDelegationCommand>[0]> = {}
) {
  return {
    command,
    flags,
    runtimeStore: store,
    workspaceId: WS,
    projectId: PROJECT,
    actorId: ACTOR,
    argv: ["node", "hub", command],
    flushRuntimeStore: async () => {},
    refreshRuntimeStoreForPoll: async () => {},
    ...overrides
  };
}

function delegated(store: InMemoryHubStore, instructions: string) {
  return store.delegateTask({
    workspaceId: WS,
    projectId: PROJECT,
    actorId: ACTOR,
    surface: "codex",
    instructions,
    assignedActorId: ACTOR,
    assignedSurface: "codex"
  });
}

/**
 * The Supabase topology, without Supabase: the real in-memory store answers every keyed point
 * read, but the store declares the backend kind whose point read outruns its own snapshot. That
 * is the exact shape the SP-8 poll decision keys on.
 */
function withAuthoritativePointReads(store: InMemoryHubStore): InMemoryHubStore {
  Object.defineProperty(store, "capabilities", {
    configurable: true,
    value: { ...store.capabilities, backendKind: "supabase" }
  });
  return store;
}

/**
 * The other half of the SP-8 decision: a store whose SNAPSHOT is the read. `jsonl` is the shape
 * that matters in practice — the dogfood store, whose point read scans the very dataset
 * `snapshot()` returns and which only folds a peer process's append in through the poll refresh.
 */
function withSnapshotServedReads(store: InMemoryHubStore, backendKind = "jsonl"): InMemoryHubStore {
  Object.defineProperty(store, "capabilities", {
    configurable: true,
    value: { ...store.capabilities, backendKind }
  });
  return store;
}

function stampHydrationDegrade(store: InMemoryHubStore, facets: string[], reason = "refresh_degraded"): void {
  Object.defineProperty(store, "lastHydrationDegrade", {
    configurable: true,
    value: { facets, reason, at: "2026-09-04T00:00:00.000Z", windowSaturated: [] }
  });
}

describe("task ask --wait polls with a keyed read instead of a workspace hydration (SP-8)", () => {
  it("never re-hydrates the workspace when the store's point read outruns its snapshot", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-09-04T00:00:00.000Z"));
    const store = withAuthoritativePointReads(new InMemoryHubStore(createDemoDataset()));
    const task = delegated(store, "SP-8 wait loop").task;
    let refreshCalls = 0;

    const promise = handleDelegationCommand(handlerInput(store, "task:ask", {
      taskId: task.id,
      question: "ship it?",
      defaultAnswer: "proceed",
      ttlMinutes: 1,
      pollSeconds: 5,
      surface: "codex",
      wait: true
    }, {
      refreshRuntimeStoreForPoll: async () => {
        refreshCalls += 1;
      }
    }));

    await vi.advanceTimersByTimeAsync(70_000);
    const result = await promise as Record<string, unknown>;

    expect(result.resolution).toBe("expired-with-default");
    expect(result.resolutionLegacy).toBe("timed_out_default");
    // The whole point: a poll tick costs one keyed delegation_messages row, not a kernel +
    // execution facet window per tick.
    expect(refreshCalls).toBe(0);
  });

  it("keeps refreshing when the snapshot IS the read, so a peer's answer still lands", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-09-04T00:00:00.000Z"));
    const store = new InMemoryHubStore(createDemoDataset());
    const task = delegated(store, "SP-8 snapshot-authoritative wait").task;
    let refreshCalls = 0;

    const promise = handleDelegationCommand(handlerInput(store, "task:ask", {
      taskId: task.id,
      question: "ship it?",
      defaultAnswer: "proceed",
      ttlMinutes: 1,
      pollSeconds: 5,
      surface: "codex",
      wait: true
    }, {
      refreshRuntimeStoreForPoll: async () => {
        refreshCalls += 1;
      }
    }));

    await vi.advanceTimersByTimeAsync(70_000);
    const result = await promise as Record<string, unknown>;

    expect(result.resolution).toBe("expired-with-default");
    expect(refreshCalls).toBeGreaterThan(0);
  });

  it("keeps refreshing a JSONL-shaped store, whose poll refresh is the only peer-write channel", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-09-04T00:00:00.000Z"));
    const store = withSnapshotServedReads(new InMemoryHubStore(createDemoDataset()));
    const task = delegated(store, "SP-8 jsonl wait").task;
    let refreshCalls = 0;

    const promise = handleDelegationCommand(handlerInput(store, "task:ask", {
      taskId: task.id,
      question: "ship it?",
      defaultAnswer: "proceed",
      ttlMinutes: 1,
      pollSeconds: 5,
      surface: "codex",
      wait: true
    }, {
      refreshRuntimeStoreForPoll: async () => {
        refreshCalls += 1;
      }
    }));

    await vi.advanceTimersByTimeAsync(70_000);
    const result = await promise as Record<string, unknown>;

    expect(result.resolution).toBe("expired-with-default");
    // On JSONL the refresh IS syncFromDisk: without it the keyed read re-scans a dataset that
    // never folds in the peer process's answer, and every wait times out to its default.
    expect(refreshCalls).toBeGreaterThan(0);
  });

  it("skips the refresh for a wrapper that declares its point reads authoritative", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-09-04T00:00:00.000Z"));
    // The mirror topology: snapshot() is a local file, the point read routes to the live
    // system of record. Declared explicitly rather than inferred from a backend kind.
    const store = withSnapshotServedReads(new InMemoryHubStore(createDemoDataset()), "mirror");
    Object.defineProperty(store, "delegationPointReadsAuthoritative", { configurable: true, value: true });
    const task = delegated(store, "SP-8 declared authority wait").task;
    let refreshCalls = 0;

    const promise = handleDelegationCommand(handlerInput(store, "task:ask", {
      taskId: task.id,
      question: "ship it?",
      defaultAnswer: "proceed",
      ttlMinutes: 1,
      pollSeconds: 5,
      surface: "codex",
      wait: true
    }, {
      refreshRuntimeStoreForPoll: async () => {
        refreshCalls += 1;
      }
    }));

    await vi.advanceTimersByTimeAsync(70_000);
    const result = await promise as Record<string, unknown>;

    expect(result.resolution).toBe("expired-with-default");
    expect(refreshCalls).toBe(0);
  });

  it("returns the TTL outcome on time even when each hydration takes longer than the whole TTL", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-09-04T00:00:00.000Z"));
    const store = new InMemoryHubStore(createDemoDataset());
    const task = delegated(store, "SP-8 slow hydration").task;
    let refreshCalls = 0;

    const promise = handleDelegationCommand(handlerInput(store, "task:ask", {
      taskId: task.id,
      question: "ship it?",
      defaultAnswer: "proceed",
      ttlMinutes: 1,
      pollSeconds: 30,
      surface: "codex",
      wait: true
    }, {
      // A saturated hub: every hydration burns 90s — longer than the 60s TTL this verb promised.
      refreshRuntimeStoreForPoll: async () => {
        refreshCalls += 1;
        await new Promise<void>((resolve) => setTimeout(resolve, 90_000));
      }
    }));

    await vi.advanceTimersByTimeAsync(200_000);
    const result = await promise as Record<string, unknown>;

    expect(result.resolution).toBe("expired-with-default");
    // Exactly one hydration started before the deadline; the lapsed-TTL tick refuses to spend
    // the promise inside another one.
    expect(refreshCalls).toBe(1);
    // The TTL is a contract: the wait returns AT the deadline (60s + one poll-scheduling slack),
    // not after the 90s hydration it was waiting on finally answers.
    expect(Number(result.waitedMs)).toBeGreaterThanOrEqual(60_000);
    expect(Number(result.waitedMs)).toBeLessThanOrEqual(62_000);
  });

  it("still resolves to a peer answer that arrives before the TTL", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-09-04T00:00:00.000Z"));
    const store = withAuthoritativePointReads(new InMemoryHubStore(createDemoDataset()));
    const task = delegated(store, "SP-8 answered before ttl").task;

    const promise = handleDelegationCommand(handlerInput(store, "task:ask", {
      taskId: task.id,
      question: "ship it?",
      defaultAnswer: "proceed",
      ttlMinutes: 5,
      pollSeconds: 5,
      surface: "codex",
      wait: true
    }));

    await vi.advanceTimersByTimeAsync(6_000);
    const pending = store.snapshot().delegationMessages.filter((message) => message.taskId === task.id);
    expect(pending).toHaveLength(1);
    store.answerDelegationQuestion({
      workspaceId: WS,
      projectId: PROJECT,
      actorId: ACTOR,
      surface: "codex",
      messageId: pending[0]!.id,
      answer: "yes, ship",
      // Solo-owner fixture: the separation-of-duties rule is a real hub invariant, so the
      // explicit owner override is how a single-seat workspace resolves its own question.
      ownerOverride: true
    });
    await vi.advanceTimersByTimeAsync(20_000);

    const result = await promise as Record<string, unknown>;
    expect(result.resolution).toBe("answered");
    expect(isRecord(result.message) ? result.message.answer : undefined).toBe("yes, ship");
  });
});

describe("task messages reports a degraded hydration instead of silent emptiness (SP-8)", () => {
  it("surfaces degraded + retryHint on the workspace-window read", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    stampHydrationDegrade(store, ["executionControl"]);

    const result = await handleDelegationCommand(handlerInput(store, "task:messages", {})) as Record<string, unknown>;

    expect(Array.isArray(result.messages)).toBe(true);
    const degraded = result.degraded;
    expect(isRecord(degraded)).toBe(true);
    expect(isRecord(degraded) ? degraded.reason : undefined).toBe("refresh_degraded");
    expect(isRecord(degraded) ? degraded.facets : undefined).toEqual(["executionControl"]);
    expect(String(isRecord(degraded) ? degraded.retryHint : "")).toMatch(/--taskId/);
  });

  it("reports every degraded execution-family facet the read depends on", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    stampHydrationDegrade(store, ["execution", "executionEvents", "documents"], "store_hydration_failed");

    const result = await handleDelegationCommand(handlerInput(store, "task:messages", {})) as Record<string, unknown>;

    const degraded = result.degraded;
    expect(isRecord(degraded) ? degraded.facets : undefined).toEqual(["execution", "executionEvents"]);
    expect(isRecord(degraded) ? degraded.reason : undefined).toBe("store_hydration_failed");
  });

  it("still labels a task-keyed read degraded when the snapshot itself was the read", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const task = delegated(store, "SP-8 keyed messages read").task;
    store.askDelegationQuestion({
      workspaceId: WS,
      projectId: PROJECT,
      actorId: ACTOR,
      surface: "codex",
      taskId: task.id,
      body: "keyed?",
      proposedDefault: "proceed"
    });

    const result = await handleDelegationCommand(
      handlerInput(store, "task:messages", { taskId: task.id }, { degradedFacets: ["executionControl"] })
    ) as Record<string, unknown>;

    expect((result.messages as unknown[]).length).toBe(1);
    expect(isRecord(result.degraded) ? result.degraded.facets : undefined).toEqual(["executionControl"]);
    // The snapshot really did feed this answer, so both honesty stamps agree.
    expect(result.resultConfidence).toBe("degraded");
  });

  it("does NOT label a keyed read degraded when the point read outran the snapshot", async () => {
    // The keyed path never touched the execution window, so a facet that failed to hydrate says
    // nothing about this answer — claiming otherwise is noise, the mirror image of SP-8.
    const store = withAuthoritativePointReads(new InMemoryHubStore(createDemoDataset()));
    const task = delegated(store, "SP-8 authoritative keyed read").task;
    store.askDelegationQuestion({
      workspaceId: WS,
      projectId: PROJECT,
      actorId: ACTOR,
      surface: "codex",
      taskId: task.id,
      body: "authoritative?",
      proposedDefault: "proceed"
    });
    stampHydrationDegrade(store, ["executionControl"]);

    const result = await handleDelegationCommand(
      handlerInput(store, "task:messages", { taskId: task.id }, { degradedFacets: ["executionControl"] })
    ) as Record<string, unknown>;

    expect((result.messages as unknown[]).length).toBe(1);
    expect(result).not.toHaveProperty("degraded");
    // ...and not the other honesty stamp either: a payload that says "degraded" in one field
    // while deliberately withholding the explanation in the other answers the same question
    // twice, in opposite directions.
    expect(result).not.toHaveProperty("resultConfidence");
  });

  it("stays clean when nothing degraded: no degraded key on a healthy read", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const task = delegated(store, "SP-8 healthy messages read").task;

    const result = await handleDelegationCommand(
      handlerInput(store, "task:messages", { taskId: task.id })
    ) as Record<string, unknown>;

    expect(result).not.toHaveProperty("degraded");
    expect(result.messages).toEqual([]);
  });

  it("ignores a degraded facet the delegation read does not depend on", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    stampHydrationDegrade(store, ["documents", "skills"]);

    const result = await handleDelegationCommand(handlerInput(store, "task:messages", {})) as Record<string, unknown>;

    expect(result).not.toHaveProperty("degraded");
  });
});
