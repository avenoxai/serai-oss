import type { SupabaseClient } from "@supabase/supabase-js";
import { describe, expect, it } from "vitest";
import { deterministicUuid } from "../src/ids.js";
import { createEmptyDataset } from "../src/store/in-memory.js";
import { SupabaseHubStore } from "../src/supabase-store.js";
import type { Project, Workspace } from "../src/types.js";

// A project row belongs to exactly one workspace for its whole life. `hub init` mints
// `proj_<slug>` from the repository slug, and the Supabase store folds a non-UUID project id into
// the row id WITHOUT the workspace, so two workspaces that bind a repository with the same slug
// derive the same `projects.id`. The store runs as the service role, so RLS never sees the write.

const WORKSPACE_A = "aaaaaaaa-0000-4000-8000-000000000001";
const WORKSPACE_B = "bbbbbbbb-0000-4000-8000-000000000002";
const OWNER_A = "aaaaaaaa-0000-4000-8000-0000000000a1";
const OWNER_B = "bbbbbbbb-0000-4000-8000-0000000000b2";
const SHARED_PROJECT_ID = "proj_github_com_acme_app";
const SHARED_ROW_ID = deterministicUuid(`project:${SHARED_PROJECT_ID}`);
const REFUSAL = /^Project proj_github_com_acme_app cannot be written: its id is already bound to a different workspace or owner\.$/;

type Row = Record<string, unknown>;

/** One Postgres stand-in shared by every store ("process") in a test. */
function createDatabase(options: {
  failProjectReads?: boolean;
  upsertError?: (table: string, row: Row) => { code: string; message: string } | undefined;
} = {}) {
  const tables: Record<string, Row[]> = {
    workspaces: [
      { id: WORKSPACE_A, owner_id: OWNER_A, slug: "alpha", created_at: "2026-01-01T00:00:00.000Z" },
      { id: WORKSPACE_B, owner_id: OWNER_B, slug: "beta", created_at: "2026-01-02T00:00:00.000Z" }
    ],
    projects: []
  };
  const projectUpserts: Row[] = [];
  // Upserts to `projects` that fail before reaching the table: a write the database never applied
  // for a reason that says nothing about the row (a dropped connection), so a retry can succeed.
  let transientProjectUpsertFailures = 0;

  function makeBuilder(table: string) {
    const filters: Array<[string, unknown]> = [];
    let single = false;
    const result = () => {
      if (table === "projects" && options.failProjectReads) {
        return { data: null, error: { message: "permission denied for table projects", code: "42501" } };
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
      order: () => builder,
      limit: () => builder,
      maybeSingle: () => {
        single = true;
        return builder;
      },
      upsert: (row: Row, upsertOptions?: { onConflict?: string }) => {
        const refused = options.upsertError?.(table, row);
        if (refused) return Promise.resolve({ error: refused });
        const rows = (tables[table] ??= []);
        if (table === "projects") projectUpserts.push({ ...row });
        if (table === "projects" && transientProjectUpsertFailures > 0) {
          transientProjectUpsertFailures -= 1;
          return Promise.resolve({ error: { code: "08006", message: "connection failure" } });
        }
        const conflictColumn = upsertOptions?.onConflict ?? "id";
        const index = rows.findIndex((existing) => existing[conflictColumn] === row[conflictColumn]);
        if (table === "projects" && rows.some((existing, at) =>
          at !== index && existing.workspace_id === row.workspace_id && existing.slug === row.slug)) {
          return Promise.resolve({
            error: { code: "23505", message: "duplicate key value violates unique constraint \"projects_workspace_id_slug_key\"" }
          });
        }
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
    projectUpserts,
    failNextProjectUpserts: (count: number) => {
      transientProjectUpsertFailures = count;
    },
    projectRows: () => tables.projects!.map((row) => ({ ...row })),
    projectRow: (id: string) => tables.projects!.find((row) => row.id === id),
    workspaceRow: (id: string) => tables.workspaces!.find((row) => row.id === id)
  };
}

/** A separate `hub` process: its own store and alias map over the shared database. */
function openStore(database: ReturnType<typeof createDatabase>) {
  return new SupabaseHubStore(createEmptyDataset(), {
    url: "http://127.0.0.1:1",
    serviceRoleKey: ["sk", "FAKE_TEST_SERVICE_ROLE_xxxxxxxxxxxxxxxxxxxxx"].join("-"),
    client: database.client
  });
}

function project(overrides: Partial<Project> & Pick<Project, "workspaceId" | "ownerId">): Project {
  return {
    id: SHARED_PROJECT_ID,
    slug: "github-com-acme-app",
    name: "app",
    createdAt: "2026-10-04T00:00:00.000Z",
    ...overrides
  };
}

const IN_A = { workspaceId: WORKSPACE_A, ownerId: OWNER_A };
const IN_B = { workspaceId: WORKSPACE_B, ownerId: OWNER_B };

describe("persistProject workspace binding", () => {
  it("creates the row for the first workspace that binds a non-UUID project id", async () => {
    const database = createDatabase();
    const store = openStore(database);

    store.appendProject(project(IN_A));
    await store.flush();

    expect(database.projectRows()).toEqual([
      expect.objectContaining({ id: SHARED_ROW_ID, workspace_id: WORKSPACE_A, owner_id: OWNER_A, slug: "github-com-acme-app" })
    ]);
    expect(store.resolveRuntimeId(SHARED_PROJECT_ID)).toBe(SHARED_ROW_ID);
  });

  it.each([
    { first: IN_A, second: IN_B, label: "A connects before B" },
    { first: IN_B, second: IN_A, label: "B connects before A" }
  ])("refuses the second workspace and leaves the first row untouched ($label)", async ({ first, second }) => {
    const database = createDatabase();
    const firstProcess = openStore(database);
    firstProcess.appendProject(project({ ...first, name: "first" }));
    await firstProcess.flush();
    const before = database.projectRow(SHARED_ROW_ID);

    const secondProcess = openStore(database);
    secondProcess.appendProject(project({ ...second, name: "second" }));

    await expect(secondProcess.flush()).rejects.toThrow(REFUSAL);
    expect(database.projectRows()).toEqual([before]);
    expect(database.projectRow(SHARED_ROW_ID)).toMatchObject({
      workspace_id: first.workspaceId,
      owner_id: first.ownerId,
      name: "first"
    });
    expect(database.projectUpserts).toHaveLength(1);
  });

  it("does not alias the refused id, and drops the optimistic record, in the refused process", async () => {
    const database = createDatabase();
    const firstProcess = openStore(database);
    firstProcess.appendProject(project(IN_A));
    await firstProcess.flush();

    const secondProcess = openStore(database);
    secondProcess.appendProject(project(IN_B));
    await expect(secondProcess.flush()).rejects.toThrow(REFUSAL);

    expect(secondProcess.resolveRuntimeId(SHARED_PROJECT_ID)).toBe(SHARED_PROJECT_ID);
    expect(secondProcess.snapshot().projects).toEqual([]);
    expect(firstProcess.resolveRuntimeId(SHARED_PROJECT_ID)).toBe(SHARED_ROW_ID);
    expect(firstProcess.snapshot().projects.map((item) => item.workspaceId)).toEqual([WORKSPACE_A]);
  });

  it("does not restore a refused earlier write when a later write for the same id is refused too", async () => {
    const database = createDatabase();
    const firstProcess = openStore(database);
    firstProcess.appendProject(project(IN_A));
    await firstProcess.flush();

    // Both optimistic writes are queued before either reaches the database, so the second one's
    // rollback target is the first one, which the database refuses as well.
    const secondProcess = openStore(database);
    secondProcess.appendProject(project({ ...IN_B, name: "first attempt" }));
    secondProcess.appendProject(project({ ...IN_B, name: "second attempt" }));
    await secondProcess.flush().catch(() => undefined);
    await secondProcess.flush().catch(() => undefined);

    expect(secondProcess.snapshot().projects).toEqual([]);
    expect(database.projectRow(SHARED_ROW_ID)).toMatchObject({ workspace_id: WORKSPACE_A });
  });

  it("restores the durable record when two queued updates over it are both refused", async () => {
    const database = createDatabase();
    const store = openStore(database);
    store.appendProject(project({ ...IN_A, id: "proj_github_com_acme_web", slug: "taken", name: "web" }));
    store.appendProject(project(IN_A));
    await store.flush();

    // Both updates move the project onto a slug its workspace already uses, so the database refuses
    // each one. The second update's predecessor is the first, which never became durable either.
    store.appendProject(project({ ...IN_A, slug: "taken", name: "first attempt" }));
    store.appendProject(project({ ...IN_A, slug: "taken", name: "second attempt" }));
    await store.flush().catch(() => undefined);
    await store.flush().catch(() => undefined);

    expect(store.snapshot().projects.find((item) => item.id === SHARED_PROJECT_ID))
      .toMatchObject({ name: "app", slug: "github-com-acme-app" });
    expect(database.projectRow(SHARED_ROW_ID)).toMatchObject({ name: "app", slug: "github-com-acme-app" });
  });

  // The rollback bookkeeping is per object, and a caller may write the object it still holds more
  // than once. None of these may drop a project the database holds.
  describe("writing the same object more than once", () => {
    const TAKEN = { ...IN_A, id: "proj_github_com_acme_web", slug: "taken", name: "web" };

    it("keeps a project whose retry succeeded when a later update over it is refused", async () => {
      const database = createDatabase();
      const store = openStore(database);
      store.appendProject(project(TAKEN));
      await store.flush();

      const held = project(IN_A);
      database.failNextProjectUpserts(1);
      store.appendProject(held);
      await store.flush().catch(() => undefined);
      await store.flush().catch(() => undefined);
      expect(store.snapshot().projects.some((item) => item.id === SHARED_PROJECT_ID)).toBe(false);
      expect(database.projectRow(SHARED_ROW_ID)).toBeUndefined();

      store.appendProject(held);
      await store.flush();
      expect(database.projectRow(SHARED_ROW_ID)).toMatchObject({ name: "app" });

      store.appendProject(project({ ...IN_A, slug: "taken", name: "refused update" }));
      await store.flush().catch(() => undefined);
      await store.flush().catch(() => undefined);

      expect(store.snapshot().projects.find((item) => item.id === SHARED_PROJECT_ID)).toBe(held);
      expect(database.projectRow(SHARED_ROW_ID)).toMatchObject({ name: "app", slug: "github-com-acme-app" });
    });

    it("keeps a project queued twice when only the first write fails", async () => {
      const database = createDatabase();
      const store = openStore(database);
      const held = project(IN_A);
      database.failNextProjectUpserts(1);
      store.appendProject(held);
      store.appendProject(held);
      await store.flush().catch(() => undefined);
      await store.flush().catch(() => undefined);

      expect(database.projectRow(SHARED_ROW_ID)).toMatchObject({ name: "app", workspace_id: WORKSPACE_A });
      expect(store.snapshot().projects.filter((item) => item.id === SHARED_PROJECT_ID)).toEqual([held]);
    });

    it("removes a project queued twice when every write of it fails", async () => {
      const database = createDatabase();
      const store = openStore(database);
      const held = project(IN_A);
      database.failNextProjectUpserts(2);
      store.appendProject(held);
      store.appendProject(held);
      await store.flush().catch(() => undefined);
      await store.flush().catch(() => undefined);
      await store.flush().catch(() => undefined);

      expect(database.projectRow(SHARED_ROW_ID)).toBeUndefined();
      expect(store.snapshot().projects.filter((item) => item.id === SHARED_PROJECT_ID)).toEqual([]);
    });

    it("leaves a durable project in place when re-writing the same object fails", async () => {
      const database = createDatabase();
      const store = openStore(database);
      const held = project(IN_A);
      store.appendProject(held);
      await store.flush();

      database.failNextProjectUpserts(1);
      store.appendProject(held);
      await store.flush().catch(() => undefined);
      await store.flush().catch(() => undefined);

      expect(store.snapshot().projects.filter((item) => item.id === SHARED_PROJECT_ID)).toEqual([held]);
      expect(database.projectRow(SHARED_ROW_ID)).toMatchObject({ name: "app" });
    });
  });

  it("never names the other workspace or owner in the refusal", async () => {
    const database = createDatabase();
    const firstProcess = openStore(database);
    firstProcess.appendProject(project(IN_A));
    await firstProcess.flush();

    const secondProcess = openStore(database);
    secondProcess.appendProject(project(IN_B));
    const failure = await secondProcess.flush().then(() => undefined, (error: unknown) => error);

    expect(failure).toBeInstanceOf(Error);
    const message = (failure as Error).message;
    for (const foreign of [WORKSPACE_A, OWNER_A, SHARED_ROW_ID, "alpha"]) expect(message).not.toContain(foreign);
  });

  it("keeps a same-workspace re-upsert idempotent and lets it rename the project", async () => {
    const database = createDatabase();
    const store = openStore(database);
    store.appendProject(project(IN_A));
    await store.flush();

    store.appendProject(project(IN_A));
    await store.flush();
    const laterProcess = openStore(database);
    laterProcess.appendProject(project({ ...IN_A, name: "renamed" }));
    await laterProcess.flush();

    expect(database.projectRows()).toEqual([
      expect.objectContaining({ id: SHARED_ROW_ID, workspace_id: WORKSPACE_A, owner_id: OWNER_A, name: "renamed" })
    ]);
    expect(database.projectUpserts).toHaveLength(3);
    expect(laterProcess.resolveRuntimeId(SHARED_PROJECT_ID)).toBe(SHARED_ROW_ID);
  });

  it("refuses an owner change inside the same workspace", async () => {
    const database = createDatabase();
    const store = openStore(database);
    store.appendProject(project(IN_A));
    await store.flush();

    const laterProcess = openStore(database);
    laterProcess.appendProject(project({ workspaceId: WORKSPACE_A, ownerId: OWNER_B }));

    await expect(laterProcess.flush()).rejects.toThrow(REFUSAL);
    expect(database.projectRow(SHARED_ROW_ID)).toMatchObject({ workspace_id: WORKSPACE_A, owner_id: OWNER_A });
  });

  describe("UUID project ids", () => {
    const UUID_PROJECT = "cccccccc-0000-4000-8000-000000000003";
    const OTHER_UUID_PROJECT = "dddddddd-0000-4000-8000-000000000004";

    it("refuses a second workspace that presents an already-bound UUID", async () => {
      const database = createDatabase();
      const firstProcess = openStore(database);
      firstProcess.appendProject(project({ ...IN_A, id: UUID_PROJECT }));
      await firstProcess.flush();

      const secondProcess = openStore(database);
      secondProcess.appendProject(project({ ...IN_B, id: UUID_PROJECT }));

      await expect(secondProcess.flush()).rejects.toThrow(
        /^Project cccccccc-0000-4000-8000-000000000003 cannot be written: its id is already bound to a different workspace or owner\.$/
      );
      expect(database.projectRows()).toEqual([
        expect.objectContaining({ id: UUID_PROJECT, workspace_id: WORKSPACE_A, owner_id: OWNER_A })
      ]);
    });

    it("lets two workspaces hold the same slug under distinct UUIDs", async () => {
      const database = createDatabase();
      const firstProcess = openStore(database);
      firstProcess.appendProject(project({ ...IN_A, id: UUID_PROJECT }));
      await firstProcess.flush();
      const secondProcess = openStore(database);
      secondProcess.appendProject(project({ ...IN_B, id: OTHER_UUID_PROJECT }));
      await secondProcess.flush();

      expect(database.projectRows().map((row) => [row.id, row.workspace_id])).toEqual([
        [UUID_PROJECT, WORKSPACE_A],
        [OTHER_UUID_PROJECT, WORKSPACE_B]
      ]);
    });
  });

  it("refuses synchronously when one process already holds the id for another workspace", async () => {
    const database = createDatabase();
    const store = openStore(database);
    const original = store.appendProject(project(IN_A));
    await store.flush();

    expect(() => store.appendProject(project(IN_B))).toThrow(REFUSAL);
    await store.flush();

    expect(store.snapshot().projects).toEqual([original]);
    expect(database.projectUpserts).toHaveLength(1);
    expect(database.projectRow(SHARED_ROW_ID)).toMatchObject({ workspace_id: WORKSPACE_A, owner_id: OWNER_A });
  });

  it("fails closed, writing nothing, when the existing row cannot be read", async () => {
    const database = createDatabase({ failProjectReads: true });
    const store = openStore(database);
    store.appendProject(project(IN_A));

    await expect(store.flush()).rejects.toThrow(/projects select failed: permission denied for table projects/);
    expect(database.projectUpserts).toEqual([]);
    expect(store.resolveRuntimeId(SHARED_PROJECT_ID)).toBe(SHARED_PROJECT_ID);
  });
});

describe("persistWorkspace owner binding", () => {
  const SHARED_WORKSPACE_ID = "cccccccc-0000-4000-8000-000000000003";

  function workspace(overrides: Partial<Workspace> & Pick<Workspace, "ownerId">): Workspace {
    return {
      id: SHARED_WORKSPACE_ID,
      slug: "shared",
      name: "shared",
      createdAt: "2026-10-04T00:00:00.000Z",
      ...overrides
    };
  }

  it("does not restore a refused earlier write when a later write for the same id is refused too", async () => {
    const database = createDatabase();
    const firstProcess = openStore(database);
    firstProcess.appendWorkspace(workspace({ ownerId: OWNER_A }));
    await firstProcess.flush();

    // Both optimistic writes are queued before either reaches the database, so the second one's
    // rollback target is the first one, which the database refuses as well.
    const secondProcess = openStore(database);
    secondProcess.appendWorkspace(workspace({ ownerId: OWNER_B, name: "first attempt" }));
    secondProcess.appendWorkspace(workspace({ ownerId: OWNER_B, name: "second attempt" }));
    await secondProcess.flush().catch(() => undefined);
    await secondProcess.flush().catch(() => undefined);

    expect(secondProcess.snapshot().workspaces.filter((item) => item.id === SHARED_WORKSPACE_ID)).toEqual([]);
    expect(database.workspaceRow(SHARED_WORKSPACE_ID)).toMatchObject({ owner_id: OWNER_A });
  });
});

describe("updateWorkspaceSettings rollback", () => {
  const SETTINGS_WORKSPACE_ID = "dddddddd-0000-4000-8000-000000000004";

  // The database refuses any workspace write that turns host execution on, so the first durable
  // write succeeds and every settings update that enables it is rejected.
  function refusingHostExecution() {
    return createDatabase({
      upsertError: (table, row) =>
        table === "workspaces" && (row.settings as Row | undefined)?.allowHostExecution === true
          ? { code: "42501", message: "permission denied for table workspaces" }
          : undefined
    });
  }

  async function durableWorkspace(store: SupabaseHubStore) {
    store.appendWorkspace({
      id: SETTINGS_WORKSPACE_ID,
      ownerId: OWNER_A,
      slug: "settings",
      name: "settings",
      settings: { theme: "dark" },
      createdAt: "2026-10-04T00:00:00.000Z"
    });
    await store.flush();
  }

  const settingsIn = (store: SupabaseHubStore) =>
    store.snapshot().workspaces.find((item) => item.id === SETTINGS_WORKSPACE_ID)?.settings;

  it("does not keep a refused settings update in the process", async () => {
    const database = refusingHostExecution();
    const store = openStore(database);
    await durableWorkspace(store);

    store.updateWorkspaceSettings(SETTINGS_WORKSPACE_ID, { allowHostExecution: true });
    await expect(store.flush()).rejects.toThrow(/^workspaces upsert failed: permission denied for table workspaces$/);

    expect(settingsIn(store)).toEqual({ theme: "dark" });
    expect(database.workspaceRow(SETTINGS_WORKSPACE_ID)).toMatchObject({ settings: { theme: "dark" } });
  });

  it("restores the durable settings when two queued updates over them are both refused", async () => {
    const database = refusingHostExecution();
    const store = openStore(database);
    await durableWorkspace(store);

    // The second update is built on the first optimistic record, so it carries the refused setting
    // too, and its rollback target is the first update, which never became durable either.
    store.updateWorkspaceSettings(SETTINGS_WORKSPACE_ID, { allowHostExecution: true });
    store.updateWorkspaceSettings(SETTINGS_WORKSPACE_ID, { theme: "light" });
    await store.flush().catch(() => undefined);
    await store.flush().catch(() => undefined);

    expect(settingsIn(store)).toEqual({ theme: "dark" });
    expect(database.workspaceRow(SETTINGS_WORKSPACE_ID)).toMatchObject({ settings: { theme: "dark" } });
  });

  it("keeps an accepted settings update", async () => {
    const database = refusingHostExecution();
    const store = openStore(database);
    await durableWorkspace(store);

    store.updateWorkspaceSettings(SETTINGS_WORKSPACE_ID, { theme: "light" });
    await store.flush();

    expect(settingsIn(store)).toEqual({ theme: "light" });
    expect(database.workspaceRow(SETTINGS_WORKSPACE_ID)).toMatchObject({ settings: { theme: "light" } });
  });

  // The rollback target is the last record the database accepted, which is not always the record the
  // process loaded: an accepted update queued ahead of a refused one must survive the refusal.
  it("keeps an accepted update when a later update queued over it is refused", async () => {
    const database = refusingHostExecution();
    const store = openStore(database);
    await durableWorkspace(store);

    store.updateWorkspaceSettings(SETTINGS_WORKSPACE_ID, { theme: "light" });
    store.updateWorkspaceSettings(SETTINGS_WORKSPACE_ID, { allowHostExecution: true });
    await store.flush().catch(() => undefined);
    await store.flush().catch(() => undefined);

    expect(settingsIn(store)).toEqual({ theme: "light" });
    expect(database.workspaceRow(SETTINGS_WORKSPACE_ID)).toMatchObject({ settings: { theme: "light" } });
  });

  it("drops a refused setting and keeps the process in step with the row on the next accepted update", async () => {
    const database = refusingHostExecution();
    const store = openStore(database);
    await durableWorkspace(store);

    store.updateWorkspaceSettings(SETTINGS_WORKSPACE_ID, { allowHostExecution: true });
    await expect(store.flush()).rejects.toThrow(/^workspaces upsert failed: permission denied for table workspaces$/);
    store.updateWorkspaceSettings(SETTINGS_WORKSPACE_ID, { theme: "light" });
    await store.flush();

    expect(settingsIn(store)).toEqual({ theme: "light" });
    expect(database.workspaceRow(SETTINGS_WORKSPACE_ID)?.settings).toEqual({ theme: "light" });
  });

  it("removes a workspace that never became durable when its settings update is refused as well", async () => {
    const database = createDatabase({
      upsertError: (table, row) =>
        table === "workspaces" && row.id === SETTINGS_WORKSPACE_ID
          ? { code: "42501", message: "permission denied for table workspaces" }
          : undefined
    });
    const store = openStore(database);

    store.appendWorkspace({
      id: SETTINGS_WORKSPACE_ID,
      ownerId: OWNER_A,
      slug: "settings",
      name: "settings",
      settings: { theme: "dark" },
      createdAt: "2026-10-04T00:00:00.000Z"
    });
    store.updateWorkspaceSettings(SETTINGS_WORKSPACE_ID, { theme: "light" });
    await store.flush().catch(() => undefined);
    await store.flush().catch(() => undefined);

    expect(store.snapshot().workspaces.some((item) => item.id === SETTINGS_WORKSPACE_ID)).toBe(false);
    expect(database.workspaceRow(SETTINGS_WORKSPACE_ID)).toBeUndefined();
  });
});

describe("a queued project or workspace write skipped for a failed prerequisite", () => {
  const DEPENDENT_PROJECT_ID = "proj_github_com_acme_other";

  /** Queues one refused write, then runs `queue` with that write as its prerequisite. */
  async function skippedBehindRefusedWrite(queue: (store: SupabaseHubStore) => void) {
    const database = createDatabase();
    const firstProcess = openStore(database);
    firstProcess.appendProject(project(IN_A));
    await firstProcess.flush();

    const store = openStore(database);
    store.appendProject(project(IN_B));
    const prerequisite = (store as unknown as { queuedWriteSequence: number }).queuedWriteSequence;
    (store as unknown as {
      withQueuedWriteDependencies: (dependsOn: number[], label: string, action: () => void) => void;
    }).withQueuedWriteDependencies([prerequisite], "test prerequisite", () => queue(store));
    await store.flush().catch(() => undefined);
    return { database, store };
  }

  it("drops the optimistic project the skipped write would have persisted", async () => {
    const { database, store } = await skippedBehindRefusedWrite((target) => {
      target.appendProject(project({ ...IN_A, id: DEPENDENT_PROJECT_ID, slug: "other" }));
    });

    expect(store.snapshot().projects).toEqual([]);
    expect(database.projectRows().map((row) => row.workspace_id)).toEqual([WORKSPACE_A]);
  });

  it("drops the optimistic workspace the skipped write would have persisted", async () => {
    const { database, store } = await skippedBehindRefusedWrite((target) => {
      target.appendWorkspace({
        id: "dddddddd-0000-4000-8000-000000000009",
        ownerId: OWNER_A,
        slug: "skipped",
        name: "skipped",
        createdAt: "2026-10-04T00:00:00.000Z"
      });
    });

    expect(store.snapshot().workspaces.some((item) => item.slug === "skipped")).toBe(false);
    expect(database.workspaceRow("dddddddd-0000-4000-8000-000000000009")).toBeUndefined();
  });
});
