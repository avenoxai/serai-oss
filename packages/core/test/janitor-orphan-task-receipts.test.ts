import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  findOrphanWorkflowTaskCreationReceipts,
  workflowTaskScanCoverage,
  ORPHAN_WORKFLOW_TASK_RECEIPT_OPERATION,
  ORPHAN_WORKFLOW_TASK_RECEIPT_QUERY_ID,
  type WorkflowTaskScanWindowSource
} from "../src/data-lifecycle/orphan-task-receipts.js";
import {
  assertDataLifecyclePlanRegistryOperation,
  assertLifecycleIntegrityRepairsAreDeclared,
  lifecycleIntegrityRepairForRegistryId,
  type LifecycleIntegrityRepair
} from "../src/data-lifecycle/registry.js";
import { repairWorkflowTaskCreationReceipt } from "../src/workflow-runs.js";
import { computeLifecycleHealth } from "../src/data-lifecycle/health.js";
import {
  DATA_LIFECYCLE_POLICY_HASH,
  DATA_LIFECYCLE_POLICY_VERSION
} from "../src/data-lifecycle/policy.js";
import { applyJanitorPlanOnStore, planJanitorOnStore } from "../src/janitor.js";
import { createDemoDataset } from "../src/fixtures.js";
import { InMemoryHubStore } from "../src/store.js";
import type { LifecyclePlanItem } from "../src/data-lifecycle/plan.js";
import type { UUID, WorkflowTask } from "../src/types.js";

const NOW = "2026-09-04T12:00:00.000Z";
const SCOPE = {
  workspaceId: "ws_demo",
  projectId: "proj_serai",
  actorId: "agent_codex",
  surface: "codex" as const
};
const OTHER_PROJECT = "proj_other";

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date(NOW));
});

afterEach(() => vi.useRealTimers());

function freshStore(): InMemoryHubStore {
  return new InMemoryHubStore(createDemoDataset());
}

function createTask(store: InMemoryHubStore, title: string, projectId = SCOPE.projectId): WorkflowTask {
  return store.createWorkflowTask({
    workspaceId: SCOPE.workspaceId,
    projectId,
    actorId: SCOPE.actorId,
    surface: SCOPE.surface,
    kind: "delegation",
    title,
    now: NOW
  }).task;
}

/**
 * Reproduce the durable state the pre-2026-08-23 writer left behind: a real, fully formed task
 * row whose creation-receipt pointer is simply absent. Nothing is mocked — the task is minted by
 * the real primitive and then re-appended without its pointer, exactly the row shape live rows
 * carry (448 of them as of 2026-09-04).
 */
function orphanTask(store: InMemoryHubStore, title: string, projectId = SCOPE.projectId): WorkflowTask {
  const task = createTask(store, title, projectId);
  return store.appendWorkflowTask({ ...task, receiptId: undefined, sourceReceiptIds: [] });
}

function planScope() {
  return { workspaceId: SCOPE.workspaceId, projectId: SCOPE.projectId };
}

describe("findOrphanWorkflowTaskCreationReceipts", () => {
  it("reports an empty scope as clean without inventing candidates", () => {
    const store = freshStore();
    expect(findOrphanWorkflowTaskCreationReceipts(store.snapshot(), planScope())).toEqual({
      scannedTasks: 0,
      orphanTaskIds: [],
      danglingPointerTaskIds: [],
      targetedScan: false,
      // No window source was offered, so coverage is honestly unknown rather than assumed clean.
      scanCoverage: "unknown"
    });
  });

  it("leaves a healthy receipt-first task untouched", () => {
    const store = freshStore();
    const task = createTask(store, "Healthy task keeps its creation receipt.");
    expect(task.receiptId).toBeTruthy();
    const found = findOrphanWorkflowTaskCreationReceipts(store.snapshot(), planScope());
    expect(found).toMatchObject({ scannedTasks: 1, orphanTaskIds: [], danglingPointerTaskIds: [] });
  });

  it("detects a task whose creation-receipt pointer is absent", () => {
    const store = freshStore();
    const healthy = createTask(store, "Healthy.");
    const orphan = orphanTask(store, "Historical writer left no pointer.");
    const found = findOrphanWorkflowTaskCreationReceipts(store.snapshot(), planScope());
    expect(found.scannedTasks).toBe(2);
    expect(found.orphanTaskIds).toEqual([orphan.id]);
    expect(found.orphanTaskIds).not.toContain(healthy.id);
  });

  it("classifies a dangling pointer separately and never as a repair candidate", () => {
    const store = freshStore();
    const task = createTask(store, "Pointer survives, receipt is not visible.");
    // The store itself refuses to write a task pointing at an absent receipt (in-memory.ts
    // enforces receipt-first ordering), so this shape only ever arrives from a hydrated dataset
    // whose receipt window did not include the pointed-at row. Build exactly that dataset.
    const hydrated = {
      ...store.snapshot(),
      workflowTasks: [{ ...task, receiptId: "receipt_outside_the_hydration_window" }]
    };
    const found = findOrphanWorkflowTaskCreationReceipts(hydrated, planScope());
    expect(found.orphanTaskIds).toEqual([]);
    expect(found.danglingPointerTaskIds).toEqual([task.id]);
    expect(found.scannedTasks).toBe(1);
  });

  it("never counts a task from another project scope", () => {
    const store = freshStore();
    const mine = orphanTask(store, "In scope.");
    orphanTask(store, "Different project.", OTHER_PROJECT);
    const found = findOrphanWorkflowTaskCreationReceipts(store.snapshot(), planScope());
    expect(found).toMatchObject({ scannedTasks: 1, orphanTaskIds: [mine.id] });
    const other = findOrphanWorkflowTaskCreationReceipts(store.snapshot(), {
      workspaceId: SCOPE.workspaceId,
      projectId: OTHER_PROJECT
    });
    expect(other.orphanTaskIds).toHaveLength(1);
    expect(other.orphanTaskIds).not.toContain(mine.id);
  });

  it("never counts a task from another workspace", () => {
    const store = freshStore();
    const mine = orphanTask(store, "In workspace.");
    const found = findOrphanWorkflowTaskCreationReceipts(store.snapshot(), {
      workspaceId: "ws_not_mine",
      projectId: SCOPE.projectId
    });
    expect(found).toEqual({
      scannedTasks: 0,
      orphanTaskIds: [],
      danglingPointerTaskIds: [],
      targetedScan: false,
      scanCoverage: "unknown"
    });
    expect(findOrphanWorkflowTaskCreationReceipts(store.snapshot(), planScope()).orphanTaskIds)
      .toEqual([mine.id]);
  });

  it("returns candidate ids sorted so a plan built from it is byte-stable", () => {
    const store = freshStore();
    for (const title of ["a", "b", "c", "d"]) orphanTask(store, `Orphan ${title}.`);
    const found = findOrphanWorkflowTaskCreationReceipts(store.snapshot(), planScope());
    expect(found.orphanTaskIds).toHaveLength(4);
    expect(found.orphanTaskIds).toEqual([...found.orphanTaskIds].sort());
  });
});

describe("workflowTaskScanCoverage", () => {
  const window = { nonTerminalRows: 0, terminalRows: 1000, terminalWindow: 1000, terminalTruncated: true };

  it("reports unknown when no source is offered at all", () => {
    expect(workflowTaskScanCoverage(undefined)).toEqual({ coverage: "unknown" });
  });

  it("reports unknown for a Supabase store that has not hydrated tasks yet", () => {
    const source: WorkflowTaskScanWindowSource = { capabilities: { backendKind: "supabase" } };
    // The dangerous default: a Supabase store must never borrow the in-memory completeness
    // guarantee it does not have.
    expect(workflowTaskScanCoverage(source)).toEqual({ coverage: "unknown" });
  });

  it("treats a non-Supabase backend as complete because its dataset is the relation", () => {
    expect(workflowTaskScanCoverage({ capabilities: { backendKind: "memory" } }))
      .toEqual({ coverage: "complete" });
  });

  it("reports truncated when the Supabase terminal window saturated", () => {
    expect(workflowTaskScanCoverage({ capabilities: { backendKind: "supabase" }, lastWorkflowTaskHydrationWindow: window }))
      .toEqual({ coverage: "truncated", window });
  });

  // Regression, 2026-09-04: this case used to report `complete`, and that lie is what let a live
  // `hub janitor plan` announce "scanCoverage=complete, terminalScanRows=47, eligible=9" against a
  // scope holding 1007 tasks and 448 orphans. An unsaturated window proves only that the ROW
  // window did not fill; the terminal fetch is ALSO `updated_at >= cutoff`, and every orphan
  // settled long before any live cutoff, so the read never saw them.
  it("reports windowed — never complete — when the Supabase terminal window did not saturate", () => {
    const unsaturated = { ...window, terminalRows: 12, terminalTruncated: false };
    expect(workflowTaskScanCoverage({
      capabilities: { backendKind: "supabase" },
      lastWorkflowTaskHydrationWindow: unsaturated
    })).toEqual({ coverage: "windowed", window: unsaturated });
  });

  it("never reports complete for ANY Supabase hydration window, saturated or not", () => {
    for (const terminalTruncated of [true, false]) {
      for (const terminalRows of [0, 12, 1000]) {
        expect(workflowTaskScanCoverage({
          capabilities: { backendKind: "supabase" },
          lastWorkflowTaskHydrationWindow: { ...window, terminalRows, terminalTruncated }
        }).coverage).not.toBe("complete");
      }
    }
  });

  it("carries the terminal cutoff through so the partial bound is quantifiable", () => {
    const withCutoff = { ...window, terminalTruncated: false, terminalCutoff: "2026-09-02T12:00:00.000Z" };
    expect(workflowTaskScanCoverage({
      capabilities: { backendKind: "supabase" },
      lastWorkflowTaskHydrationWindow: withCutoff
    })).toEqual({ coverage: "windowed", window: withCutoff });
  });
});

describe("truncated orphan scans never masquerade as clean", () => {
  const truncated: WorkflowTaskScanWindowSource = {
    capabilities: { backendKind: "supabase" },
    lastWorkflowTaskHydrationWindow: {
      nonTerminalRows: 0,
      terminalRows: 1000,
      terminalWindow: 1000,
      terminalTruncated: true
    }
  };
  // Not a Supabase window: on Supabase there is no such thing as a complete HYDRATED scan, because
  // the terminal fetch is cutoff-filtered. Completeness comes from the backend holding the whole
  // relation, or from the targeted read — never from a window that happened not to saturate.
  const complete: WorkflowTaskScanWindowSource = {
    capabilities: { backendKind: "memory" },
    lastWorkflowTaskHydrationWindow: {
      nonTerminalRows: 1,
      terminalRows: 4,
      terminalWindow: 1000,
      terminalTruncated: false
    }
  };
  const unsaturatedSupabase: WorkflowTaskScanWindowSource = {
    capabilities: { backendKind: "supabase" },
    lastWorkflowTaskHydrationWindow: {
      nonTerminalRows: 1,
      terminalRows: 4,
      terminalWindow: 1000,
      terminalTruncated: false,
      terminalCutoff: "2026-09-02T12:00:00.000Z"
    }
  };

  it("carries truncation into the detector result and quantifies the window", () => {
    const store = freshStore();
    createTask(store, "Healthy.");
    const found = findOrphanWorkflowTaskCreationReceipts(store.snapshot(), planScope(), {
      scanWindowSource: truncated
    });
    expect(found.orphanTaskIds).toEqual([]);
    expect(found.scanCoverage).toBe("truncated");
    expect(found.scanWindow?.terminalWindow).toBe(1000);
  });

  it("raises the windowed-scan alert when zero orphans are visible under a truncated scan", () => {
    const store = freshStore();
    createTask(store, "Healthy.");
    const health = computeLifecycleHealth(store.snapshot(), planScope(), {
      now: NOW,
      workflowTaskScanWindowSource: truncated
    });
    const alert = health.alerts.find((item) => item.id === "orphan-workflow-task-scan-windowed");
    expect(alert).toMatchObject({ severity: "info", source: "workflow_tasks" });
    expect(alert?.detail).toContain("1000-row terminal window");
    expect(alert?.detail).toContain("unproven");
  });

  it("raises the windowed-scan alert for an UNSATURATED Supabase window too", () => {
    // The live shape: the window never filled, so the old rule called it complete and the scope
    // read clean. The cutoff, not the window, is what hid the orphans.
    const store = freshStore();
    createTask(store, "Healthy.");
    const health = computeLifecycleHealth(store.snapshot(), planScope(), {
      now: NOW,
      workflowTaskScanWindowSource: unsaturatedSupabase
    });
    const alert = health.alerts.find((item) => item.id === "orphan-workflow-task-scan-windowed");
    expect(alert).toMatchObject({ severity: "info", source: "workflow_tasks" });
    expect(alert?.detail).toContain("2026-09-02T12:00:00.000Z");
    expect(alert?.detail).toContain("No row-window size widens a date cutoff");
  });

  it("raises no windowed-scan alert when the same scan is complete", () => {
    const store = freshStore();
    createTask(store, "Healthy.");
    const health = computeLifecycleHealth(store.snapshot(), planScope(), {
      now: NOW,
      workflowTaskScanWindowSource: complete
    });
    expect(health.alerts.map((alert) => alert.id))
      .not.toContain("orphan-workflow-task-scan-windowed");
  });

  it("prefers the orphan warning and folds truncation into it when orphans ARE visible", () => {
    const store = freshStore();
    orphanTask(store, "Visible orphan under a windowed scan.");
    const health = computeLifecycleHealth(store.snapshot(), planScope(), {
      now: NOW,
      workflowTaskScanWindowSource: truncated
    });
    const ids = health.alerts.map((alert) => alert.id);
    expect(ids).toContain("orphan-workflow-task-creation-receipts");
    expect(ids).not.toContain("orphan-workflow-task-scan-windowed");
    expect(health.alerts.find((alert) => alert.id === "orphan-workflow-task-creation-receipts")?.detail)
      .toContain("floor, not a total");
  });

  it("shows the truncation on the plan item so a zero-row repair cannot read as clean", async () => {
    const store = freshStore();
    createTask(store, "Healthy.");
    Object.assign(store, {
      capabilities: { ...store.capabilities, backendKind: "supabase" },
      lastWorkflowTaskHydrationWindow: truncated.lastWorkflowTaskHydrationWindow,
      // The targeted read is contract-OPTIONAL. Without it the plan must fall back to the
      // hydrated dataset and label that view partial, never launder it into `complete`.
      listOrphanWorkflowTaskCandidates: undefined
    });
    const { plan } = await planJanitorOnStore(store, {
      ...SCOPE,
      now: NOW,
      idempotencyKey: "orphan-plan-truncated"
    });
    const item = plan.items.find((entry) => entry.registryId === "table:workflow_tasks");
    expect(item?.eligibleRows).toBe(0);
    expect(item?.metadata).toMatchObject({
      scanCoverage: "truncated",
      scanTruncated: true,
      targetedScan: false,
      terminalScanWindow: 1000,
      terminalScanRows: 1000
    });
  });

  it("marks a complete in-memory scan as complete on the plan item", async () => {
    const store = freshStore();
    orphanTask(store, "Complete scan.");
    const { plan } = await planJanitorOnStore(store, {
      ...SCOPE,
      now: NOW,
      idempotencyKey: "orphan-plan-complete"
    });
    const item = plan.items.find((entry) => entry.registryId === "table:workflow_tasks");
    expect(item?.metadata).toMatchObject({
      scanCoverage: "complete",
      scanTruncated: false,
      // Completeness is now a provenance claim, not a backend-kind assumption.
      targetedScan: true
    });
  });
});

describe("assertLifecycleIntegrityRepairsAreDeclared", () => {
  const valid: LifecycleIntegrityRepair = {
    operation: "repair-something-harmless",
    queryId: "some-bound-selector-v1",
    executors: ["someExecutor"],
    cadence: "some cadence",
    removesRows: false,
    reason: "some stated reason"
  };

  it("accepts the checked-in ledger", () => {
    expect(() => assertLifecycleIntegrityRepairsAreDeclared({ workflow_tasks: valid })).not.toThrow();
  });

  it("refuses a repair on a relation the schema does not have", () => {
    expect(() => assertLifecycleIntegrityRepairsAreDeclared({ not_a_relation: valid }))
      .toThrow(/names not_a_relation, which is not a durable relation/u);
  });

  it("refuses a repair whose operation aliases a terminal action", () => {
    // The load-bearing clause: `expire` resolves to `expire-settle`, so admitting it would let a
    // repair carry row removal into a retained relation.
    expect(() => assertLifecycleIntegrityRepairsAreDeclared({
      workflow_tasks: { ...valid, operation: "expire" }
    })).toThrow(/which is a terminal action alias; a repair must never resolve to row removal/u);
  });

  it.each([
    ["operation", { operation: "  " }],
    ["queryId", { queryId: "" }],
    ["cadence", { cadence: " " }],
    ["reason", { reason: "" }]
  ])("refuses a repair with a blank %s", (_label, patch) => {
    expect(() => assertLifecycleIntegrityRepairsAreDeclared({
      workflow_tasks: { ...valid, ...patch }
    })).toThrow(/is not declared; it needs a selector, cadence, and reason/u);
  });

  it.each([
    ["no executors", []],
    ["a blank executor", ["  "]]
  ])("refuses a repair with %s", (_label, executors) => {
    expect(() => assertLifecycleIntegrityRepairsAreDeclared({
      workflow_tasks: { ...valid, executors }
    })).toThrow(/declares no executor/u);
  });
});

describe("lifecycle registry integrity-repair declaration", () => {
  it("declares the workflow_tasks repair as a non-destructive, bound operation", () => {
    const repair = lifecycleIntegrityRepairForRegistryId("table:workflow_tasks");
    expect(repair).toMatchObject({
      operation: ORPHAN_WORKFLOW_TASK_RECEIPT_OPERATION,
      queryId: ORPHAN_WORKFLOW_TASK_RECEIPT_QUERY_ID,
      removesRows: false
    });
    expect(repair?.executors).toContain("repairWorkflowTaskCreationReceipt");
    expect(repair?.cadence.trim()).not.toBe("");
    expect(repair?.reason.trim()).not.toBe("");
  });

  it("declares no repair for a relation that has none", () => {
    expect(lifecycleIntegrityRepairForRegistryId("table:hook_events")).toBeUndefined();
    expect(lifecycleIntegrityRepairForRegistryId("local:snapshot")).toBeUndefined();
  });

  it("admits the declared repair even though workflow_tasks is an explicit retain", () => {
    const entry = assertDataLifecyclePlanRegistryOperation({
      registryId: "table:workflow_tasks",
      operation: ORPHAN_WORKFLOW_TASK_RECEIPT_OPERATION,
      applyEnabled: true
    });
    expect(entry.terminalPath.kind).toBe("retain-explicit");
  });

  it("still refuses a terminal operation that would remove rows from the retained relation", () => {
    expect(() => assertDataLifecyclePlanRegistryOperation({
      registryId: "table:workflow_tasks",
      operation: "expire",
      applyEnabled: true
    })).toThrow(/cannot enable apply/u);
  });

  it("still refuses an operation the relation's classification does not permit", () => {
    expect(() => assertDataLifecyclePlanRegistryOperation({
      registryId: "table:workflow_tasks",
      operation: "purge-live-projections"
    })).toThrow(/requires expire-settle, not purge-live-projections/u);
  });

  it("does not let the repair operation leak onto a relation that never declared it", () => {
    expect(() => assertDataLifecyclePlanRegistryOperation({
      registryId: "table:hook_events",
      operation: ORPHAN_WORKFLOW_TASK_RECEIPT_OPERATION,
      applyEnabled: true
    })).toThrow(/requires delete-after-source/u);
  });
});

describe("lifecycle health orphan finding", () => {
  it("raises no orphan alert when every visible task carries its creation receipt", () => {
    const store = freshStore();
    createTask(store, "Healthy.");
    const health = computeLifecycleHealth(store.snapshot(), planScope(), { now: NOW });
    expect(health.alerts.map((alert) => alert.id)).not.toContain("orphan-workflow-task-creation-receipts");
  });

  it("raises a warning naming the orphan count and the visible denominator", () => {
    const store = freshStore();
    createTask(store, "Healthy.");
    orphanTask(store, "Orphan one.");
    orphanTask(store, "Orphan two.");
    const health = computeLifecycleHealth(store.snapshot(), planScope(), { now: NOW });
    const alert = health.alerts.find((item) => item.id === "orphan-workflow-task-creation-receipts");
    expect(alert).toMatchObject({ severity: "warning", source: "workflow_tasks" });
    expect(alert?.detail).toContain("2 of 3");
  });

  it("scopes the finding: another project's orphans never raise this scope's alert", () => {
    const store = freshStore();
    orphanTask(store, "Elsewhere.", OTHER_PROJECT);
    const health = computeLifecycleHealth(store.snapshot(), planScope(), { now: NOW });
    expect(health.alerts.map((alert) => alert.id)).not.toContain("orphan-workflow-task-creation-receipts");
  });
});

describe("janitor plan/apply for orphan task creation receipts", () => {
  function repairItem(items: readonly LifecyclePlanItem[]): LifecyclePlanItem | undefined {
    return items.find((item) => item.registryId === "table:workflow_tasks");
  }

  it("plans the orphans as frozen candidates and claims no byte saving", async () => {
    const store = freshStore();
    createTask(store, "Healthy.");
    const first = orphanTask(store, "Orphan one.");
    const second = orphanTask(store, "Orphan two.");
    const { plan } = await planJanitorOnStore(store, {
      ...SCOPE,
      now: NOW,
      idempotencyKey: "orphan-plan-frozen"
    });
    const item = repairItem(plan.items);
    expect(item).toMatchObject({
      operation: ORPHAN_WORKFLOW_TASK_RECEIPT_OPERATION,
      queryId: ORPHAN_WORKFLOW_TASK_RECEIPT_QUERY_ID,
      eligibleRows: 2,
      // A repair frees nothing; a non-zero estimate here would read as reclaimed storage.
      estimatedBytes: 0,
      applyEnabled: true
    });
    expect(item?.candidateIds).toEqual([first.id, second.id].sort());
    expect(item?.metadata).toMatchObject({
      integrityRepair: true,
      removesRows: false,
      scannedTasks: 3,
      danglingPointerTaskIds: []
    });
  });

  it("plans an empty repair item when nothing is orphaned", async () => {
    const store = freshStore();
    createTask(store, "Healthy.");
    const { plan } = await planJanitorOnStore(store, {
      ...SCOPE,
      now: NOW,
      idempotencyKey: "orphan-plan-clean"
    });
    expect(repairItem(plan.items)).toMatchObject({ eligibleRows: 0, candidateIds: [] });
  });

  it("mutates nothing at plan time — the orphan still has no pointer", async () => {
    const store = freshStore();
    const orphan = orphanTask(store, "Untouched by planning.");
    const receiptsBefore = store.snapshot().receipts.length;
    await planJanitorOnStore(store, { ...SCOPE, now: NOW, idempotencyKey: "orphan-plan-only" });
    const after = store.snapshot().workflowTasks.find((task) => task.id === orphan.id);
    expect(after?.receiptId).toBeUndefined();
    // Planning writes its own plan receipt and nothing else: no repair receipt is minted.
    expect(store.snapshot().receipts.filter((receipt) =>
      receipt.metadata?.creationReceiptRepair === true
    )).toHaveLength(0);
    expect(store.snapshot().receipts.length).toBeGreaterThan(receiptsBefore);
  });

  it("does not repair a frozen orphan when its authoritative read spends the apply lease", async () => {
    const store = freshStore();
    const orphan = orphanTask(store, "Read crosses lease deadline.");
    const { plan } = await planJanitorOnStore(store, { ...SCOPE, now: NOW });
    const deadlineAt = Date.parse(NOW) + 1000;
    const target = Object.assign(store, {
      async listOrphanWorkflowTaskCandidates() {
        vi.setSystemTime(deadlineAt);
        return [orphan];
      }
    });
    const { execution } = await applyJanitorPlanOnStore(target, {
      ...SCOPE, now: NOW, planId: plan.id, planHash: plan.hash, deadlineAt
    });
    expect(store.snapshot().workflowTasks.find((task) => task.id === orphan.id)?.receiptId).toBeUndefined();
    expect(execution.items.find((item) => item.registryId === "table:workflow_tasks"))
      .toMatchObject({ compacted: 0, blocked: 1, errors: ["schedule-lease-deadline"] });
    expect(store.snapshot().receipts.filter((receipt) => receipt.metadata?.creationReceiptRepair === true)).toEqual([]);
  });

  it("does not repair a frozen orphan when the wall clock steps backwards while the read spends the lease", async () => {
    const store = freshStore();
    const orphan = orphanTask(store, "Read crosses lease deadline behind a stepped-back clock.");
    const { plan } = await planJanitorOnStore(store, { ...SCOPE, now: NOW });
    const deadlineAt = Date.parse(NOW) + 1000;
    const target = Object.assign(store, {
      async listOrphanWorkflowTaskCandidates() {
        // The read takes the whole remaining lease on the monotonic clock, and the wall clock is
        // corrected a minute backwards meanwhile: by the wall clock alone the lease looks open.
        await vi.advanceTimersByTimeAsync(1000);
        vi.setSystemTime(Date.parse(NOW) - 60_000);
        return [orphan];
      }
    });
    const { execution } = await applyJanitorPlanOnStore(target, {
      ...SCOPE, now: NOW, planId: plan.id, planHash: plan.hash, deadlineAt
    });
    expect(Date.now()).toBeLessThan(deadlineAt);
    expect(store.snapshot().workflowTasks.find((task) => task.id === orphan.id)?.receiptId).toBeUndefined();
    expect(execution.items.find((item) => item.registryId === "table:workflow_tasks"))
      .toMatchObject({ compacted: 0, blocked: 1, errors: ["schedule-lease-deadline"] });
    expect(store.snapshot().receipts.filter((receipt) => receipt.metadata?.creationReceiptRepair === true)).toEqual([]);
  });

  it.each([Number.NaN, Number.POSITIVE_INFINITY])("refuses a non-finite apply deadline (%s) before touching the plan", async (deadlineAt) => {
    const store = freshStore();
    const orphan = orphanTask(store, "Malformed deadline.");
    const { plan } = await planJanitorOnStore(store, { ...SCOPE, now: NOW });
    await expect(applyJanitorPlanOnStore(store, {
      ...SCOPE, now: NOW, planId: plan.id, planHash: plan.hash, deadlineAt
    })).rejects.toThrow(/^Janitor apply deadline must be a finite epoch timestamp\.$/);
    expect(store.snapshot().workflowTasks.find((task) => task.id === orphan.id)?.receiptId).toBeUndefined();
  });

  it("repairs exactly the frozen orphans on apply and leaves healthy rows alone", async () => {
    const store = freshStore();
    const healthy = createTask(store, "Healthy.");
    const healthyReceiptId = healthy.receiptId;
    const orphan = orphanTask(store, "Repair me.");
    const { plan } = await planJanitorOnStore(store, {
      ...SCOPE,
      now: NOW,
      idempotencyKey: "orphan-apply"
    });
    const { execution } = await applyJanitorPlanOnStore(store, {
      workspaceId: SCOPE.workspaceId,
      projectId: SCOPE.projectId,
      actorId: SCOPE.actorId,
      surface: SCOPE.surface,
      planId: plan.id,
      planHash: plan.hash
    });

    const item = execution.items.find((entry) => entry.registryId === "table:workflow_tasks");
    expect(item).toMatchObject({ compacted: 1, deleted: 0, skipped: 0, failed: 0, blocked: 0 });
    expect(item?.estimatedReusableBytes).toBe(0);
    expect(item?.receiptId).toBeTruthy();

    const dataset = store.snapshot();
    const repaired = dataset.workflowTasks.find((task) => task.id === orphan.id);
    expect(repaired?.receiptId).toBeTruthy();
    expect(repaired?.sourceReceiptIds).toContain(repaired?.receiptId);
    const repairReceipt = dataset.receipts.find((receipt) => receipt.id === repaired?.receiptId);
    expect(repairReceipt).toMatchObject({
      toolName: "hub_create_workflow_task",
      metadata: { creationReceiptRepair: true, missingReceiptLink: true }
    });

    // Retain relation: the row count is unchanged and the healthy row keeps its original pointer.
    expect(dataset.workflowTasks).toHaveLength(2);
    expect(dataset.workflowTasks.find((task) => task.id === healthy.id)?.receiptId)
      .toBe(healthyReceiptId);
  });

  it("writes a per-item apply receipt that reports a repair, never a deletion", async () => {
    const store = freshStore();
    orphanTask(store, "Receipted repair.");
    const { plan } = await planJanitorOnStore(store, {
      ...SCOPE,
      now: NOW,
      idempotencyKey: "orphan-apply-receipt"
    });
    const { execution } = await applyJanitorPlanOnStore(store, {
      workspaceId: SCOPE.workspaceId,
      projectId: SCOPE.projectId,
      actorId: SCOPE.actorId,
      surface: SCOPE.surface,
      planId: plan.id,
      planHash: plan.hash
    });
    const itemReceipt = store.snapshot().receipts.find((receipt) =>
      receipt.toolName === "hub_lifecycle_apply_item" &&
      receipt.metadata?.registryId === "table:workflow_tasks"
    );
    expect(itemReceipt).toMatchObject({
      status: "executed",
      metadata: { compacted: 1, deleted: 0, planId: plan.id, planHash: plan.hash }
    });
    // The repair item contributes nothing to the deletion total; other janitor items in the same
    // plan may legitimately delete, so the invariant is per item, not plan-wide.
    expect(execution.items.find((entry) => entry.registryId === "table:workflow_tasks")?.deleted)
      .toBe(0);
  });

  it("skips a candidate that acquired a pointer between plan and apply", async () => {
    const store = freshStore();
    const orphan = orphanTask(store, "Healed in the gap.");
    const { plan } = await planJanitorOnStore(store, {
      ...SCOPE,
      now: NOW,
      idempotencyKey: "orphan-apply-race"
    });
    const receipt = store.snapshot().receipts.at(0);
    if (!receipt) throw new Error("fixture requires at least one appended receipt");
    store.appendWorkflowTask({ ...orphan, receiptId: receipt.id as UUID });
    const { execution } = await applyJanitorPlanOnStore(store, {
      workspaceId: SCOPE.workspaceId,
      projectId: SCOPE.projectId,
      actorId: SCOPE.actorId,
      surface: SCOPE.surface,
      planId: plan.id,
      planHash: plan.hash
    });
    const item = execution.items.find((entry) => entry.registryId === "table:workflow_tasks");
    expect(item).toMatchObject({ compacted: 0, skipped: 1, failed: 0 });
    expect(store.snapshot().workflowTasks.find((task) => task.id === orphan.id)?.receiptId)
      .toBe(receipt.id);
  });

  it("routes the repair executor on the operation, not the relation alone", async () => {
    const store = freshStore();
    orphanTask(store, "Only the declared operation reaches the repair executor.");
    const { plan } = await planJanitorOnStore(store, {
      ...SCOPE,
      now: NOW,
      idempotencyKey: "orphan-apply-operation-keyed"
    });
    const item = repairItem(plan.items);
    // The plan item that reaches the executor is the DECLARED repair operation. A hypothetical
    // second `table:workflow_tasks` item would carry a different operation and must not land here.
    expect(item?.operation).toBe(ORPHAN_WORKFLOW_TASK_RECEIPT_OPERATION);
    expect(plan.items.filter((entry) =>
      entry.registryId === "table:workflow_tasks" &&
      entry.operation !== ORPHAN_WORKFLOW_TASK_RECEIPT_OPERATION
    )).toEqual([]);
  });

  it("clears the health alert once the repair has been applied", async () => {
    const store = freshStore();
    orphanTask(store, "Alarm then clear.");
    expect(computeLifecycleHealth(store.snapshot(), planScope(), { now: NOW })
      .alerts.map((alert) => alert.id))
      .toContain("orphan-workflow-task-creation-receipts");
    const { plan } = await planJanitorOnStore(store, {
      ...SCOPE,
      now: NOW,
      idempotencyKey: "orphan-alert-clear"
    });
    await applyJanitorPlanOnStore(store, {
      workspaceId: SCOPE.workspaceId,
      projectId: SCOPE.projectId,
      actorId: SCOPE.actorId,
      surface: SCOPE.surface,
      planId: plan.id,
      planHash: plan.hash
    });
    expect(computeLifecycleHealth(store.snapshot(), planScope(), { now: NOW })
      .alerts.map((alert) => alert.id))
      .not.toContain("orphan-workflow-task-creation-receipts");
  });
});

describe("repair receipt provenance", () => {
  it("names the plan, its hash, the policy identity, and the task's own creation instant", async () => {
    const store = freshStore();
    const orphan = orphanTask(store, "Plan-authorized repair.");
    const { plan } = await planJanitorOnStore(store, {
      ...SCOPE,
      now: NOW,
      idempotencyKey: "orphan-provenance"
    });
    await applyJanitorPlanOnStore(store, {
      workspaceId: SCOPE.workspaceId,
      projectId: SCOPE.projectId,
      actorId: SCOPE.actorId,
      surface: SCOPE.surface,
      planId: plan.id,
      planHash: plan.hash
    });
    const dataset = store.snapshot();
    const repaired = dataset.workflowTasks.find((task) => task.id === orphan.id);
    const receipt = dataset.receipts.find((entry) => entry.id === repaired?.receiptId);
    // Without this a plan-authorized backfill is indistinguishable from an incidental on-touch
    // repair, which is exactly the provenance the encrypted-payload apply receipt already carries.
    expect(receipt?.metadata).toMatchObject({
      creationReceiptRepair: true,
      missingReceiptLink: true,
      repairAuthority: "lifecycle-plan",
      planId: plan.id,
      planHash: plan.hash,
      policyVersion: DATA_LIFECYCLE_POLICY_VERSION,
      policyHash: DATA_LIFECYCLE_POLICY_HASH,
      taskCreatedAt: orphan.createdAt
    });
  });

  it("keeps the on-touch path working with no plan context and says so", () => {
    const store = freshStore();
    const orphan = orphanTask(store, "Incidental repair.");
    const receipt = repairWorkflowTaskCreationReceipt(store, orphan);
    expect(receipt.metadata).toMatchObject({
      creationReceiptRepair: true,
      missingReceiptLink: true,
      repairAuthority: "on-touch",
      taskCreatedAt: orphan.createdAt
    });
    expect(receipt.metadata?.planId).toBeUndefined();
    expect(receipt.metadata?.planHash).toBeUndefined();
    expect(store.snapshot().workflowTasks.find((task) => task.id === orphan.id)?.receiptId)
      .toBe(receipt.id);
  });
});

describe("prevention seam: workflow task creation is receipt-first", () => {
  it("commits the creation receipt before the task row and links both directions", () => {
    const store = freshStore();
    const created = store.createWorkflowTask({
      workspaceId: SCOPE.workspaceId,
      projectId: SCOPE.projectId,
      actorId: SCOPE.actorId,
      surface: SCOPE.surface,
      kind: "delegation",
      title: "Receipt-first creation.",
      now: NOW
    });
    const dataset = store.snapshot();
    const stored = dataset.workflowTasks.find((task) => task.id === created.task.id);
    expect(stored?.receiptId).toBe(created.receipt.id);
    expect(stored?.sourceReceiptIds).toContain(created.receipt.id);
    // The pointer resolves the moment the task is visible: the receipt is already in the ledger.
    expect(dataset.receipts.some((receipt) => receipt.id === created.receipt.id)).toBe(true);
    expect(findOrphanWorkflowTaskCreationReceipts(dataset, planScope()).orphanTaskIds).toEqual([]);
  });

  it("keeps the creation receipt resolvable after the task reaches a terminal status", () => {
    const store = freshStore();
    const created = store.createWorkflowTask({
      workspaceId: SCOPE.workspaceId,
      projectId: SCOPE.projectId,
      actorId: SCOPE.actorId,
      surface: SCOPE.surface,
      kind: "delegation",
      title: "Terminal task keeps its lineage.",
      now: NOW
    });
    store.completeWorkflowTask({
      workspaceId: SCOPE.workspaceId,
      projectId: SCOPE.projectId,
      actorId: SCOPE.actorId,
      taskId: created.task.id,
      status: "succeeded",
      now: NOW
    });
    const dataset = store.snapshot();
    const settled = dataset.workflowTasks.find((task) => task.id === created.task.id);
    expect(settled?.status).toBe("succeeded");
    expect(settled?.receiptId).toBe(created.receipt.id);
    // The regression this pins: a task that goes terminal must not become unreachable-and-orphaned,
    // because the on-touch repair will never run on it again.
    expect(findOrphanWorkflowTaskCreationReceipts(dataset, planScope()).orphanTaskIds).toEqual([]);
  });
});
