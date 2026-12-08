import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createDemoDataset } from "../src/fixtures.js";
import { setDatasetHydrationDiagnostics } from "../src/store/hydration.js";
import { InMemoryHubStore } from "../src/store/in-memory.js";
import { completeWorkflowTaskPoint, primeWorkflowTaskDialoguePoint } from "../src/supabase/repositories/task-point-ops.js";
import type { SupabaseStoreContext } from "../src/supabase/context.js";
import type { DelegationMessage, WorkflowTask } from "../src/types.js";

const WS = "ws_demo";
const PROJECT = "proj_serai";
const ORCHESTRATOR = "agent_claude_code";
const DELEGATE = "agent_codex";
const START = "2026-08-20T12:00:00.000Z";

const scope = { workspaceId: WS, projectId: PROJECT };

function delegatedStore() {
  const store = new InMemoryHubStore(createDemoDataset());
  const delegated = store.delegateTask({
    ...scope,
    actorId: ORCHESTRATOR,
    surface: "claude-code",
    instructions: "Resolve blocking questions before completion.",
    assignedActorId: DELEGATE,
    assignedSurface: "codex",
    now: START
  });
  return { store, task: delegated.task };
}

function askBlocking(store: InMemoryHubStore, taskId: string, body: string, ttlMinutes = 30) {
  return store.askDelegationQuestion({
    ...scope,
    actorId: DELEGATE,
    surface: "codex",
    taskId,
    body,
    options: ["wait", "proceed"],
    proposedDefault: "wait",
    blocking: true,
    ttlMinutes,
    now: START
  }).message;
}

function complete(store: InMemoryHubStore, taskId: string, now = new Date().toISOString()) {
  return store.completeWorkflowTask({
    ...scope,
    actorId: DELEGATE,
    taskId,
    status: "succeeded",
    safeResult: { summary: "done" },
    now
  });
}

function workflowTaskRow(task: WorkflowTask): Record<string, unknown> {
  return {
    id: task.id,
    workspace_id: task.workspaceId,
    project_id: task.projectId ?? null,
    scope: task.scope,
    owner_id: "user_avenox",
    kind: task.kind,
    status: task.status,
    title: task.title,
    description: task.description ?? null,
    run_id: task.runId ?? null,
    schedule_id: null,
    recipe_run_plan_id: null,
    delegation_id: task.delegationId ?? null,
    inbound_event_id: null,
    trigger_id: null,
    fan_out_group_id: null,
    parent_task_id: null,
    context_snapshot_id: null,
    actor_id: task.actorId,
    assigned_actor_id: task.assignedActorId ?? null,
    assigned_surface: task.assignedSurface ?? null,
    provider_adapter: null,
    target_tool_name: null,
    target_recipe_id: null,
    target_recipe_slug: null,
    target_workflow_id: null,
    approval_id: null,
    receipt_id: task.receiptId ?? null,
    result_receipt_id: task.resultReceiptId ?? null,
    idempotency_key: task.idempotencyKey ?? null,
    safe_input: task.safeInput,
    safe_result: task.safeResult ?? {},
    source_receipt_ids: task.sourceReceiptIds,
    lane_claims: task.laneClaims ?? [],
    version: task.version ?? 1,
    claimed_by_actor_id: task.claimedByActorId ?? null,
    claim_token: task.claimToken ?? null,
    claim_lease_expires_at: task.claimLeaseExpiresAt ?? null,
    created_at: task.createdAt,
    updated_at: task.updatedAt,
    started_at: task.startedAt ?? null,
    completed_at: task.completedAt ?? null,
    cancelled_at: task.cancelledAt ?? null,
    cancel_reason: task.cancelReason ?? null,
    error: task.error ?? null,
    metadata: task.metadata ?? {}
  };
}

function delegationMessageRow(message: DelegationMessage): Record<string, unknown> {
  return {
    id: message.id,
    workspace_id: message.workspaceId,
    project_id: message.projectId ?? null,
    scope: message.scope,
    owner_id: "user_avenox",
    delegation_id: message.delegationId ?? null,
    task_id: message.taskId,
    run_id: message.runId,
    kind: message.kind,
    status: message.status,
    author_actor_id: message.authorActorId ?? null,
    author_surface: message.authorSurface ?? null,
    author_user_id: message.authorUserId ?? null,
    body: message.body,
    options: message.options,
    proposed_default: message.proposedDefault ?? null,
    expires_at: message.expiresAt ?? null,
    answer: message.answer ?? null,
    resolution: message.resolution ?? null,
    resolved_by_actor_id: message.resolvedByActorId ?? null,
    resolved_by_user_id: message.resolvedByUserId ?? null,
    resolved_surface: message.resolvedSurface ?? null,
    resolved_at: message.resolvedAt ?? null,
    request_receipt_id: message.requestReceiptId ?? null,
    resolution_receipt_id: message.resolutionReceiptId ?? null,
    safe_body: message.safeBody,
    created_at: message.createdAt,
    updated_at: message.updatedAt,
    metadata: {
      ...(message.metadata ?? {}),
      ...(message.blocking !== undefined ? { blocking: message.blocking } : {})
    }
  };
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date(START));
});

afterEach(() => {
  vi.useRealTimers();
});

describe("workflow task completion blocking-question guard", () => {
  it("refuses every pending blocking question and names each id plus the answer/TTL remedies", () => {
    const { store, task } = delegatedStore();
    const first = askBlocking(store, task.id, "Which ledger order?");
    const second = askBlocking(store, task.id, "Which retry boundary?");

    let failure = "";
    try {
      complete(store, task.id);
    } catch (error) {
      failure = error instanceof Error ? error.message : String(error);
    }
    expect(failure).toContain(first.id);
    expect(failure).toContain(second.id);
    expect(failure).toMatch(/distinct seat.*TTL-backed.*task-complete/s);
    expect(store.readWorkflowTask({ ...scope, taskId: task.id })?.status).not.toBe("succeeded");
  });

  it("allows answered, TTL-expired, and pending non-blocking questions", () => {
    const answered = delegatedStore();
    const answeredQuestion = askBlocking(answered.store, answered.task.id, "Answer before finishing?");
    answered.store.answerDelegationQuestion({
      ...scope,
      actorId: ORCHESTRATOR,
      surface: "claude-code",
      messageId: answeredQuestion.id,
      answer: "proceed",
      ownerOverride: true,
      now: "2026-08-20T12:01:00.000Z"
    });
    expect(complete(answered.store, answered.task.id, "2026-08-20T12:02:00.000Z").task.status).toBe("succeeded");

    const expired = delegatedStore();
    const expiredQuestion = askBlocking(expired.store, expired.task.id, "Wait for the TTL?", 5);
    vi.setSystemTime(new Date("2026-08-20T12:06:00.000Z"));
    expect(complete(expired.store, expired.task.id).task.status).toBe("succeeded");
    expect(expired.store.snapshot().delegationMessages.find((message) => message.id === expiredQuestion.id)).toMatchObject({
      status: "expired",
      resolution: "expired-with-default",
      answer: "wait"
    });

    const nonBlocking = delegatedStore();
    nonBlocking.store.askDelegationQuestion({
      ...scope,
      actorId: DELEGATE,
      surface: "codex",
      taskId: nonBlocking.task.id,
      body: "Optional implementation note?",
      blocking: false,
      now: START
    });
    expect(complete(nonBlocking.store, nonBlocking.task.id).task.status).toBe("succeeded");
  });

  it("rejects non-boolean and free-form blocking flags at ask time", () => {
    const { store, task } = delegatedStore();
    expect(() => store.askDelegationQuestion({
      ...scope,
      actorId: DELEGATE,
      surface: "codex",
      taskId: task.id,
      body: "Truthiness is not a contract.",
      blocking: "yes" as unknown as boolean,
      ttlMinutes: 5,
      proposedDefault: "wait",
      now: START
    })).toThrow(/blocking must be a boolean/i);

    expect(() => store.askDelegationQuestion({
      ...scope,
      actorId: DELEGATE,
      surface: "codex",
      taskId: task.id,
      body: "Metadata is not the typed surface.",
      metadata: { blocking: true },
      now: START
    })).toThrow(/metadata\.blocking is not supported/i);
  });

  it("requires a TTL for typed blocking questions", () => {
    const { store, task } = delegatedStore();
    expect(() => store.askDelegationQuestion({
      ...scope,
      actorId: DELEGATE,
      surface: "codex",
      taskId: task.id,
      body: "Never block forever.",
      blocking: true,
      proposedDefault: "wait",
      now: START
    })).toThrow(/blocking delegation question requires ttlMinutes/i);
  });

  it("ignores truthy metadata injected directly but keeps legacy expiry-less typed rows blocking", () => {
    const injected = delegatedStore();
    const truthyMetadata = injected.store.askDelegationQuestion({
      ...scope,
      actorId: DELEGATE,
      surface: "codex",
      taskId: injected.task.id,
      body: "Injected metadata must not become a gate.",
      now: START
    }).message;
    truthyMetadata.metadata = { blocking: "yes" };
    expect(complete(injected.store, injected.task.id).task.status).toBe("succeeded");

    const legacy = delegatedStore();
    const expiryless = legacy.store.askDelegationQuestion({
      ...scope,
      actorId: DELEGATE,
      surface: "codex",
      taskId: legacy.task.id,
      body: "Legacy typed row without an expiry.",
      now: START
    }).message;
    expiryless.blocking = true;
    expect(() => complete(legacy.store, legacy.task.id)).toThrow(
      new RegExp(`${expiryless.id}.*no TTL; answer required`, "s")
    );
  });

  it("refuses completion through the degraded-facet error instead of treating messages as empty", async () => {
    const { store, task } = delegatedStore();
    setDatasetHydrationDiagnostics(store.snapshot(), {
      source: "supabase",
      generatedAt: START,
      degraded: true,
      degradedFacets: ["executionControl"],
      tables: []
    });

    const result = await store.completeWorkflowTaskPoint({
      ...scope,
      actorId: DELEGATE,
      taskId: task.id,
      status: "succeeded",
      safeResult: { summary: "must not settle" },
      now: START
    });

    expect(result).toMatchObject({ state: "unavailable", committed: false, retryable: true });
    expect(result.failure).toMatch(/executionControl facet failed to hydrate.*completion was refused/i);
    expect(store.readWorkflowTask({ ...scope, taskId: task.id })?.status).not.toBe("succeeded");
  });

  it("refuses completion when the messages facet is absent even without a degradation stamp", async () => {
    const { store, task } = delegatedStore();
    store.snapshot().delegationMessages = undefined as unknown as DelegationMessage[];

    const result = await store.completeWorkflowTaskPoint({
      ...scope,
      actorId: DELEGATE,
      taskId: task.id,
      status: "succeeded",
      safeResult: { summary: "must not settle" },
      now: START
    });

    expect(result).toMatchObject({ state: "unavailable", committed: false, retryable: true });
    expect(result.failure).toMatch(/delegation_messages facet failed to hydrate.*completion was refused/i);
  });

  it("hydrates delegation_messages on the Supabase-shaped keyed completion read", async () => {
    const authoritative = delegatedStore();
    const blocking = askBlocking(authoritative.store, authoritative.task.id, "Hydrate me before completion.");
    const dataset = createDemoDataset();
    dataset.workflowTasks = [];
    dataset.delegationRecords = [];
    dataset.delegationMessages = [];
    dataset.runs = [];
    dataset.runEvents = [];
    const pointStore = Object.assign(new InMemoryHubStore(dataset, { clone: false }), {
      flush: async () => undefined
    });
    const selectedTables: string[] = [];
    const builder = {
      eq() { return this; },
      is() { return this; },
      or() { return this; },
      order() { return this; },
      limit() { return this; }
    };
    const ctx = {
      dataset,
      resolveAlias: (value: string) => value,
      durableWorkflowTaskId: (value: string) => value,
      flush: async () => undefined,
      selectRows: async (table: string, _columns: string, build: (query: typeof builder) => typeof builder) => {
        selectedTables.push(table);
        build(builder);
        if (table === "workflow_tasks") return [workflowTaskRow(authoritative.task)];
        if (table === "delegation_messages") return [delegationMessageRow(blocking)];
        return [];
      }
    } as unknown as SupabaseStoreContext;

    await expect(completeWorkflowTaskPoint(ctx, pointStore, {
      ...scope,
      actorId: DELEGATE,
      taskId: authoritative.task.id,
      status: "succeeded",
      safeResult: { summary: "must not settle" },
      now: START
    })).rejects.toThrow(new RegExp(blocking.id));

    expect(selectedTables).toContain("delegation_messages");
    expect(dataset.delegationMessages.map((message) => message.id)).toContain(blocking.id);
    expect(dataset.delegationMessages.find((message) => message.id === blocking.id)?.blocking).toBe(true);
  });

  it("never gates honest failed or blocked completions on pending blocking questions", () => {
    const failed = delegatedStore();
    askBlocking(failed.store, failed.task.id, "Still pending while the lane dies?");
    const failedResult = failed.store.completeWorkflowTask({
      ...scope,
      actorId: DELEGATE,
      taskId: failed.task.id,
      status: "failed",
      error: "hit a wall outside my claims",
      now: START
    });
    expect(failedResult.task.status).toBe("failed");

    const blocked = delegatedStore();
    askBlocking(blocked.store, blocked.task.id, "Still pending while the lane blocks?");
    const blockedResult = blocked.store.completeWorkflowTask({
      ...scope,
      actorId: DELEGATE,
      taskId: blocked.task.id,
      status: "blocked",
      error: "waiting on the sibling lane",
      now: START
    });
    expect(blockedResult.task.status).toBe("blocked");
  });

  it("trusts a verified keyed message read over a stale degraded stamp — but never skips the guard itself", () => {
    const clean = delegatedStore();
    setDatasetHydrationDiagnostics(clean.store.snapshot(), {
      source: "supabase",
      generatedAt: START,
      degraded: true,
      degradedFacets: ["executionControl"],
      tables: []
    });
    // Without the attestation the stale stamp fail-closes the success claim…
    expect(() => complete(clean.store, clean.task.id, START)).toThrow(/facet failed to hydrate.*completion was refused/i);
    // …with it, a verified caller (the keyed point/prime paths) completes normally…
    const verified = clean.store.completeWorkflowTask({
      ...scope,
      actorId: DELEGATE,
      taskId: clean.task.id,
      status: "succeeded",
      safeResult: { summary: "done" },
      now: START,
      messagesFacetVerified: true
    });
    expect(verified.task.status).toBe("succeeded");

    // …and the attestation only bypasses the STAMP, never the guard: real pending questions
    // still refuse a verified success claim.
    const pending = delegatedStore();
    const question = askBlocking(pending.store, pending.task.id, "Verified reads still respect me.");
    setDatasetHydrationDiagnostics(pending.store.snapshot(), {
      source: "supabase",
      generatedAt: START,
      degraded: true,
      degradedFacets: ["executionControl"],
      tables: []
    });
    expect(() => pending.store.completeWorkflowTask({
      ...scope,
      actorId: DELEGATE,
      taskId: pending.task.id,
      status: "succeeded",
      safeResult: { summary: "must not settle" },
      now: START,
      messagesFacetVerified: true
    })).toThrow(new RegExp(question.id));
  });

  it("primes direct (non-point) completions with the keyed message read so lane:done and MCP cannot bypass the guard", async () => {
    const authoritative = delegatedStore();
    const blocking = askBlocking(authoritative.store, authoritative.task.id, "Prime me before the direct write.");
    const dataset = createDemoDataset();
    dataset.workflowTasks = [];
    dataset.delegationRecords = [];
    dataset.delegationMessages = [];
    dataset.runs = [];
    dataset.runEvents = [];
    const directStore = new InMemoryHubStore(dataset, { clone: false });
    const builder = {
      eq() { return this; },
      is() { return this; },
      or() { return this; },
      order() { return this; },
      limit() { return this; }
    };
    const ctx = {
      dataset,
      resolveAlias: (value: string) => value,
      durableWorkflowTaskId: (value: string) => value,
      flush: async () => undefined,
      selectRows: async (table: string, _columns: string, build: (query: typeof builder) => typeof builder) => {
        build(builder);
        if (table === "workflow_tasks") return [workflowTaskRow(authoritative.task)];
        if (table === "delegation_messages") return [delegationMessageRow(blocking)];
        return [];
      }
    } as unknown as SupabaseStoreContext;

    const primed = await primeWorkflowTaskDialoguePoint(ctx, {
      ...scope,
      taskId: authoritative.task.id
    });
    expect(primed.state).toBe("found");
    expect(dataset.delegationMessages.map((message) => message.id)).toContain(blocking.id);

    expect(() => directStore.completeWorkflowTask({
      ...scope,
      actorId: DELEGATE,
      taskId: authoritative.task.id,
      status: "succeeded",
      safeResult: { summary: "must not settle" },
      now: START,
      messagesFacetVerified: true
    })).toThrow(new RegExp(blocking.id));
  });
});
