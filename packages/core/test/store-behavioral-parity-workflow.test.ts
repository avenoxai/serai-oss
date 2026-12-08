import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createEmptyDataset } from "../src/store.js";
import { InMemoryHubStore } from "../src/store/in-memory.js";
import { JsonlHubStore } from "../src/store/jsonl.js";
import { SqliteHubStore } from "../src/store/sqlite.js";

const SCOPE = { workspaceId: "ws-workflow-parity", projectId: "proj-workflow-parity" } as const;
const CREATOR = "actor-orchestrator";
const WORKER = "actor-worker";
const OTHER_WORKER = "actor-other-worker";
const CREATED_AT = "2026-09-01T10:00:00.000Z";
const FIRST_CLAIM_AT = "2026-09-01T10:01:00.000Z";
const ACTIVE_LEASE_RECLAIM_AT = "2026-09-01T10:01:30.000Z";
const RECLAIM_AT = "2026-09-01T10:02:01.000Z";
const COMPLETE_AT = "2026-09-01T10:02:02.000Z";

type WorkflowStore = Pick<
  InMemoryHubStore,
  "createWorkflowTask" | "claimWorkflowTask" | "completeWorkflowTask" | "readWorkflowTask" | "snapshot"
>;

type Summary = ReturnType<typeof runLifecycle>;

interface OpenedBackend {
  name: string;
  store: WorkflowStore;
  reopen?: () => WorkflowStore;
}

let tempDir: string;
let fileSequence = 0;
const openSqliteStores = new Set<SqliteHubStore>();

function backends(): Array<{ name: string; open: () => OpenedBackend }> {
  return [
    {
      name: "InMemoryHubStore",
      open: () => ({ name: "InMemoryHubStore", store: new InMemoryHubStore(createEmptyDataset()) })
    },
    {
      name: "JsonlHubStore",
      open: () => {
        const path = join(tempDir, `workflow-${fileSequence++}.jsonl`);
        return {
          name: "JsonlHubStore",
          store: new JsonlHubStore(createEmptyDataset(), path),
          reopen: () => new JsonlHubStore(createEmptyDataset(), path)
        };
      }
    },
    {
      name: "SqliteHubStore",
      open: () => {
        const path = join(tempDir, `workflow-${fileSequence++}.sqlite`);
        const first = new SqliteHubStore(createEmptyDataset(), path);
        openSqliteStores.add(first);
        return {
          name: "SqliteHubStore",
          store: first,
          reopen: () => {
            first.close();
            openSqliteStores.delete(first);
            const reopened = new SqliteHubStore(createEmptyDataset(), path);
            openSqliteStores.add(reopened);
            return reopened;
          }
        };
      }
    }
  ];
}

function stateSummary(store: WorkflowStore, taskId: string) {
  const task = store.readWorkflowTask({ ...SCOPE, taskId });
  if (!task) throw new Error("Parity scenario lost its workflow task.");
  const taskReceipts = store.snapshot().receipts.filter((receipt) =>
    receipt.metadata?.taskId === taskId || receipt.toolName === "hub_create_workflow_task"
  );
  return {
    status: task.status,
    version: task.version,
    assignedActorId: task.assignedActorId,
    safeResult: task.safeResult,
    hasCreationReceipt: Boolean(task.receiptId),
    hasResultReceipt: Boolean(task.resultReceiptId),
    claimReleased: task.claimToken === undefined && task.claimLeaseExpiresAt === undefined,
    sourceReceiptCount: task.sourceReceiptIds.length,
    receiptTools: taskReceipts.map((receipt) => receipt.toolName),
    receiptStatuses: taskReceipts.map((receipt) => receipt.status),
    receiptSequences: taskReceipts.map((receipt) => receipt.sequence)
  };
}

function runLifecycle(store: WorkflowStore) {
  const created = store.createWorkflowTask({
    ...SCOPE,
    actorId: CREATOR,
    surface: "codex",
    kind: "delegation",
    title: "Exercise workflow store parity",
    assignedActorId: WORKER,
    assignedSurface: "codex",
    safeInput: { contract: "claim-complete-release" },
    idempotencyKey: "workflow-parity-task",
    now: CREATED_AT
  });
  const firstClaim = store.claimWorkflowTask({
    ...SCOPE,
    actorId: WORKER,
    taskId: created.task.id,
    leaseSeconds: 60,
    now: FIRST_CLAIM_AT
  });
  // The holder asking again inside its own lease gets the same claim back: no fresh token, no
  // version bump, no longer lease and no second claim receipt.
  const activeLeaseClaim = store.claimWorkflowTask({
    ...SCOPE,
    actorId: WORKER,
    taskId: created.task.id,
    leaseSeconds: 120,
    now: ACTIVE_LEASE_RECLAIM_AT
  });

  let secondClaimError = "";
  try {
    store.claimWorkflowTask({
      ...SCOPE,
      actorId: OTHER_WORKER,
      taskId: created.task.id,
      leaseSeconds: 60,
      now: "2026-09-01T10:01:01.000Z"
    });
  } catch (error) {
    secondClaimError = error instanceof Error
      ? error.message.replace(created.task.id, "<task-id>")
      : String(error);
  }

  // Moving beyond the first lease is the store's release path: the assigned worker can reclaim
  // the still-running task with a fresh token, while the rejected claimant produced no receipt.
  const reclaimed = store.claimWorkflowTask({
    ...SCOPE,
    actorId: WORKER,
    taskId: created.task.id,
    leaseSeconds: 60,
    now: RECLAIM_AT
  });
  const completed = store.completeWorkflowTask({
    ...SCOPE,
    actorId: WORKER,
    taskId: created.task.id,
    claimToken: reclaimed.task.claimToken,
    expectedVersion: reclaimed.task.version,
    safeResult: { outcome: "done" },
    now: COMPLETE_AT
  });

  return {
    createdStatus: created.task.status,
    firstClaimStatus: firstClaim.task.status,
    firstLease: firstClaim.task.claimLeaseExpiresAt,
    activeLeaseIsIdempotent: activeLeaseClaim.existing === true && activeLeaseClaim.deduplicated === true,
    activeLeasePreservesToken: activeLeaseClaim.task.claimToken === firstClaim.task.claimToken,
    activeLeasePreservesVersion: activeLeaseClaim.task.version === firstClaim.task.version,
    activeLeasePreservesLease: activeLeaseClaim.task.claimLeaseExpiresAt === firstClaim.task.claimLeaseExpiresAt,
    rejectedSecondClaim: /assigned to actor-worker/.test(secondClaimError),
    rejectionMentionsClaimant: secondClaimError.includes(OTHER_WORKER),
    // Kept whole (task id normalized) so the cross-backend comparison covers the full refusal text.
    secondClaimError,
    reclaimedWithFreshToken: reclaimed.task.claimToken !== firstClaim.task.claimToken,
    completedStatus: completed.task.status,
    state: stateSummary(store, created.task.id),
    taskId: created.task.id
  };
}

function normalized(summary: Summary) {
  const { taskId: _taskId, ...stable } = summary;
  return stable;
}

describe("workflow task behavioral parity across local stores", () => {
  beforeEach(() => {
    tempDir = realpathSync(mkdtempSync(join(tmpdir(), "serai-workflow-parity-")));
    fileSequence = 0;
    // Every call passes its own clock; pinning the wall clock keeps any internal stamp from
    // depending on the day the suite runs.
    vi.useFakeTimers();
    vi.setSystemTime(new Date(CREATED_AT));
  });

  afterEach(() => {
    vi.useRealTimers();
    for (const store of openSqliteStores) store.close();
    openSqliteStores.clear();
    rmSync(tempDir, { recursive: true, force: true });
  });

  it.each(backends())("$name changes state through claim, lease release, and completion", ({ open }) => {
    const backend = open();
    const summary = runLifecycle(backend.store);

    expect(normalized(summary)).toEqual({
      createdStatus: "waiting_agent",
      firstClaimStatus: "running",
      firstLease: "2026-09-01T10:02:00.000Z",
      activeLeaseIsIdempotent: true,
      activeLeasePreservesToken: true,
      activeLeasePreservesVersion: true,
      activeLeasePreservesLease: true,
      rejectedSecondClaim: true,
      rejectionMentionsClaimant: true,
      secondClaimError: expect.stringMatching(/^Workflow task <task-id> is assigned to actor-worker; actor-other-worker cannot /),
      reclaimedWithFreshToken: true,
      completedStatus: "succeeded",
      state: {
        status: "succeeded",
        version: 4,
        assignedActorId: WORKER,
        safeResult: { outcome: "done" },
        hasCreationReceipt: true,
        hasResultReceipt: true,
        claimReleased: true,
        sourceReceiptCount: 4,
        receiptTools: [
          "hub_create_workflow_task",
          "hub_claim_workflow_task",
          "hub_claim_workflow_task",
          "hub_complete_workflow_task"
        ],
        receiptStatuses: ["planned", "executed", "executed", "executed"],
        receiptSequences: [1, 1, 2, 3]
      }
    });

    if (backend.reopen) {
      expect(stateSummary(backend.reopen(), summary.taskId)).toEqual(summary.state);
    }
  });

  it.each(backends())("$name refuses a claim by a non-assigned actor in claim wording, not completion wording", ({ open }) => {
    const summary = runLifecycle(open().store);
    expect(summary.secondClaimError).toMatch(/^Workflow task \S+ is assigned to actor-worker; actor-other-worker cannot claim it\.$/);
  });

  it("is identical on every backend", () => {
    const summaries = backends().map(({ open }) => normalized(runLifecycle(open().store)));
    expect(summaries).toHaveLength(3);
    expect(summaries.slice(1)).toEqual([summaries[0], summaries[0]]);
  });
});
