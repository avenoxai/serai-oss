import type { SupabaseClient } from "@supabase/supabase-js";
import { describe, expect, it } from "vitest";

import { createDemoDataset } from "../src/fixtures.js";
import { createReceipt } from "../src/receipt.js";
import { InMemoryHubStore } from "../src/store/in-memory.js";
import type { SupabaseStoreContext } from "../src/supabase/context.js";
import type { DbRecord } from "../src/supabase/row-mappers.js";
import {
  appendWorkflowTask,
  persistWorkflowTask
} from "../src/supabase/repositories/workflow-tasks.js";
import type { WorkflowTask } from "../src/types.js";

const WORKSPACE_ID = "11111111-1111-4111-8111-111111111111";
const PROJECT_ID = "22222222-2222-4222-8222-222222222222";
const OWNER_ID = "33333333-3333-4333-8333-333333333333";
const ACTOR_ID = "44444444-4444-4444-8444-444444444444";
const TASK_ID = "55555555-5555-4555-8555-555555555555";
const RECEIPT_ID = "66666666-6666-4666-8666-666666666666";
const RESULT_RECEIPT_ID = "77777777-7777-4777-8777-777777777777";

interface EnqueuedWrite {
  action: () => Promise<void>;
  options?: { nonFatal?: boolean; dependsOn?: number[]; dependencyLabel?: string };
  applied: boolean;
}

interface TaskClientState {
  upserts: DbRecord[];
  updates: DbRecord[];
  updateResult: Array<{ id: string }>;
}

function workflowTask(overrides: Partial<WorkflowTask> = {}): WorkflowTask {
  return {
    id: TASK_ID,
    workspaceId: WORKSPACE_ID,
    projectId: PROJECT_ID,
    scope: "project",
    kind: "delegation",
    status: "waiting_agent",
    title: "Persist the receipt-linked workflow task",
    actorId: ACTOR_ID,
    receiptId: RECEIPT_ID,
    resultReceiptId: RESULT_RECEIPT_ID,
    safeInput: {},
    sourceReceiptIds: [RECEIPT_ID],
    createdAt: "2026-08-20T09:00:00.000Z",
    updatedAt: "2026-08-20T09:00:00.000Z",
    version: 1,
    ...overrides
  };
}

function createTaskClient(state: TaskClientState): SupabaseClient {
  return {
    from: (table: string) => {
      if (table !== "workflow_tasks") throw new Error(`Unexpected table ${table}`);
      const builder = {
        upsert: async (row: DbRecord) => {
          state.upserts.push(row);
          return { data: [row], error: null };
        },
        update: (row: DbRecord) => {
          state.updates.push(row);
          return builder;
        },
        eq: () => builder,
        select: async () => ({ data: state.updateResult, error: null })
      };
      return builder;
    }
  } as unknown as SupabaseClient;
}

function createContext(input: {
  receiptWriteSequences?: Map<string, number>;
  updateResult?: Array<{ id: string }>;
} = {}) {
  const dataset = createDemoDataset();
  dataset.workflowTasks = [];
  const enqueued: EnqueuedWrite[] = [];
  const clientState: TaskClientState = {
    upserts: [],
    updates: [],
    updateResult: input.updateResult ?? [{ id: TASK_ID }]
  };
  const ctx = {
    dataset,
    client: createTaskClient(clientState),
    receiptWriteSequences: input.receiptWriteSequences ?? new Map(),
    resolveAlias: (value: string) => value,
    resolveActorRefs: async (record: { workspaceId: string; projectId?: string; actorId: string }) => ({
      workspaceId: record.workspaceId,
      projectId: record.projectId,
      ownerId: OWNER_ID,
      actorId: record.actorId
    }),
    recordStoreWrite: () => {},
    enqueue: (
      action: () => Promise<void>,
      options?: { nonFatal?: boolean; dependsOn?: number[]; dependencyLabel?: string }
    ) => {
      enqueued.push({ action, options, applied: false });
      return enqueued.length;
    }
  } as unknown as SupabaseStoreContext;
  return { ctx, enqueued, clientState };
}

async function applyReadyWrites(
  enqueued: EnqueuedWrite[],
  dependencyOutcomes: Map<number, "pending" | "succeeded" | "failed">
): Promise<void> {
  for (const write of enqueued) {
    if (write.applied) continue;
    const dependencies = write.options?.dependsOn ?? [];
    if (!dependencies.every((sequence) => dependencyOutcomes.get(sequence) === "succeeded")) continue;
    await write.action();
    write.applied = true;
  }
}

describe("workflow-task receipt persistence", () => {
  it("carries both receipt foreign keys and pins their enqueue dependencies", async () => {
    const { ctx, enqueued, clientState } = createContext({
      receiptWriteSequences: new Map([
        [RECEIPT_ID, 17],
        [RESULT_RECEIPT_ID, 19]
      ])
    });

    appendWorkflowTask(ctx, workflowTask());

    expect(enqueued).toHaveLength(1);
    expect(enqueued[0]?.options).toEqual({
      dependsOn: [17, 19],
      dependencyLabel: `workflow task ${TASK_ID} receipt prerequisite`
    });

    await enqueued[0]!.action();
    expect(clientState.upserts).toHaveLength(1);
    expect(clientState.upserts[0]).toMatchObject({
      receipt_id: RECEIPT_ID,
      result_receipt_id: RESULT_RECEIPT_ID
    });
  });

  it("defers a task behind an unapplied receipt and applies it after the prerequisite succeeds", async () => {
    const receiptSequence = 23;
    const dependencyOutcomes = new Map<number, "pending" | "succeeded" | "failed">([
      [receiptSequence, "pending"]
    ]);
    const { ctx, enqueued, clientState } = createContext({
      receiptWriteSequences: new Map([[RECEIPT_ID, receiptSequence]])
    });

    appendWorkflowTask(ctx, workflowTask({ resultReceiptId: undefined }));
    await applyReadyWrites(enqueued, dependencyOutcomes);
    expect(clientState.upserts).toHaveLength(0);

    dependencyOutcomes.set(receiptSequence, "succeeded");
    await applyReadyWrites(enqueued, dependencyOutcomes);
    expect(clientState.upserts).toHaveLength(1);
    expect(clientState.upserts[0]?.receipt_id).toBe(RECEIPT_ID);
  });

  it("persists a receipt-less task tolerantly while never overwriting durable receipt links", async () => {
    const { ctx, clientState } = createContext({ updateResult: [] });

    await persistWorkflowTask(ctx, workflowTask({ receiptId: undefined, resultReceiptId: undefined }));
    // Tolerant upsert: the row lands (legacy/replay rows stay writable) with BOTH receipt
    // columns omitted, so a durable link hidden by a cold/windowed projection is preserved
    // (omitted columns are never overwritten on conflict) and the task write cannot be
    // hard-failed just to protect a pointer.
    expect(clientState.upserts).toHaveLength(1);
    expect(clientState.upserts[0]).not.toHaveProperty("receipt_id");
    expect(clientState.upserts[0]).not.toHaveProperty("result_receipt_id");
  });
});

describe("in-memory workflow-task receipt ordering", () => {
  it("requires creation and changed result receipts to be appended before the task write", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const creationReceipt = createReceipt({
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      toolName: "hub_workflow_receipt_ordering",
      riskLevel: "write",
      status: "executed",
      input: { phase: "creation" }
    });
    const task = workflowTask({
      id: "workflow_receipt_ordering_task",
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      receiptId: creationReceipt.id,
      resultReceiptId: undefined,
      sourceReceiptIds: [creationReceipt.id]
    });

    expect(() => store.appendWorkflowTask(task)).toThrow(
      `Workflow task ${task.id} receipt dependency ${creationReceipt.id} must be appended before the task write.`
    );
    expect(store.snapshot().workflowTasks.some((item) => item.id === task.id)).toBe(false);

    store.appendReceipt(creationReceipt);
    expect(store.appendWorkflowTask(task)).toEqual(task);

    const resultReceipt = createReceipt({
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      toolName: "hub_workflow_receipt_ordering",
      riskLevel: "write",
      status: "executed",
      input: { phase: "result" }
    });
    expect(() => store.appendWorkflowTask({ ...task, resultReceiptId: resultReceipt.id })).toThrow(
      `Workflow task ${task.id} receipt dependency ${resultReceipt.id} must be appended before the task write.`
    );
    expect(store.snapshot().workflowTasks.find((item) => item.id === task.id)?.resultReceiptId).toBeUndefined();

    store.appendReceipt(resultReceipt);
    expect(store.appendWorkflowTask({ ...task, resultReceiptId: resultReceipt.id }).resultReceiptId).toBe(
      resultReceipt.id
    );
  });

  it("keeps receipt-less tasks appendable (legacy rows and historical event-log replays)", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const task = workflowTask({ id: "receiptless_workflow_task", receiptId: undefined, resultReceiptId: undefined });

    // The ordering guard covers only receipts a task actually claims to carry; a receipt-less
    // append must keep working or replaying pre-A18 event logs would throw mid-load.
    expect(store.appendWorkflowTask(task).id).toBe(task.id);
    expect(store.snapshot().workflowTasks.some((item) => item.id === task.id)).toBe(true);
  });
});
