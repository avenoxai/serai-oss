/**
 * The targeted orphan read, and the coverage lie it replaces.
 *
 * Live evidence, 2026-09-04: `hub janitor plan` with SERAI_REFRESH_ROW_WINDOW_WORKFLOW_TASKS=5000
 * reported `scanCoverage=complete, terminalScanRows=47, eligible=9` against a dogfood scope
 * holding 1007 workflow tasks and 448 orphans — every orphan terminal and created on or before
 * 2026-08-20. The window was not the bound. `selectWorkflowTaskHydrationRows` fetches terminal
 * tasks as `status IN (terminal) AND updated_at >= cutoff`, so no row-window size reaches a task
 * that settled before the cutoff, and `terminalTruncated: false` therefore proved nothing.
 *
 * These suites pin the two halves of the fix: coverage is `complete` ONLY from a targeted
 * `receipt_id IS NULL` read (or a backend that holds the whole relation), and the repair — plan
 * AND apply — can address rows the hydrated dataset never contained.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";
import {
  findOrphanWorkflowTaskCreationReceipts,
  scanOrphanWorkflowTaskCreationReceipts,
  selectOrphanWorkflowTaskCandidates,
  workflowTaskScanIsComplete,
  type OrphanWorkflowTaskCandidateInput,
  type OrphanWorkflowTaskScanStore
} from "../src/data-lifecycle/orphan-task-receipts.js";
import { computeLifecycleHealth } from "../src/data-lifecycle/health.js";
import { applyJanitorPlanOnStore, planJanitorOnStore } from "../src/janitor.js";
import { createDemoDataset } from "../src/fixtures.js";
import { InMemoryHubStore } from "../src/store.js";
import { SupabaseHubStore } from "../src/supabase-store.js";
import type { UUID, WorkflowTask } from "../src/types.js";

const NOW = "2026-09-04T12:00:00.000Z";
/** Two days back — the default execution-control terminal cutoff at NOW. */
const CUTOFF = "2026-09-02T12:00:00.000Z";
const SCOPE = {
  workspaceId: "ws_demo",
  projectId: "proj_serai",
  actorId: "agent_codex",
  surface: "codex" as const
};

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date(NOW));
});

afterEach(() => vi.useRealTimers());

function planScope() {
  return { workspaceId: SCOPE.workspaceId, projectId: SCOPE.projectId };
}

// --------------------------------------------------------------------------------------------
// A minimal PostgREST evaluator. It does not record calls — it EXECUTES them against real rows,
// so a filter the store gets wrong (a missing `receipt_id IS NULL`, a widened project scope, a
// dropped page) changes the returned rows rather than passing a shape assertion.
// --------------------------------------------------------------------------------------------

type Row = Record<string, unknown>;

interface FakeDb {
  tables: Record<string, Row[]>;
  beforeRead?: (table: string) => void;
  /** Every keyset page the store issued against workflow_tasks, so paging is observable. */
  pages: Array<{ table: string; limit: number; cursor?: string; lowerBound?: string }>;
}

/**
 * The one `or(...)` shape this store issues: the keyset cursor
 * `created_at.gt.<v>,and(created_at.eq.<v>,id.gt.<id>)`. Parsed and APPLIED rather than
 * recorded, so a cursor the store builds wrongly returns the wrong rows.
 */
function applyKeysetOr(rows: Row[], filter: string): Row[] {
  const match = /^created_at\.gt\.(.+?),and\(created_at\.eq\.\1,id\.gt\.(.+)\)$/.exec(filter);
  if (!match) throw new Error(`fake PostgREST cannot evaluate or(${filter})`);
  const createdAt = match[1]!;
  const id = match[2]!;
  return rows.filter((row) => {
    const rowCreatedAt = String(row.created_at ?? "");
    if (rowCreatedAt > createdAt) return true;
    return rowCreatedAt === createdAt && String(row.id ?? "") > id;
  });
}

function fakePostgrestClient(db: FakeDb): SupabaseClient {
  const build = (table: string) => {
    db.beforeRead?.(table);
    let rows = (db.tables[table] ?? []).map((row) => ({ ...row }));
    let single = false;
    let cursor: string | undefined;
    let lowerBound: string | undefined;
    const sorts: Array<{ column: string; ascending: boolean }> = [];
    const api: Record<string, unknown> = {
      or: (filter: string) => {
        cursor = filter;
        rows = applyKeysetOr(rows, filter);
        return api;
      },
      select: () => api,
      eq: (column: string, value: unknown) => {
        rows = rows.filter((row) => String(row[column] ?? "") === String(value));
        return api;
      },
      gte: (column: string, value: string) => {
        lowerBound = value;
        rows = rows.filter((row) => row[column] != null && String(row[column]) >= value);
        return api;
      },
      is: (column: string, value: unknown) => {
        rows = value === null
          ? rows.filter((row) => row[column] === null || row[column] === undefined)
          : rows.filter((row) => row[column] === value);
        return api;
      },
      order: (column: string, options?: { ascending?: boolean }) => {
        // COMPOSITE, not sequential: `.order(created_at).order(id)` is one ORDER BY with two
        // keys. Re-sorting on the second key alone would discard the first, and the keyset
        // cursor would then be checked against an order the database never returns.
        sorts.push({ column, ascending: options?.ascending !== false });
        rows = [...rows].sort((left, right) => {
          for (const sort of sorts) {
            const a = String(left[sort.column] ?? "");
            const b = String(right[sort.column] ?? "");
            const compared = sort.ascending ? a.localeCompare(b) : b.localeCompare(a);
            if (compared !== 0) return compared;
          }
          return 0;
        });
        return api;
      },
      limit: (count: number) => {
        if (table === "workflow_tasks") db.pages.push({ table, limit: count, cursor, lowerBound });
        rows = rows.slice(0, count);
        return api;
      },
      range: (from: number, to: number) => {
        rows = rows.slice(from, to + 1);
        return api;
      },
      maybeSingle: () => {
        single = true;
        return api;
      },
      then: (resolve: (value: { data: unknown; error: null }) => unknown) =>
        Promise.resolve(resolve({ data: single ? rows[0] ?? null : rows, error: null }))
    };
    return api;
  };
  return { from: (table: string) => build(table) } as unknown as SupabaseClient;
}

const WORKSPACE_UUID = "11111111-1111-4111-8111-111111111111";
const PROJECT_UUID = "22222222-2222-4222-8222-222222222222";
const OTHER_PROJECT_UUID = "33333333-3333-4333-8333-333333333333";
const OWNER_UUID = "44444444-4444-4444-8444-444444444444";
const ACTOR_UUID = "55555555-5555-4555-8555-555555555555";

function taskRow(overrides: Partial<Row> & { id: string; created_at: string }): Row {
  return {
    workspace_id: WORKSPACE_UUID,
    project_id: PROJECT_UUID,
    actor_id: ACTOR_UUID,
    kind: "delegation",
    status: "succeeded",
    title: `Task ${overrides.id}`,
    receipt_id: null,
    source_receipt_ids: [],
    lane_claims: [],
    updated_at: overrides.created_at,
    ...overrides
  };
}

function supabaseStoreOver(taskRows: Row[]): { store: SupabaseHubStore; db: FakeDb } {
  const db: FakeDb = {
    tables: {
      // Slugs, not ids: `normalizeWorkspaceReference`/`projectLookupCandidates` map the demo
      // references "ws_demo"/"proj_serai" onto the live slugs before the lookup runs.
      workspaces: [{ id: WORKSPACE_UUID, owner_id: OWNER_UUID, slug: "northwind", created_at: NOW }],
      projects: [
        { id: PROJECT_UUID, workspace_id: WORKSPACE_UUID, owner_id: OWNER_UUID, slug: "serai", created_at: NOW },
        { id: OTHER_PROJECT_UUID, workspace_id: WORKSPACE_UUID, owner_id: OWNER_UUID, slug: "other", created_at: NOW }
      ],
      workflow_tasks: taskRows
    },
    pages: []
  };
  const store = new SupabaseHubStore(createDemoDataset(), {
    url: "http://127.0.0.1:1",
    serviceRoleKey: "sk-FAKE_TEST_SERVICE_ROLE_xxxxxxxxxxxxxxxxxxxxx",
    client: fakePostgrestClient(db)
  });
  return { store, db };
}

describe("SupabaseHubStore.listOrphanWorkflowTaskCandidates", () => {
  it("returns old terminal orphans the hydration cutoff can never reach", async () => {
    // The live population: settled weeks before the cutoff, so absent from every hydrated read.
    const { store } = supabaseStoreOver([
      taskRow({ id: "task-old-b", created_at: "2026-08-19T00:00:00.000Z" }),
      taskRow({ id: "task-old-a", created_at: "2026-08-11T00:00:00.000Z" }),
      taskRow({ id: "task-recent", created_at: "2026-09-03T00:00:00.000Z" })
    ]);
    const candidates = await store.listOrphanWorkflowTaskCandidates({
      workspaceId: "ws_demo",
      projectId: "proj_serai"
    });
    expect(candidates.map((task) => task.id)).toEqual(["task-old-a", "task-old-b", "task-recent"]);
    expect(candidates.every((task) => task.receiptId === undefined)).toBe(true);
  });

  it("never returns a task that already carries its creation-receipt pointer", async () => {
    const { store } = supabaseStoreOver([
      taskRow({ id: "task-healthy", created_at: "2026-08-11T00:00:00.000Z", receipt_id: "rcpt_1" }),
      taskRow({ id: "task-orphan", created_at: "2026-08-12T00:00:00.000Z" })
    ]);
    const candidates = await store.listOrphanWorkflowTaskCandidates({
      workspaceId: "ws_demo",
      projectId: "proj_serai"
    });
    expect(candidates.map((task) => task.id)).toEqual(["task-orphan"]);
  });

  it("scopes to the EXACT project — never another project, never the workspace-global rows", async () => {
    const { store } = supabaseStoreOver([
      taskRow({ id: "task-in-scope", created_at: "2026-08-11T00:00:00.000Z" }),
      taskRow({ id: "task-other-project", created_at: "2026-08-11T00:00:00.000Z", project_id: OTHER_PROJECT_UUID }),
      taskRow({ id: "task-workspace-global", created_at: "2026-08-11T00:00:00.000Z", project_id: null })
    ]);
    await expect(store.listOrphanWorkflowTaskCandidates({
      workspaceId: "ws_demo",
      projectId: "proj_serai"
    }).then((tasks) => tasks.map((task) => task.id))).resolves.toEqual(["task-in-scope"]);
  });

  it("reads the workspace-global rows, and only those, when no project is given", async () => {
    const { store } = supabaseStoreOver([
      taskRow({ id: "task-in-project", created_at: "2026-08-11T00:00:00.000Z" }),
      taskRow({ id: "task-workspace-global", created_at: "2026-08-11T00:00:00.000Z", project_id: null })
    ]);
    await expect(store.listOrphanWorkflowTaskCandidates({ workspaceId: "ws_demo" })
      .then((tasks) => tasks.map((task) => task.id))).resolves.toEqual(["task-workspace-global"]);
  });

  it("pages past the 1000-row PostgREST page so a 448-row (or 4000-row) population is complete", async () => {
    const rows = Array.from({ length: 1100 }, (_, index) =>
      taskRow({
        id: `task-${String(index).padStart(5, "0")}`,
        created_at: `2026-08-${String((index % 20) + 1).padStart(2, "0")}T00:00:00.000Z`
      })
    );
    const { store, db } = supabaseStoreOver(rows);
    const candidates = await store.listOrphanWorkflowTaskCandidates({
      workspaceId: "ws_demo",
      projectId: "proj_serai"
    });
    expect(candidates).toHaveLength(1100);
    expect(new Set(candidates.map((task) => task.id)).size).toBe(1100);
    // A single-page read would have silently returned 1000 and called it the whole relation.
    expect(db.pages.length).toBeGreaterThan(1);
    // KEYSET, not offset: the first page carries no cursor, every later page carries one.
    expect(db.pages[0]?.cursor).toBeUndefined();
    expect(db.pages[0]?.lowerBound).toBeUndefined();
    for (const page of db.pages.slice(1)) {
      expect(page.lowerBound).toBe(page.cursor?.match(/^created_at\.gt\.(.+?),and/)?.[1]);
    }
    expect(db.pages.slice(1).every((page) => typeof page.cursor === "string")).toBe(true);
  });

  it("does not skip rows when a concurrent repair removes candidates mid-walk", async () => {
    // Offset paging's failure mode: a repair behind the read position shifts every later row one
    // slot left, so `.range(1000, 1999)` starts past rows it never returned. A keyset cursor is
    // anchored to a row already returned, so a row repaired behind it simply stops matching.
    const rows = Array.from({ length: 1500 }, (_, index) =>
      taskRow({
        id: `task-${String(index).padStart(5, "0")}`,
        created_at: new Date(Date.parse("2026-08-01T00:00:00.000Z") + index * 1000).toISOString()
      })
    );
    const { store, db } = supabaseStoreOver(rows);
    let repaired = false;
    const workflowTasks = db.tables.workflow_tasks!;
    let taskReads = 0;
    db.beforeRead = (table) => {
      if (table !== "workflow_tasks") return;
      taskReads += 1;
      // Mutate before the second query snapshots/filter its input, for either paging strategy.
      if (taskReads === 2) {
        repaired = true;
        for (const row of workflowTasks.slice(0, 100)) row.receipt_id = "rcpt_concurrent";
      }
    };

    const candidates = await store.listOrphanWorkflowTaskCandidates({
      workspaceId: "ws_demo",
      projectId: "proj_serai"
    });
    expect(repaired).toBe(true);
    expect(taskReads).toBeGreaterThan(1);
    expect(workflowTasks.filter((row) => row.receipt_id == null)).toHaveLength(1400);
    // The 100 repaired rows were already returned on page 1, so the walk loses nothing: all 1500.
    // Under `.range()` the filtered set would have shrunk to 1400 before page 2 asked for offsets
    // 1000-1999, skipping originals 1000-1099 outright and returning 1400 with a hole.
    expect(candidates).toHaveLength(1500);
    const ids = candidates.map((task) => task.id);
    expect(ids).toEqual([...ids].sort());
    expect(ids.slice(1000, 1100)).toEqual(
      Array.from({ length: 100 }, (_, index) => `task-0${1000 + index}`)
    );
  });

  it("returns candidates ordered by creation instant so a plan built from it is byte-stable", async () => {
    const { store } = supabaseStoreOver([
      taskRow({ id: "task-z", created_at: "2026-08-20T00:00:00.000Z" }),
      taskRow({ id: "task-b", created_at: "2026-08-01T00:00:00.000Z" }),
      taskRow({ id: "task-a", created_at: "2026-08-01T00:00:00.000Z" })
    ]);
    const first = await store.listOrphanWorkflowTaskCandidates({ workspaceId: "ws_demo", projectId: "proj_serai" });
    const second = await store.listOrphanWorkflowTaskCandidates({ workspaceId: "ws_demo", projectId: "proj_serai" });
    // Ties on created_at break on id, so the order is total, not merely stable-by-luck.
    expect(first.map((task) => task.id)).toEqual(["task-a", "task-b", "task-z"]);
    expect(second.map((task) => task.id)).toEqual(first.map((task) => task.id));
  });
});

// --------------------------------------------------------------------------------------------
// The live shape, modelled with real stores: a DURABLE relation that holds everything, and a
// HYDRATED view that holds only what a cutoff-filtered read would have loaded. Nothing is
// mocked — both are real InMemoryHubStores, and the targeted read on the hydrated store is the
// durable store's own real implementation, exactly as Supabase's select is to its dataset.
// --------------------------------------------------------------------------------------------

function createTaskOn(store: InMemoryHubStore, title: string, projectId = SCOPE.projectId): WorkflowTask {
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

/** A real, fully formed task row whose creation-receipt pointer is simply absent. */
function orphanOn(store: InMemoryHubStore, title: string, createdAt: string, projectId = SCOPE.projectId): WorkflowTask {
  const task = createTaskOn(store, title, projectId);
  return store.appendWorkflowTask({
    ...task,
    receiptId: undefined,
    sourceReceiptIds: [],
    status: "succeeded",
    createdAt,
    updatedAt: createdAt,
    completedAt: createdAt
  });
}

interface LiveShape {
  /** What the janitor actually holds: the Supabase-hydrated view. */
  hydrated: InMemoryHubStore;
  /** What the table actually holds. */
  durable: InMemoryHubStore;
  oldOrphanIds: UUID[];
}

/**
 * `hydrated` carries a Supabase backend kind and an UNSATURATED terminal window — the exact
 * reading that used to be laundered into `scanCoverage: complete` — while the old orphans exist
 * only in `durable`, on the far side of the cutoff.
 */
function liveShape(options: { withTargetedRead?: boolean } = {}): LiveShape {
  const durable = new InMemoryHubStore(createDemoDataset());
  const hydrated = new InMemoryHubStore(createDemoDataset());
  const oldOrphanIds: UUID[] = [];
  for (const [index, title] of ["First orphan.", "Second orphan.", "Third orphan."].entries()) {
    oldOrphanIds.push(orphanOn(durable, title, `2026-08-1${index}T00:00:00.000Z`).id);
  }
  // Inside the cutoff, so both views see it. Healthy: it is not a candidate.
  const recent = createTaskOn(durable, "Recent healthy task.");
  hydrated.appendReceipt(durable.snapshot().receipts.find((receipt) => receipt.id === recent.receiptId)!);
  hydrated.appendWorkflowTask(recent);
  Object.assign(hydrated, {
    capabilities: { ...hydrated.capabilities, backendKind: "supabase" },
    lastWorkflowTaskHydrationWindow: {
      nonTerminalRows: 0,
      terminalRows: 47,
      terminalWindow: 5000,
      terminalTruncated: false,
      terminalCutoff: CUTOFF
    },
    listOrphanWorkflowTaskCandidates: options.withTargetedRead === false
      ? undefined
      : (input: OrphanWorkflowTaskCandidateInput) => durable.listOrphanWorkflowTaskCandidates(input)
  });
  return { hydrated, durable, oldOrphanIds: [...oldOrphanIds].sort() };
}

describe("regression: a cutoff-filtered dataset must never report a complete scan", () => {
  it("REPRODUCES the defect — the dataset-only scan sees zero orphans while 3 exist", () => {
    const { hydrated, oldOrphanIds } = liveShape();
    const datasetOnly = findOrphanWorkflowTaskCreationReceipts(hydrated.snapshot(), planScope(), {
      scanWindowSource: hydrated
    });
    // This is exactly what shipped: eligible=0 off a 47-row terminal read of a 1007-row relation.
    expect(datasetOnly.orphanTaskIds).toEqual([]);
    expect(oldOrphanIds).toHaveLength(3);
    // ...and this is the fix: that observation is `windowed`, never `complete`. Before the fix
    // this asserted "complete", which is what made a floor of zero read as a clean bill.
    expect(datasetOnly.scanCoverage).toBe("windowed");
    expect(workflowTaskScanIsComplete(datasetOnly.scanCoverage)).toBe(false);
    expect(datasetOnly.targetedScan).toBe(false);
    expect(datasetOnly.scanWindow?.terminalCutoff).toBe(CUTOFF);
  });

  it("finds every old orphan through the targeted read and reports it as complete", async () => {
    const { hydrated, oldOrphanIds } = liveShape();
    const scan = await scanOrphanWorkflowTaskCreationReceipts(hydrated, planScope());
    expect(scan.orphanTaskIds).toEqual(oldOrphanIds);
    expect(scan.scanCoverage).toBe("complete");
    expect(scan.targetedScan).toBe(true);
  });

  it("keeps the dataset diagnostics honest about which view they describe", async () => {
    const { hydrated } = liveShape();
    const scan = await scanOrphanWorkflowTaskCreationReceipts(hydrated, planScope());
    // `scannedTasks` still counts the HYDRATED view (1 recent task); the orphan count is the
    // relation. They are deliberately different denominators, and `targetedScan` says so.
    expect(scan.scannedTasks).toBe(1);
    expect(scan.orphanTaskIds.length).toBeGreaterThan(scan.scannedTasks);
    expect(scan.danglingPointerTaskIds).toEqual([]);
  });

  it("degrades to a labelled windowed scan — not a false complete — without the targeted read", async () => {
    const { hydrated } = liveShape({ withTargetedRead: false });
    const scan = await scanOrphanWorkflowTaskCreationReceipts(hydrated, planScope());
    expect(scan.orphanTaskIds).toEqual([]);
    expect(scan.scanCoverage).toBe("windowed");
    expect(scan.targetedScan).toBe(false);
  });

  it("names the cutoff, not a row window, in the health alert for an unsaturated scan", async () => {
    const { hydrated } = liveShape({ withTargetedRead: false });
    const health = computeLifecycleHealth(hydrated.snapshot(), planScope(), {
      now: NOW,
      workflowTaskScanWindowSource: hydrated
    });
    const alert = health.alerts.find((item) => item.id === "orphan-workflow-task-scan-windowed");
    expect(alert?.severity).toBe("info");
    expect(alert?.detail).toContain(CUTOFF);
    expect(alert?.detail).toContain("No row-window size widens a date cutoff");
  });

  it("reports a targeted scan's orphans as a total, not a floor, in the health alert", async () => {
    const { hydrated } = liveShape();
    const scan = await scanOrphanWorkflowTaskCreationReceipts(hydrated, planScope());
    const health = computeLifecycleHealth(hydrated.snapshot(), planScope(), {
      now: NOW,
      workflowTaskScanWindowSource: hydrated,
      workflowTaskOrphanScan: scan
    });
    const alert = health.alerts.find((item) => item.id === "orphan-workflow-task-creation-receipts");
    expect(alert?.detail).toContain("3 workflow task(s) in this scope");
    expect(alert?.detail).toContain("complete targeted scan");
    expect(alert?.detail).not.toContain("floor, not a total");
    // The windowing alert must not double-fire once the scan is complete.
    expect(health.alerts.map((item) => item.id)).not.toContain("orphan-workflow-task-scan-windowed");
  });
});

describe("janitor plan/apply reaches orphans outside the hydrated dataset", () => {
  it("freezes every old orphan as a candidate and claims a complete targeted scan", async () => {
    const { hydrated, oldOrphanIds } = liveShape();
    const { plan } = await planJanitorOnStore(hydrated, {
      ...SCOPE,
      now: NOW,
      idempotencyKey: "orphan-targeted-plan"
    });
    const item = plan.items.find((entry) => entry.registryId === "table:workflow_tasks");
    expect(item?.candidateIds).toEqual(oldOrphanIds);
    expect(item?.eligibleRows).toBe(3);
    expect(item?.metadata).toMatchObject({
      scanCoverage: "complete",
      scanTruncated: false,
      targetedScan: true,
      terminalScanCutoff: CUTOFF
    });
  });

  it("repairs a candidate the hydrated dataset never contained", async () => {
    const { hydrated, oldOrphanIds } = liveShape();
    // Precondition that gives the test its teeth: the candidates are NOT in the janitor's dataset.
    const hydratedIds = new Set((hydrated.snapshot().workflowTasks ?? []).map((task) => task.id));
    expect(oldOrphanIds.some((id) => hydratedIds.has(id))).toBe(false);

    const { plan } = await planJanitorOnStore(hydrated, {
      ...SCOPE,
      now: NOW,
      idempotencyKey: "orphan-targeted-apply"
    });
    const execution = await applyJanitorPlanOnStore(hydrated, {
      planId: plan.id,
      planHash: plan.hash,
      workspaceId: SCOPE.workspaceId,
      projectId: SCOPE.projectId,
      actorId: SCOPE.actorId,
      surface: SCOPE.surface,
      now: NOW
    });
    const item = execution.execution.items.find((entry) => entry.registryId === "table:workflow_tasks");
    // Repair, not reclaim: compacted counts the rewritten rows and deleted stays honestly zero.
    expect(item).toMatchObject({ compacted: 3, deleted: 0, skipped: 0, failed: 0 });

    const repaired = (hydrated.snapshot().workflowTasks ?? [])
      .filter((task) => oldOrphanIds.includes(task.id));
    expect(repaired).toHaveLength(3);
    const receiptIds = new Set(hydrated.snapshot().receipts.map((receipt) => receipt.id));
    for (const task of repaired) {
      expect(task.receiptId).toBeDefined();
      expect(receiptIds.has(task.receiptId!)).toBe(true);
    }
  });

  it("flushes deferred Supabase repairs before recording post-apply orphan health", async () => {
    const { hydrated, durable, oldOrphanIds } = liveShape();
    const events: string[] = [];
    const durableRead = durable.listOrphanWorkflowTaskCandidates.bind(durable);
    Object.assign(hydrated, {
      listOrphanWorkflowTaskCandidates: async (input: OrphanWorkflowTaskCandidateInput) => {
        events.push("orphan-read");
        return durableRead(input);
      },
      // Supabase mutations update the hydrated store immediately but reach the durable relation
      // only when its deferred writer flushes. Copy through the real store append primitives so
      // receipt-first constraints and the tested orphan selector remain active.
      flush: async () => {
        events.push("flush");
        const durableReceiptIds = new Set(durable.snapshot().receipts.map((receipt) => receipt.id));
        for (const receipt of hydrated.snapshot().receipts) {
          if (!durableReceiptIds.has(receipt.id)) durable.appendReceipt(receipt);
        }
        for (const task of hydrated.snapshot().workflowTasks ?? []) {
          if (oldOrphanIds.includes(task.id)) durable.appendWorkflowTask(task);
        }
      }
    });

    const { plan } = await planJanitorOnStore(hydrated, {
      ...SCOPE,
      now: NOW,
      idempotencyKey: "orphan-deferred-health-order"
    });
    events.length = 0;
    await applyJanitorPlanOnStore(hydrated, {
      planId: plan.id,
      planHash: plan.hash,
      workspaceId: SCOPE.workspaceId,
      projectId: SCOPE.projectId,
      actorId: SCOPE.actorId,
      surface: SCOPE.surface,
      now: NOW
    });

    expect(events).toEqual(["orphan-read", "flush", "orphan-read"]);
    expect(await durableRead(planScope())).toEqual([]);
    const healthReceipt = [...hydrated.snapshot().receipts].reverse().find((receipt) =>
      receipt.toolName === "hub_lifecycle_health_snapshot"
    );
    expect(healthReceipt?.metadata?.lifecycleActiveAlertIds).not.toContain(
      "orphan-workflow-task-creation-receipts"
    );
  });

  it("records no post-apply health when the deferred flush rejects", async () => {
    // A failed drain means the durable relation still holds whatever the repairs did not reach.
    // Scanning it anyway would persist a health reading the hub cannot stand behind, so the
    // failure has to surface and the scan must not run.
    const { hydrated } = liveShape();
    const events: string[] = [];
    const durableRead = hydrated.listOrphanWorkflowTaskCandidates!.bind(hydrated);
    let flushAttempts = 0;
    Object.assign(hydrated, {
      listOrphanWorkflowTaskCandidates: async (input: OrphanWorkflowTaskCandidateInput) => {
        events.push("orphan-read");
        return durableRead(input);
      },
      flush: async () => {
        events.push("flush");
        flushAttempts += 1;
        if (flushAttempts === 1) throw new Error("deferred write failed: workflow_tasks");
      }
    });
    const { plan } = await planJanitorOnStore(hydrated, {
      ...SCOPE,
      now: NOW,
      idempotencyKey: "orphan-deferred-health-flush-rejects"
    });
    const healthReceipts = () => hydrated.snapshot().receipts.filter((receipt) =>
      receipt.toolName === "hub_lifecycle_health_snapshot"
    ).length;
    const healthBefore = healthReceipts();
    events.length = 0;

    await expect(applyJanitorPlanOnStore(hydrated, {
      planId: plan.id,
      planHash: plan.hash,
      workspaceId: SCOPE.workspaceId,
      projectId: SCOPE.projectId,
      actorId: SCOPE.actorId,
      surface: SCOPE.surface,
      now: NOW
    })).rejects.toThrow(/^deferred write failed: workflow_tasks$/);

    expect(events).toEqual(["orphan-read", "flush"]);
    expect(healthReceipts()).toBe(healthBefore);

    events.length = 0;
    const retried = await applyJanitorPlanOnStore(hydrated, {
      planId: plan.id,
      planHash: plan.hash,
      workspaceId: SCOPE.workspaceId,
      projectId: SCOPE.projectId,
      actorId: SCOPE.actorId,
      surface: SCOPE.surface,
      now: NOW
    });
    expect(retried.existing).toBe(true);
    expect(events).toEqual(["flush", "orphan-read"]);
    expect(healthReceipts()).toBe(healthBefore + 1);
    const resumedHealth = [...hydrated.snapshot().receipts].reverse().find((receipt) =>
      receipt.toolName === "hub_lifecycle_health_snapshot"
    );
    expect(resumedHealth?.metadata?.lifecycleExecutionId).toBe(retried.execution.id);

    // The observation landed; a further retry is a pure replay.
    events.length = 0;
    const replayed = await applyJanitorPlanOnStore(hydrated, {
      planId: plan.id,
      planHash: plan.hash,
      workspaceId: SCOPE.workspaceId,
      projectId: SCOPE.projectId,
      actorId: SCOPE.actorId,
      surface: SCOPE.surface,
      now: NOW
    });
    expect(replayed.existing).toBe(true);
    expect(events).toEqual([]);
    expect(healthReceipts()).toBe(healthBefore + 1);
  });

  it("does not flush a backend whose targeted read is not behind a deferred writer", async () => {
    // The flush is the Supabase durability boundary only. A store that applies writes in place
    // keeps the order it had: repair, then scan, with no drain in between.
    const { hydrated, durable, oldOrphanIds } = liveShape();
    const events: string[] = [];
    Object.assign(hydrated, {
      capabilities: { ...hydrated.capabilities, backendKind: "in-memory" },
      listOrphanWorkflowTaskCandidates: async (input: OrphanWorkflowTaskCandidateInput) => {
        events.push("orphan-read");
        return durable.listOrphanWorkflowTaskCandidates(input);
      },
      flush: async () => {
        events.push("flush");
      }
    });
    const { plan } = await planJanitorOnStore(hydrated, {
      ...SCOPE,
      now: NOW,
      idempotencyKey: "orphan-deferred-health-not-supabase"
    });
    events.length = 0;
    const applied = await applyJanitorPlanOnStore(hydrated, {
      planId: plan.id,
      planHash: plan.hash,
      workspaceId: SCOPE.workspaceId,
      projectId: SCOPE.projectId,
      actorId: SCOPE.actorId,
      surface: SCOPE.surface,
      now: NOW
    });

    expect(events).toEqual(["orphan-read", "orphan-read"]);
    expect(applied.execution.totals.compacted).toBe(oldOrphanIds.length);
  });

  it("skips a candidate the DATASET still calls an orphan once the durable read says repaired", async () => {
    // The stale-copy direction. A candidate inside the hydration cutoff sits in the hydrated
    // dataset with receiptId undefined while a concurrent run has already repaired it durably.
    // Consulting the dataset for that id would mint a SECOND creation receipt and overwrite the
    // live pointer, so the targeted read has to be the authority for every named id — not just
    // for the ones the dataset happened to miss.
    const { hydrated, durable } = liveShape();
    const stale = orphanOn(durable, "Repaired durably, stale locally.", "2026-09-03T00:00:00.000Z");
    hydrated.appendWorkflowTask({ ...stale });

    const { plan } = await planJanitorOnStore(hydrated, {
      ...SCOPE,
      now: NOW,
      idempotencyKey: "orphan-stale-copy"
    });
    const item = plan.items.find((entry) => entry.registryId === "table:workflow_tasks");
    expect(item?.candidateIds).toContain(stale.id);

    // The concurrent repair lands in the durable relation only; the hydrated copy stays stale.
    const durableCopy = durable.snapshot().workflowTasks.find((task) => task.id === stale.id)!;
    durable.appendWorkflowTask({ ...durableCopy, receiptId: durable.snapshot().receipts[0]!.id });
    expect(hydrated.snapshot().workflowTasks.find((task) => task.id === stale.id)?.receiptId)
      .toBeUndefined();

    const receiptsBefore = hydrated.snapshot().receipts.length;
    const execution = await applyJanitorPlanOnStore(hydrated, {
      planId: plan.id,
      planHash: plan.hash,
      workspaceId: SCOPE.workspaceId,
      projectId: SCOPE.projectId,
      actorId: SCOPE.actorId,
      surface: SCOPE.surface,
      now: NOW
    });
    const applied = execution.execution.items.find((entry) => entry.registryId === "table:workflow_tasks");
    // The three genuinely-orphaned rows are repaired; the stale one is skipped, not re-receipted.
    expect(applied).toMatchObject({ compacted: 3, skipped: 1, deleted: 0, failed: 0 });
    // Exactly three creation receipts minted, plus the item's own apply receipt — no fourth repair.
    const mintedRepairs = hydrated.snapshot().receipts
      .filter((receipt) => receipt.metadata?.creationReceiptRepair === true);
    expect(mintedRepairs).toHaveLength(3);
    expect(mintedRepairs.every((receipt) => receipt.metadata?.taskCreatedAt !== stale.createdAt)).toBe(true);
    expect(hydrated.snapshot().receipts.length).toBeGreaterThan(receiptsBefore);
  });

  it("still skips a candidate that acquired its pointer between plan and apply", async () => {
    const { hydrated, durable, oldOrphanIds } = liveShape();
    const { plan } = await planJanitorOnStore(hydrated, {
      ...SCOPE,
      now: NOW,
      idempotencyKey: "orphan-targeted-race"
    });
    // A concurrent governed mutation repaired one row in the durable relation first.
    const raced = durable.snapshot().workflowTasks.find((task) => task.id === oldOrphanIds[0])!;
    durable.appendWorkflowTask({ ...raced, receiptId: durable.snapshot().receipts[0]!.id });

    const execution = await applyJanitorPlanOnStore(hydrated, {
      planId: plan.id,
      planHash: plan.hash,
      workspaceId: SCOPE.workspaceId,
      projectId: SCOPE.projectId,
      actorId: SCOPE.actorId,
      surface: SCOPE.surface,
      now: NOW
    });
    const item = execution.execution.items.find((entry) => entry.registryId === "table:workflow_tasks");
    expect(item).toMatchObject({ compacted: 2, skipped: 1, deleted: 0, failed: 0 });
  });
});

describe("selectOrphanWorkflowTaskCandidates + in-memory parity", () => {
  function memoryStore(): InMemoryHubStore {
    return new InMemoryHubStore(createDemoDataset());
  }

  it("agrees with the dataset detector on an in-memory backend", async () => {
    const store = memoryStore();
    const ids = [
      orphanOn(store, "A.", "2026-08-01T00:00:00.000Z").id,
      orphanOn(store, "B.", "2026-08-02T00:00:00.000Z").id
    ].sort();
    createTaskOn(store, "Healthy.");
    const targeted = await store.listOrphanWorkflowTaskCandidates(planScope());
    expect(targeted.map((task) => task.id).sort()).toEqual(ids);
    expect(findOrphanWorkflowTaskCreationReceipts(store.snapshot(), planScope()).orphanTaskIds).toEqual(ids);
  });

  it("reports a complete, targeted scan on an in-memory backend", async () => {
    const store = memoryStore();
    orphanOn(store, "Only orphan.", "2026-08-01T00:00:00.000Z");
    const scan = await scanOrphanWorkflowTaskCreationReceipts(store, planScope());
    expect(scan).toMatchObject({ scanCoverage: "complete", targetedScan: true });
    expect(scan.orphanTaskIds).toHaveLength(1);
  });

  it("excludes another project's orphans from an exact-scope read", async () => {
    const store = memoryStore();
    const mine = orphanOn(store, "Mine.", "2026-08-01T00:00:00.000Z").id;
    orphanOn(store, "Theirs.", "2026-08-01T00:00:00.000Z", "proj_other");
    await expect(store.listOrphanWorkflowTaskCandidates(planScope())
      .then((tasks) => tasks.map((task) => task.id))).resolves.toEqual([mine]);
  });

  it("returns nothing for a scope that has no tasks at all", async () => {
    const store = memoryStore();
    await expect(store.listOrphanWorkflowTaskCandidates({ workspaceId: "ws_demo", projectId: "proj_absent" }))
      .resolves.toEqual([]);
  });

  it("orders ties on id and non-ties on createdAt", () => {
    const base = {
      workspaceId: SCOPE.workspaceId,
      projectId: SCOPE.projectId,
      actorId: SCOPE.actorId,
      kind: "delegation" as const,
      status: "succeeded" as const,
      title: "t",
      sourceReceiptIds: [],
      updatedAt: NOW
    };
    const tasks = [
      { ...base, id: "b", createdAt: "2026-08-02T00:00:00.000Z" },
      { ...base, id: "z", createdAt: "2026-08-01T00:00:00.000Z" },
      { ...base, id: "a", createdAt: "2026-08-01T00:00:00.000Z" }
    ] as unknown as WorkflowTask[];
    expect(selectOrphanWorkflowTaskCandidates(tasks, planScope()).map((task) => task.id))
      .toEqual(["a", "z", "b"]);
  });

  it("filters out a task that carries a pointer even when the scope matches", () => {
    const tasks = [
      {
        workspaceId: SCOPE.workspaceId,
        projectId: SCOPE.projectId,
        id: "kept",
        createdAt: NOW,
        sourceReceiptIds: []
      },
      {
        workspaceId: SCOPE.workspaceId,
        projectId: SCOPE.projectId,
        id: "dropped",
        createdAt: NOW,
        receiptId: "rcpt_x",
        sourceReceiptIds: []
      }
    ] as unknown as WorkflowTask[];
    expect(selectOrphanWorkflowTaskCandidates(tasks, planScope()).map((task) => task.id)).toEqual(["kept"]);
  });

  it("treats a store without the targeted read as an ordinary dataset scan", async () => {
    const store = memoryStore();
    orphanOn(store, "Visible orphan.", "2026-08-01T00:00:00.000Z");
    const withoutTargeted: OrphanWorkflowTaskScanStore = {
      capabilities: store.capabilities,
      snapshot: () => store.snapshot()
    };
    const scan = await scanOrphanWorkflowTaskCreationReceipts(withoutTargeted, planScope());
    // A non-Supabase backend's dataset IS the relation, so this is still honestly complete —
    // but it is not a TARGETED scan, and the provenance flag must say so.
    expect(scan).toMatchObject({ scanCoverage: "complete", targetedScan: false });
    expect(scan.orphanTaskIds).toHaveLength(1);
  });
});
