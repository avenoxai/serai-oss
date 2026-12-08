import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createDemoDataset, InMemoryHubStore } from "@serai/core";
import { handleDelegationCommand } from "../src/handlers/delegation.js";

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-09-05T00:00:00Z"));
  vi.stubEnv("SERAI_TASK_POINT_RETRY_BACKOFF_MS", "0");
  vi.spyOn(process.stderr, "write").mockImplementation(() => true);
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.useRealTimers();
});

describe("watch outage ceiling across independent read phases", () => {
  it.each(["keyed", "refresh-keyed", "refresh-wide"])("stops a sustained %s outage even when its other read phase succeeds", async (failurePhase) => {
    const store = new InMemoryHubStore(createDemoDataset());
    Object.defineProperty(store, "capabilities", { value: { ...store.capabilities, backendKind: "supabase" } });
    const scope = { workspaceId: "ws_demo", projectId: "proj_serai", actorId: "agent_codex" };
    const task = store.delegateTask({ ...scope, surface: "codex", instructions: "watch outage regression", assignedActorId: scope.actorId, assignedSurface: "codex" }).task;
    let failedReads = 0;
    if (failurePhase === "keyed") {
      vi.spyOn(store, "readWorkflowTaskPoint").mockImplementation(async () => {
        failedReads += 1;
        return { state: "unavailable", retryable: true, failure: "hydration timeout" };
      });
    }
    let refreshCalls = 0;
    const settled = handleDelegationCommand({
      command: "task:watch", runtimeStore: store, ...scope,
      flags: { ...(failurePhase !== "refresh-wide" ? { taskId: task.id } : {}), pollSeconds: 1, ttlMinutes: 2, checkinTimeoutMinutes: 10, silenceTimeoutMinutes: 10 },
      argv: ["task", "watch"], flushRuntimeStore: async () => {},
      refreshRuntimeStoreForPoll: async () => {
        refreshCalls += 1;
        if (failurePhase !== "keyed" && refreshCalls > 1) {
          failedReads += 1;
          throw new Error("hydration timeout");
        }
      }
    }).then(value => ({ value, error: undefined }), error => ({ value: undefined, error }));
    await vi.advanceTimersByTimeAsync(130_000);
    const outcome = await settled;
    expect(failedReads).toBeGreaterThanOrEqual(30);
    expect(outcome.error).toBeInstanceOf(Error);
    expect(String(outcome.error)).toMatch(/hydration timeout/);
    expect(outcome.value).toBeUndefined();
  });
  it.each(["keyed", "refresh"])("resets the %s outage count when that same phase recovers", async (failurePhase) => {
    const store = new InMemoryHubStore(createDemoDataset());
    Object.defineProperty(store, "capabilities", { value: { ...store.capabilities, backendKind: "supabase" } });
    const scope = { workspaceId: "ws_demo", projectId: "proj_serai", actorId: "agent_codex" };
    const task = store.delegateTask({ ...scope, surface: "codex", instructions: "watch recovery regression", assignedActorId: scope.actorId, assignedSurface: "codex" }).task;
    // Each burst is below the cap; their sum exceeds it. One successful read between
    // the bursts must reset only the phase that actually recovered.
    let refreshCalls = 0;
    let keyedCalls = 0;
    const original = store.readWorkflowTaskPoint.bind(store);
    vi.spyOn(store, "readWorkflowTaskPoint").mockImplementation(async (input) => {
      keyedCalls += 1;
      if (failurePhase === "keyed" && (keyedCalls <= 87 || (keyedCalls > 88 && keyedCalls <= 175))) {
        return { state: "unavailable", retryable: true, failure: "hydration timeout" };
      }
      return original(input);
    });
    const settled = handleDelegationCommand({
      command: "task:watch", runtimeStore: store, ...scope,
      flags: { taskId: task.id, pollSeconds: 1, ttlMinutes: 2, checkinTimeoutMinutes: 10, silenceTimeoutMinutes: 10 },
      argv: ["task", "watch"], flushRuntimeStore: async () => {},
      refreshRuntimeStoreForPoll: async () => {
        refreshCalls += 1;
        if (failurePhase === "refresh" && ((refreshCalls >= 2 && refreshCalls <= 30) || (refreshCalls >= 32 && refreshCalls <= 60))) {
          throw new Error("hydration timeout");
        }
      }
    }).then(value => ({ value, error: undefined }), error => ({ value: undefined, error }));
    await vi.advanceTimersByTimeAsync(130_000);
    const outcome = await settled;
    expect(outcome.error).toBeUndefined();
    expect(outcome.value).toMatchObject({ reason: "timeout" });
    expect(failurePhase === "keyed" ? keyedCalls : refreshCalls).toBeGreaterThan(failurePhase === "keyed" ? 175 : 60);
  });

  it.each([false, true])("caps alternating phase outages at 30 incomplete ticks; full recovery=%s", async (recover) => {
    const store = new InMemoryHubStore(createDemoDataset());
    Object.defineProperty(store, "capabilities", { value: { ...store.capabilities, backendKind: "supabase" } });
    const scope = { workspaceId: "ws_demo", projectId: "proj_serai", actorId: "agent_codex" };
    const task = store.delegateTask({ ...scope, surface: "codex", instructions: "alternating outage", assignedActorId: scope.actorId, assignedSurface: "codex" }).task;
    let tick = 0;
    const original = store.readWorkflowTaskPoint.bind(store);
    vi.spyOn(store, "readWorkflowTaskPoint").mockImplementation(async (input) => {
      if (tick % 2 === 1) return { state: "unavailable", retryable: true, failure: "hydration timeout" };
      return original(input);
    });
    const settled = handleDelegationCommand({
      command: "task:watch", runtimeStore: store, ...scope,
      flags: { taskId: task.id, pollSeconds: 1, ttlMinutes: 2, checkinTimeoutMinutes: 10, silenceTimeoutMinutes: 10 },
      argv: ["task", "watch"], flushRuntimeStore: async () => {},
      refreshRuntimeStoreForPoll: async () => {
        tick += 1;
        if (tick % 2 === 0 && !(recover && tick === 30)) throw new Error("hydration timeout");
      }
    }).then(value => ({ value, error: undefined }), error => ({ value: undefined, error }));
    await vi.advanceTimersByTimeAsync(130_000);
    const outcome = await settled;
    expect(outcome.error).toBeInstanceOf(Error);
    expect(String(outcome.error)).toMatch(/hydration timeout/);
    expect(tick).toBe(recover ? 60 : 30);
  });

});
