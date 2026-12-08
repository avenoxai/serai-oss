import { describe, expect, it } from "vitest";

import { createDemoDataset } from "../src/fixtures.js";
import { InMemoryHubStore } from "../src/store/in-memory.js";
import type { WorkflowTask } from "../src/types.js";

const WORKSPACE_ID = "ws_demo";
const PROJECT_ID = "proj_serai";
const ACTOR_ID = "agent_codex";
const NOW = "2026-08-23T12:00:00.000Z";

function receiptlessTask(overrides: Partial<WorkflowTask> = {}): WorkflowTask {
  return {
    id: "task_a18_receiptless",
    workspaceId: WORKSPACE_ID,
    projectId: PROJECT_ID,
    scope: "project",
    kind: "manual",
    status: "waiting_agent",
    title: "Complete a historical receipt-less task",
    actorId: ACTOR_ID,
    idempotencyKey: "a18-receiptless-task",
    safeInput: {},
    sourceReceiptIds: [],
    createdAt: "2026-08-22T12:00:00.000Z",
    updatedAt: "2026-08-22T12:00:00.000Z",
    version: 1,
    ...overrides
  };
}

function freshStore(): InMemoryHubStore {
  const dataset = createDemoDataset();
  dataset.workflowTasks = [];
  return new InMemoryHubStore(dataset, { clone: false });
}

describe("workflow-task creation receipt writers (A18)", () => {
  it("attaches a canonical creation receipt before terminal completion rewrites a receipt-less task", () => {
    const store = freshStore();
    const orphan = store.appendWorkflowTask(receiptlessTask());

    const completed = store.completeWorkflowTask({
      workspaceId: WORKSPACE_ID,
      projectId: PROJECT_ID,
      actorId: ACTOR_ID,
      taskId: orphan.id,
      safeResult: { summary: "historical task completed" },
      now: NOW
    });

    expect(completed.task.receiptId).toBeDefined();
    expect(completed.task.resultReceiptId).toBe(completed.receipt.id);
    expect(completed.task.receiptId).not.toBe(completed.task.resultReceiptId);
    expect(completed.task.sourceReceiptIds).toEqual(
      expect.arrayContaining([completed.task.receiptId!, completed.receipt.id])
    );
    expect(store.snapshot().receipts.find((receipt) => receipt.id === completed.task.receiptId)).toMatchObject({
      toolName: "hub_create_workflow_task",
      idempotencyKey: "a18-receiptless-task:hub_create_workflow_task",
      metadata: {
        creationReceiptRepair: true,
        missingReceiptLink: true
      }
    });
  });

  it("repairs an idempotent creation retry instead of returning a receipt-less existing task", () => {
    const store = freshStore();
    const orphan = store.appendWorkflowTask(receiptlessTask({ id: "task_a18_retry" }));

    const retried = store.createWorkflowTask({
      workspaceId: WORKSPACE_ID,
      projectId: PROJECT_ID,
      actorId: ACTOR_ID,
      surface: "codex",
      kind: "manual",
      title: orphan.title,
      idempotencyKey: orphan.idempotencyKey,
      now: NOW
    });

    expect(retried).toMatchObject({ existing: true, deduplicated: true });
    expect(retried.task.id).toBe(orphan.id);
    expect(retried.task.receiptId).toBe(retried.receipt.id);
    expect(retried.task.sourceReceiptIds).toContain(retried.receipt.id);
    expect(retried.receipt.metadata).toMatchObject({
      creationReceiptRepair: true,
      missingReceiptLink: true
    });
  });

  it("preserves an existing creation receipt without minting a repair receipt on completion", () => {
    const store = freshStore();
    const created = store.createWorkflowTask({
      workspaceId: WORKSPACE_ID,
      projectId: PROJECT_ID,
      actorId: ACTOR_ID,
      surface: "codex",
      kind: "manual",
      title: "Complete a receipt-linked task",
      idempotencyKey: "a18-linked-task",
      now: "2026-08-23T11:00:00.000Z"
    });
    const creationReceiptCount = store.snapshot().receipts.filter(
      (receipt) => receipt.toolName === "hub_create_workflow_task"
    ).length;

    const completed = store.completeWorkflowTask({
      workspaceId: WORKSPACE_ID,
      projectId: PROJECT_ID,
      actorId: ACTOR_ID,
      taskId: created.task.id,
      safeResult: { summary: "linked task completed" },
      now: NOW
    });

    expect(completed.task.receiptId).toBe(created.receipt.id);
    expect(store.snapshot().receipts.filter(
      (receipt) => receipt.toolName === "hub_create_workflow_task"
    )).toHaveLength(creationReceiptCount);
  });
});
