import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createDemoDataset } from "../src/fixtures.js";
import {
  isTransientStoreError,
  noteStoreTableReadSucceeded,
  resetStoreBudgetBreachFingerprintsForTests,
  STORE_BUDGET_BREACH_DECAY_MS,
  StoreTemporarilyUnavailableError
} from "../src/store/transient-retry.js";
import { readWorkflowTaskPoint } from "../src/supabase/repositories/task-point-ops.js";
import type { SupabaseStoreContext } from "../src/supabase/context.js";

const WORKSPACE_ID = "ws_demo";
const PROJECT_ID = "proj_serai";
const TASK_ID = "00000000-0000-4000-8000-0000000000aa";

// Compatibility-only public diagnostic text. Without private owned-attempt proof it must never
// consume the deterministic latch, even when every numeric field looks like a spent budget.
function budgetFailure(
  operation: string,
  facet = "receipts",
  table = "tool_call_receipts",
  elapsedMs = 1512,
  deadlineMs = 1500
) {
  return new StoreTemporarilyUnavailableError(
    `store hydrate failed for facet ${facet} table ${table}: ` +
    `${table} select failed: aborted after ${elapsedMs}ms with configured Supabase timeout budget ${deadlineMs}ms`,
    { operation }
  );
}

/** Minimal Supabase point-read context whose keyed `workflow_tasks` select always throws. */
function throwingPointContext(error: unknown): SupabaseStoreContext {
  const builder: Record<string, () => unknown> = {};
  for (const method of ["eq", "gt", "in", "is", "or", "order", "limit"]) {
    builder[method] = () => builder;
  }
  const dataset = createDemoDataset();
  dataset.workflowTasks = [];
  return {
    dataset,
    resolveAlias: (value: string) => value,
    durableWorkflowTaskId: (value: string) => value,
    flush: async () => {},
    selectRows: async (table: string, _columns: string, build: (query: unknown) => unknown) => {
      build(builder);
      if (table === "workflow_tasks") throw error;
      return [];
    }
  } as unknown as SupabaseStoreContext;
}

function readPoint(error: unknown) {
  return readWorkflowTaskPoint(throwingPointContext(error), {
    workspaceId: WORKSPACE_ID,
    projectId: PROJECT_ID,
    taskId: TASK_ID
  });
}

describe("deterministic store budget-breach retry disposition", () => {
  beforeEach(() => {
    resetStoreBudgetBreachFingerprintsForTests();
  });

  it("keeps repeated legacy budget diagnostics retryable", () => {
    const first = budgetFailure("task-status");
    const second = budgetFailure("task-status");

    expect(first).toMatchObject({ retryDisposition: "retryable", retryable: true, transient: true });
    expect(second).toMatchObject({ retryDisposition: "retryable", retryable: true, transient: true });
    expect(isTransientStoreError(first)).toBe(true);
    expect(isTransientStoreError(second)).toBe(true);
  });

  it("keeps legacy projections non-authoritative across operations, facets, tables, and deadlines", () => {
    const variants = [
      budgetFailure("task-status", "receipts", "tool_call_receipts", 1512, 1500),
      budgetFailure("task-messages", "receipts", "tool_call_receipts", 1512, 1500),
      budgetFailure("task-status", "executionControl", "tool_call_receipts", 1512, 1500),
      budgetFailure("task-status", "receipts", "workflow_tasks", 1512, 1500),
      budgetFailure("task-status", "receipts", "tool_call_receipts", 3010, 3000)
    ];

    expect(variants.map((error) => error.retryDisposition)).toEqual([
      "retryable",
      "retryable",
      "retryable",
      "retryable",
      "retryable"
    ]);
  });

  it("keeps generic congestion and malformed budget prose retryable", () => {
    const errors = [
      new StoreTemporarilyUnavailableError("workflow_tasks select timed out after 400ms", { operation: "task-status" }),
      new StoreTemporarilyUnavailableError("workflow_tasks select timed out after 1200ms", { operation: "task-status" }),
      new StoreTemporarilyUnavailableError(
        "store hydrate failed for facet executionControl table workflow_tasks: configured timeout is unknown",
        { operation: "task-status" }
      )
    ];

    expect(errors.every((error) => error.retryable)).toBe(true);
    expect(errors.every((error) => error.retryDisposition === "retryable")).toBe(true);
  });
});

describe("congestion never reaches the terminal disposition", () => {
  beforeEach(() => {
    resetStoreBudgetBreachFingerprintsForTests();
  });

  // The parsed prose MATCHES the deterministic-breach regex on every one of these; only the
  // discriminators (abort before the budget was spent, or a decayed streak) keep them retryable.
  it("keeps a repeated real hydration failure that aborted BEFORE the budget retryable", () => {
    const breaches = Array.from({ length: 5 }, () =>
      budgetFailure("task-status", "receipts", "tool_call_receipts", 900, 1500));

    expect(breaches.map((error) => error.retryDisposition)).toEqual(Array(5).fill("retryable"));
    expect(breaches.map((error) => error.retryable)).toEqual(Array(5).fill(true));
    expect(breaches.every((error) => isTransientStoreError(error))).toBe(true);
  });

  it.each([
    ["one millisecond short of the budget", 1499, 1500],
    ["a fraction of the budget", 12, 1500],
    ["nothing at all", 0, 1500]
  ])("keeps a repeated breach that burned %s retryable", (_name, elapsedMs, deadlineMs) => {
    const first = budgetFailure("task-status", "receipts", "tool_call_receipts", elapsedMs, deadlineMs);
    const second = budgetFailure("task-status", "receipts", "tool_call_receipts", elapsedMs, deadlineMs);

    expect(first.retryDisposition).toBe("retryable");
    expect(second.retryDisposition).toBe("retryable");
  });

  it("keeps varying congestion shapes on one table retryable however often they repeat", () => {
    const elapsedByAttempt = [900, 1501, 400, 1600, 120, 1502];
    const breaches = elapsedByAttempt.map((elapsedMs, index) =>
      budgetFailure("task-status", "receipts", "tool_call_receipts", elapsedMs, 1500 + index * 10));

    expect(breaches.every((error) => error.retryDisposition === "retryable")).toBe(true);
  });
});

describe("legacy budget diagnostics do not seed the owned-attempt tracker", () => {
  beforeEach(() => {
    resetStoreBudgetBreachFingerprintsForTests();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("remains retryable across stale repeated diagnostics", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-08-20T00:00:00.000Z"));
    const first = budgetFailure("task-status");

    vi.setSystemTime(new Date(Date.now() + STORE_BUDGET_BREACH_DECAY_MS + 1));
    const stale = budgetFailure("task-status");

    vi.setSystemTime(new Date(Date.now() + STORE_BUDGET_BREACH_DECAY_MS + 1));
    const staleAgain = budgetFailure("task-status");

    expect([first, stale, staleAgain].map((error) => error.retryDisposition)).toEqual([
      "retryable",
      "retryable",
      "retryable"
    ]);
  });

  it("does not authenticate legacy text inside the freshness window", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-08-20T00:00:00.000Z"));
    const first = budgetFailure("task-status");

    vi.setSystemTime(new Date(Date.now() + STORE_BUDGET_BREACH_DECAY_MS));
    const second = budgetFailure("task-status");

    expect(first.retryDisposition).toBe("retryable");
    expect(second.retryDisposition).toBe("retryable");
  });

  it("remains retryable when the named table later serves a bounded read", () => {
    const first = budgetFailure("task-status");
    noteStoreTableReadSucceeded("tool_call_receipts");
    const afterSuccess = budgetFailure("task-status");

    expect(first.retryDisposition).toBe("retryable");
    expect(afterSuccess.retryDisposition).toBe("retryable");
  });

  it("keeps legacy text retryable when an unrelated table succeeds", () => {
    budgetFailure("task-status", "receipts", "tool_call_receipts");
    noteStoreTableReadSucceeded("workflow_tasks");
    const second = budgetFailure("task-status", "receipts", "tool_call_receipts");

    expect(second.retryDisposition).toBe("retryable");
  });

  it("ignores blank table names while legacy text remains retryable", () => {
    expect(() => noteStoreTableReadSucceeded("")).not.toThrow();
    const first = budgetFailure("task-status");
    noteStoreTableReadSucceeded("   ");
    const second = budgetFailure("task-status");

    expect(first.retryDisposition).toBe("retryable");
    expect(second.retryDisposition).toBe("retryable");
  });
});

describe("point-op results carry the store's retry disposition", () => {
  beforeEach(() => {
    resetStoreBudgetBreachFingerprintsForTests();
  });

  it("does not stop retrying from repeated legacy budget text", async () => {
    const first = await readPoint(budgetFailure("task-status"));
    const second = await readPoint(budgetFailure("task-status"));

    expect(first).toMatchObject({ state: "unavailable", committed: false, retryable: true });
    expect(second).toMatchObject({ state: "unavailable", committed: false, retryable: true });
    expect(second.failure).toMatch(/Task data timed out/i);
    expect(second.failure).toMatch(/timeout budget 1500ms/);
  });

  it("keeps an ordinary transient store failure retryable", async () => {
    const result = await readPoint(new Error("TimeoutError: workflow_tasks select timed out"));

    expect(result).toMatchObject({ state: "unavailable", committed: false, retryable: true });
  });

  it("does not advertise a retry for a failure the taxonomy calls permanent", async () => {
    const result = await readPoint(new Error("workflow_tasks select failed: permission denied for table workflow_tasks"));

    expect(result).toMatchObject({ state: "unavailable", committed: false, retryable: false });
  });
});
