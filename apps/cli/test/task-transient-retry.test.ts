import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  createDemoDataset,
  InMemoryHubStore,
  isStoreTemporarilyUnavailableError,
  type PointOpResult,
  type TaskStatusPointValue,
  type TaskNotePointValue,
  type TaskWritePointValue
} from "@serai/core";
import { asCliProblem } from "../src/cli-problem.js";
import { handleDelegationCommand } from "../src/handlers/delegation.js";

const WS = "ws_demo";
const PROJECT = "proj_serai";
const ACTOR = "agent_codex";
const MISSING_TASK = "00000000-0000-4000-8000-00000000dead";

beforeEach(() => {
  // Instant retries: the backoff path itself is pinned deterministically in the fake-timer test.
  vi.stubEnv("SERAI_TASK_POINT_RETRY_BACKOFF_MS", "0");
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.useRealTimers();
  process.exitCode = undefined;
});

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

function serveStaleMirrorSnapshot(store: InMemoryHubStore): void {
  const staleSnapshot = createDemoDataset();
  Object.defineProperty(store, "capabilities", {
    value: { ...store.capabilities, backendKind: "mirror" }
  });
  store.snapshot = () => staleSnapshot;
}

const transientUnavailable = <T>(): PointOpResult<T> => ({
  state: "unavailable",
  committed: false,
  retryable: true,
  failure: "Task data timed out. No result was returned; retry once, then run 'hub doctor' if it persists. TimeoutError"
});

/**
 * Failure-injecting proxy at the store-port seam: the REAL in-memory store handles every call,
 * except the named point op fails transiently for the first `failures` invocations. No core
 * internals are mocked — only the port a saturated Supabase backend would degrade.
 */
function injectTransientPointFailures<K extends "readWorkflowTaskPoint" | "claimWorkflowTaskPoint" | "completeWorkflowTaskPoint">(
  store: InMemoryHubStore,
  method: K,
  failures: number
): () => number {
  let calls = 0;
  const original = (store[method] as (input: unknown) => Promise<unknown>).bind(store);
  (store as unknown as Record<K, unknown>)[method] = async (input: unknown) => {
    calls += 1;
    if (calls <= failures) return transientUnavailable();
    return original(input);
  };
  return () => calls;
}

describe("task-status transient retry (5eac01df family)", () => {
  it("retries a transient point-read failure and returns the recovered task", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const task = delegated(store, "Survive a transient status read.").task;
    const calls = injectTransientPointFailures(store, "readWorkflowTaskPoint", 2);

    const result = await handleDelegationCommand(handlerInput(store, "task-status", {
      taskId: task.id,
      json: true,
      surface: "codex"
    })) as PointOpResult<TaskStatusPointValue>;

    expect(calls()).toBe(3);
    expect(result).toMatchObject({ state: "found" });
    expect(result.value?.task.id).toBe(task.id);
    expect(process.exitCode).toBeUndefined();
  });

  it("exhausts retries into the honest retryable envelope — never not-found", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const task = delegated(store, "Exhaust the status retries.").task;
    const calls = injectTransientPointFailures(store, "readWorkflowTaskPoint", Number.POSITIVE_INFINITY);

    const result = await handleDelegationCommand(handlerInput(store, "task-status", {
      taskId: task.id,
      json: true,
      surface: "codex"
    })) as PointOpResult<TaskStatusPointValue>;

    expect(calls()).toBe(3);
    expect(result).toMatchObject({ state: "unavailable", retryable: true });
    expect(result.failure).not.toMatch(/not found/i);
    expect(process.exitCode).toBe(1);
  });

  it("does NOT retry an authoritative absence (genuine not-found untouched)", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    let calls = 0;
    const original = store.readWorkflowTaskPoint.bind(store);
    store.readWorkflowTaskPoint = async (input) => {
      calls += 1;
      return original(input);
    };

    const result = await handleDelegationCommand(handlerInput(store, "task-status", {
      taskId: MISSING_TASK,
      json: true,
      surface: "codex"
    })) as PointOpResult<TaskStatusPointValue> & { failure?: string };

    expect(calls).toBe(1);
    expect(result.state).toBe("absent");
    expect(result.retryable).toBe(false);
    expect(process.exitCode).toBe(1);
  });

  it("honors --noRetry as a single attempt", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const task = delegated(store, "Fail fast on request.").task;
    const calls = injectTransientPointFailures(store, "readWorkflowTaskPoint", Number.POSITIVE_INFINITY);

    const result = await handleDelegationCommand(handlerInput(store, "task-status", {
      taskId: task.id,
      json: true,
      noRetry: true,
      surface: "codex"
    })) as PointOpResult<TaskStatusPointValue>;

    expect(calls()).toBe(1);
    expect(result.state).toBe("unavailable");
  });

  it("waits the configured backoff between attempts (deterministic time)", async () => {
    vi.stubEnv("SERAI_TASK_POINT_RETRY_BACKOFF_MS", "10000");
    vi.useFakeTimers();
    const store = new InMemoryHubStore(createDemoDataset());
    const task = delegated(store, "Backoff engages between attempts.").task;
    const calls = injectTransientPointFailures(store, "readWorkflowTaskPoint", 1);

    const pending = handleDelegationCommand(handlerInput(store, "task-status", {
      taskId: task.id,
      json: true,
      surface: "codex"
    }));
    await vi.advanceTimersByTimeAsync(0);
    expect(calls()).toBe(1);
    // First delay ∈ [10000, 20000) — one exponential base plus bounded full jitter.
    await vi.advanceTimersByTimeAsync(9_999);
    expect(calls()).toBe(1);
    await vi.advanceTimersByTimeAsync(10_001);
    expect(calls()).toBe(2);
    await expect(pending).resolves.toMatchObject({ state: "found" });
  });
});

describe("task-claim transient retry (0d07d103)", () => {
  it("retries a load-phase transient and commits the claim", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const task = delegated(store, "Claim through a transient blip.").task;
    const calls = injectTransientPointFailures(store, "claimWorkflowTaskPoint", 1);

    const result = await handleDelegationCommand(handlerInput(store, "task-claim", {
      taskId: task.id,
      json: true,
      surface: "codex"
    })) as PointOpResult<TaskWritePointValue>;

    expect(calls()).toBe(2);
    expect(result).toMatchObject({ state: "found", committed: true });
    expect(result.value?.task.status).toBe("running");
    expect(result.value?.task.claimToken).toBeTruthy();
  });

  it("never replays a write-ambiguous claim (commit state unknown)", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const task = delegated(store, "Ambiguous claim outcome.").task;
    let calls = 0;
    store.claimWorkflowTaskPoint = async () => {
      calls += 1;
      return {
        state: "unavailable",
        retryable: true,
        failure: "Task data timed out after the write was sent. Whether it committed is unknown; retry with the same idempotency key."
      };
    };

    const result = await handleDelegationCommand(handlerInput(store, "task-claim", {
      taskId: task.id,
      json: true,
      surface: "codex"
    })) as PointOpResult<TaskWritePointValue>;

    expect(calls).toBe(1);
    expect(result).toMatchObject({ state: "unavailable", retryable: true });
    expect(result.failure).toMatch(/whether it committed is unknown/i);
  });
});

describe("task-complete idempotent ambiguity recovery", () => {
  it("supplies no key by default and points at the keyless, convergent replay", async () => {
    // A caller key must be caller-SUPPLIED: minting one per process would replace the task-scoped
    // terminal receipt key with a fresh key on every attempt (see the two-process replay below).
    const store = new InMemoryHubStore(createDemoDataset());
    const task = delegated(store, "Expose task-complete's replay guidance.").task;
    let capturedKey: string | undefined;
    let sawKeyProperty = false;
    let calls = 0;
    store.completeWorkflowTaskPoint = async (input) => {
      calls += 1;
      sawKeyProperty = "idempotencyKey" in input && input.idempotencyKey !== undefined;
      capturedKey = input.idempotencyKey;
      return {
        state: "unavailable",
        retryable: true,
        failure: "Task data timed out after the write was sent. Whether it committed is unknown; retry with the same idempotency key. TimeoutError"
      };
    };

    const result = await handleDelegationCommand(handlerInput(store, "task-complete", {
      taskId: task.id,
      input: JSON.stringify({ summary: "done" }),
      json: true,
      surface: "codex"
    })) as PointOpResult<TaskWritePointValue>;

    expect(calls).toBe(1);
    expect(sawKeyProperty).toBe(false);
    expect(capturedKey).toBeUndefined();
    expect(result.state).toBe("unavailable");
    expect(result.retryable).toBe(true);
    // No key the store never saw is advertised back to the operator.
    expect(result.idempotencyKey).toBeUndefined();
    expect(result.retryWith).toBeUndefined();
    expect(result.failure).toContain("re-run the same 'hub task-complete' for this task");
    expect(result.failure).toContain("TimeoutError");
    expect(process.exitCode).toBe(1);
  });

  it("converges on ONE terminal receipt when a keyless completion is replayed after a receipt-only failure", async () => {
    // BLOCKING-1 regression, at the surface the defect lived on: two SEPARATE `hub task-complete`
    // invocations with no --idempotencyKey, the first losing its task mutation after the terminal
    // receipt landed. A per-process key mints a second terminal receipt here.
    const store = new InMemoryHubStore(createDemoDataset());
    const task = delegated(store, "Replay a keyless completion across two processes.").task;
    const originalAppendWorkflowTask = store.appendWorkflowTask.bind(store);
    let rejectFirstTerminalMutation = true;
    store.appendWorkflowTask = (candidate) => {
      if (rejectFirstTerminalMutation && candidate.id === task.id && candidate.status === "succeeded") {
        rejectFirstTerminalMutation = false;
        throw new Error("write failed: staged task mutation failure after terminal receipt append");
      }
      return originalAppendWorkflowTask(candidate);
    };
    const terminalReceipts = () => store.snapshot().receipts.filter(
      (receipt) =>
        receipt.toolName === "hub_complete_workflow_task"
        && (receipt.metadata as { taskId?: string } | undefined)?.taskId === task.id
    );
    const complete = () => handleDelegationCommand(handlerInput(store, "task-complete", {
      taskId: task.id,
      input: JSON.stringify({ summary: "done" }),
      json: true,
      surface: "codex"
    })) as Promise<PointOpResult<TaskWritePointValue>>;

    const ambiguous = await complete();
    expect(ambiguous.state).toBe("unavailable");
    expect(terminalReceipts()).toHaveLength(1);
    expect(store.snapshot().workflowTasks.find((item) => item.id === task.id)?.status).not.toBe("succeeded");

    const replayed = await complete();

    expect(replayed.state).toBe("found");
    expect(terminalReceipts()).toHaveLength(1);
    expect(replayed.value?.task.status).toBe("succeeded");
    expect(replayed.value?.task.resultReceiptId).toBe(terminalReceipts()[0]?.id);
  });

  it("passes a caller-supplied completion key through unchanged", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const task = delegated(store, "Preserve task-complete's caller key.").task;
    let capturedKey: string | undefined;
    store.completeWorkflowTaskPoint = async (input) => {
      capturedKey = input.idempotencyKey;
      return {
        state: "unavailable",
        retryable: true,
        failure: "Task data timed out after the write was sent. Whether it committed is unknown."
      };
    };

    const result = await handleDelegationCommand(handlerInput(store, "task-complete", {
      taskId: task.id,
      input: JSON.stringify({ summary: "done" }),
      idempotencyKey: "caller-complete-key-01",
      json: true,
      surface: "codex"
    })) as PointOpResult<TaskWritePointValue>;

    expect(capturedKey).toBe("caller-complete-key-01");
    expect(result).toMatchObject({
      idempotencyKey: "caller-complete-key-01",
      retryWith: "--idempotencyKey caller-complete-key-01"
    });
  });

  it("keeps one reused caller key from collapsing two tasks onto one terminal receipt", async () => {
    // BLOCKING-2 regression at the CLI surface: the same --idempotencyKey used for two different
    // tasks must still produce two distinct terminal receipts, each attributed to its own task.
    const store = new InMemoryHubStore(createDemoDataset());
    const taskA = delegated(store, "First task sharing a caller key.").task;
    const taskB = delegated(store, "Second task sharing a caller key.").task;
    const complete = (taskId: string) => handleDelegationCommand(handlerInput(store, "task-complete", {
      taskId,
      input: JSON.stringify({ summary: "done" }),
      idempotencyKey: "shared-caller-key-01",
      json: true,
      surface: "codex"
    })) as Promise<PointOpResult<TaskWritePointValue>>;

    const completedA = await complete(taskA.id);
    const completedB = await complete(taskB.id);

    expect(completedA.value?.task.status).toBe("succeeded");
    expect(completedB.value?.task.status).toBe("succeeded");
    const receiptA = completedA.value?.task.resultReceiptId;
    const receiptB = completedB.value?.task.resultReceiptId;
    expect(receiptA).toBeDefined();
    expect(receiptB).toBeDefined();
    expect(receiptB).not.toBe(receiptA);
    const byId = (id?: string) => store.snapshot().receipts.find((receipt) => receipt.id === id);
    expect((byId(receiptA)?.metadata as { taskId?: string } | undefined)?.taskId).toBe(taskA.id);
    expect((byId(receiptB)?.metadata as { taskId?: string } | undefined)?.taskId).toBe(taskB.id);
    // The echoed key stays the CALLER's key — the task/verb namespacing is a storage concern.
    expect(completedB.idempotencyKey).toBe("shared-caller-key-01");
  });
});

describe("task-claim ambiguous-write replay guidance (G040)", () => {
  const ambiguousClaim = <T>(): PointOpResult<T> => ({
    state: "unavailable",
    retryable: true,
    failure: "Task data timed out after the write was sent. Whether it committed is unknown; retry with the same idempotency key. TimeoutError"
  });

  it("names the keyless task-claim replay instead of an idempotency key it never returns", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const task = delegated(store, "Expose task-claim's replay guidance.").task;
    store.claimWorkflowTaskPoint = async () => ambiguousClaim();

    const result = await handleDelegationCommand(handlerInput(store, "task-claim", {
      taskId: task.id,
      json: true,
      surface: "codex"
    })) as PointOpResult<TaskWritePointValue>;

    expect(result.state).toBe("unavailable");
    // The generic core text advertises a key this verb never mints or echoes.
    expect(result.failure).not.toContain("retry with the same idempotency key");
    expect(result.failure).toContain("re-run the same 'hub task-claim' for this task");
    // The transport detail must survive the rewrite.
    expect(result.failure).toContain("TimeoutError");
    expect(result.idempotencyKey).toBeUndefined();
    expect(result.retryWith).toBeUndefined();
    expect(result.retryCommand).toContain("hub task-claim");
    expect(result.retryCommand).toContain(task.id);
    expect(result.retryCommand).toContain(`--workspace ${WS}`);
    expect(result.retryCommand).toContain(`--project ${PROJECT}`);
    expect(result.retryCommand).toContain("--json");
  });

  it("emits the retry command with no --project when the claim is workspace-global", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const task = delegated(store, "Workspace-global ambiguous claim.").task;
    store.claimWorkflowTaskPoint = async () => ambiguousClaim();

    const result = await handleDelegationCommand(handlerInput(
      store,
      "task-claim",
      { taskId: task.id, json: true, surface: "codex" },
      { projectId: undefined }
    )) as PointOpResult<TaskWritePointValue>;

    expect(result.retryCommand).toContain("hub task-claim");
    expect(result.retryCommand).not.toContain("--project");
  });

  it("leaves a committed claim untouched — guidance is only for the ambiguous write", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const task = delegated(store, "Committed claim keeps its envelope.").task;

    const result = await handleDelegationCommand(handlerInput(store, "task-claim", {
      taskId: task.id,
      json: true,
      surface: "codex"
    })) as PointOpResult<TaskWritePointValue>;

    expect(result).toMatchObject({ state: "found", committed: true });
    expect(result.retryCommand).toBeUndefined();
    expect(result.value?.task.claimToken).toBeTruthy();
  });

  it("leaves a non-ambiguous unavailable claim's failure text unrewritten", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const task = delegated(store, "Plain read timeout on claim.").task;
    store.claimWorkflowTaskPoint = async () => ({
      state: "unavailable",
      committed: false,
      retryable: true,
      failure: "Task data timed out. No result was returned; retry once, then run 'hub doctor' if it persists."
    });

    const result = await handleDelegationCommand(handlerInput(store, "task-claim", {
      taskId: task.id,
      json: true,
      surface: "codex"
    })) as PointOpResult<TaskWritePointValue>;

    expect(result.failure).toBe(
      "Task data timed out. No result was returned; retry once, then run 'hub doctor' if it persists."
    );
    expect(result.retryCommand).toBeUndefined();
  });
});

describe("task:note idempotency disclosure (702d52e3)", () => {
  it("returns the generated key with a committed note", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const task = delegated(store, "Expose the generated progress-note key.").task;

    const result = await handleDelegationCommand(handlerInput(store, "task:note", {
      taskId: task.id,
      note: "checkpoint",
      json: true,
      surface: "codex"
    })) as PointOpResult<TaskNotePointValue>;

    expect(result).toMatchObject({ state: "found", committed: true });
    expect(result.idempotencyKey).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i);
  });

  it("returns the generated key when the write outcome is ambiguous", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const task = delegated(store, "Expose the key after an ambiguous progress note.").task;
    let calls = 0;
    store.noteDelegationProgressPoint = async (input) => {
      calls += 1;
      return {
        state: "unavailable",
        retryable: true,
        failure: "Task data timed out after the write was sent. Whether it committed is unknown.",
        idempotencyKey: input.idempotencyKey
      };
    };

    const result = await handleDelegationCommand(handlerInput(store, "task:note", {
      taskId: task.id,
      note: "ambiguous checkpoint",
      json: true,
      surface: "codex"
    })) as PointOpResult<TaskNotePointValue>;

    expect(calls).toBe(1);
    expect(result).toMatchObject({ state: "unavailable", retryable: true });
    expect(result.idempotencyKey).toMatch(/^[0-9a-f-]{36}$/i);
    expect(result.retryCommand).toBe(
      `hub task note --taskId ${task.id} --workspace ${WS} --project ${PROJECT} --surface codex --note 'ambiguous checkpoint' --idempotencyKey ${result.idempotencyKey} --json`
    );
    expect(process.exitCode).toBe(1);
  });

  it("preserves an explicit key", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const task = delegated(store, "Preserve the caller's progress-note key.").task;

    const result = await handleDelegationCommand(handlerInput(store, "task:note", {
      taskId: task.id,
      note: "keyed checkpoint",
      idempotencyKey: "note-key-01",
      json: true,
      surface: "codex"
    })) as PointOpResult<TaskNotePointValue>;

    expect(result.idempotencyKey).toBe("note-key-01");
  });
});

describe("task:brief / task:messages / lane:status snapshot-miss arbitration (5eac01df)", () => {
  it("task:brief falls back to the keyed point read when the snapshot missed a LIVE task", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const task = delegated(store, "Brief a task the snapshot lost.").task;
    serveStaleMirrorSnapshot(store);

    const result = await handleDelegationCommand(handlerInput(store, "task:brief", {
      taskId: task.id,
      surface: "codex"
    })) as { taskId: string; brief?: string };

    expect(result.taskId).toBe(task.id);
    expect(String(result.brief)).toContain(task.id);
  });

  it("task:brief throws the honest retryable error when the keyed read stays unavailable", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const task = delegated(store, "Brief under persistent saturation.").task;
    serveStaleMirrorSnapshot(store);
    const calls = injectTransientPointFailures(store, "readWorkflowTaskPoint", Number.POSITIVE_INFINITY);

    let thrown: unknown;
    try {
      await handleDelegationCommand(handlerInput(store, "task:brief", { taskId: task.id, surface: "codex" }));
    } catch (error) {
      thrown = error;
    }
    expect(calls()).toBe(3);
    expect(isStoreTemporarilyUnavailableError(thrown)).toBe(true);
    expect((thrown as Error).message).toMatch(/^store temporarily unavailable \(hydration timeout\)/);
    expect((thrown as Error).message).not.toMatch(/not found/i);
  });

  it("task:brief keeps a genuine miss as not-found in scope", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    await expect(
      handleDelegationCommand(handlerInput(store, "task:brief", { taskId: MISSING_TASK, surface: "codex" }))
    ).rejects.toThrow(/not found in scope/);
  });

  it("task:messages arbitrates a snapshot miss through the keyed read and lists the dialogue", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const task = delegated(store, "Messages for a snapshot-missed task.").task;
    store.askDelegationQuestion({
      workspaceId: WS,
      projectId: PROJECT,
      actorId: ACTOR,
      surface: "codex",
      taskId: task.id,
      body: "Which port?"
    });
    serveStaleMirrorSnapshot(store);

    const result = await handleDelegationCommand(handlerInput(store, "task:messages", {
      taskId: task.id,
      surface: "codex"
    })) as { messages: Array<{ taskId: string }> };

    expect(result.messages.length).toBeGreaterThan(0);
    expect(result.messages.every((message) => message.taskId === task.id)).toBe(true);
  });

  it("task:messages surfaces the honest retryable error instead of a false not-found", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const task = delegated(store, "Messages under persistent saturation.").task;
    serveStaleMirrorSnapshot(store);
    injectTransientPointFailures(store, "readWorkflowTaskPoint", Number.POSITIVE_INFINITY);

    let thrown: unknown;
    try {
      await handleDelegationCommand(handlerInput(store, "task:messages", { taskId: task.id, surface: "codex" }));
    } catch (error) {
      thrown = error;
    }
    expect(isStoreTemporarilyUnavailableError(thrown)).toBe(true);
  });

  it("lane:status arbitrates a snapshot miss through the keyed read", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const task = delegated(store, "Lane status for a snapshot-missed task.").task;
    store.readWorkflowTask = () => undefined;

    const result = await handleDelegationCommand(handlerInput(store, "lane:status", {
      taskId: task.id,
      surface: "codex"
    })) as { task?: { id: string } };

    expect(result.task?.id).toBe(task.id);
  });
});

describe("task:ask delivery retry (8c76aa4c)", () => {
  it("retries a transient flush and delivers the question exactly once", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const task = delegated(store, "Ask through a transient flush failure.").task;
    let flushes = 0;
    let refreshes = 0;

    const result = await handleDelegationCommand(handlerInput(store, "task:ask", {
      taskId: task.id,
      question: "Which schema version?",
      surface: "codex"
    }, {
      flushRuntimeStore: async () => {
        flushes += 1;
        if (flushes === 1) throw new Error("fetch failed");
      },
      refreshRuntimeStoreForPoll: async () => {
        refreshes += 1;
      }
    })) as { message: { id: string; body: string } };

    expect(result.message.body).toBe("Which schema version?");
    expect(flushes).toBe(2);
    // The retry re-hydrates before replaying so the idempotent re-post sees durable state.
    expect(refreshes).toBe(1);
    const persisted = store.snapshot().delegationMessages.filter((message) => message.taskId === task.id);
    expect(persisted).toHaveLength(1);
    expect(persisted[0]?.id).toBe(result.message.id);
  });

  it("propagates a non-transient flush failure without replaying", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const task = delegated(store, "Ask with a permanent flush failure.").task;
    let flushes = 0;

    await expect(handleDelegationCommand(handlerInput(store, "task:ask", {
      taskId: task.id,
      question: "Which schema version?",
      surface: "codex"
    }, {
      flushRuntimeStore: async () => {
        flushes += 1;
        throw new Error("permission denied for table delegation_messages");
      }
    }))).rejects.toThrow(/permission denied/);
    expect(flushes).toBe(1);
  });

  it("honors an explicit idempotency key across the internal replay", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const task = delegated(store, "Ask keyed for replay.").task;
    let flushes = 0;

    const result = await handleDelegationCommand(handlerInput(store, "task:ask", {
      taskId: task.id,
      question: "Keyed question?",
      idempotencyKey: "ask-key-01",
      surface: "codex"
    }, {
      flushRuntimeStore: async () => {
        flushes += 1;
        if (flushes < 3) throw new Error("TimeoutError: flush timed out");
      }
    })) as { message: { id: string }; existing?: boolean };

    expect(flushes).toBe(3);
    const persisted = store.snapshot().delegationMessages.filter((message) => message.taskId === task.id);
    expect(persisted).toHaveLength(1);
    expect(persisted[0]?.metadata?.idempotencyKey).toBe("ask-key-01");
    expect(result.message.id).toBe(persisted[0]?.id);
  });
});

describe("a task miss or refusal never lets the caller's id pick the verdict", () => {
  const OUTAGE_SHAPED = ["task-503", "task-timeout", "service unavailable"];

  it.each(OUTAGE_SHAPED)("answers an unknown lane status task %s as a non-retryable not-found", async (missing) => {
    const store = new InMemoryHubStore(createDemoDataset());
    const thrown = await handleDelegationCommand(handlerInput(store, "lane:status", { taskId: missing }))
      .then(() => undefined, (error: unknown) => error);
    expect(asCliProblem(thrown)).toMatchObject({ code: "workflow_task_not_found", taskId: missing, retryable: false });
  });

  it("answers a read refusal for an outage-shaped actor id as non-retryable", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const task = delegated(store, "Owned by someone else.").task;
    const thrown = await handleDelegationCommand(
      handlerInput(store, "lane:status", { taskId: task.id }, { actorId: "actor-503" })
    ).then(() => undefined, (error: unknown) => error);
    expect(asCliProblem(thrown)).toMatchObject({ code: "workflow_task_forbidden", retryable: false });
  });
});
