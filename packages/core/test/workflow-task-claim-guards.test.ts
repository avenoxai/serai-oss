import { describe, expect, it } from "vitest";
import { createApprovalPlan } from "../src/approvals.js";
import { createDemoDataset } from "../src/fixtures.js";
import {
  isTerminalWorkflowTaskStatus,
  listWorkflowTasksFromDataset,
  planWorkflowTaskClaim
} from "../src/workflow-runs.js";
import type { HubDataset, WorkflowTask, WorkflowTaskStatus } from "../src/types.js";

const WORKSPACE_ID = "ws_demo";
const PROJECT_ID = "proj_serai";
const CREATOR_ID = "agent_creator";
const WORKER_ID = "agent_worker";
const CLAIM_FIXED = "00000000-0000-4000-8000-000000000001";
const CLAIM_NEW = "00000000-0000-4000-8000-000000000002";
const CLAIM_AFTER_APPROVAL = "00000000-0000-4000-8000-000000000003";
const CLAIM_OK = "00000000-0000-4000-8000-000000000004";

function workflowTask(overrides: Partial<WorkflowTask> = {}): WorkflowTask {
  return {
    id: "task_claimable",
    workspaceId: WORKSPACE_ID,
    scope: "project",
    projectId: PROJECT_ID,
    kind: "delegation",
    status: "waiting_agent",
    title: "Claimable task",
    actorId: CREATOR_ID,
    assignedActorId: WORKER_ID,
    assignedSurface: "codex",
    safeInput: {},
    sourceReceiptIds: [],
    createdAt: "2026-06-21T12:00:00.000Z",
    updatedAt: "2026-06-21T12:00:00.000Z",
    version: 1,
    ...overrides
  };
}

function datasetWithTasks(tasks: WorkflowTask[]): HubDataset {
  const dataset = createDemoDataset();
  dataset.workflowTasks = tasks;
  return dataset;
}

function claimInput(overrides: Partial<Parameters<typeof planWorkflowTaskClaim>[1]> = {}) {
  return {
    workspaceId: WORKSPACE_ID,
    projectId: PROJECT_ID,
    actorId: WORKER_ID,
    taskId: "task_claimable",
    now: "2026-06-21T12:00:00.000Z",
    ...overrides
  };
}

describe("isTerminalWorkflowTaskStatus", () => {
  it.each(["succeeded", "failed", "cancelled", "blocked"] as const)(
    "classifies %s as terminal",
    (status) => {
      expect(isTerminalWorkflowTaskStatus(status)).toBe(true);
    }
  );

  it.each(["waiting_agent", "waiting_approval", "running"] as const)(
    "classifies %s as non-terminal",
    (status) => {
      expect(isTerminalWorkflowTaskStatus(status)).toBe(false);
    }
  );
});

describe("listWorkflowTasksFromDataset", () => {
  it("uses waiting_agent as the default for an omitted or empty status filter", () => {
    const waiting = workflowTask({ id: "task_waiting", status: "waiting_agent" });
    const running = workflowTask({ id: "task_running", status: "running" });
    const dataset = datasetWithTasks([running, waiting]);

    expect(
      listWorkflowTasksFromDataset(dataset, {
        workspaceId: WORKSPACE_ID,
        projectId: PROJECT_ID,
        assignedActorId: WORKER_ID
      }).map((task) => task.id)
    ).toEqual(["task_waiting"]);
    expect(
      listWorkflowTasksFromDataset(dataset, {
        workspaceId: WORKSPACE_ID,
        projectId: PROJECT_ID,
        assignedActorId: WORKER_ID,
        status: []
      }).map((task) => task.id)
    ).toEqual(["task_waiting"]);
  });

  it.each([
    { limit: -1, expectedIds: [] },
    { limit: 0, expectedIds: [] },
    { limit: 2.9, expectedIds: ["task_a", "task_b"] }
  ] as const)("normalizes limit boundary $limit", ({ limit, expectedIds }) => {
    const dataset = datasetWithTasks([
      workflowTask({ id: "task_c", createdAt: "2026-06-21T12:00:03.000Z" }),
      workflowTask({ id: "task_a", createdAt: "2026-06-21T12:00:01.000Z" }),
      workflowTask({ id: "task_b", createdAt: "2026-06-21T12:00:02.000Z" })
    ]);

    const tasks = listWorkflowTasksFromDataset(dataset, {
      workspaceId: WORKSPACE_ID,
      projectId: PROJECT_ID,
      assignedActorId: WORKER_ID,
      limit
    });

    expect(tasks.map((task) => task.id)).toEqual(expectedIds);
  });

  it("sorts identical createdAt values by task id for deterministic inbox reads", () => {
    const dataset = datasetWithTasks([
      workflowTask({ id: "task_z" }),
      workflowTask({ id: "task_a" }),
      workflowTask({ id: "task_m" })
    ]);

    const tasks = listWorkflowTasksFromDataset(dataset, {
      workspaceId: WORKSPACE_ID,
      projectId: PROJECT_ID,
      assignedActorId: WORKER_ID
    });

    expect(tasks.map((task) => task.id)).toEqual(["task_a", "task_m", "task_z"]);
  });
});

describe("planWorkflowTaskClaim", () => {
  it.each([
    {
      name: "missing task",
      tasks: [],
      input: claimInput({ taskId: "task_missing" }),
      expected: /Workflow task task_missing not found in scope\./
    },
    {
      name: "unassigned task claimed by non-creator",
      tasks: [workflowTask({ assignedActorId: undefined })],
      input: claimInput({ actorId: WORKER_ID }),
      expected: /Workflow task task_claimable can only be claimed by its creator\./
    },
    {
      name: "assigned task claimed by creator",
      tasks: [workflowTask()],
      input: claimInput({ actorId: CREATOR_ID }),
      expected: /Workflow task task_claimable is assigned to agent_worker; agent_creator cannot claim it\./
    },
    {
      name: "waiting approval without an approval record",
      tasks: [workflowTask({ status: "waiting_approval", approvalId: "appr_missing" })],
      input: claimInput(),
      expected: /Workflow task task_claimable is waiting for approval appr_missing\./
    },
    {
      name: "waiting approval status with no approval id",
      tasks: [workflowTask({ status: "waiting_approval" })],
      input: claimInput(),
      expected: /Workflow task task_claimable cannot be claimed from status waiting_approval\./
    },
    {
      name: "active claim held by another actor",
      tasks: [
        workflowTask({
          status: "running",
          claimToken: "claim_other",
          claimedByActorId: "agent_other",
          claimLeaseExpiresAt: "2026-06-21T12:05:00.000Z"
        })
      ],
      input: claimInput({ now: "2026-06-21T12:04:59.000Z" }),
      expected: /Workflow task task_claimable is already claimed by agent_other until 2026-06-21T12:05:00\.000Z\./
    }
  ])("rejects invalid claim: $name", ({ tasks, input, expected }) => {
    expect(() => planWorkflowTaskClaim(datasetWithTasks(tasks), input)).toThrow(expected);
  });

  it.each(["succeeded", "failed", "cancelled", "blocked"] as const)(
    "rejects terminal status %s with an exact task-status message",
    (status) => {
      expect(() =>
        planWorkflowTaskClaim(
          datasetWithTasks([workflowTask({ status })]),
          claimInput()
        )
      ).toThrow(new RegExp(`Workflow task task_claimable is already ${status}\\.`));
    }
  );

  it.each([
    { leaseSeconds: 0, expectedExpiresAt: "2026-06-21T12:00:01.000Z" },
    { leaseSeconds: -10, expectedExpiresAt: "2026-06-21T12:00:01.000Z" },
    { leaseSeconds: 0.4, expectedExpiresAt: "2026-06-21T12:00:01.000Z" },
    { leaseSeconds: 2.9, expectedExpiresAt: "2026-06-21T12:00:02.000Z" }
  ])("floors leaseSeconds boundary $leaseSeconds to a positive whole-second lease", ({ leaseSeconds, expectedExpiresAt }) => {
    const plan = planWorkflowTaskClaim(
      datasetWithTasks([workflowTask()]),
      claimInput({ leaseSeconds }),
      CLAIM_FIXED
    );

    expect(plan.kind).toBe("claim");
    if (plan.kind !== "claim") throw new Error("expected a claim plan");
    expect(plan.claimToken).toBe(CLAIM_FIXED);
    expect(plan.claimLeaseExpiresAt).toBe(expectedExpiresAt);
    expect(plan.claimedTask).toMatchObject({
      status: "running",
      claimedByActorId: WORKER_ID,
      claimToken: CLAIM_FIXED,
      claimLeaseExpiresAt: expectedExpiresAt,
      startedAt: "2026-06-21T12:00:00.000Z",
      version: 2
    });
    expect(plan.receipt.metadata).toMatchObject({
      taskId: "task_claimable",
      previousStatus: "waiting_agent",
      previousVersion: 1,
      claimLeaseExpiresAt: expectedExpiresAt
    });
  });

  it("returns an idempotent receipt for the same actor while its lease is active", () => {
    const activeTask = workflowTask({
      status: "running",
      claimedByActorId: WORKER_ID,
      claimToken: "claim_active",
      claimLeaseExpiresAt: "2026-06-21T12:05:00.000Z",
      startedAt: "2026-06-21T12:00:00.000Z",
      version: 2
    });

    const plan = planWorkflowTaskClaim(
      datasetWithTasks([activeTask]),
      claimInput({ now: "2026-06-21T12:04:59.000Z" }),
      CLAIM_NEW
    );

    expect(plan.kind).toBe("idempotent");
    if (plan.kind !== "idempotent") throw new Error("expected an idempotent claim plan");
    expect(plan.task.claimToken).toBe("claim_active");
    expect(plan.receipt.metadata).toMatchObject({
      taskId: "task_claimable",
      idempotentClaim: true,
      claimLeaseExpiresAt: "2026-06-21T12:05:00.000Z"
    });
  });

  it("reclaims a running task exactly at the lease expiry boundary", () => {
    const activeTask = workflowTask({
      status: "running",
      claimedByActorId: WORKER_ID,
      claimToken: "claim_old",
      claimLeaseExpiresAt: "2026-06-21T12:05:00.000Z",
      startedAt: "2026-06-21T12:00:00.000Z",
      version: 2
    });

    const plan = planWorkflowTaskClaim(
      datasetWithTasks([activeTask]),
      claimInput({ now: "2026-06-21T12:05:00.000Z" }),
      CLAIM_NEW
    );

    expect(plan.kind).toBe("claim");
    if (plan.kind !== "claim") throw new Error("expected a reclaim plan");
    expect(plan.claimedTask).toMatchObject({
      status: "running",
      claimedByActorId: WORKER_ID,
      claimToken: CLAIM_NEW,
      claimLeaseExpiresAt: "2026-06-21T12:20:00.000Z",
      version: 3
    });
  });

  it("blocks pending approval-backed tasks and allows them once the approval is approved", () => {
    const approvalPlan = createApprovalPlan({
      workspaceId: WORKSPACE_ID,
      projectId: PROJECT_ID,
      actorId: CREATOR_ID,
      surface: "codex",
      toolName: "github.push_branch",
      reason: "Delegate push branch",
      riskLevel: "write"
    });
    const task = workflowTask({
      status: "waiting_agent",
      approvalId: approvalPlan.approval.id
    });
    const pendingDataset = datasetWithTasks([task]);
    pendingDataset.approvals = [approvalPlan.approval];

    expect(() => planWorkflowTaskClaim(pendingDataset, claimInput())).toThrow(
      new RegExp(`Workflow task task_claimable is waiting for approval ${approvalPlan.approval.id}\\.`)
    );

    const approvedDataset = datasetWithTasks([task]);
    approvedDataset.approvals = [{ ...approvalPlan.approval, status: "approved" }];
    const plan = planWorkflowTaskClaim(approvedDataset, claimInput(), CLAIM_AFTER_APPROVAL);

    expect(plan.kind).toBe("claim");
    if (plan.kind !== "claim") throw new Error("expected approved task to be claimable");
    expect(plan.claimedTask.claimToken).toBe(CLAIM_AFTER_APPROVAL);
  });

  it.each([
    "waiting_agent",
    "waiting_approval",
    "running",
    "succeeded",
    "failed",
    "cancelled",
    "blocked"
  ] as WorkflowTaskStatus[])("keeps status-specific claim errors stable for %s", (status) => {
    const task = workflowTask({
      status,
      ...(status === "running"
        ? {
            claimedByActorId: "agent_other",
            claimToken: "claim_other",
            claimLeaseExpiresAt: "2026-06-21T12:05:00.000Z"
          }
        : {})
    });

    if (status === "waiting_agent") {
      expect(planWorkflowTaskClaim(datasetWithTasks([task]), claimInput(), CLAIM_OK).kind).toBe("claim");
      return;
    }

    expect(() => planWorkflowTaskClaim(datasetWithTasks([task]), claimInput())).toThrow(/Workflow task task_claimable/);
  });
});
