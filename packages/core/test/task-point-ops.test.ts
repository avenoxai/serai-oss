import { describe, expect, it } from "vitest";

import { resolveAgentEnrollmentPoint } from "../src/supabase/repositories/enrollment.js";
import {
  completeWorkflowTaskPoint,
  loadDelegationDialoguePoint,
  noteDelegationProgressPoint,
  readWorkflowTaskPoint
} from "../src/supabase/repositories/task-point-ops.js";
import type { SupabaseStoreContext } from "../src/supabase/context.js";
import { createDemoDataset } from "../src/fixtures.js";
import { InMemoryHubStore } from "../src/store/in-memory.js";
import { cliDispatchHydrationOptions } from "../src/store/hydration.js";
import type { DelegationRecord, RunEventRecord, RunRecord, WorkflowTask } from "../src/types.js";

const WS = "ws_demo";
const PROJECT = "proj_serai";
const ACTOR = "agent_codex";

function delegatedTask(store: InMemoryHubStore, instructions: string) {
  return store.delegateTask({
    workspaceId: WS,
    projectId: PROJECT,
    actorId: ACTOR,
    surface: "codex",
    instructions,
    assignedActorId: ACTOR,
    assignedSurface: "codex"
  }).task;
}

function workflowTaskRow(task: WorkflowTask): Record<string, unknown> {
  return {
    id: task.id,
    workspace_id: task.workspaceId,
    project_id: task.projectId ?? null,
    scope: task.scope,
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
    approval_id: task.approvalId ?? null,
    receipt_id: task.receiptId,
    result_receipt_id: null,
    idempotency_key: null,
    safe_input: task.safeInput,
    safe_result: {},
    source_receipt_ids: task.sourceReceiptIds,
    lane_claims: [],
    version: task.version ?? 1,
    claimed_by_actor_id: null,
    claim_token: null,
    claim_lease_expires_at: null,
    created_at: task.createdAt,
    updated_at: task.updatedAt,
    started_at: null,
    completed_at: null,
    cancelled_at: null,
    cancel_reason: null,
    error: null,
    metadata: task.metadata ?? {}
  };
}

function runEventRow(event: RunEventRecord): Record<string, unknown> {
  return {
    id: event.id,
    workspace_id: event.workspaceId,
    project_id: event.projectId ?? null,
    scope: event.scope,
    run_id: event.runId,
    sequence: event.sequence,
    session_id: event.sessionId ?? null,
    actor_id: event.actorId ?? null,
    surface: event.surface ?? null,
    event_type: event.eventType,
    status: event.status ?? null,
    title: event.title ?? null,
    safe_payload: event.safePayload,
    payload_ref: event.payloadRef ?? null,
    risk: event.risk ?? null,
    sensitivity: event.sensitivity ?? null,
    tool_name: event.toolName ?? null,
    receipt_id: event.receiptId ?? null,
    approval_id: event.approvalId ?? null,
    policy_decision_event_id: event.policyDecisionEventId ?? null,
    hook_event_id: event.hookEventId ?? null,
    war_room_event_id: event.warRoomEventId ?? null,
    context_snapshot_id: event.contextSnapshotId ?? null,
    contract_hash: event.contractHash ?? null,
    state_hash: event.stateHash ?? null,
    idempotency_key: event.idempotencyKey ?? null,
    occurred_at: event.occurredAt,
    metadata: event.metadata
  };
}

function delegationRecordRow(record: DelegationRecord): Record<string, unknown> {
  return {
    id: record.id,
    workspace_id: record.workspaceId,
    project_id: record.projectId ?? null,
    scope: record.scope,
    task_id: record.taskId,
    run_id: record.runId ?? null,
    fan_out_group_id: record.fanOutGroupId ?? null,
    parent_task_id: record.parentTaskId ?? null,
    context_snapshot_id: record.contextSnapshotId ?? null,
    actor_id: record.actorId,
    assigned_actor_id: record.assignedActorId ?? null,
    assigned_surface: record.assignedSurface ?? null,
    provider_adapter: record.providerAdapter ?? null,
    target_tool_name: record.targetToolName ?? null,
    target_recipe_id: record.targetRecipeId ?? null,
    target_workflow_id: record.targetWorkflowId ?? null,
    status: record.status,
    approval_id: record.approvalId ?? null,
    receipt_id: record.receiptId ?? null,
    result_receipt_id: record.resultReceiptId ?? null,
    instructions: record.instructions,
    safe_context: record.safeContext,
    lane_claims: record.laneClaims ?? [],
    created_at: record.createdAt,
    updated_at: record.updatedAt,
    completed_at: record.completedAt ?? null,
    metadata: record.metadata ?? {}
  };
}

function pointReadContext(options: {
  task?: WorkflowTask | (() => WorkflowTask);
  delegation?: DelegationRecord;
  run?: RunRecord;
  runEvents?: RunEventRecord[] | (() => RunEventRecord[]);
  messages?: Record<string, unknown>[];
  alias?: Record<string, string>;
  rejectTaskRead?: boolean;
  taskReadError?: Error;
  rejectFlush?: boolean;
} = {}) {
  const dataset = createDemoDataset();
  dataset.workflowTasks = [];
  dataset.delegationRecords = [];
  dataset.delegationMessages = [];
  const calls: Array<{ table: string; method: string; column?: string; value?: unknown }> = [];
  const makeBuilder = (table: string) => {
    const query = {
      eq(column: string, value?: unknown) {
        calls.push({ table, method: "eq", column, value });
        return query;
      },
      gt() { return query; },
      in() { return query; },
      is(column: string, value?: unknown) {
        calls.push({ table, method: "is", column, value });
        return query;
      },
      or() { return query; },
      order(column: string) {
        calls.push({ table, method: "order", column });
        return query;
      },
      limit(value?: unknown) {
        calls.push({ table, method: "limit", value });
        return query;
      }
    };
    return query;
  };
  const builder = makeBuilder("");
  const ctx = {
    dataset,
    resolveAlias: (value: string) => options.alias?.[value] ?? value,
    durableWorkflowTaskId: (value: string) => value,
    flush: async () => {
      calls.push({ table: "", method: "flush" });
      if (options.rejectFlush) throw new Error("TimeoutError: workflow_tasks upsert timed out");
    },
    selectRows: async (table: string, _columns: string, build: (query: typeof builder) => typeof builder) => {
      calls.push({ table, method: "select" });
      build(makeBuilder(table));
      if (table === "workflow_tasks" && options.taskReadError) throw options.taskReadError;
      if (table === "workflow_tasks" && options.rejectTaskRead) throw new Error("TimeoutError: workflow_tasks select timed out");
      if (table === "workflow_tasks" && options.task) {
        const task = typeof options.task === "function" ? options.task() : options.task;
        return [workflowTaskRow(task)];
      }
      if (table === "delegation_records" && options.delegation) return [delegationRecordRow(options.delegation)];
      if (table === "delegation_messages" && options.messages) return options.messages;
      if (table === "runs" && options.run) return [{
        id: options.run.id,
        workspace_id: options.run.workspaceId,
        project_id: options.run.projectId ?? null,
        scope: options.run.scope,
        actor_id: options.run.actorId,
        surface: options.run.surface,
        status: options.run.status,
        last_sequence: options.run.lastSequence,
        started_at: options.run.startedAt,
        updated_at: options.run.updatedAt,
        metadata: options.run.metadata
      }];
      if (table === "run_events" && options.runEvents) {
        const runEvents = typeof options.runEvents === "function" ? options.runEvents() : options.runEvents;
        return runEvents.map(runEventRow);
      }
      return [];
    }
  } as unknown as SupabaseStoreContext;
  return { ctx, calls, builder };
}

describe("readWorkflowTaskPoint", () => {
  it("returns absent only after the keyed Supabase lookup completes empty", async () => {
    const { ctx, calls } = pointReadContext();
    const result = await readWorkflowTaskPoint(ctx, { workspaceId: WS, projectId: PROJECT, taskId: "missing-task" });

    expect(result).toEqual({ state: "absent" });
    expect(calls).toEqual(expect.arrayContaining([
      expect.objectContaining({ table: "workflow_tasks", method: "select" }),
      expect.objectContaining({ method: "eq", column: "id" }),
      expect.objectContaining({ method: "limit" })
    ]));
  });

  it("returns unavailable instead of a false absence when the keyed select rejects", async () => {
    const { ctx } = pointReadContext({ rejectTaskRead: true });
    const result = await readWorkflowTaskPoint(ctx, { workspaceId: WS, projectId: PROJECT, taskId: "timed-out-task" });

    expect(result).toMatchObject({ state: "unavailable", committed: false, retryable: true });
    expect(result.failure).toMatch(/Task data timed out.*TimeoutError/i);
    expect(result.failure).not.toMatch(/not found/i);
  });

  it("surfaces permanent point-read defects instead of disguising them as retryable timeouts", async () => {
    const { ctx } = pointReadContext({ taskReadError: new TypeError("workflow task row mapper contract violated") });

    await expect(readWorkflowTaskPoint(ctx, { workspaceId: WS, projectId: PROJECT, taskId: "bad-row" }))
      .rejects.toThrow(/row mapper contract violated/);
  });

  it("keeps the Supabase point-read builder chainable", () => {
    const { builder } = pointReadContext();
    expect(builder.eq("id")).toBe(builder);
    expect(builder.order("created_at")).toBe(builder);
    expect(builder.limit()).toBe(builder);
  });
});

describe("loadDelegationDialoguePoint", () => {
  const messageRow = (task: WorkflowTask, overrides: Record<string, unknown> = {}) => ({
    id: "durable-message",
    workspace_id: WS,
    project_id: PROJECT,
    scope: "project",
    task_id: task.id,
    run_id: task.runId,
    kind: "question",
    status: "pending",
    author_actor_id: ACTOR,
    author_surface: "codex",
    body: "Choose a recovery action",
    options: [],
    request_receipt_id: "request-receipt",
    metadata: { idempotencyKey: "same-question" },
    created_at: "2026-09-26T00:00:00.000Z",
    updated_at: "2026-09-26T00:00:00.000Z",
    ...overrides
  });

  it("primes a task and its run through keyed reads without a workspace execution window", async () => {
    const authority = new InMemoryHubStore(createDemoDataset());
    const task = delegatedTask(authority, "Choose the recovery action.");
    const run = authority.snapshot().runs.find((item) => item.id === task.runId);
    if (!run) throw new Error("Delegated task did not create a run.");
    const { ctx, calls } = pointReadContext({ task, run });

    const point = await loadDelegationDialoguePoint(ctx, {
      workspaceId: WS, projectId: PROJECT, taskId: task.id, kind: "ask", idempotencyKey: "same-question"
    });

    expect(point.state).toBe("found");
    expect(ctx.dataset.workflowTasks.some((item) => item.id === task.id)).toBe(true);
    expect(ctx.dataset.runs.some((item) => item.id === task.runId)).toBe(true);
    expect(calls.filter((call) => call.method === "select").map((call) => call.table))
      .toEqual(expect.arrayContaining(["workflow_tasks", "delegation_records", "delegation_messages", "runs"]));
    expect(calls.filter((call) => call.method === "select").map((call) => call.table))
      .not.toContain("sessions");
  });

  it.each(["ask", "advise"] as const)("preloads the %s replay receipt and run event by key", async (kind) => {
    const authority = new InMemoryHubStore(createDemoDataset());
    const task = delegatedTask(authority, "Replay this dialogue.");
    const run = authority.snapshot().runs.find((item) => item.id === task.runId)!;
    const { ctx, calls } = pointReadContext({ task, run, messages: [messageRow(task, {
      kind: kind === "ask" ? "question" : "guidance"
    })] });
    const result = await loadDelegationDialoguePoint(ctx, {
      workspaceId: WS, projectId: PROJECT, actorId: ACTOR, taskId: task.id,
      kind, idempotencyKey: "same-question"
    });
    expect(result.state).toBe("found");
    expect(calls).toContainEqual(expect.objectContaining({ table: "tool_call_receipts", method: "select" }));
    expect(calls).toContainEqual(expect.objectContaining({ table: "run_events", method: "select" }));
    expect(calls).toContainEqual(expect.objectContaining({ table: "run_events", method: "eq", column: "idempotency_key",
      value: `delegation-${kind === "ask" ? "question:durable-message:asked" : "guidance:durable-message:issued"}` }));
  });

  it.each(["answer", "ack"] as const)("resolves an aliased %s message ID before replay receipt preload", async (kind) => {
    const authority = new InMemoryHubStore(createDemoDataset());
    const task = delegatedTask(authority, "Resolve this dialogue.");
    const { ctx, calls } = pointReadContext({ task, messages: [messageRow(task, {
      kind: kind === "answer" ? "question" : "guidance"
    })], alias: { "friendly-message": "durable-message" } });
    const result = await loadDelegationDialoguePoint(ctx, {
      workspaceId: WS, projectId: PROJECT, messageId: "friendly-message", kind
    });
    expect(result.state).toBe("found");
    expect(calls).toContainEqual(expect.objectContaining({ table: "tool_call_receipts", method: "select" }));
  });

  it("evicts a stale task message when the keyed thread is empty", async () => {
    const authority = new InMemoryHubStore(createDemoDataset());
    const task = delegatedTask(authority, "Evict stale dialogue.");
    const { ctx } = pointReadContext({ task, messages: [] });
    ctx.dataset.delegationMessages.push({ taskId: task.id, id: "stale" } as never);
    const result = await loadDelegationDialoguePoint(ctx, {
      workspaceId: WS, projectId: PROJECT, taskId: task.id, kind: "ask"
    });
    expect(result.state).toBe("found");
    expect(ctx.dataset.delegationMessages.some((item) => item.taskId === task.id)).toBe(false);
  });

  it("distinguishes absent and unavailable keyed task reads", async () => {
    const input = { workspaceId: WS, projectId: PROJECT, taskId: "missing", kind: "ask" as const };
    expect(await loadDelegationDialoguePoint(pointReadContext().ctx, input)).toMatchObject({ state: "absent" });
    expect(await loadDelegationDialoguePoint(pointReadContext({ rejectTaskRead: true }).ctx, input))
      .toMatchObject({ state: "unavailable", retryable: true });
  });
});

describe("task point writes", () => {
  it("retries the durable event before acknowledging check-in after append failure", async () => {
    const source = new InMemoryHubStore(createDemoDataset());
    const delegated = source.delegateTask({
      workspaceId: WS,
      projectId: PROJECT,
      actorId: "agent_claude_code",
      surface: "claude-code",
      instructions: "Do not acknowledge a task-note prefix without its durable event.",
      assignedActorId: ACTOR,
      assignedSurface: "codex"
    });
    const idempotencyKey = "a117-event-first-barrier";
    let durableTask = delegated.task;
    let durableDelegation = delegated.delegation;
    const durableEvents: RunEventRecord[] = [];
    const pendingWrites: Array<() => Promise<void>> = [];
    let appendCalls = 0;
    const { ctx } = pointReadContext({
      task: () => durableTask,
      delegation: delegated.delegation,
      runEvents: () => durableEvents
    });
    ctx.dataset.runs = [];
    ctx.flush = async () => {
      const writes = pendingWrites.splice(0);
      let firstError: unknown;
      for (const write of writes) {
        try {
          await write();
        } catch (error) {
          firstError ??= error;
        }
      }
      if (firstError) throw firstError;
    };
    const store = {
      claimWorkflowTask: () => { throw new Error("unused"); },
      completeWorkflowTask: () => { throw new Error("unused"); },
      noteDelegationProgress: () => { throw new Error("bounded point path must own durability ordering"); },
      appendRunEvent: (event: RunEventRecord) => {
        appendCalls += 1;
        const attempt = appendCalls;
        ctx.dataset.runEvents.push(event);
        pendingWrites.push(async () => {
          if (attempt === 1) throw new Error("TimeoutError: append_run_event failed before commit");
          durableEvents.push({ ...event });
        });
        return event;
      },
      appendWorkflowTask: (task: WorkflowTask) => {
        const index = ctx.dataset.workflowTasks.findIndex((item) => item.id === task.id);
        if (index >= 0) ctx.dataset.workflowTasks[index] = task;
        pendingWrites.push(async () => { durableTask = task; });
        return task;
      },
      appendDelegationRecord: (record: DelegationRecord) => {
        const index = ctx.dataset.delegationRecords.findIndex((item) => item.id === record.id);
        if (index >= 0) ctx.dataset.delegationRecords[index] = record;
        pendingWrites.push(async () => { durableDelegation = record; });
        return record;
      },
      flush: () => ctx.flush()
    };
    const input = {
      workspaceId: WS,
      projectId: PROJECT,
      actorId: ACTOR,
      surface: "codex" as const,
      taskId: delegated.task.id,
      note: "event must commit first",
      idempotencyKey
    };

    const first = await noteDelegationProgressPoint(ctx, store, input);

    expect(first).toMatchObject({ state: "unavailable", idempotencyKey });
    expect(first.committed).toBeUndefined();
    expect(durableEvents).toHaveLength(0);
    expect(durableTask.status).toBe("waiting_agent");
    expect(durableDelegation.status).toBe("waiting_agent");

    const replay = await noteDelegationProgressPoint(ctx, store, input);

    expect(replay).toMatchObject({
      state: "found",
      committed: true,
      idempotencyKey,
      value: { progressRecorded: true, checkedIn: true, newlyCheckedIn: true }
    });
    expect(appendCalls).toBe(2);
    expect(durableEvents).toHaveLength(1);
    expect(durableEvents[0]).toMatchObject({ idempotencyKey, eventType: "DelegationProgressNoted" });
    expect(durableTask.status).toBe("running");
    expect(durableDelegation.status).toBe("running");
  });

  it("records and checks in through the append-only point store without a hydrated run", async () => {
    const source = new InMemoryHubStore(createDemoDataset());
    const delegated = source.delegateTask({
      workspaceId: WS,
      projectId: PROJECT,
      actorId: "agent_claude_code",
      surface: "claude-code",
      instructions: "Exercise the bounded Supabase task-note adapter.",
      assignedActorId: ACTOR,
      assignedSurface: "codex"
    });
    const { ctx } = pointReadContext({ task: delegated.task, delegation: delegated.delegation });
    ctx.dataset.runs = [];
    const appendRunEvent = (event: RunEventRecord) => {
      ctx.dataset.runEvents.push(event);
      return event;
    };
    const appendWorkflowTask = (task: WorkflowTask) => {
      const index = ctx.dataset.workflowTasks.findIndex((item) => item.id === task.id);
      if (index >= 0) ctx.dataset.workflowTasks[index] = task;
      else ctx.dataset.workflowTasks.push(task);
      return task;
    };
    const appendDelegationRecord = (record: DelegationRecord) => {
      const index = ctx.dataset.delegationRecords.findIndex((item) => item.id === record.id);
      if (index >= 0) ctx.dataset.delegationRecords[index] = record;
      else ctx.dataset.delegationRecords.push(record);
      return record;
    };

    const result = await noteDelegationProgressPoint(ctx, {
      claimWorkflowTask: () => { throw new Error("unused"); },
      completeWorkflowTask: () => { throw new Error("unused"); },
      noteDelegationProgress: () => { throw new Error("bounded Supabase point path must not require run hydration"); },
      appendRunEvent,
      appendWorkflowTask,
      appendDelegationRecord,
      flush: () => ctx.flush()
    }, {
      workspaceId: WS,
      projectId: PROJECT,
      actorId: ACTOR,
      surface: "codex",
      taskId: delegated.task.id,
      note: "append-only progress",
      idempotencyKey: "a117-append-only"
    });

    expect(result).toMatchObject({
      state: "found",
      committed: true,
      value: {
        runEvent: {
          runId: delegated.run.id,
          eventType: "DelegationProgressNoted",
          idempotencyKey: "a117-append-only"
        },
        checkedIn: true,
        newlyCheckedIn: true,
        progressRecorded: true,
        deduplicated: false
      }
    });
    expect(ctx.dataset.runs).toEqual([]);
    expect(ctx.dataset.workflowTasks.find((task) => task.id === delegated.task.id)?.status).toBe("running");
    expect(ctx.dataset.delegationRecords.find((record) => record.id === delegated.delegation.id)?.status).toBe("running");
  });

  it("does not hydrate runs, sibling tasks, or run events for an unkeyed task note", async () => {
    const source = new InMemoryHubStore(createDemoDataset());
    const delegated = source.delegateTask({
      workspaceId: WS,
      projectId: PROJECT,
      actorId: "agent_claude_code",
      surface: "claude-code",
      instructions: "Keep the unkeyed task-note read bounded.",
      assignedActorId: ACTOR,
      assignedSurface: "codex"
    });
    const task = {
      ...delegated.task,
      status: "waiting_approval" as const,
      approvalId: "approval_a117_task_note"
    };
    const { ctx, calls } = pointReadContext({ task });
    ctx.dataset.runs.push(delegated.run);
    ctx.dataset.delegationRecords.push(delegated.delegation);
    const noteStore = new InMemoryHubStore(ctx.dataset, { clone: false });

    const result = await noteDelegationProgressPoint(ctx, {
      claimWorkflowTask: () => { throw new Error("unused"); },
      completeWorkflowTask: () => { throw new Error("unused"); },
      noteDelegationProgress: (input) => noteStore.noteDelegationProgress(input),
      flush: () => ctx.flush()
    }, {
      workspaceId: WS,
      projectId: PROJECT,
      actorId: ACTOR,
      surface: "codex",
      taskId: task.id,
      note: "bounded unkeyed note"
    });

    expect(result).toMatchObject({
      state: "found",
      committed: true,
      value: { checkedIn: false, newlyCheckedIn: false, checkInStatus: "not-checked-in" }
    });
    expect(ctx.dataset.workflowTasks.find((item) => item.id === task.id)?.status).toBe("waiting_approval");
    expect(calls.filter((call) => call.method === "select").map((call) => call.table)).toEqual([
      "workflow_tasks",
      "delegation_records",
      "approval_requests"
    ]);
    expect(calls.filter((call) => call.table === "workflow_tasks" && call.method === "select")).toHaveLength(1);
    expect(calls.some((call) => call.table === "runs" || call.table === "run_events")).toBe(false);
    expect(calls).toEqual(expect.arrayContaining([
      expect.objectContaining({ table: "workflow_tasks", method: "eq", column: "id", value: task.id }),
      expect.objectContaining({ table: "workflow_tasks", method: "limit", value: 1 }),
      expect.objectContaining({ table: "delegation_records", method: "eq", column: "task_id", value: task.id }),
      expect.objectContaining({ table: "delegation_records", method: "limit", value: 1 }),
      expect.objectContaining({ table: "approval_requests", method: "eq", column: "id", value: task.approvalId }),
      expect.objectContaining({ table: "approval_requests", method: "limit", value: 1 })
    ]));
  });

  it("reads only the exact same-run idempotency event for a keyed task note", async () => {
    const source = new InMemoryHubStore(createDemoDataset());
    const delegated = source.delegateTask({
      workspaceId: WS,
      projectId: PROJECT,
      actorId: "agent_claude_code",
      surface: "claude-code",
      instructions: "Keep the keyed task-note replay read bounded.",
      assignedActorId: ACTOR,
      assignedSurface: "codex"
    });
    const task = { ...delegated.task, status: "running" as const };
    const idempotencyKey = "a117-exact-note-key";
    const duplicate = source.recordRunEvent({
      workspaceId: WS,
      projectId: PROJECT,
      runId: delegated.run.id,
      actorId: ACTOR,
      surface: "codex",
      eventType: "DelegationProgressNoted",
      idempotencyKey,
      safePayload: {
        taskId: task.id,
        delegationId: task.delegationId,
        notePreview: "bounded replay"
      }
    });
    const { ctx, calls } = pointReadContext({ task, runEvents: [duplicate] });

    const result = await noteDelegationProgressPoint(ctx, {
      claimWorkflowTask: () => { throw new Error("unused"); },
      completeWorkflowTask: () => { throw new Error("unused"); },
      noteDelegationProgress: () => { throw new Error("a durable replay must not redispatch"); },
      flush: () => ctx.flush()
    }, {
      workspaceId: WS,
      projectId: PROJECT,
      actorId: ACTOR,
      surface: "codex",
      taskId: task.id,
      note: "bounded replay",
      idempotencyKey
    });

    expect(result).toMatchObject({ state: "found", committed: true, idempotencyKey });
    expect(calls.filter((call) => call.method === "select").map((call) => call.table)).toEqual([
      "workflow_tasks",
      "delegation_records",
      "run_events"
    ]);
    expect(calls.filter((call) => call.table === "workflow_tasks" && call.method === "select")).toHaveLength(1);
    expect(calls.some((call) => call.table === "runs")).toBe(false);
    expect(calls).toEqual(expect.arrayContaining([
      expect.objectContaining({ table: "run_events", method: "eq", column: "run_id", value: task.runId }),
      expect.objectContaining({ table: "run_events", method: "eq", column: "idempotency_key", value: idempotencyKey }),
      expect.objectContaining({ table: "run_events", method: "limit", value: 1 })
    ]));
    expect(calls.some((call) => call.table === "run_events" && call.method === "order")).toBe(false);
  });

  it("reports claim commitment from the claim write result", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const task = delegatedTask(store, "Claim through the point port.");

    const result = await store.claimWorkflowTaskPoint({ workspaceId: WS, projectId: PROJECT, actorId: ACTOR, taskId: task.id });

    expect(result).toMatchObject({ state: "found", committed: true });
    expect(result.value?.task.status).toBe("running");
    expect(result.value?.task.claimToken).toBeTruthy();
  });

  it("deduplicates a retried note with the same client id", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const task = delegatedTask(store, "Note through the point port.");
    const input = {
      workspaceId: WS,
      projectId: PROJECT,
      actorId: ACTOR,
      surface: "codex" as const,
      taskId: task.id,
      note: "same note, same client id",
      idempotencyKey: "client-note-01"
    };

    const first = await store.noteDelegationProgressPoint(input);
    const second = await store.noteDelegationProgressPoint(input);

    expect(first).toMatchObject({ state: "found", committed: true });
    expect(first.idempotencyKey).toBe(input.idempotencyKey);
    expect(second).toMatchObject({
      state: "found",
      committed: true,
      idempotencyKey: input.idempotencyKey
    });
    expect(first.value?.runEvent).toBeDefined();
    expect(second.value?.runEvent?.id).toBe(first.value?.runEvent?.id);
    expect(first.value).toMatchObject({ checkedIn: true, newlyCheckedIn: true, checkInStatus: "newly-checked-in", progressRecorded: true, deduplicated: false });
    expect(second.value).toMatchObject({ checkedIn: true, newlyCheckedIn: false, checkInStatus: "already-checked-in", progressRecorded: true, deduplicated: true });
    expect(store.snapshot().runEvents.filter((event) => event.idempotencyKey === input.idempotencyKey)).toHaveLength(1);
  });

  it("keeps a creator-authored InMemory point replay durable without checking in the delegate", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const delegated = store.delegateTask({
      workspaceId: WS,
      projectId: PROJECT,
      actorId: "agent_claude_code",
      surface: "claude-code",
      instructions: "Keep creator annotations distinct from delegate liveness.",
      assignedActorId: ACTOR,
      assignedSurface: "codex"
    });
    const input = {
      workspaceId: WS,
      projectId: PROJECT,
      actorId: "agent_claude_code",
      surface: "claude-code" as const,
      taskId: delegated.task.id,
      note: "creator annotation",
      idempotencyKey: "in-memory-creator-replay-01"
    };
    const first = await store.noteDelegationProgressPoint(input);
    const replay = await store.noteDelegationProgressPoint(input);

    expect(first.value).toMatchObject({ checkedIn: false, progressRecorded: true, deduplicated: false });
    expect(replay).toMatchObject({ state: "found", committed: true });
    expect(replay.value).toMatchObject({
      runEvent: { id: first.value?.runEvent?.id },
      checkedIn: false,
      checkInStatus: "not-checked-in",
      progressRecorded: true,
      deduplicated: true
    });
    expect(store.snapshot().workflowTasks.find((task) => task.id === delegated.task.id)?.status).toBe("waiting_agent");
  });

  it.each(["sibling-task", "unrelated-type", "cross-actor"] as const)(
    "returns an explicit non-mutating InMemory point collision for %s key reuse",
    async (collisionKind) => {
      const store = new InMemoryHubStore(createDemoDataset());
      const delegated = store.delegateTask({
        workspaceId: WS,
        projectId: PROJECT,
        actorId: "agent_claude_code",
        surface: "claude-code",
        instructions: "Reject semantically unrelated point replays.",
        assignedActorId: ACTOR,
        assignedSurface: "codex"
      });
      const idempotencyKey = `in-memory-point-collision-${collisionKind}`;
      store.recordRunEvent({
        workspaceId: WS,
        projectId: PROJECT,
        runId: delegated.run.id,
        actorId: collisionKind === "cross-actor" ? "agent_claude_code" : ACTOR,
        surface: collisionKind === "cross-actor" ? "claude-code" : "codex",
        eventType: collisionKind === "unrelated-type" ? "ToolRequested" : "DelegationProgressNoted",
        idempotencyKey,
        safePayload: {
          taskId: collisionKind === "sibling-task" ? "sibling-task-id" : delegated.task.id,
          delegationId: delegated.task.delegationId,
          notePreview: "existing operation"
        }
      });
      const eventsBefore = store.snapshot().runEvents.length;

      const collision = await store.noteDelegationProgressPoint({
        workspaceId: WS,
        projectId: PROJECT,
        actorId: ACTOR,
        surface: "codex",
        taskId: delegated.task.id,
        note: "must not reuse the colliding key",
        idempotencyKey
      });

      expect(collision).toMatchObject({
        state: "unavailable",
        committed: false,
        retryable: false,
        idempotencyKey,
        value: {
          checkedIn: false,
          newlyCheckedIn: false,
          progressRecorded: false,
          deduplicated: false,
          idempotencyCollision: true
        }
      });
      expect(collision.failure).toMatch(/idempotency collision.*No progress was recorded/i);
      expect(store.snapshot().runEvents).toHaveLength(eventsBefore);
      expect(store.snapshot().workflowTasks.find((task) => task.id === delegated.task.id)?.status).toBe("waiting_agent");
    }
  );

  it("reconciles an eligible delegate check-in after only the Supabase progress event persisted", async () => {
    const source = new InMemoryHubStore(createDemoDataset());
    const delegated = source.delegateTask({
      workspaceId: WS,
      projectId: PROJECT,
      actorId: "agent_claude_code",
      surface: "claude-code",
      instructions: "Recover a partially persisted first check-in.",
      assignedActorId: ACTOR,
      assignedSurface: "codex"
    });
    const idempotencyKey = "supabase-partial-note-01";
    const duplicate = source.recordRunEvent({
      workspaceId: WS,
      projectId: PROJECT,
      runId: delegated.run.id,
      actorId: ACTOR,
      surface: "codex",
      eventType: "DelegationProgressNoted",
      idempotencyKey,
      safePayload: {
        taskId: delegated.task.id,
        delegationId: delegated.task.delegationId,
        notePreview: "checked in"
      },
      metadata: { note: "checked in" }
    });
    expect(source.snapshot().workflowTasks.find((task) => task.id === delegated.task.id)?.status).toBe("waiting_agent");

    const { ctx, calls } = pointReadContext({ task: delegated.task, runEvents: [duplicate] });
    ctx.dataset.runs.push(delegated.run);
    ctx.dataset.delegationRecords.push(delegated.delegation);
    // A prior ambiguous append can leave an optimistic same-key event in the long-lived
    // snapshot. The exact database row must replace that carrier before replay reconciliation.
    ctx.dataset.runEvents.push({ ...duplicate, id: "optimistic-a117-progress-event" });
    const replayStore = new InMemoryHubStore(ctx.dataset, { clone: false });
    let noteCalls = 0;
    const result = await noteDelegationProgressPoint(ctx, {
      claimWorkflowTask: () => { throw new Error("unused"); },
      completeWorkflowTask: () => { throw new Error("unused"); },
      noteDelegationProgress: (input) => {
        noteCalls += 1;
        return replayStore.noteDelegationProgress(input);
      },
      flush: () => ctx.flush()
    }, {
      workspaceId: WS,
      projectId: PROJECT,
      actorId: ACTOR,
      surface: "codex",
      taskId: delegated.task.id,
      note: "checked in",
      idempotencyKey
    });

    expect(result).toMatchObject({ state: "found", committed: true, idempotencyKey });
    expect(result.value).toMatchObject({
      runEvent: { id: duplicate.id },
      checkedIn: true,
      newlyCheckedIn: true,
      checkInStatus: "newly-checked-in",
      progressRecorded: true,
      deduplicated: true
    });
    expect(noteCalls).toBe(1);
    expect(calls.filter((call) => call.method === "flush")).toHaveLength(1);
    expect(ctx.dataset.workflowTasks.find((task) => task.id === delegated.task.id)?.status).toBe("running");
    expect(ctx.dataset.delegationRecords.find((record) => record.id === delegated.delegation.id)?.status).toBe("running");
    expect(ctx.dataset.runEvents.filter((event) => event.idempotencyKey === idempotencyKey)).toHaveLength(1);
  });

  it.each([
    { label: "approval-gated", status: "waiting_approval" as const, actorId: ACTOR, duplicateActorId: ACTOR, checkedIn: false, checkInStatus: "not-checked-in" as const },
    { label: "creator-authored", status: "waiting_agent" as const, actorId: "agent_claude_code", duplicateActorId: "agent_claude_code", checkedIn: false, checkInStatus: "not-checked-in" as const },
    { label: "already-running", status: "running" as const, actorId: ACTOR, duplicateActorId: ACTOR, checkedIn: true, checkInStatus: "already-checked-in" as const }
  ])("does not reconcile an ineligible Supabase duplicate for $label work", async ({ status, actorId, duplicateActorId, checkedIn, checkInStatus }) => {
    const source = new InMemoryHubStore(createDemoDataset());
    const delegated = source.delegateTask({
      workspaceId: WS,
      projectId: PROJECT,
      actorId: "agent_claude_code",
      surface: "claude-code",
      instructions: "Keep replay reconciliation inside the check-in gate.",
      assignedActorId: ACTOR,
      assignedSurface: "codex"
    });
    const task = { ...delegated.task, status };
    const idempotencyKey = `supabase-ineligible-${status}-${actorId}`;
    const duplicate = source.recordRunEvent({
      workspaceId: WS,
      projectId: PROJECT,
      runId: delegated.run.id,
      actorId: duplicateActorId,
      surface: duplicateActorId === ACTOR ? "codex" : "claude-code",
      eventType: "DelegationProgressNoted",
      idempotencyKey,
      safePayload: {
        taskId: delegated.task.id,
        delegationId: delegated.task.delegationId,
        notePreview: "duplicate"
      }
    });
    const { ctx, calls } = pointReadContext({ task, runEvents: [duplicate] });
    let noteCalls = 0;
    const result = await noteDelegationProgressPoint(ctx, {
      claimWorkflowTask: () => { throw new Error("unused"); },
      completeWorkflowTask: () => { throw new Error("unused"); },
      noteDelegationProgress: () => {
        noteCalls += 1;
        throw new Error("ineligible duplicate must not redispatch");
      },
      flush: () => ctx.flush()
    }, {
      workspaceId: WS,
      projectId: PROJECT,
      actorId,
      surface: actorId === ACTOR ? "codex" : "claude-code",
      taskId: task.id,
      note: "duplicate",
      idempotencyKey
    });

    expect(result).toMatchObject({ state: "found", committed: true, idempotencyKey });
    expect(result.value).toMatchObject({
      checkedIn,
      newlyCheckedIn: false,
      checkInStatus,
      progressRecorded: true,
      deduplicated: true
    });
    expect(noteCalls).toBe(0);
    expect(calls.filter((call) => call.method === "flush")).toHaveLength(0);
  });

  it.each(["sibling-task", "unrelated-type", "cross-actor"] as const)(
    "returns an explicit non-mutating Supabase point collision for %s key reuse",
    async (collisionKind) => {
      const source = new InMemoryHubStore(createDemoDataset());
      const delegated = source.delegateTask({
        workspaceId: WS,
        projectId: PROJECT,
        actorId: "agent_claude_code",
        surface: "claude-code",
        instructions: "Reject unrelated durable point replays.",
        assignedActorId: ACTOR,
        assignedSurface: "codex"
      });
      const idempotencyKey = `supabase-point-collision-${collisionKind}`;
      const duplicate = source.recordRunEvent({
        workspaceId: WS,
        projectId: PROJECT,
        runId: delegated.run.id,
        actorId: collisionKind === "cross-actor" ? "agent_claude_code" : ACTOR,
        surface: collisionKind === "cross-actor" ? "claude-code" : "codex",
        eventType: collisionKind === "unrelated-type" ? "ToolRequested" : "DelegationProgressNoted",
        idempotencyKey,
        safePayload: {
          taskId: collisionKind === "sibling-task" ? "sibling-task-id" : delegated.task.id,
          delegationId: delegated.task.delegationId,
          notePreview: "existing operation"
        }
      });
      const { ctx, calls } = pointReadContext({ task: delegated.task, runEvents: [duplicate] });
      let noteCalls = 0;

      const collision = await noteDelegationProgressPoint(ctx, {
        claimWorkflowTask: () => { throw new Error("unused"); },
        completeWorkflowTask: () => { throw new Error("unused"); },
        noteDelegationProgress: () => {
          noteCalls += 1;
          throw new Error("collision must not redispatch");
        },
        flush: () => ctx.flush()
      }, {
        workspaceId: WS,
        projectId: PROJECT,
        actorId: ACTOR,
        surface: "codex",
        taskId: delegated.task.id,
        note: "must not reuse the colliding key",
        idempotencyKey
      });

      expect(collision).toMatchObject({
        state: "unavailable",
        committed: false,
        retryable: false,
        idempotencyKey,
        value: {
          checkedIn: false,
          newlyCheckedIn: false,
          progressRecorded: false,
          deduplicated: false,
          idempotencyCollision: true
        }
      });
      expect(collision.failure).toMatch(/idempotency collision.*No progress was recorded/i);
      expect(noteCalls).toBe(0);
      expect(calls.filter((call) => call.method === "flush")).toHaveLength(0);
      expect(ctx.dataset.workflowTasks.find((task) => task.id === delegated.task.id)?.status).toBe("waiting_agent");
    }
  );

  it("treats completion of an already-terminal task as committed and idempotent", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const task = delegatedTask(store, "Complete through the point port.");
    const input = {
      workspaceId: WS,
      projectId: PROJECT,
      actorId: ACTOR,
      taskId: task.id,
      safeResult: { summary: "done" }
    };

    const first = await store.completeWorkflowTaskPoint(input);
    const second = await store.completeWorkflowTaskPoint(input);

    expect(first).toMatchObject({ state: "found", committed: true });
    expect(second).toMatchObject({ state: "found", committed: true, failure: "already-terminal" });
    expect(second.value?.task.status).toBe("succeeded");
  });

  it("reports unknown commitment when Supabase times out after dispatching the write", async () => {
    const source = new InMemoryHubStore(createDemoDataset());
    const task = delegatedTask(source, "Ambiguous Supabase completion.");
    const { ctx } = pointReadContext({ task, rejectFlush: true });
    const store = {
      completeWorkflowTask: () => ({ task: { ...task, status: "succeeded" as const }, receipt: {} }),
      claimWorkflowTask: () => ({ task, receipt: {} }),
      noteDelegationProgress: () => { throw new Error("not used"); },
      flush: () => ctx.flush()
    };

    const result = await completeWorkflowTaskPoint(ctx, store as never, {
      workspaceId: WS,
      projectId: PROJECT,
      actorId: ACTOR,
      taskId: task.id,
      safeResult: { summary: "done" }
    });

    expect(result).toMatchObject({ state: "unavailable", retryable: true });
    expect(result.committed).toBeUndefined();
    expect(result.failure).toMatch(/whether it committed is unknown/i);
  });

  it("echoes the caller completion key on every result branch, like the note path", async () => {
    // Non-CLI consumers (MCP, web) have no handler to re-attach the key: if core does not echo it,
    // an ambiguous completion arrives with no key to replay with.
    const source = new InMemoryHubStore(createDemoDataset());
    const task = delegatedTask(source, "Echo the completion key.");
    const idempotencyKey = "caller-complete-echo-01";
    const input = { workspaceId: WS, projectId: PROJECT, actorId: ACTOR, taskId: task.id, idempotencyKey, safeResult: { summary: "done" } };

    const ambiguousCtx = pointReadContext({ task, rejectFlush: true }).ctx;
    const ambiguous = await completeWorkflowTaskPoint(ambiguousCtx, {
      completeWorkflowTask: () => ({ task: { ...task, status: "succeeded" as const }, receipt: {} }),
      claimWorkflowTask: () => ({ task, receipt: {} }),
      noteDelegationProgress: () => { throw new Error("not used"); },
      flush: () => ambiguousCtx.flush()
    } as never, input);
    expect(ambiguous).toMatchObject({ state: "unavailable", idempotencyKey });

    const store = new InMemoryHubStore(createDemoDataset());
    const localTask = delegatedTask(store, "Echo the completion key in memory.");
    const localInput = { ...input, taskId: localTask.id };
    const committed = await store.completeWorkflowTaskPoint(localInput);
    const alreadyTerminal = await store.completeWorkflowTaskPoint(localInput);
    const absent = await store.completeWorkflowTaskPoint({ ...localInput, taskId: "00000000-0000-4000-8000-00000000dead" });

    expect(committed).toMatchObject({ state: "found", committed: true, idempotencyKey });
    expect(alreadyTerminal).toMatchObject({ state: "found", committed: true, idempotencyKey });
    expect(absent).toMatchObject({ state: "absent", idempotencyKey });
  });
});

describe("resolveAgentEnrollmentPoint", () => {
  it("returns unavailable with credential-safe retry guidance when the keyed RPC times out", async () => {
    const ctx = {
      recordStoreRead: () => {},
      client: {
        rpc: async () => {
          throw new Error("TimeoutError: resolve_agent_enrollment timed out");
        }
      }
    } as unknown as SupabaseStoreContext;

    const result = await resolveAgentEnrollmentPoint(ctx, "fake-token-hash");

    expect(result).toMatchObject({ state: "unavailable", retryable: true });
    expect(result.failure).toMatch(/agent token IS present.*retry shortly.*do not rotate credentials/i);
  });

  it("surfaces permanent enrollment failures instead of prescribing credential retries", async () => {
    const ctx = {
      recordStoreRead: () => {},
      client: {
        rpc: async () => {
          throw new TypeError("enrollment response mapper contract violated");
        }
      }
    } as unknown as SupabaseStoreContext;

    await expect(resolveAgentEnrollmentPoint(ctx, "fake-token-hash"))
      .rejects.toThrow(/mapper contract violated/);
  });
});

describe("point-operation hydration diets", () => {
  it.each(["task-status", "task-claim", "task-complete", "task:note"])(
    "%s excludes executionControl",
    (command) => {
      const options = cliDispatchHydrationOptions(command);
      expect(options.sections).toEqual(["kernel"]);
      expect(options.requiredSections).not.toContain("executionControl");
      expect(options.requiredSections).not.toContain("execution");
    }
  );
});
