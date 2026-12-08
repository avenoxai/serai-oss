import { afterEach, describe, expect, it, vi } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";
import { requireWebScope, resolveSupabaseScope, resolveWebScope } from "../lib/scope-resolver";
import * as scopeRefs from "../lib/scope-refs";
import * as scopeResolver from "../lib/scope-resolver";
import type { DbClient } from "../lib/db";

type Row = Record<string, unknown>;
type QueryError = { message: string };
type QueryResult = { data: Row[]; error: QueryError | null };
type AuthResult = { data: { user: { id: string } | null }; error: QueryError | null };
type QueryLog = { table: string; filters: Array<{ column: string; value: unknown }>; inFilter?: { column: string; values: unknown[] } };

class FakeQuery {
  private filters: Array<{ column: string; value: unknown }> = [];
  private inFilter?: { column: string; values: unknown[] };
  private limitCount?: number;
  private orderBy: Array<{ column: string; ascending: boolean }> = [];

  constructor(
    private readonly table: string,
    private readonly rows: Row[],
    private readonly options: { errors?: Record<string, string>; log?: QueryLog[] } = {}
  ) {}

  select() {
    return this;
  }

  eq(column: string, value: unknown) {
    this.filters.push({ column, value });
    return this;
  }

  in(column: string, values: unknown[]) {
    this.inFilter = { column, values };
    return this;
  }

  order(column?: string, options?: { ascending?: boolean }) {
    if (column) this.orderBy.push({ column, ascending: options?.ascending ?? true });
    return this;
  }

  limit(count: number) {
    this.limitCount = count;
    return this;
  }

  async maybeSingle() {
    const result = this.result();
    return { data: result.error ? null : result.data[0] ?? null, error: result.error };
  }

  then<TResult1 = QueryResult, TResult2 = never>(
    onfulfilled?: ((value: QueryResult) => TResult1 | PromiseLike<TResult1>) | null,
    onrejected?: ((reason: unknown) => TResult2 | PromiseLike<TResult2>) | null
  ) {
    return Promise.resolve(this.result()).then(onfulfilled, onrejected);
  }

  private result(): QueryResult {
    this.options.log?.push({
      table: this.table,
      filters: [...this.filters],
      inFilter: this.inFilter ? { column: this.inFilter.column, values: [...this.inFilter.values] } : undefined
    });
    const error = this.options.errors?.[this.table];
    if (error) return { data: [], error: { message: error } };
    let data = this.rows.filter((row) =>
      this.filters.every((filter) => row[filter.column] === filter.value)
    );
    if (this.inFilter) {
      data = data.filter((row) => this.inFilter!.values.includes(row[this.inFilter!.column]));
    }
    for (const order of [...this.orderBy].reverse()) {
      data = [...data].sort((left, right) => {
        const leftValue = String(left[order.column] ?? "");
        const rightValue = String(right[order.column] ?? "");
        return order.ascending ? leftValue.localeCompare(rightValue) : rightValue.localeCompare(leftValue);
      });
    }
    if (this.limitCount !== undefined) data = data.slice(0, this.limitCount);
    return { data, error: null };
  }
}

function fakeClient(input: {
  userId?: string;
  authPromise?: Promise<AuthResult>;
  workspaces?: Row[];
  members?: Row[];
  projects?: Row[];
  errors?: Record<string, string>;
  log?: QueryLog[];
}): SupabaseClient {
  const tables: Record<string, Row[]> = {
    workspaces: input.workspaces ?? [],
    workspace_members: input.members ?? [],
    projects: input.projects ?? []
  };
  return {
    auth: {
      getUser: async () => {
        input.log?.push({ table: "auth.getUser", filters: [] });
        if (input.authPromise) return input.authPromise;
        return input.userId
          ? { data: { user: { id: input.userId } }, error: null }
          : { data: { user: null }, error: { message: "missing session" } };
      }
    },
    from: (table: string) => new FakeQuery(table, tables[table] ?? [], { errors: input.errors, log: input.log })
  } as unknown as SupabaseClient;
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((innerResolve) => {
    resolve = innerResolve;
  });
  return { promise, resolve };
}

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("resolveWebScope", () => {
  it("keeps the UUID regex private on both import surfaces", () => {
    expect(Object.hasOwn(scopeRefs, "UUID_PATTERN")).toBe(false);
    expect(Object.hasOwn(scopeResolver, "UUID_PATTERN")).toBe(false);
  });

  it("keeps the demo scope on demo-backed requests", async () => {
    const db: DbClient = { kind: "demo", reason: "no-supabase-env" };
    await expect(resolveWebScope(db)).resolves.toEqual({
      source: "demo",
      workspaceId: "ws_demo",
      projectId: "proj_serai"
    });
  });
});

describe("requireWebScope private-beta wall", () => {
  it("denies a non-allowlisted existing session before any workspace or project query", async () => {
    vi.stubEnv("SERAI_ACCESS_MODE", "closed");
    vi.stubEnv("SERAI_ACCESS_ALLOWLIST", "operator@serai.run");
    const log: QueryLog[] = [];
    const client = fakeClient({
      userId: "user_existing",
      log,
      workspaces: [
        { id: "ws_existing", owner_id: "user_existing", slug: "existing", name: "Existing" }
      ],
      projects: [
        { id: "proj_existing", workspace_id: "ws_existing", slug: "existing", name: "Existing" }
      ]
    });

    await expect(
      requireWebScope(
        { kind: "supabase", url: "https://example.supabase.co", client },
        { workspaceId: "ws_existing", projectId: "proj_existing" }
      )
    ).rejects.toMatchObject({
      status: 403,
      message: expect.stringMatching(/private beta/i)
    });
    expect(log.map((entry) => entry.table)).toEqual(["auth.getUser"]);
  });

  it("preserves the public fixture scope in demo mode", async () => {
    await expect(
      requireWebScope(
        { kind: "demo", reason: "no-supabase-env" },
        { workspaceId: "ws_demo", projectId: "proj_serai" }
      )
    ).resolves.toEqual({
      source: "demo",
      workspaceId: "ws_demo",
      projectId: "proj_serai"
    });
  });
});

describe("resolveSupabaseScope", () => {
  const client = fakeClient({
    userId: "user_1",
    workspaces: [
      { id: "ws_user", owner_id: "user_1", slug: "workspace", name: "Avenox Workspace" }
    ],
    members: [
      { workspace_id: "ws_user", user_id: "user_1", status: "active", created_at: "2026-05-25T00:00:00.000Z" }
    ],
    projects: [
      { id: "proj_user", workspace_id: "ws_user", owner_id: "user_1", slug: "default", name: "Default Project" }
    ]
  });

  it("defaults to the signed-in user's active workspace and first project", async () => {
    await expect(resolveSupabaseScope(client)).resolves.toEqual(
      expect.objectContaining({
        workspaceId: "ws_user",
        projectId: "proj_user",
        workspaceSlug: "workspace",
        projectSlug: "default"
      })
    );
  });

  it("falls back from seeded demo aliases to the signed-in user's scope when live rows differ", async () => {
    await expect(
      resolveSupabaseScope(client, { workspaceId: "ws_demo", projectId: "proj_serai" })
    ).resolves.toEqual(
      expect.objectContaining({
        workspaceId: "ws_user",
        projectId: "proj_user"
      })
    );
  });

  it("returns a clear error for an explicit non-default workspace miss", async () => {
    await expect(resolveSupabaseScope(client, { workspaceId: "other-workspace" })).resolves.toEqual({
      error: "Workspace not found."
    });
  });

  it("resolves explicit workspace and project UUID references", async () => {
    const workspaceId = "00000000-0000-4000-8000-000000000001";
    const projectId = "00000000-0000-4000-8000-000000000002";
    const uuidClient = fakeClient({
      userId: "00000000-0000-4000-8000-000000000099",
      workspaces: [
        { id: workspaceId, owner_id: "owner_ws", slug: "uuid-workspace", name: "UUID Workspace" }
      ],
      projects: [
        { id: projectId, workspace_id: workspaceId, owner_id: "owner_project", slug: "uuid-project", name: "UUID Project" }
      ]
    });

    await expect(resolveSupabaseScope(uuidClient, { workspaceId, projectId })).resolves.toEqual(
      expect.objectContaining({
        workspaceId,
        projectId,
        ownerId: "owner_project",
        workspaceSlug: "uuid-workspace",
        projectSlug: "uuid-project"
      })
    );
  });

  it("resolves seeded aliases to persisted UUIDs before DAO filtering", async () => {
    const workspaceId = "00000000-0000-4000-8000-000000000001";
    const projectId = "00000000-0000-4000-8000-000000000002";
    const aliasClient = fakeClient({
      userId: "user_fixture",
      workspaces: [{ id: workspaceId, owner_id: "user_fixture", slug: "northwind", name: "Fixture" }],
      projects: [{ id: projectId, workspace_id: workspaceId, slug: "serai", name: "Fixture" }]
    });

    await expect(resolveSupabaseScope(aliasClient, { workspaceId: "ws_demo", projectId: "proj_serai" }))
      .resolves.toMatchObject({ workspaceId, projectId });
    expect(scopeRefs.isUuid(projectId)).toBe(true);
  });

  it("honors an explicit selected project UUID over the first-project fallback", async () => {
    const workspaceId = "00000000-0000-4000-8000-000000000011";
    const firstProjectId = "00000000-0000-4000-8000-000000000012";
    const selectedProjectId = "00000000-0000-4000-8000-000000000013";
    const uuidClient = fakeClient({
      userId: "00000000-0000-4000-8000-000000000099",
      workspaces: [
        { id: workspaceId, owner_id: "owner_ws", slug: "serai", name: "Serai" }
      ],
      projects: [
        {
          id: firstProjectId,
          workspace_id: workspaceId,
          owner_id: "owner_project",
          slug: "default",
          name: "Default Project",
          created_at: "2026-06-01T20:51:11.119Z"
        },
        {
          id: selectedProjectId,
          workspace_id: workspaceId,
          owner_id: "owner_project",
          slug: "selected",
          name: "Selected Project",
          created_at: "2026-06-01T20:52:57.119Z"
        }
      ]
    });

    await expect(resolveSupabaseScope(uuidClient, { workspaceId, projectId: selectedProjectId })).resolves.toEqual(
      expect.objectContaining({
        workspaceId,
        projectId: selectedProjectId,
        projectSlug: "selected"
      })
    );
  });

  it("resolves explicit slug references without falling back to the signed-in user's default scope", async () => {
    const slugClient = fakeClient({
      userId: "user_1",
      workspaces: [
        { id: "ws_slug", owner_id: "owner_ws", slug: "team", name: "Team Workspace" },
        { id: "ws_default", owner_id: "user_1", slug: "default", name: "Default Workspace" }
      ],
      members: [
        { workspace_id: "ws_default", user_id: "user_1", status: "active", created_at: "2026-05-01T00:00:00.000Z" }
      ],
      projects: [
        { id: "proj_slug", workspace_id: "ws_slug", owner_id: "owner_project", slug: "control", name: "Control Plane" }
      ]
    });

    await expect(resolveSupabaseScope(slugClient, { workspaceId: "team", projectId: "control" })).resolves.toEqual(
      expect.objectContaining({
        workspaceId: "ws_slug",
        projectId: "proj_slug"
      })
    );
  });

  it("keeps membership-created order ahead of owned-workspace fallback for default scope", async () => {
    const fallbackClient = fakeClient({
      userId: "user_1",
      workspaces: [
        { id: "ws_owned", owner_id: "user_1", slug: "owned", name: "Owned Workspace", created_at: "2026-05-01T00:00:00.000Z" },
        { id: "ws_member_late", owner_id: "other", slug: "late", name: "Late Member", created_at: "2026-05-02T00:00:00.000Z" },
        { id: "ws_member_early", owner_id: "other", slug: "early", name: "Early Member", created_at: "2026-05-03T00:00:00.000Z" }
      ],
      members: [
        { workspace_id: "ws_member_late", user_id: "user_1", status: "active", created_at: "2026-05-05T00:00:00.000Z" },
        { workspace_id: "ws_member_early", user_id: "user_1", status: "active", created_at: "2026-05-04T00:00:00.000Z" }
      ],
      projects: [
        { id: "proj_member", workspace_id: "ws_member_early", owner_id: "other", slug: "first", name: "Member Project" }
      ]
    });

    await expect(resolveSupabaseScope(fallbackClient)).resolves.toEqual(
      expect.objectContaining({
        workspaceId: "ws_member_early",
        projectId: "proj_member"
      })
    );
  });

  it("distinguishes missing explicit projects from missing default projects", async () => {
    const noProjectClient = fakeClient({
      userId: "user_1",
      workspaces: [
        { id: "ws_user", owner_id: "user_1", slug: "workspace", name: "Workspace" }
      ],
      projects: []
    });

    await expect(resolveSupabaseScope(noProjectClient, { workspaceId: "workspace" })).resolves.toEqual(
      expect.objectContaining({
        workspaceId: "ws_user",
        projectId: undefined
      })
    );
    await expect(resolveSupabaseScope(noProjectClient, { workspaceId: "workspace", projectId: "missing" })).resolves.toEqual({
      error: "Project not found."
    });
  });

  it("starts UUID lookups before auth resolves but keeps auth failure as the first error", async () => {
    const workspaceId = "00000000-0000-4000-8000-000000000001";
    const projectId = "00000000-0000-4000-8000-000000000002";
    const auth = deferred<AuthResult>();
    const log: QueryLog[] = [];
    const gatedClient = fakeClient({
      authPromise: auth.promise,
      log,
      workspaces: [
        { id: workspaceId, owner_id: "owner_ws", slug: "uuid-workspace", name: "UUID Workspace" }
      ],
      projects: [
        { id: projectId, workspace_id: workspaceId, owner_id: "owner_project", slug: "uuid-project", name: "UUID Project" }
      ]
    });

    const pending = resolveSupabaseScope(gatedClient, { workspaceId, projectId });
    await Promise.resolve();
    expect(log.map((entry) => entry.table)).toEqual(expect.arrayContaining(["auth.getUser", "workspaces", "projects"]));

    auth.resolve({ data: { user: null }, error: { message: "missing session" } });
    await expect(pending).resolves.toEqual({ error: "Authentication required." });
  });

  it("returns the auth error before a concurrent workspace lookup error", async () => {
    const authClient = fakeClient({
      log: [],
      errors: { workspaces: "workspace query should lose to auth" },
      workspaces: [
        { id: "ws_user", owner_id: "user_1", slug: "workspace", name: "Workspace" }
      ]
    });

    await expect(resolveSupabaseScope(authClient, { workspaceId: "workspace" })).resolves.toEqual({
      error: "Authentication required."
    });
  });
});

describe("scope-resolver backend error sanitization", () => {
  it("does not surface raw Supabase errors when a scope-resolution read fails", async () => {
    // requireWebScope wraps a ScopeError into WebAuthError(message), which the route/dashboard
    // envelope returns to the client — so a raw backend string here would leak across every gated
    // surface. The resolver must log server-side and return a generic message.
    const client = fakeClient({
      userId: "user_1",
      errors: { workspaces: 'relation "public.workspaces" does not exist' }
    });
    const result = await resolveSupabaseScope(client, { workspaceId: "ws_user" });
    expect("error" in result).toBe(true);
    if ("error" in result) {
      expect(result.error).toBe("Could not resolve workspace scope.");
      expect(result.error).not.toContain("relation");
      expect(result.error).not.toContain("public.workspaces");
    }
  });

  it("preserves the curated Authentication required message (not genericized)", async () => {
    const client = fakeClient({}); // no userId -> unauthenticated
    const result = await resolveSupabaseScope(client, { workspaceId: "ws_user" });
    expect(result).toEqual({ error: "Authentication required." });
  });
});
