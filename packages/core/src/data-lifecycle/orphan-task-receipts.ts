/**
 * Orphan workflow-task creation receipts (A18 lineage).
 *
 * A `workflow_tasks` row is minted receipt-first: `createWorkflowTaskOnStore` appends the
 * `hub_create_workflow_task` receipt and only then writes the task with `receiptId` pointing at
 * it. A historical writer path did not, which left rows whose creation evidence is simply not
 * there — 448 of them live as of 2026-09-04, every one created on or before 2026-08-20 and every
 * one already terminal.
 *
 * `repairWorkflowTaskCreationReceipt` can rebuild that evidence, but it is an ON-TOUCH repair: it
 * only runs when some governed mutation reaches the task. A task that reached a terminal status
 * before the writer was fixed is never touched again, so the orphan population is durable rather
 * than self-healing. This module is the detector half — a pure read over the dataset — that gives
 * the lifecycle janitor something to plan against and lifecycle health something to alarm on.
 *
 * Deliberately NOT a reclaim: `workflow_tasks` is a `retain` relation in the lifecycle registry
 * ("terminal tasks are never settled away"). Nothing here deletes or settles a row; the repair
 * restores a pointer and leaves every row in place.
 */
import type { HubDataset, UUID, WorkflowTask } from "../types.js";

/** The narrow janitor operation that implements the repair. */
export const ORPHAN_WORKFLOW_TASK_RECEIPT_OPERATION = "repair-orphan-task-creation-receipts";

/** Bound selector name carried by the plan item, mirrored in the registry ledger. */
export const ORPHAN_WORKFLOW_TASK_RECEIPT_QUERY_ID = "janitor-orphan-task-receipt-repair-v1";

/**
 * How much of the relation the scan actually saw.
 *
 * `complete` is reserved for a scan that could see EVERY row: a targeted `receipt_id IS NULL`
 * read of the relation, or a backend whose dataset IS the relation. Everything else is a partial
 * observation with its own name.
 *
 * `windowed` is the failure this vocabulary exists to name. `selectWorkflowTaskHydrationRows`
 * fetches terminal tasks as `status IN (terminal) AND updated_at >= cutoff` — a DATE cutoff that
 * is independent of the row window (`packages/core/src/supabase/context.ts`). A task that settled
 * before the cutoff is never hydrated no matter how large `SERAI_REFRESH_ROW_WINDOW_WORKFLOW_TASKS`
 * is, so `terminalTruncated` stays false and the scan looks complete while the entire orphan
 * population — every one of which is old and terminal — sits outside the read. Reporting that as
 * `complete` is the lie; it is `windowed`.
 *
 * `truncated` is the narrower case where the row window itself filled up, so even rows inside the
 * cutoff were dropped.
 *
 * `unknown` exists so an unobserved window can never be read as a complete one.
 */
export type WorkflowTaskScanCoverage = "complete" | "windowed" | "truncated" | "unknown";

/** True only for a scan that could see every row of the relation in scope. */
export function workflowTaskScanIsComplete(coverage: WorkflowTaskScanCoverage): boolean {
  return coverage === "complete";
}

/** The hydration window a Supabase-backed store records for its last workflow-task read. */
export interface WorkflowTaskHydrationWindow {
  nonTerminalRows: number;
  terminalRows: number;
  terminalWindow: number;
  terminalTruncated: boolean;
  /**
   * The ISO instant the terminal fetch used as its `updated_at >=` floor. Rows that settled
   * before it are outside the read REGARDLESS of `terminalWindow`, which is why a non-truncated
   * window is still only a `windowed` observation and never a complete one.
   */
  terminalCutoff?: string;
}

/**
 * Anything that can report how its workflow-task view was bounded. `SupabaseHubStore` sets
 * `lastWorkflowTaskHydrationWindow` on every hydration; non-Supabase stores hold the whole relation
 * in the dataset and declare that through `capabilities.backendKind`.
 */
export interface WorkflowTaskScanWindowSource {
  readonly capabilities?: { backendKind?: string };
  readonly lastWorkflowTaskHydrationWindow?: WorkflowTaskHydrationWindow;
}

/**
 * Derive HYDRATED-DATASET scan coverage from the store, never from the dataset.
 *
 * A non-Supabase backend keeps the entire relation in memory, so its dataset IS the relation and
 * the scan is complete. A Supabase-hydrated dataset is NEVER complete: its terminal fetch is
 * cutoff-filtered, so the honest ceiling is `windowed`, dropping to `truncated` when the row
 * window filled as well. Completeness on Supabase is only reachable through the targeted read
 * (`listOrphanWorkflowTaskCandidates`), which this function deliberately knows nothing about —
 * see {@link scanOrphanWorkflowTaskCreationReceipts}.
 */
export function workflowTaskScanCoverage(source: WorkflowTaskScanWindowSource | undefined): {
  coverage: WorkflowTaskScanCoverage;
  window?: WorkflowTaskHydrationWindow;
} {
  if (!source) return { coverage: "unknown" };
  const window = source.lastWorkflowTaskHydrationWindow;
  if (source.capabilities?.backendKind !== undefined && source.capabilities.backendKind !== "supabase") {
    return { coverage: "complete", ...(window ? { window } : {}) };
  }
  if (!window) return { coverage: "unknown" };
  return { coverage: window.terminalTruncated ? "truncated" : "windowed", window };
}

export interface OrphanWorkflowTaskCreationReceipts {
  /**
   * Tasks visible in this scope when the scan ran. Reported alongside the orphan count because a
   * Supabase-backed dataset hydrates TERMINAL tasks through a bounded window
   * (`selectWorkflowTaskHydrationRows`), so a scan can be a partial view of the relation. A
   * truncated observation must stay distinguishable from a clean one.
   */
  scannedTasks: number;
  /**
   * The A18 population: the creation-receipt pointer is absent (`receipt_id IS NULL`). These are
   * the frozen candidates a janitor plan may repair.
   */
  orphanTaskIds: UUID[];
  /**
   * The pointer is set but resolves to no receipt in the visible dataset. Diagnostic ONLY, and
   * never a repair candidate: receipts hydrate on their own window, so "not visible" is not proof
   * of "not stored", and repairing it would mint a receipt under an id that may already exist.
   */
  danglingPointerTaskIds: UUID[];
  /**
   * Whether the scan covered the relation. Anything but `complete` means `orphanTaskIds` is a
   * FLOOR, not a count — the rows a hydrated read drops are the oldest, which is exactly where the
   * orphans live.
   */
  scanCoverage: WorkflowTaskScanCoverage;
  /**
   * The store's own window numbers when it reported them, so the floor is quantifiable. Carries
   * `terminalCutoff` on a Supabase-hydrated read: the date floor is what makes such a scan
   * partial even when the row window was never filled.
   */
  scanWindow?: WorkflowTaskHydrationWindow;
  /**
   * True when `orphanTaskIds` came from a TARGETED `receipt_id IS NULL` read of the relation
   * rather than from the hydrated dataset. The targeted read is the only thing that can make a
   * Supabase-backed scan complete, so this is the provenance behind a `complete` coverage claim.
   */
  targetedScan: boolean;
}

/** Scope input for the targeted orphan-candidate read. */
export interface OrphanWorkflowTaskCandidateInput {
  workspaceId: UUID;
  projectId?: UUID;
}

/**
 * A store that can enumerate the orphan population without going through the hydration window.
 *
 * `listOrphanWorkflowTaskCandidates` is optional because it is a backend capability, not a
 * portable one: a store that holds the whole relation gets it for free, Supabase implements it as
 * a paged, project-scoped `receipt_id IS NULL` select, and a backend without it degrades to an
 * honestly-labelled `windowed` scan rather than a false `complete`.
 */
export interface OrphanWorkflowTaskScanStore extends WorkflowTaskScanWindowSource {
  snapshot(): HubDataset;
  listOrphanWorkflowTaskCandidates?(input: OrphanWorkflowTaskCandidateInput): Promise<WorkflowTask[]>;
}

/**
 * The shared candidate predicate + ordering, so the in-memory read, the Supabase read, and the
 * apply-time reload all agree on what an orphan is and in what order it is frozen into a plan.
 * Ordered by creation instant then id: the plan hash depends on candidate order, and creation
 * order is the one the durable read can reproduce with an index.
 */
export function selectOrphanWorkflowTaskCandidates(
  tasks: readonly WorkflowTask[],
  scope: { workspaceId: UUID; projectId?: UUID }
): WorkflowTask[] {
  return tasks
    .filter((task) => inExactScope(task, scope) && !task.receiptId)
    .sort((left, right) =>
      left.createdAt === right.createdAt
        ? left.id.localeCompare(right.id)
        : left.createdAt.localeCompare(right.createdAt)
    );
}

function inExactScope(
  resource: { workspaceId: UUID; projectId?: UUID },
  scope: { workspaceId: UUID; projectId?: UUID }
): boolean {
  return resource.workspaceId === scope.workspaceId && resource.projectId === scope.projectId;
}

/**
 * Scan one exact scope for workflow tasks whose creation receipt is missing.
 *
 * Pure: reads the dataset, mutates nothing, and returns sorted id lists so a plan built from it is
 * byte-stable across calls (the lifecycle plan hash depends on candidate ordering).
 */
export function findOrphanWorkflowTaskCreationReceipts(
  dataset: HubDataset,
  scope: { workspaceId: UUID; projectId?: UUID },
  options: {
    /** The store whose read produced this dataset. Omitted, coverage is honestly `unknown`. */
    scanWindowSource?: WorkflowTaskScanWindowSource;
  } = {}
): OrphanWorkflowTaskCreationReceipts {
  const { coverage, window } = workflowTaskScanCoverage(options.scanWindowSource);
  const receiptIds = new Set((dataset.receipts ?? []).map((receipt) => receipt.id));
  const scoped = (dataset.workflowTasks ?? []).filter((task) => inExactScope(task, scope));
  const orphanTaskIds: UUID[] = [];
  const danglingPointerTaskIds: UUID[] = [];
  for (const task of scoped) {
    if (!task.receiptId) {
      orphanTaskIds.push(task.id);
      continue;
    }
    if (!receiptIds.has(task.receiptId)) danglingPointerTaskIds.push(task.id);
  }
  return {
    scannedTasks: scoped.length,
    orphanTaskIds: orphanTaskIds.sort(),
    danglingPointerTaskIds: danglingPointerTaskIds.sort(),
    scanCoverage: coverage,
    ...(window ? { scanWindow: window } : {}),
    targetedScan: false
  };
}

/**
 * Scan one exact scope through the TARGETED read when the backend has one, and fall back to the
 * hydrated dataset when it does not.
 *
 * This is the honest entry point, and the reason the dataset-only scan above can never claim
 * completeness on Supabase. When `listOrphanWorkflowTaskCandidates` is present the orphan ids come
 * from a full `receipt_id IS NULL` read of the relation, so coverage is `complete` and the count
 * is a total rather than a floor. Without it the result is exactly the dataset scan, carrying
 * whatever partial label its hydration window earned.
 *
 * `scannedTasks` and `danglingPointerTaskIds` always describe the HYDRATED dataset — the dangling
 * diagnostic needs visible receipts to resolve against, and no targeted read can supply those — so
 * on a targeted scan `orphanTaskIds.length` may legitimately exceed `scannedTasks`. Read
 * `targetedScan` before reading the two against each other.
 */
export async function scanOrphanWorkflowTaskCreationReceipts(
  store: OrphanWorkflowTaskScanStore,
  scope: { workspaceId: UUID; projectId?: UUID }
): Promise<OrphanWorkflowTaskCreationReceipts> {
  const fallback = findOrphanWorkflowTaskCreationReceipts(store.snapshot(), scope, {
    scanWindowSource: store
  });
  if (!store.listOrphanWorkflowTaskCandidates) return fallback;
  const candidates = await store.listOrphanWorkflowTaskCandidates({
    workspaceId: scope.workspaceId,
    projectId: scope.projectId
  });
  return {
    ...fallback,
    // Scope is re-asserted here rather than trusted from the backend query: an exact-scope
    // detector must never widen because a project-scoped select fell back to a workspace filter.
    orphanTaskIds: selectOrphanWorkflowTaskCandidates(candidates, scope).map((task) => task.id).sort(),
    scanCoverage: "complete",
    targetedScan: true
  };
}
