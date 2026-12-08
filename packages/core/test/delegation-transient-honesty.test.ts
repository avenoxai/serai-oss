import { describe, expect, it, vi } from "vitest";

import { createDemoDataset } from "../src/fixtures.js";
import { InMemoryHubStore } from "../src/store.js";
import {
  executionReadDegradedFacet,
  setDatasetHydrationDiagnostics,
  transientHydrationRetryOptionsForOperation
} from "../src/store/hydration.js";
import { isStoreTemporarilyUnavailableError } from "../src/store/transient-retry.js";
import { resolveAgentEnrollment } from "../src/supabase/repositories/enrollment.js";
import type { SupabaseStoreContext } from "../src/supabase/context.js";
import type { HubDataset } from "../src/types.js";

const NOW = "2026-07-18T12:00:00.000Z";
const WS = "ws_demo";
const PROJECT = "proj_serai";
const ORCHESTRATOR = "agent_claude_code";
const DELEGATE = "agent_codex";
const SCOPE = { workspaceId: WS, projectId: PROJECT };
const MISSING_TASK = "00000000-0000-4000-8000-00000000dead";

function delegatedStore() {
  const store = new InMemoryHubStore(createDemoDataset());
  const delegated = store.delegateTask({
    ...SCOPE,
    actorId: ORCHESTRATOR,
    surface: "claude-code",
    instructions: "Exercise the transient honesty seams.",
    assignedActorId: DELEGATE,
    assignedSurface: "codex",
    now: NOW
  });
  return { store, delegated };
}

function stampDegraded(dataset: HubDataset, facet: string, table?: string): void {
  setDatasetHydrationDiagnostics(dataset, {
    source: "supabase",
    generatedAt: NOW,
    degraded: true,
    degradedFacets: table ? [] : [facet],
    tables: table
      ? [{ table, status: "degraded", returned: 0, reason: "TimeoutError: select timed out", facet }]
      : []
  });
}

describe("executionReadDegradedFacet", () => {
  it("returns undefined for a dataset with no hydration diagnostics (authoritative truth)", () => {
    expect(executionReadDegradedFacet(createDemoDataset())).toBeUndefined();
  });

  it("returns the degraded execution facet from degradedFacets", () => {
    const dataset = createDemoDataset();
    stampDegraded(dataset, "executionControl");
    expect(executionReadDegradedFacet(dataset)).toBe("executionControl");
  });

  it("falls back to degraded execution-family TABLE entries", () => {
    const dataset = createDemoDataset();
    stampDegraded(dataset, "executionControl", "workflow_tasks");
    expect(executionReadDegradedFacet(dataset)).toBe("executionControl");
  });

  it("ignores degradation on unrelated facets", () => {
    const dataset = createDemoDataset();
    stampDegraded(dataset, "documents");
    expect(executionReadDegradedFacet(dataset)).toBeUndefined();
  });

  it("ignores a clean (non-degraded) diagnostics stamp", () => {
    const dataset = createDemoDataset();
    setDatasetHydrationDiagnostics(dataset, {
      source: "supabase",
      generatedAt: NOW,
      degraded: false,
      tables: []
    });
    expect(executionReadDegradedFacet(dataset)).toBeUndefined();
  });
});

describe("false not-found conversion at the source (5eac01df)", () => {
  it("keeps a genuine miss as not-found when hydration was clean", () => {
    const { store } = delegatedStore();
    expect(() =>
      store.askDelegationQuestion({
        ...SCOPE,
        actorId: DELEGATE,
        surface: "codex",
        taskId: MISSING_TASK,
        body: "Which port should I bind?"
      })
    ).toThrow(/Workflow task .* not found in scope\./);
  });

  it("converts a task miss on a degraded execution hydrate into the honest retryable error", () => {
    const { store } = delegatedStore();
    stampDegraded(store.snapshot(), "executionControl");
    let thrown: unknown;
    try {
      store.askDelegationQuestion({
        ...SCOPE,
        actorId: DELEGATE,
        surface: "codex",
        taskId: MISSING_TASK,
        body: "Which port should I bind?"
      });
    } catch (error) {
      thrown = error;
    }
    expect(isStoreTemporarilyUnavailableError(thrown)).toBe(true);
    expect((thrown as Error).message).toMatch(/^store temporarily unavailable \(hydration timeout\)/);
    expect((thrown as Error).message).not.toMatch(/not found/i);
    expect((thrown as { retryable?: boolean }).retryable).toBe(true);
  });

  it("converts a progress-note task miss the same way (task messages family)", () => {
    const { store } = delegatedStore();
    stampDegraded(store.snapshot(), "executionEvents");
    let thrown: unknown;
    try {
      store.noteDelegationProgress({
        ...SCOPE,
        actorId: DELEGATE,
        surface: "codex",
        taskId: MISSING_TASK,
        note: "checkpoint"
      });
    } catch (error) {
      thrown = error;
    }
    expect(isStoreTemporarilyUnavailableError(thrown)).toBe(true);
    expect((thrown as Error).message).toMatch(/executionEvents facet failed to hydrate/);
  });

  it("converts a delegation-message miss into the honest error under degraded hydration", () => {
    const { store } = delegatedStore();
    stampDegraded(store.snapshot(), "executionControl", "delegation_messages");
    let thrown: unknown;
    try {
      store.answerDelegationQuestion({
        ...SCOPE,
        actorId: ORCHESTRATOR,
        surface: "claude-code",
        messageId: "00000000-0000-4000-8000-0000000000aa",
        answer: "yes"
      });
    } catch (error) {
      thrown = error;
    }
    expect(isStoreTemporarilyUnavailableError(thrown)).toBe(true);
  });

  it("still finds a PRESENT task under degraded hydration (degradation never hides real rows)", () => {
    const { store, delegated } = delegatedStore();
    stampDegraded(store.snapshot(), "executionControl");
    const asked = store.askDelegationQuestion({
      ...SCOPE,
      actorId: DELEGATE,
      surface: "codex",
      taskId: delegated.task.id,
      body: "Present task still works?"
    });
    expect(asked.message.taskId).toBe(delegated.task.id);
  });

  it("converts an explicit runId miss in delegateTask under degraded hydration (delegate retry seam)", () => {
    const { store } = delegatedStore();
    stampDegraded(store.snapshot(), "executionControl");
    let thrown: unknown;
    try {
      store.delegateTask({
        ...SCOPE,
        actorId: ORCHESTRATOR,
        surface: "claude-code",
        instructions: "Attach to an existing run.",
        runId: "00000000-0000-4000-8000-0000000000bb",
        now: NOW
      });
    } catch (error) {
      thrown = error;
    }
    expect(isStoreTemporarilyUnavailableError(thrown)).toBe(true);
    expect((thrown as Error).message).not.toMatch(/not found/i);
  });

  it("keeps the clean runId miss as genuine not-found", () => {
    const { store } = delegatedStore();
    expect(() =>
      store.delegateTask({
        ...SCOPE,
        actorId: ORCHESTRATOR,
        surface: "claude-code",
        instructions: "Attach to an existing run.",
        runId: "00000000-0000-4000-8000-0000000000bb",
        now: NOW
      })
    ).toThrow(/Run .* not found in scope\./);
  });
});

describe("progress notes on a run-less scheduled task (d36b7de7)", () => {
  function scheduledTaskStore() {
    const store = new InMemoryHubStore(createDemoDataset());
    const created = store.createWorkflowTask({
      ...SCOPE,
      actorId: ORCHESTRATOR,
      surface: "claude-code",
      kind: "scheduled-run",
      title: "Nightly janitor",
      assignedActorId: DELEGATE,
      assignedSurface: "codex",
      now: NOW
    });
    return { store, task: created.task };
  }

  it("accepts the note as a pending annotation instead of throwing", () => {
    const { store, task } = scheduledTaskStore();
    expect(task.runId).toBeUndefined();
    expect(task.status).toBe("waiting_agent");

    const result = store.noteDelegationProgress({
      ...SCOPE,
      actorId: DELEGATE,
      surface: "codex",
      taskId: task.id,
      note: "starting before the run exists"
    });

    expect(result.pending).toBe(true);
    expect(result.pendingReason).toBe("task-not-started");
    expect(result.checkedIn).toBe(false);
    expect(result).toMatchObject({
      newlyCheckedIn: false,
      checkInStatus: "pending-task-start",
      progressRecorded: false,
      deduplicated: false
    });
    expect(result.runEvent).toBeUndefined();
  });

  it("reports a claimed-but-runless task as checked in on a pending note", () => {
    // A claim flips the task to `running` before any delegation run is minted, so
    // the no-runId pending branch must report the same checkedIn semantics as the
    // runId path instead of hardcoding false.
    const { store, task } = scheduledTaskStore();
    store.claimWorkflowTask({
      ...SCOPE,
      actorId: DELEGATE,
      taskId: task.id
    });

    const result = store.noteDelegationProgress({
      ...SCOPE,
      actorId: DELEGATE,
      surface: "codex",
      taskId: task.id,
      note: "claimed, still before the run exists"
    });

    expect(result.pending).toBe(true);
    expect(result.pendingReason).toBe("task-not-started");
    expect(result.checkedIn).toBe(true);
    expect(result.checkInStatus).toBe("pending-task-start");
  });

  it("flows through the note point operation as a committed found result", async () => {
    const { store, task } = scheduledTaskStore();
    const result = await store.noteDelegationProgressPoint({
      ...SCOPE,
      actorId: DELEGATE,
      surface: "codex",
      taskId: task.id,
      note: "point-port pending note",
      idempotencyKey: "pending-note-01"
    });
    expect(result).toMatchObject({
      state: "found",
      committed: true,
      idempotencyKey: "pending-note-01"
    });
    expect(result.value?.pending).toBe(true);
  });

  it("still validates note caps and settled statuses before the pending path", () => {
    const { store, task } = scheduledTaskStore();
    expect(() =>
      store.noteDelegationProgress({ ...SCOPE, actorId: DELEGATE, surface: "codex", taskId: task.id, note: "  " })
    ).toThrow(/progress note text is required/i);
  });
});

describe("resolveAgentEnrollment transient retry (backlog: fleet-run enrollment resolve)", () => {
  function enrollmentCtx(rpc: () => Promise<{ data: unknown; error: { message: string } | null }>) {
    let calls = 0;
    const ctx = {
      recordStoreRead: () => {},
      client: {
        rpc: async () => {
          calls += 1;
          return rpc();
        }
      }
    } as unknown as SupabaseStoreContext;
    return { ctx, calls: () => calls };
  }

  it("bounds alternating transient failures to two attempts without reporting absence", async () => {
    let attempt = 0;
    const { ctx, calls } = enrollmentCtx(async () => {
      attempt += 1;
      if (attempt === 1) throw new Error("TimeoutError: resolve_agent_enrollment timed out");
      if (attempt === 2) throw new Error("fetch failed");
      return { data: [], error: null };
    });

    await expect(resolveAgentEnrollment(ctx, "fake-token-hash", { baseMs: 0 })).rejects.toThrow(/agent token IS present.*retry shortly.*do not rotate credentials/i);
    expect(calls()).toBe(2);
  });

  it("does NOT retry an authoritative empty resolution", async () => {
    const { ctx, calls } = enrollmentCtx(async () => ({ data: [], error: null }));
    const resolved = await resolveAgentEnrollment(ctx, "fake-token-hash", { baseMs: 0 });
    expect(resolved).toBeNull();
    expect(calls()).toBe(1);
  });

  it("throws the credential-safe honest failure after exhaustion, never a missing-token story", async () => {
    const { ctx, calls } = enrollmentCtx(async () => {
      throw new Error("TimeoutError: resolve_agent_enrollment timed out");
    });

    await expect(resolveAgentEnrollment(ctx, "fake-token-hash", { baseMs: 0, attempts: 3 }))
      .rejects.toThrow(/agent token IS present.*retry shortly.*do not rotate credentials/i);
    expect(calls()).toBe(2);
  });

  it("propagates a permanent failure without retrying", async () => {
    const { ctx, calls } = enrollmentCtx(async () => {
      throw new TypeError("enrollment response mapper contract violated");
    });

    await expect(resolveAgentEnrollment(ctx, "fake-token-hash", { baseMs: 0 }))
      .rejects.toThrow(/mapper contract violated/);
    expect(calls()).toBe(1);
  });

  it("uses deterministic exponential backoff between enrollment retries", async () => {
    vi.useFakeTimers();
    try {
      let attempt = 0;
      const { ctx } = enrollmentCtx(async () => {
        attempt += 1;
        if (attempt < 2) throw new Error("fetch failed");
        return { data: [], error: null };
      });
      const pending = resolveAgentEnrollment(ctx, "fake-token-hash", { baseMs: 100, random: () => 0 });
      await vi.advanceTimersByTimeAsync(99);
      expect(attempt).toBe(1);
      await vi.advanceTimersByTimeAsync(1);
      expect(attempt).toBe(2);
      await expect(pending).resolves.toBeNull();
      await vi.advanceTimersByTimeAsync(200);
      expect(attempt).toBe(2);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("skill-forge closeout hydration retry set (2a0026cc)", () => {
  it.each(["hook-stop", "hook-precompact", "skill-forge", "task:ask", "task-complete"])(
    "grants %s a dispatch-level transient hydration retry",
    (command) => {
      expect(transientHydrationRetryOptionsForOperation({ command })).toBeDefined();
    }
  );

  it("leaves non-closeout commands without the whole-refresh retry", () => {
    expect(transientHydrationRetryOptionsForOperation({ command: "status" })).toBeUndefined();
  });
});
