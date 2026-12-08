import type { SupabaseClient } from "@supabase/supabase-js";
import { describe, expect, it } from "vitest";
import { deterministicUuid } from "../src/ids.js";
import { createEmptyDataset } from "../src/store/in-memory.js";
import { SupabaseHubStore } from "../src/supabase-store.js";
import { assertRowScopeUnchanged, rowScopeBindingRefusal } from "../src/supabase/row-mappers.js";
import type { AgentTemplate, CapabilityRecipe, CoachSuppression, ContextSource, HubActor, HubDataset, Workspace, WorkflowLiveItem } from "../src/types.js";

// Sibling of supabase-project-workspace-binding.test.ts. The Supabase store derives a row id from
// the record id without the workspace, writes as the service role and upserts on `id`, so a record
// whose id already names another scope's row would move that row. These kinds accept an id the
// caller chose (import `--resourceId`, the graph mutation `target.id`, the bench's fixed workspace
// id), so the store must read the row first and refuse.

const WORKSPACE_A = "aaaaaaaa-0000-4000-8000-000000000001";
const WORKSPACE_B = "bbbbbbbb-0000-4000-8000-000000000002";
const OWNER_A = "aaaaaaaa-0000-4000-8000-0000000000a1";
const OWNER_B = "bbbbbbbb-0000-4000-8000-0000000000b2";
const PROJECT_A = "aaaaaaaa-0000-4000-8000-0000000000c1";
const AT = "2026-10-04T00:00:00.000Z";

type Row = Record<string, unknown>;

/** One Postgres stand-in shared by every store ("process") in a test. */
function createDatabase(options: { failReads?: string } = {}) {
  const tables: Record<string, Row[]> = {
    workspaces: [
      { id: WORKSPACE_A, owner_id: OWNER_A, slug: "alpha", created_at: "2026-01-01T00:00:00.000Z" },
      { id: WORKSPACE_B, owner_id: OWNER_B, slug: "beta", created_at: "2026-01-02T00:00:00.000Z" }
    ],
    projects: [
      { id: PROJECT_A, workspace_id: WORKSPACE_A, owner_id: OWNER_A, slug: "app", created_at: "2026-01-01T00:00:00.000Z" },
      { id: "bbbbbbbb-0000-4000-8000-0000000000c2", workspace_id: WORKSPACE_B, owner_id: OWNER_B, slug: "app", created_at: "2026-01-02T00:00:00.000Z" }
    ]
  };
  const upserts: Array<{ table: string; row: Row }> = [];

  function makeBuilder(table: string) {
    const filters: Array<[string, unknown]> = [];
    let single = false;
    const result = () => {
      if (options.failReads === table) {
        return { data: null, error: { message: `permission denied for table ${table}`, code: "42501" } };
      }
      const rows = (tables[table] ?? []).filter((row) => filters.every(([column, value]) => row[column] === value));
      return { data: single ? rows[0] ?? null : rows, error: null };
    };
    const builder: Record<string, unknown> = {
      select: () => builder,
      eq: (column: string, value: unknown) => {
        filters.push([column, value]);
        return builder;
      },
      is: (column: string, value: unknown) => {
        filters.push([column, value]);
        return builder;
      },
      order: () => builder,
      limit: () => builder,
      abortSignal: () => builder,
      maybeSingle: () => {
        single = true;
        return builder;
      },
      upsert: (row: Row, upsertOptions?: { onConflict?: string }) => {
        const rows = (tables[table] ??= []);
        upserts.push({ table, row: { ...row } });
        const conflictColumn = upsertOptions?.onConflict ?? "id";
        const index = rows.findIndex((existing) => existing[conflictColumn] === row[conflictColumn]);
        if (index >= 0) rows[index] = { ...rows[index], ...row };
        else rows.push({ ...row });
        return Promise.resolve({ error: null });
      },
      then: (onFulfilled: (value: unknown) => unknown, onRejected?: (reason: unknown) => unknown) =>
        Promise.resolve(result()).then(onFulfilled, onRejected)
    };
    return builder;
  }

  const client = {
    from: (table: string) => makeBuilder(table),
    rpc: async () => ({ data: null, error: null })
  } as unknown as SupabaseClient;

  return {
    client,
    rows: (table: string) => (tables[table] ?? []).map((row) => ({ ...row })),
    row: (table: string, id: string) => (tables[table] ?? []).find((row) => row.id === id),
    upsertsTo: (table: string) => upserts.filter((entry) => entry.table === table).map((entry) => entry.row)
  };
}

/** A separate `hub` process: its own store and alias map over the shared database. */
function openStore(database: ReturnType<typeof createDatabase>, seed: HubDataset = createEmptyDataset()) {
  return new SupabaseHubStore(seed, {
    url: "http://127.0.0.1:1",
    serviceRoleKey: ["sk", "FAKE_TEST_SERVICE_ROLE_xxxxxxxxxxxxxxxxxxxxx"].join("-"),
    client: database.client
  });
}

function recipe(workspaceId: string, overrides: Partial<CapabilityRecipe> = {}): CapabilityRecipe {
  return {
    id: "release-review",
    workspaceId,
    scope: "global",
    slug: "release-review",
    title: "Release review",
    description: "d",
    purpose: "p",
    status: "draft",
    manifest: {},
    createdAt: AT,
    updatedAt: AT,
    ...overrides
  } as CapabilityRecipe;
}

function template(workspaceId: string, overrides: Partial<AgentTemplate> = {}): AgentTemplate {
  return {
    id: "support-desk",
    workspaceId,
    scope: "global",
    slug: "support-desk",
    displayName: "Support desk",
    description: "d",
    status: "draft",
    manifest: {},
    createdAt: AT,
    updatedAt: AT,
    ...overrides
  } as AgentTemplate;
}

function source(workspaceId: string, overrides: Partial<ContextSource> = {}): ContextSource {
  return {
    id: "cccccccc-0000-4000-8000-0000000000d1",
    workspaceId,
    scope: "global",
    type: "manual-upload",
    name: "handbook",
    rootUri: "memory://handbook",
    includeGlobs: [],
    excludeGlobs: [],
    indexStrategy: "manual",
    enabled: true,
    ...overrides
  } as ContextSource;
}

function workspace(ownerId: string, overrides: Partial<Workspace> = {}): Workspace {
  return { id: "ws_bench_l2", ownerId, slug: "bench", name: "Bench", createdAt: AT, ...overrides } as Workspace;
}

const PROJECT_B = "bbbbbbbb-0000-4000-8000-0000000000c2";

function liveItem(workspaceId: string, projectId: string, overrides: Partial<WorkflowLiveItem> = {}): WorkflowLiveItem {
  return {
    id: "harness-report:main",
    workspaceId,
    projectId,
    surface: "cli",
    kind: "session",
    status: "running",
    title: "t",
    sensitivity: "internal",
    startedAt: AT,
    updatedAt: AT,
    expiresLiveAt: AT,
    ...overrides
  } as WorkflowLiveItem;
}

const SUPPRESSION_ID = "cccccccc-0000-4000-8000-0000000000e1";

function suppression(workspaceId: string, ownerId: string, overrides: Partial<CoachSuppression> = {}): CoachSuppression {
  return {
    id: SUPPRESSION_ID,
    workspaceId,
    ownerId,
    scope: "global",
    suggestionKey: "capability:handoffs",
    signalClass: "capability",
    status: "dismissed",
    createdBy: ownerId,
    sourceReceiptIds: [],
    createdAt: AT,
    updatedAt: AT,
    ...overrides
  } as CoachSuppression;
}

interface Kind {
  label: string;
  table: string;
  callerId: string;
  rowId: string;
  refusal: RegExp;
  /** The scope columns the first writer owns and the second must not change. */
  owned: Row;
  writeFirst(store: SupabaseHubStore, name: string): void;
  writeSecond(store: SupabaseHubStore, name: string): void;
  nameColumn: string;
  /** What must not appear in the refusal shown to the second writer. */
  foreign: string[];
}

const SOURCE_ID = "cccccccc-0000-4000-8000-0000000000d1";

const KINDS: Kind[] = [
  {
    label: "workspace (non-UUID id presented by a second owner)",
    table: "workspaces",
    callerId: "ws_bench_l2",
    rowId: deterministicUuid("workspace:ws_bench_l2"),
    refusal: /^Workspace ws_bench_l2 cannot be written: its id is already bound to a different owner\.$/,
    owned: { owner_id: OWNER_A },
    writeFirst: (store, name) => { store.appendWorkspace(workspace(OWNER_A, { name })); },
    writeSecond: (store, name) => { store.appendWorkspace(workspace(OWNER_B, { name })); },
    nameColumn: "name",
    foreign: [OWNER_A, deterministicUuid("workspace:ws_bench_l2")]
  },
  {
    label: "recipe (import --resourceId)",
    table: "capability_recipes",
    callerId: "release-review",
    rowId: deterministicUuid("recipe:release-review"),
    refusal: /^Recipe release-review cannot be written: its id is already bound to a different workspace\.$/,
    owned: { workspace_id: WORKSPACE_A, owner_id: OWNER_A },
    writeFirst: (store, title) => { store.appendRecipe(recipe(WORKSPACE_A, { title })); },
    writeSecond: (store, title) => { store.appendRecipe(recipe(WORKSPACE_B, { title })); },
    nameColumn: "title",
    foreign: [WORKSPACE_A, OWNER_A, "alpha", deterministicUuid("recipe:release-review")]
  },
  {
    label: "agent template (import --resourceId)",
    table: "agent_templates",
    callerId: "support-desk",
    rowId: deterministicUuid("agent-template:support-desk"),
    refusal: /^Agent template support-desk cannot be written: its id is already bound to a different workspace\.$/,
    owned: { workspace_id: WORKSPACE_A, owner_id: OWNER_A },
    writeFirst: (store, displayName) => { store.appendAgentTemplate(template(WORKSPACE_A, { displayName })); },
    writeSecond: (store, displayName) => { store.appendAgentTemplate(template(WORKSPACE_B, { displayName })); },
    nameColumn: "display_name",
    foreign: [WORKSPACE_A, OWNER_A, "alpha", deterministicUuid("agent-template:support-desk")]
  },
  {
    label: "context source (graph mutation target.id, a UUID)",
    table: "context_sources",
    callerId: SOURCE_ID,
    rowId: SOURCE_ID,
    refusal: /^Context source cccccccc-0000-4000-8000-0000000000d1 cannot be written: its id is already bound to a different workspace\.$/,
    owned: { workspace_id: WORKSPACE_A, owner_id: OWNER_A },
    writeFirst: (store, name) => { store.appendContextSource(source(WORKSPACE_A, { name })); },
    writeSecond: (store, name) => { store.appendContextSource(source(WORKSPACE_B, { name })); },
    nameColumn: "name",
    foreign: [WORKSPACE_A, OWNER_A, "alpha"]
  },
  {
    label: "live item (harness-report:<session label>)",
    table: "workflow_live_items",
    callerId: "harness-report:main",
    rowId: deterministicUuid("live-item:harness-report:main"),
    refusal: /^Live item harness-report:main cannot be written: its id is already bound to a different workspace\.$/,
    owned: { workspace_id: WORKSPACE_A, project_id: PROJECT_A },
    writeFirst: (store, title) => { store.appendWorkflowLiveItem(liveItem(WORKSPACE_A, PROJECT_A, { title })); },
    writeSecond: (store, title) => { store.appendWorkflowLiveItem(liveItem(WORKSPACE_B, PROJECT_B, { title })); },
    nameColumn: "title",
    foreign: [WORKSPACE_A, PROJECT_A, "alpha", deterministicUuid("live-item:harness-report:main")]
  },
  {
    label: "coach suppression (replayed record carrying another workspace's id)",
    table: "coach_suppressions",
    callerId: SUPPRESSION_ID,
    rowId: SUPPRESSION_ID,
    refusal: /^Coach suppression cccccccc-0000-4000-8000-0000000000e1 cannot be written: its id is already bound to a different workspace\.$/,
    owned: { workspace_id: WORKSPACE_A, owner_id: OWNER_A },
    writeFirst: (store, reasonCode) => { store.appendCoachSuppression(suppression(WORKSPACE_A, OWNER_A, { reasonCode })); },
    writeSecond: (store, reasonCode) => { store.appendCoachSuppression(suppression(WORKSPACE_B, OWNER_B, { reasonCode })); },
    nameColumn: "reason_code",
    foreign: [WORKSPACE_A, OWNER_A, "alpha"]
  }
];

describe.each(KINDS)("row scope binding: $label", (kind) => {
  it("creates the row for the first writer", async () => {
    const database = createDatabase();
    const store = openStore(database);
    kind.writeFirst(store, "first");
    await store.flush();

    expect(database.row(kind.table, kind.rowId)).toMatchObject({ id: kind.rowId, ...kind.owned, [kind.nameColumn]: "first" });
  });

  it("refuses a second scope presenting the same id and leaves the row untouched", async () => {
    const database = createDatabase();
    const firstProcess = openStore(database);
    kind.writeFirst(firstProcess, "first");
    await firstProcess.flush();
    const before = { ...database.row(kind.table, kind.rowId) };
    const writesBefore = database.upsertsTo(kind.table).length;

    const secondProcess = openStore(database);
    kind.writeSecond(secondProcess, "second");

    await expect(secondProcess.flush()).rejects.toThrow(kind.refusal);
    expect(database.row(kind.table, kind.rowId)).toEqual(before);
    expect(database.row(kind.table, kind.rowId)).toMatchObject({ ...kind.owned, [kind.nameColumn]: "first" });
    expect(database.upsertsTo(kind.table)).toHaveLength(writesBefore);
  });

  it("never names the other scope in the refusal, and does not alias the refused id", async () => {
    const database = createDatabase();
    const firstProcess = openStore(database);
    kind.writeFirst(firstProcess, "first");
    await firstProcess.flush();

    const secondProcess = openStore(database);
    kind.writeSecond(secondProcess, "second");
    const failure = await secondProcess.flush().then(() => undefined, (error: unknown) => error);

    expect(failure).toBeInstanceOf(Error);
    for (const foreign of kind.foreign) expect((failure as Error).message).not.toContain(foreign);
    expect(secondProcess.resolveRuntimeId(kind.callerId)).toBe(kind.callerId);
  });

  it("refuses the second scope on ONE store instance too (a machine-wide daemon store serves many workspaces)", async () => {
    const database = createDatabase();
    const store = openStore(database);
    kind.writeFirst(store, "first");
    await store.flush();
    const before = { ...database.row(kind.table, kind.rowId) };
    const writesBefore = database.upsertsTo(kind.table).length;

    // Some kinds refuse synchronously from the in-process record, the rest at flush.
    let failure: unknown;
    try {
      kind.writeSecond(store, "second");
      await store.flush();
    } catch (error) {
      failure = error;
    }

    expect(failure).toBeInstanceOf(Error);
    expect((failure as Error).message).toMatch(kind.refusal);
    expect(database.row(kind.table, kind.rowId)).toEqual(before);
    expect(database.upsertsTo(kind.table)).toHaveLength(writesBefore);
  });

  it("keeps a same-scope re-upsert idempotent and lets it change content", async () => {
    const database = createDatabase();
    const store = openStore(database);
    kind.writeFirst(store, "first");
    await store.flush();
    kind.writeFirst(store, "first");
    await store.flush();
    const laterProcess = openStore(database);
    kind.writeFirst(laterProcess, "renamed");
    await laterProcess.flush();

    expect(database.rows(kind.table).filter((row) => row.id === kind.rowId)).toEqual([
      expect.objectContaining({ ...kind.owned, [kind.nameColumn]: "renamed" })
    ]);
  });

  it("fails closed, writing nothing, when the existing row cannot be read", async () => {
    const database = createDatabase({ failReads: kind.table });
    const store = openStore(database);
    // `workspaces` is also what scope resolution reads, so only the guard's own read is exercised
    // for the other kinds; for workspaces the write has no scope to resolve and hits the guard.
    kind.writeFirst(store, "first");

    await expect(store.flush()).rejects.toThrow(new RegExp(`${kind.table} select failed: permission denied for table ${kind.table}`));
    expect(database.upsertsTo(kind.table)).toEqual([]);
  });
});

// A refused write must not leave its optimistic record in the process that queued it.
const OPTIMISTIC_ROWS: Array<{ table: string; rows: (store: SupabaseHubStore) => Array<{ id: string }> }> = [
  { table: "context_sources", rows: (store) => store.snapshot().contextSources },
  { table: "coach_suppressions", rows: (store) => store.snapshot().coachSuppressions },
  { table: "capability_recipes", rows: (store) => store.snapshot().recipes },
  { table: "agent_templates", rows: (store) => store.snapshot().agentTemplates },
];

describe.each(OPTIMISTIC_ROWS)("refused write in one process: $table", ({ table, rows }) => {
  const kind = KINDS.find((candidate) => candidate.table === table)!;

  it("drops the optimistic record when the id is already bound to another workspace", async () => {
    const database = createDatabase();
    const firstProcess = openStore(database);
    kind.writeFirst(firstProcess, "first");
    await firstProcess.flush();

    const secondProcess = openStore(database);
    kind.writeSecond(secondProcess, "second");
    await expect(secondProcess.flush()).rejects.toThrow(kind.refusal);

    expect(rows(secondProcess)).toEqual([]);
    expect(rows(firstProcess)).toHaveLength(1);
  });

  it("restores the record it replaced when a later update over it is refused", async () => {
    const database = createDatabase();
    const store = openStore(database);
    kind.writeFirst(store, "first");
    await store.flush();
    const durable = rows(store)[0];

    // Another process now holds the row for a different workspace, so this store's next write is refused.
    database.row(kind.table, kind.rowId)!.workspace_id = WORKSPACE_B;
    kind.writeFirst(store, "updated");
    await expect(store.flush()).rejects.toThrow(kind.refusal);

    expect(rows(store)).toEqual([durable]);
  });

  it("drops the optimistic record when its write is skipped behind a failed prerequisite", async () => {
    const database = createDatabase();
    const firstProcess = openStore(database);
    kind.writeFirst(firstProcess, "first");
    await firstProcess.flush();

    // The prerequisite is a refused write; the write queued behind it never runs.
    const store = openStore(database);
    kind.writeSecond(store, "refused");
    const prerequisite = (store as unknown as { queuedWriteSequence: number }).queuedWriteSequence;
    const writesBefore = database.upsertsTo(kind.table).length;
    (store as unknown as {
      withQueuedWriteDependencies: (dependsOn: number[], label: string, action: () => void) => void;
    }).withQueuedWriteDependencies([prerequisite], "test prerequisite", () => kind.writeSecond(store, "skipped"));
    expect(rows(store)).toHaveLength(1);
    await expect(store.flush()).rejects.toThrow(kind.refusal);

    expect(rows(store)).toEqual([]);
    expect(database.upsertsTo(kind.table)).toHaveLength(writesBefore);
    expect(database.row(kind.table, kind.rowId)).toMatchObject({ workspace_id: WORKSPACE_A, [kind.nameColumn]: "first" });
  });

  it("restores the durable record when two successive updates over it are both refused", async () => {
    const database = createDatabase();
    const store = openStore(database);
    kind.writeFirst(store, "first");
    await store.flush();
    const durable = rows(store)[0];

    database.row(kind.table, kind.rowId)!.workspace_id = WORKSPACE_B;
    kind.writeFirst(store, "refused once");
    kind.writeFirst(store, "refused twice");
    await expect(store.flush()).rejects.toThrow(kind.refusal);

    expect(rows(store)).toEqual([durable]);
  });

  it("keeps a record whose write succeeds, and the durable record after a later refused update", async () => {
    const database = createDatabase();
    const store = openStore(database);
    kind.writeFirst(store, "first");
    kind.writeFirst(store, "second");
    await store.flush();

    expect(rows(store)).toHaveLength(1);
    const durable = rows(store)[0];
    expect(database.row(kind.table, kind.rowId)).toMatchObject({ [kind.nameColumn]: "second" });

    database.row(kind.table, kind.rowId)!.workspace_id = WORKSPACE_B;
    kind.writeFirst(store, "refused");
    await expect(store.flush()).rejects.toThrow(kind.refusal);
    expect(rows(store)).toEqual([durable]);
  });
});

// A live item whose id was already verified for its workspace skips the binding read, so a same-store
// update cannot be refused; the update has to land on a store that only loaded the durable record.
describe("refused write in one process: workflow_live_items", () => {
  const kind = KINDS.find((candidate) => candidate.table === "workflow_live_items")!;
  const items = (store: SupabaseHubStore) => store.snapshot().workflowLiveItems;

  function storeHoldingDurable(database: ReturnType<typeof createDatabase>) {
    const durable = liveItem(WORKSPACE_A, PROJECT_A, { title: "first" });
    const seed = createEmptyDataset();
    seed.workflowLiveItems.push(durable);
    return { store: openStore(database, seed), durable };
  }

  it("drops the optimistic record when the id is already bound to another workspace", async () => {
    const database = createDatabase();
    const firstProcess = openStore(database);
    kind.writeFirst(firstProcess, "first");
    await firstProcess.flush();

    const secondProcess = openStore(database);
    kind.writeSecond(secondProcess, "second");
    await expect(secondProcess.flush()).rejects.toThrow(kind.refusal);

    expect(items(secondProcess)).toEqual([]);
    expect(items(firstProcess)).toHaveLength(1);
  });

  it("restores the record it replaced when a later update over it is refused", async () => {
    const database = createDatabase();
    const { store, durable } = storeHoldingDurable(database);
    // Another process owns the row for a different workspace, so this store's update is refused.
    const other = openStore(database);
    kind.writeSecond(other, "other");
    await other.flush();

    store.appendWorkflowLiveItem(liveItem(WORKSPACE_A, PROJECT_A, { title: "updated" }));
    await expect(store.flush()).rejects.toThrow(kind.refusal);

    expect(items(store)).toEqual([durable]);
  });

  it("drops the optimistic record when its write is skipped behind a failed prerequisite", async () => {
    const database = createDatabase();
    const firstProcess = openStore(database);
    kind.writeFirst(firstProcess, "first");
    await firstProcess.flush();

    const store = openStore(database);
    kind.writeSecond(store, "refused");
    const prerequisite = (store as unknown as { queuedWriteSequence: number }).queuedWriteSequence;
    (store as unknown as {
      withQueuedWriteDependencies: (dependsOn: number[], label: string, action: () => void) => void;
    }).withQueuedWriteDependencies([prerequisite], "test prerequisite", () => store.appendWorkflowLiveItem(liveItem(WORKSPACE_B, PROJECT_B, { title: "skipped", id: "harness-report:other" })));
    expect(items(store)).toHaveLength(2);
    await expect(store.flush()).rejects.toThrow(kind.refusal);

    expect(items(store)).toEqual([]);
  });
});

describe("workspace owner binding in one process", () => {
  it("refuses synchronously and keeps the original record", async () => {
    const database = createDatabase();
    const store = openStore(database);
    const original = store.appendWorkspace(workspace(OWNER_A));
    await store.flush();

    expect(() => store.appendWorkspace(workspace(OWNER_B))).toThrow(/^Workspace ws_bench_l2 cannot be written: its id is already bound to a different owner\.$/);
    await store.flush();

    expect(store.snapshot().workspaces).toEqual([original]);
    expect(database.upsertsTo("workspaces")).toHaveLength(1);
  });

  it("drops the optimistic record in the refused process", async () => {
    const database = createDatabase();
    const firstProcess = openStore(database);
    firstProcess.appendWorkspace(workspace(OWNER_A));
    await firstProcess.flush();

    const secondProcess = openStore(database);
    secondProcess.appendWorkspace(workspace(OWNER_B));
    await expect(secondProcess.flush()).rejects.toThrow(/already bound to a different owner/);

    expect(secondProcess.snapshot().workspaces).toEqual([]);
  });

  it("still lets the owner update settings on its own workspace", async () => {
    const database = createDatabase();
    const store = openStore(database);
    store.appendWorkspace(workspace(OWNER_A));
    await store.flush();
    store.updateWorkspaceSettings("ws_bench_l2", { allowHostExecution: true });
    await store.flush();

    expect(database.row("workspaces", deterministicUuid("workspace:ws_bench_l2"))).toMatchObject({
      owner_id: OWNER_A,
      settings: { allowHostExecution: true }
    });
  });
});

describe("recipe and template scope inside one workspace", () => {
  it.each([
    { table: "capability_recipes", rowId: deterministicUuid("recipe:release-review"), write: (store: SupabaseHubStore, projectId?: string) => { store.appendRecipe(recipe(WORKSPACE_A, projectId ? { projectId, scope: "project" } : {})); } },
    { table: "agent_templates", rowId: deterministicUuid("agent-template:support-desk"), write: (store: SupabaseHubStore, projectId?: string) => { store.appendAgentTemplate(template(WORKSPACE_A, projectId ? { projectId, scope: "project" } : {})); } }
  ])("lets $table move between global and project scope of its own workspace", async ({ table, rowId, write }) => {
    const database = createDatabase();
    const store = openStore(database);
    write(store);
    await store.flush();
    write(store, PROJECT_A);
    await store.flush();

    expect(database.row(table, rowId)).toMatchObject({ workspace_id: WORKSPACE_A, project_id: PROJECT_A, scope: "project" });
  });
});

describe("live item binding read", () => {
  function countingStore(database: ReturnType<typeof createDatabase>) {
    const reads: string[] = [];
    const client = {
      from: (table: string) => {
        reads.push(table);
        return (database.client as unknown as { from(table: string): unknown }).from(table);
      },
      rpc: async () => ({ data: null, error: null })
    } as unknown as SupabaseClient;
    const store = new SupabaseHubStore(createEmptyDataset(), {
      url: "http://127.0.0.1:1",
      serviceRoleKey: ["sk", "FAKE_TEST_SERVICE_ROLE_xxxxxxxxxxxxxxxxxxxxx"].join("-"),
      client
    });
    return { store, liveItemRequests: () => reads.filter((table) => table === "workflow_live_items").length };
  }

  it("is skipped once this process knows the id is its own", async () => {
    const { store, liveItemRequests } = countingStore(createDatabase());
    store.appendWorkflowLiveItem(liveItem(WORKSPACE_A, PROJECT_A));
    await store.flush();
    const afterFirst = liveItemRequests();
    store.appendWorkflowLiveItem(liveItem(WORKSPACE_A, PROJECT_A, { title: "again" }));
    await store.flush();

    // First write: one binding read and one upsert. Second write: the upsert only.
    expect(afterFirst).toBe(2);
    expect(liveItemRequests()).toBe(3);
  });

  it("is not issued for a hub-minted UUID id, which stays a single request", async () => {
    const { store, liveItemRequests } = countingStore(createDatabase());
    store.appendWorkflowLiveItem(liveItem(WORKSPACE_A, PROJECT_A, { id: "cccccccc-0000-4000-8000-0000000000f1" }));
    await store.flush();

    expect(liveItemRequests()).toBe(1);
  });

  it.todo("refuses a caller-supplied UUID live item id that another workspace holds (needs the database trigger: no request budget for a read)");
});

describe("seed actor identity", () => {
  const SEED_ACTOR: HubActor = {
    id: "actor_seed_cli",
    workspaceId: WORKSPACE_A,
    ownerId: OWNER_A,
    surface: "cli",
    label: "Seed CLI",
    runtimeFamily: "coding-agent",
    connectionMode: "cli",
    capabilities: [],
    displayName: "Seed CLI"
  } as HubActor;
  const IDENTITY_ROW = deterministicUuid("agent:actor_seed_cli");
  const seeded = () => ({ ...createEmptyDataset(), actors: [SEED_ACTOR] });
  const REFUSAL = /^Agent identity actor_seed_cli cannot be written: its id is already bound to a different workspace\.$/;

  it("materializes the seed actor for the first workspace that uses it", async () => {
    const database = createDatabase();
    const store = openStore(database, seeded());
    store.appendCoachSuppression(suppression(WORKSPACE_A, OWNER_A, { actorId: SEED_ACTOR.id }));
    await store.flush();

    expect(database.row("agent_identities", IDENTITY_ROW)).toMatchObject({ workspace_id: WORKSPACE_A, owner_id: OWNER_A, external_subject: "actor_seed_cli" });
  });

  it("refuses to move the identity when a second workspace resolves the same seed actor", async () => {
    const database = createDatabase();
    const firstProcess = openStore(database, seeded());
    firstProcess.appendCoachSuppression(suppression(WORKSPACE_A, OWNER_A, { actorId: SEED_ACTOR.id }));
    await firstProcess.flush();
    const before = { ...database.row("agent_identities", IDENTITY_ROW) };

    const secondProcess = openStore(database, seeded());
    secondProcess.appendCoachSuppression(suppression(WORKSPACE_B, OWNER_B, { id: "cccccccc-0000-4000-8000-0000000000e2", actorId: SEED_ACTOR.id }));
    const failure = await secondProcess.flush().then(() => undefined, (error: unknown) => error);

    expect(failure).toBeInstanceOf(Error);
    expect((failure as Error).message).toMatch(REFUSAL);
    for (const foreign of [WORKSPACE_A, OWNER_A, IDENTITY_ROW, "alpha"]) expect((failure as Error).message).not.toContain(foreign);
    expect(database.row("agent_identities", IDENTITY_ROW)).toEqual(before);
    expect(database.upsertsTo("agent_identities")).toHaveLength(1);
    expect(database.rows("coach_suppressions").map((row) => row.workspace_id)).toEqual([WORKSPACE_A]);
    expect(secondProcess.resolveRuntimeId(SEED_ACTOR.id)).toBe(SEED_ACTOR.id);
  });

  it("does not move the identity when ONE store resolves the seed actor for a second workspace", async () => {
    const database = createDatabase();
    const store = openStore(database, seeded());
    store.appendCoachSuppression(suppression(WORKSPACE_A, OWNER_A, { actorId: SEED_ACTOR.id }));
    await store.flush();
    const before = { ...database.row("agent_identities", IDENTITY_ROW) };

    store.appendCoachSuppression(suppression(WORKSPACE_B, OWNER_B, { id: "cccccccc-0000-4000-8000-0000000000e2", actorId: SEED_ACTOR.id }));
    await expect(store.flush()).rejects.toThrow(REFUSAL);

    expect(database.row("agent_identities", IDENTITY_ROW)).toEqual(before);
    expect(database.upsertsTo("agent_identities")).toHaveLength(1);
    expect(database.rows("coach_suppressions").map((row) => row.workspace_id)).toEqual([WORKSPACE_A]);
  });

  it("re-resolves the seed actor inside its own workspace from a later process", async () => {
    const database = createDatabase();
    const firstProcess = openStore(database, seeded());
    firstProcess.appendCoachSuppression(suppression(WORKSPACE_A, OWNER_A, { actorId: SEED_ACTOR.id }));
    await firstProcess.flush();
    const laterProcess = openStore(database, seeded());
    laterProcess.appendCoachSuppression(suppression(WORKSPACE_A, OWNER_A, { actorId: SEED_ACTOR.id, reasonCode: "later" }));
    await laterProcess.flush();

    expect(database.rows("agent_identities")).toHaveLength(1);
    expect(database.row("coach_suppressions", SUPPRESSION_ID)).toMatchObject({ actor_id: IDENTITY_ROW, reason_code: "later" });
  });
});

describe("assertRowScopeUnchanged", () => {
  const refusal = () => rowScopeBindingRefusal("Thing", "thing_1");
  const reader = (rows: Row[]) => ({ selectRows: async () => rows });

  it("passes when no row has the id", async () => {
    await expect(assertRowScopeUnchanged(reader([]), { table: "t", id: "x", bound: { workspace_id: WORKSPACE_A }, refusal })).resolves.toBeUndefined();
  });

  it.each([
    ["matching columns", { workspace_id: WORKSPACE_A, project_id: null }, { workspace_id: WORKSPACE_A, project_id: null }, true],
    ["a missing column read as null", { workspace_id: WORKSPACE_A }, { workspace_id: WORKSPACE_A, project_id: null }, true],
    ["a different workspace", { workspace_id: WORKSPACE_B }, { workspace_id: WORKSPACE_A }, false],
    ["null where a value is bound", { workspace_id: WORKSPACE_A, project_id: null }, { workspace_id: WORKSPACE_A, project_id: PROJECT_A }, false],
    ["a value where null is bound", { workspace_id: WORKSPACE_A, project_id: PROJECT_A }, { workspace_id: WORKSPACE_A, project_id: null }, false]
  ])("%s", async (_label, existing, bound, allowed) => {
    const check = assertRowScopeUnchanged(reader([{ id: "x", ...existing }]), { table: "t", id: "x", bound, refusal });
    if (allowed) await expect(check).resolves.toBeUndefined();
    else await expect(check).rejects.toThrow(/^Thing thing_1 cannot be written: its id is already bound to a different workspace or owner\.$/);
  });

  it("selects only the id and the bound columns, filtered by id", async () => {
    const calls: unknown[] = [];
    const ctx = {
      selectRows: async (table: string, columns: string, build: (query: unknown) => unknown) => {
        const query = { eq: (column: string, value: unknown) => { calls.push([table, columns, column, value]); return query; }, limit: () => query };
        build(query);
        return [];
      }
    };
    await assertRowScopeUnchanged(ctx, { table: "projects", id: "row-1", bound: { workspace_id: WORKSPACE_A, owner_id: OWNER_A }, refusal });
    expect(calls).toEqual([["projects", "id, workspace_id, owner_id", "id", "row-1"]]);
  });
});
