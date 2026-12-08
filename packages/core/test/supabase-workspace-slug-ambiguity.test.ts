import type { SupabaseClient } from "@supabase/supabase-js";
import { describe, expect, it } from "vitest";
import { createEmptyDataset } from "../src/store/in-memory.js";
import { SupabaseHubStore } from "../src/supabase-store.js";

// `workspaces` is unique on (owner_id, slug), not on slug: every signup workspace is called
// `workspace`. The store resolves a workspace reference that is not a UUID by slug, as the service
// role, with no owner to filter by. "Oldest row wins" therefore handed back another owner's
// workspace, and every read and write after it used that workspace's id and owner.

const OWNER_A = "aaaaaaaa-0000-4000-8000-0000000000a1";
const OWNER_B = "bbbbbbbb-0000-4000-8000-0000000000b2";
const WORKSPACE_A = "aaaaaaaa-0000-4000-8000-000000000001";
const WORKSPACE_B = "bbbbbbbb-0000-4000-8000-000000000002";
const WORKSPACE_SOLO = "cccccccc-0000-4000-8000-000000000003";
const AMBIGUOUS = /^Workspace reference workspace is ambiguous: more than one workspace uses that slug\. Use the workspace id instead\.$/;

type Row = Record<string, unknown>;

function createDatabase() {
  const tables: Record<string, Row[]> = {
    workspaces: [
      // Inserted newest first so a double that ignored `order` could not pass by accident.
      { id: WORKSPACE_B, owner_id: OWNER_B, slug: "workspace", created_at: "2026-02-01T00:00:00.000Z" },
      { id: WORKSPACE_A, owner_id: OWNER_A, slug: "workspace", created_at: "2026-01-01T00:00:00.000Z" },
      { id: WORKSPACE_SOLO, owner_id: OWNER_B, slug: "solo", created_at: "2026-03-01T00:00:00.000Z" }
    ],
    projects: []
  };
  const upserts: Array<{ table: string; row: Row }> = [];
  const reads: string[] = [];

  function makeBuilder(table: string) {
    const filters: Array<[string, unknown]> = [];
    let single = false;
    let limit: number | undefined;
    let orderBy: { column: string; ascending: boolean } | undefined;
    const result = () => {
      reads.push(table);
      let rows = (tables[table] ?? []).filter((row) => filters.every(([column, value]) => row[column] === value));
      if (orderBy) {
        const { column, ascending } = orderBy;
        rows = [...rows].sort((left, right) => String(left[column]).localeCompare(String(right[column])) * (ascending ? 1 : -1));
      }
      if (limit !== undefined) rows = rows.slice(0, limit);
      if (single && rows.length > 1) {
        // What @supabase/postgrest-js does client-side for maybeSingle() over more than one row.
        return {
          data: null,
          error: {
            code: "PGRST116",
            details: `Results contain ${rows.length} rows, application/vnd.pgrst.object+json requires 1 row`,
            hint: null,
            message: "JSON object requested, multiple (or no) rows returned"
          }
        };
      }
      return { data: single ? rows[0] ?? null : rows, error: null };
    };
    const builder: Record<string, unknown> = {
      select: () => builder,
      eq: (column: string, value: unknown) => {
        filters.push([column, value]);
        return builder;
      },
      order: (column: string, options?: { ascending?: boolean }) => {
        orderBy = { column, ascending: options?.ascending !== false };
        return builder;
      },
      limit: (count: number) => {
        limit = count;
        return builder;
      },
      abortSignal: () => builder,
      maybeSingle: () => {
        single = true;
        return builder;
      },
      upsert: (row: Row) => {
        upserts.push({ table, row: { ...row } });
        (tables[table] ??= []).push({ ...row });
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
    reads,
    upserts,
    removeWorkspace: (id: string) => {
      tables.workspaces = tables.workspaces!.filter((row) => row.id !== id);
    }
  };
}

function openStore(database: ReturnType<typeof createDatabase>) {
  return new SupabaseHubStore(createEmptyDataset(), {
    url: "http://127.0.0.1:1",
    serviceRoleKey: ["sk", "FAKE_TEST_SERVICE_ROLE_xxxxxxxxxxxxxxxxxxxxx"].join("-"),
    client: database.client
  });
}

const project = (workspaceId: string) => ({
  id: "dddddddd-0000-4000-8000-000000000004",
  workspaceId,
  ownerId: OWNER_B,
  slug: "app",
  name: "app",
  createdAt: "2026-10-04T00:00:00.000Z"
});

describe("workspace slug shared by two owners", () => {
  it.each([
    ["scopeExists", (store: SupabaseHubStore) => store.scopeExists({ workspaceId: "workspace" })],
    ["listAgentEnrollments", (store: SupabaseHubStore) => store.listAgentEnrollments({ workspaceId: "workspace" })],
    ["refresh", (store: SupabaseHubStore) => store.refresh({ workspaceId: "workspace" })]
  ])("%s refuses instead of resolving to the older owner's workspace", async (_label, call) => {
    const database = createDatabase();
    const store = openStore(database);

    await expect(call(store)).rejects.toThrow(AMBIGUOUS);
    expect(database.reads.filter((table) => table !== "workspaces")).toEqual([]);
    expect(store.resolveRuntimeId("workspace")).toBe("workspace");
  });

  it("refuses a write and sends nothing", async () => {
    const database = createDatabase();
    const store = openStore(database);
    store.appendProject(project("workspace"));

    await expect(store.flush()).rejects.toThrow(AMBIGUOUS);
    expect(database.upserts).toEqual([]);
  });

  it("names neither workspace nor either owner in the refusal", async () => {
    const database = createDatabase();
    const failure = await openStore(database).scopeExists({ workspaceId: "workspace" }).then(() => undefined, (error: unknown) => error);

    expect(failure).toBeInstanceOf(Error);
    for (const foreign of [WORKSPACE_A, WORKSPACE_B, OWNER_A, OWNER_B]) expect((failure as Error).message).not.toContain(foreign);
  });

  it("does not cache the ambiguous reference: it resolves once the slug is unique again", async () => {
    const database = createDatabase();
    const store = openStore(database);
    await expect(store.scopeExists({ workspaceId: "workspace" })).rejects.toThrow(AMBIGUOUS);

    database.removeWorkspace(WORKSPACE_A);

    await expect(store.scopeExists({ workspaceId: "workspace" })).resolves.toBe(true);
    expect(store.resolveRuntimeId("workspace")).toBe(WORKSPACE_B);
  });

  it.each([
    ["the older workspace", WORKSPACE_A],
    ["the newer workspace", WORKSPACE_B]
  ])("still resolves %s by id", async (_label, workspaceId) => {
    const database = createDatabase();
    const store = openStore(database);
    store.appendProject(project(workspaceId));
    await store.flush();

    expect(database.upserts.map((entry) => [entry.table, entry.row.workspace_id])).toEqual([["projects", workspaceId]]);
  });
});

describe("unique workspace slug", () => {
  it("resolves to its one workspace for reads and writes", async () => {
    const database = createDatabase();
    const store = openStore(database);

    await expect(store.scopeExists({ workspaceId: "solo" })).resolves.toBe(true);
    store.appendProject(project("solo"));
    await store.flush();

    expect(store.resolveRuntimeId("solo")).toBe(WORKSPACE_SOLO);
    expect(database.upserts.map((entry) => [entry.table, entry.row.workspace_id, entry.row.owner_id])).toEqual([
      ["projects", WORKSPACE_SOLO, OWNER_B]
    ]);
  });

  it("reports a slug nobody uses as absent, not ambiguous", async () => {
    await expect(openStore(createDatabase()).scopeExists({ workspaceId: "nobody" })).resolves.toBe(false);
  });
});
