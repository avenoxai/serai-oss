import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DELETE, GET, PATCH, POST } from "../app/api/members/route";
import * as dashboardDao from "../lib/dao/dashboard";
import * as dbModule from "../lib/db";
import * as runtimeStore from "../lib/runtime-store";
import { resetDbClientForTesting } from "../lib/db";
import {
  DEMO_PROJECT_ID,
  DEMO_WORKSPACE_ID,
  NON_MEMBER_OWNER_ID,
  SEAT_OWNER_IDS,
  seatSessionClient,
  seatedDataset
} from "./helpers/seat-session";

const ENV_KEYS = [
  "NEXT_PUBLIC_SUPABASE_URL",
  "SUPABASE_SERVICE_ROLE_KEY",
  "NEXT_PUBLIC_SUPABASE_ANON_KEY",
  "SERAI_FORCE_DEMO",
  "SERAI_ACCESS_MODE"
];

function request(body?: unknown, headers: Record<string, string> = {}): Request {
  return new Request("http://localhost/api/members", {
    method: body ? "POST" : "GET",
    headers: { ...(body ? { "content-type": "application/json" } : {}), ...headers },
    body: body ? JSON.stringify(body) : undefined
  });
}

type Row = Record<string, unknown>;
type QueryError = { code?: string | null; message: string };
type QueryResult = { data: Row[]; error: QueryError | null };

class FakeQuery {
  private filters: Array<{ column: string; value: unknown }> = [];
  private limitCount?: number;

  constructor(private readonly rows: Row[], private readonly error: QueryError | null = null) {}

  select() {
    return this;
  }

  eq(column: string, value: unknown) {
    this.filters.push({ column, value });
    return this;
  }

  order() {
    return this;
  }

  limit(count: number) {
    this.limitCount = count;
    return this;
  }

  async maybeSingle() {
    if (this.error) return { data: null, error: this.error };
    return { data: this.result().data[0] ?? null, error: null };
  }

  then<TResult1 = QueryResult, TResult2 = never>(
    onfulfilled?: ((value: QueryResult) => TResult1 | PromiseLike<TResult1>) | null,
    onrejected?: ((reason: unknown) => TResult2 | PromiseLike<TResult2>) | null
  ) {
    return Promise.resolve(this.result()).then(onfulfilled, onrejected);
  }

  private result(): QueryResult {
    if (this.error) return { data: [], error: this.error };
    let data = this.rows.filter((row) =>
      this.filters.every((filter) => row[filter.column] === filter.value)
    );
    if (this.limitCount !== undefined) data = data.slice(0, this.limitCount);
    return { data, error: null };
  }
}

function liveClient(input: {
  rpc: ReturnType<typeof vi.fn>;
  userId?: string | null;
  workspaces?: Row[];
  projects?: Row[];
  seatTemplates?: Row[];
  tableErrors?: Partial<Record<"workspaces" | "workspace_members" | "projects" | "seat_templates", QueryError>>;
}) {
  const tables: Record<string, Row[]> = {
    workspaces: input.workspaces ?? [
      {
        id: "00000000-0000-4000-8000-000000000001",
        owner_id: input.userId ?? "00000000-0000-4000-8000-000000000001",
        slug: "workspace",
        name: "Workspace"
      }
    ],
    workspace_members: [],
    projects: input.projects ?? [
      {
        id: "00000000-0000-4000-8000-000000000002",
        workspace_id: "00000000-0000-4000-8000-000000000001",
        owner_id: input.userId ?? "00000000-0000-4000-8000-000000000001",
        slug: "project",
        name: "Project"
      }
    ],
    seat_templates: input.seatTemplates ?? []
  };
  return {
    auth: {
      getUser: vi.fn().mockResolvedValue({
        data: input.userId === null ? { user: null } : { user: { id: input.userId ?? "00000000-0000-4000-8000-000000000001" } },
        error: null
      })
    },
    rpc: input.rpc,
    from: (table: string) => new FakeQuery(tables[table] ?? [], input.tableErrors?.[table as keyof typeof input.tableErrors] ?? null)
  };
}

// The live-RPC cases below authenticate as this user against these workspaces. The route wall
// (`withWebMutationAuth`) is REAL in every test in this file, so that caller is given a real
// owner seat in the runtime dataset rather than a stubbed-open predicate.
const LIVE_WORKSPACE_ID = "00000000-0000-4000-8000-000000000001";
const LIVE_ALIAS_WORKSPACE_ID = "00000000-0000-4000-8000-000000000101";
const LIVE_SESSION_USER_ID = "00000000-0000-4000-8000-000000000001";

// ws_demo seats for every SeatRole (owner/admin/editor/operator/viewer) + owner seats for the
// live-UUID workspaces. Seeding DATA is not stubbing the wall: authorizeWebViewer still has to
// resolve the verified session owner to a seat and decide.
const memberDataset = seatedDataset([
  { id: "member_live_owner", workspaceId: LIVE_WORKSPACE_ID, userId: LIVE_SESSION_USER_ID, role: "owner" },
  { id: "member_live_alias_owner", workspaceId: LIVE_ALIAS_WORKSPACE_ID, userId: LIVE_SESSION_USER_ID, role: "owner" }
]);

describe("apps/web /api/members", () => {
  const original: Record<string, string | undefined> = {};

  beforeEach(() => {
    for (const key of ENV_KEYS) {
      original[key] = process.env[key];
      delete process.env[key];
    }
    // Live member behavior tests exercise the post-launch/open contract. Closed-mode denial
    // and the no-backend-work invariant live in direct-rls-access-wall.test.ts.
    process.env.SERAI_ACCESS_MODE = "open";
    resetDbClientForTesting();
    vi.spyOn(runtimeStore, "loadRuntimeStoreSnapshot").mockResolvedValue({
      snapshot: () => memberDataset
    } as never);
    // The wall reads current principal authority through its own request-owned load.
    vi.spyOn(runtimeStore, "loadRuntimeStore").mockResolvedValue({
      snapshot: () => memberDataset
    } as never);
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-05-20T12:00:00.000Z"));
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    for (const key of ENV_KEYS) {
      if (original[key] === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = original[key];
      }
    }
    resetDbClientForTesting();
  });

  it("GET returns the demo member dashboard when Supabase auth env is absent", async () => {
    const response = await GET(request());

    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.data.source).toBe("demo");
    expect(body.data.workspaceId).toBe("ws_demo");
    expect(body.data.members.length).toBeGreaterThan(0);
  });

  it("GET reads the active workspace and project cookies", async () => {
    const dashboard = vi.spyOn(dashboardDao, "getMembersDashboard").mockResolvedValue({
      kind: "ok",
      data: {
        source: "supabase",
        workspaceId: "ws_cookie",
        projectId: "proj_cookie",
        members: []
      }
    });

    const response = await GET(
      request(undefined, {
        cookie: "serai_workspace_id=ws_cookie; serai_project_id=proj_cookie"
      })
    );

    expect(response.status).toBe(200);
    expect(dashboard).toHaveBeenCalledWith({ workspaceId: "ws_cookie", projectId: "proj_cookie" });
  });

  it("GET clamps public member list limits at the route boundary", async () => {
    vi.spyOn(dashboardDao, "getMembersDashboard").mockResolvedValue({
      kind: "ok",
      data: {
        source: "supabase",
        workspaceId: "ws_demo",
        members: [
          { id: "member_1", role: "owner", status: "active", createdAt: "2026-05-20T12:00:00.000Z" },
          { id: "member_2", role: "editor", status: "active", createdAt: "2026-05-20T12:00:00.000Z" }
        ]
      }
    });

    const response = await GET(new Request("http://localhost/api/members?limit=1"));
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.data.members).toHaveLength(1);

    const routeSource = readFileSync(new URL("../app/api/members/route.ts", import.meta.url), "utf8");
    expect(routeSource).toContain("boundedIntegerParam");
  });

  it("GET does not disclose member dashboard backend errors", async () => {
    vi.spyOn(dashboardDao, "getMembersDashboard").mockResolvedValue({
      kind: "error",
      message: 'relation "public.workspace_members" does not exist'
    });

    const response = await GET(request());

    expect(response.status).toBe(503);
    const payload = await response.json();
    expect(payload.error).toBe("Could not load members.");
    expect(JSON.stringify(payload)).not.toContain("workspace_members");
  });

  it("POST rejects invite requests without workspace and identity", async () => {
    const response = await POST(request({ role: "editor" }));

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toEqual({
      error: "workspaceId and userId or inviteEmail are required."
    });
  });

  it("POST records a normalized pending email invite in demo mode", async () => {
    const response = await POST(
      request({
        workspaceId: "ws_demo",
        projectId: "proj_serai",
        inviteEmail: " NEW-EDITOR@EXAMPLE.INVALID ",
        role: "editor"
      })
    );

    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.data.members[0]).toMatchObject({
      inviteEmail: "new-editor@example.invalid",
      role: "editor",
      status: "invited",
      createdAt: "2026-05-20T12:00:00.000Z"
    });
    expect(body.receipt.toolName).toBe("hub_invite_member");
    expect(body.receipt.status).toBe("executed");
  });

  it("POST onboards into a position, inheriting its base role and stamping the seat template", async () => {
    const response = await POST(
      request({
        workspaceId: "ws_demo",
        projectId: "proj_serai",
        inviteEmail: "support-hire@example.invalid",
        seatTemplateKey: "support-agent"
      })
    );

    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.data.members[0]).toMatchObject({
      inviteEmail: "support-hire@example.invalid",
      role: "operator", // support-agent position is operator-based
      status: "invited",
      seatTemplateKey: "support-agent"
    });
    expect(body.receipt.toolName).toBe("hub_invite_member");
  });

  // The position is a ceiling on the invited role. A present seatTemplateKey that is not a string
  // used to be read as absent, so the invite went through with no ceiling and the explicit role
  // stood. It is refused with a fixed 400 instead, before any backend work.
  it.each([
    ["an array", ["support-agent"]],
    ["a number", 7],
    ["a zero", 0],
    ["an object", { key: "support-agent" }],
    ["a boolean", true],
    ["a false", false]
  ])("POST refuses %s seatTemplateKey with a fixed 400 instead of inviting without the position", async (_label, seatTemplateKey) => {
    const getDbClient = vi.spyOn(dbModule, "getDbClient");

    const response = await POST(
      request({
        workspaceId: "ws_demo",
        projectId: "proj_serai",
        inviteEmail: "escalate@example.invalid",
        seatTemplateKey,
        role: "admin"
      })
    );

    expect(response.status).toBe(400);
    const body = await response.json();
    expect(body).toEqual({ error: "Seat template key must be a string." });
    expect(JSON.stringify(body)).not.toContain("example.invalid");
    expect(getDbClient).not.toHaveBeenCalled();
  });

  // Absent, null and blank all mean "no position", as they did before.
  it.each([
    ["a null", { seatTemplateKey: null }],
    ["a blank", { seatTemplateKey: "   " }],
    ["an absent", {}]
  ])("POST still invites without a position for %s seatTemplateKey", async (_label, extra) => {
    const response = await POST(
      request({
        workspaceId: "ws_demo",
        projectId: "proj_serai",
        inviteEmail: "no-position@example.invalid",
        role: "viewer",
        ...extra
      })
    );

    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.data.members[0]).toMatchObject({ inviteEmail: "no-position@example.invalid", role: "viewer" });
    expect(body.data.members[0].seatTemplateKey).toBeUndefined();
  });

  it("POST answers the required-fields 400 before the seatTemplateKey type refusal", async () => {
    const response = await POST(request({ workspaceId: "ws_demo", projectId: "proj_serai", seatTemplateKey: 7 }));

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toEqual({ error: "workspaceId and userId or inviteEmail are required." });
  });

  it("POST clamps an explicit role to the selected position's base role (no escalation)", async () => {
    // support-agent is operator-based; an explicit admin role must not escalate above it.
    const response = await POST(
      request({
        workspaceId: "ws_demo",
        projectId: "proj_serai",
        inviteEmail: "escalate@example.invalid",
        seatTemplateKey: "support-agent",
        role: "admin"
      })
    );

    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.data.members[0]).toMatchObject({
      inviteEmail: "escalate@example.invalid",
      role: "operator", // clamped down from the requested admin to the position base
      seatTemplateKey: "support-agent"
    });
  });

  it("POST still honours an explicit role when no position is selected", async () => {
    const response = await POST(
      request({
        workspaceId: "ws_demo",
        projectId: "proj_serai",
        inviteEmail: "explicit-admin@example.invalid",
        role: "admin"
      })
    );

    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.data.members[0]).toMatchObject({ inviteEmail: "explicit-admin@example.invalid", role: "admin" });
  });

  it("POST treats the position as a ceiling, not a pin: a lower explicit role is honoured", async () => {
    const response = await POST(
      request({
        workspaceId: "ws_demo",
        projectId: "proj_serai",
        inviteEmail: "downgrade@example.invalid",
        seatTemplateKey: "support-agent",
        role: "viewer"
      })
    );

    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.data.members[0]).toMatchObject({
      inviteEmail: "downgrade@example.invalid",
      role: "viewer", // below the operator base — allowed
      seatTemplateKey: "support-agent"
    });
  });

  it("POST can default the target workspace from the active workspace cookie", async () => {
    const response = await POST(
      request(
        {
          inviteEmail: " NEW-EDITOR@EXAMPLE.INVALID ",
          role: "editor"
        },
        { cookie: "serai_workspace_id=ws_demo; serai_project_id=proj_serai" }
      )
    );

    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.data.workspaceId).toBe("ws_demo");
    expect(body.receipt.workspaceId).toBe("ws_demo");
    expect(body.receipt.projectId).toBe("proj_serai");
  });

  it.each([
    {
      label: "POST",
      handler: POST,
      body: {
        workspaceId: "ws_body",
        projectId: "proj_cookie",
        inviteEmail: "new-editor@example.invalid",
        role: "editor"
      }
    },
    {
      label: "PATCH",
      handler: PATCH,
      body: {
        workspaceId: "ws_body",
        projectId: "proj_cookie",
        memberId: "member_ayse",
        role: "operator"
      }
    },
    {
      label: "DELETE",
      handler: DELETE,
      body: {
        workspaceId: "ws_body",
        projectId: "proj_cookie",
        memberId: "member_ayse",
        reason: "offboarded"
      }
    }
  ])("$label rejects a body workspace that disagrees with the active request scope", async ({ handler, body }) => {
    const getDbClient = vi.spyOn(dbModule, "getDbClient");

    const response = await handler(
      request(body, {
        cookie: "serai_workspace_id=ws_cookie; serai_project_id=proj_cookie"
      })
    );

    expect(response.status).toBe(409);
    await expect(response.json()).resolves.toEqual({ error: "Workspace scope mismatch." });
    expect(getDbClient).not.toHaveBeenCalled();
  });

  it.each([
    {
      label: "POST",
      handler: POST,
      body: {
        workspaceId: "ws_cookie",
        projectId: "proj_body",
        inviteEmail: "new-editor@example.invalid",
        role: "editor"
      }
    },
    {
      label: "PATCH",
      handler: PATCH,
      body: {
        workspaceId: "ws_cookie",
        projectId: "proj_body",
        memberId: "member_ayse",
        role: "operator"
      }
    },
    {
      label: "DELETE",
      handler: DELETE,
      body: {
        workspaceId: "ws_cookie",
        projectId: "proj_body",
        memberId: "member_ayse",
        reason: "offboarded"
      }
    }
  ])("$label rejects a body project that disagrees with the active request scope", async ({ handler, body }) => {
    const getDbClient = vi.spyOn(dbModule, "getDbClient");

    const response = await handler(
      request(body, {
        cookie: "serai_workspace_id=ws_cookie; serai_project_id=proj_cookie"
      })
    );

    expect(response.status).toBe(409);
    await expect(response.json()).resolves.toEqual({ error: "Project scope mismatch." });
    expect(getDbClient).not.toHaveBeenCalled();
  });

  it("PATCH changes a demo member role and returns a lifecycle receipt", async () => {
    const response = await PATCH(
      request({
        workspaceId: "ws_demo",
        projectId: "proj_serai",
        memberId: "member_ayse",
        role: "admin"
      })
    );

    expect(response.status).toBe(200);
    const body = await response.json();
    const member = body.data.members.find((item: { id: string }) => item.id === "member_ayse");
    expect(member.role).toBe("admin");
    expect(body.receipt.toolName).toBe("hub_change_member_role");
  });

  describe("PATCH role validation", () => {
    const ROLE_ERROR = "role must be one of admin, editor, operator, or viewer.";
    const LIVE_COOKIE =
      "serai_workspace_id=00000000-0000-4000-8000-000000000001; serai_project_id=00000000-0000-4000-8000-000000000002";
    // Each of these used to be read as "viewer" and written, demoting the member.
    const refusedRoles: Array<[string, Record<string, unknown>]> = [
      ["a missing role", {}],
      ["a null role", { role: null }],
      ["an empty role", { role: "" }],
      ["a blank role", { role: "   " }],
      ["the owner role", { role: "owner" }],
      ["an unknown role", { role: "superuser" }],
      ["a differently cased role", { role: "Admin" }],
      ["a padded role", { role: " admin" }],
      ["a numeric role", { role: 7 }],
      ["a boolean role", { role: true }],
      ["an array role", { role: ["admin"] }],
      ["an object role", { role: { role: "admin" } }],
      ["a prototype key as role", { role: "constructor" }]
    ];

    it.each(refusedRoles)("refuses %s in demo mode with the fixed 400 and does no backend work", async (_label, patch) => {
      const getDbClient = vi.spyOn(dbModule, "getDbClient");
      const dashboard = vi.spyOn(dashboardDao, "getMembersDashboard");

      const response = await PATCH(request({ workspaceId: "ws_demo", projectId: "proj_serai", memberId: "member_ayse", ...patch }));

      expect(response.status).toBe(400);
      await expect(response.json()).resolves.toEqual({ error: ROLE_ERROR });
      expect(getDbClient).not.toHaveBeenCalled();
      expect(dashboard).not.toHaveBeenCalled();
    });

    it.each(refusedRoles)("refuses %s on the live path and never calls the role RPC", async (_label, patch) => {
      const rpc = vi.fn().mockResolvedValue({ data: [{ receipt: { id: "00000000-0000-4000-8000-000000000888" } }], error: null });
      const client = liveClient({ rpc });
      vi.spyOn(dbModule, "getDbClient").mockResolvedValue({ kind: "supabase", url: "https://example.supabase.co", client: client as any });
      const dashboard = vi.spyOn(dashboardDao, "getMembersDashboard");

      const response = await PATCH(request({ memberId: "00000000-0000-4000-8000-000000000777", ...patch }, { cookie: LIVE_COOKIE }));

      expect(response.status).toBe(400);
      const payload = await response.json();
      expect(payload).toEqual({ error: ROLE_ERROR });
      // The refusal is fixed text: it does not echo what was sent. (The casing and padding cases spell
      // a role the fixed text itself names, so they are covered by the exact-equality check above.)
      if (typeof patch.role === "string" && patch.role.trim() && !/admin/i.test(patch.role)) {
        expect(JSON.stringify(payload)).not.toContain(patch.role.trim());
      }
      expect(rpc).not.toHaveBeenCalled();
      expect(dashboard).not.toHaveBeenCalled();
    });

    it("still answers a missing memberId with the required-fields 400 when the role is also missing", async () => {
      const response = await PATCH(request({ workspaceId: "ws_demo" }));

      expect(response.status).toBe(400);
      await expect(response.json()).resolves.toEqual({ error: "workspaceId and memberId are required." });
    });

    it.each(["admin", "editor", "operator", "viewer"] as const)("still writes the grantable role %s exactly as sent", async (role) => {
      const rpc = vi.fn().mockResolvedValue({ data: [{ receipt: { id: "00000000-0000-4000-8000-000000000888" } }], error: null });
      vi.spyOn(dbModule, "getDbClient").mockResolvedValue({ kind: "supabase", url: "https://example.supabase.co", client: liveClient({ rpc }) as any });
      vi.spyOn(dashboardDao, "getMembersDashboard").mockResolvedValue({
        kind: "ok",
        data: { source: "supabase", workspaceId: LIVE_WORKSPACE_ID, projectId: "00000000-0000-4000-8000-000000000002", members: [] }
      });

      const response = await PATCH(request({ memberId: "00000000-0000-4000-8000-000000000777", role }, { cookie: LIVE_COOKIE }));

      expect(response.status).toBe(200);
      expect(rpc).toHaveBeenCalledTimes(1);
      expect(rpc).toHaveBeenCalledWith("change_workspace_member_role_with_receipt", {
        target_workspace_id: LIVE_WORKSPACE_ID,
        target_project_id: "00000000-0000-4000-8000-000000000002",
        target_member_id: "00000000-0000-4000-8000-000000000777",
        target_role: role
      });
    });
  });

  it("DELETE disables a demo member and returns a lifecycle receipt", async () => {
    const response = await DELETE(
      request({
        workspaceId: "ws_demo",
        projectId: "proj_serai",
        memberId: "member_ayse",
        reason: "offboarded"
      })
    );

    expect(response.status).toBe(200);
    const body = await response.json();
    const member = body.data.members.find((item: { id: string }) => item.id === "member_ayse");
    expect(member.status).toBe("disabled");
    expect(body.receipt.toolName).toBe("hub_disable_member");
  });

  it.each([
    {
      label: "POST",
      handler: POST,
      body: { workspaceId: 7, inviteEmail: "new-editor@example.invalid" },
      cookie: undefined,
      error: "Workspace scope must be a string."
    },
    {
      label: "POST",
      handler: POST,
      body: { workspaceId: "ws_demo", projectId: [], inviteEmail: "new-editor@example.invalid" },
      cookie: undefined,
      error: "Project scope must be a string."
    },
    {
      label: "PATCH",
      handler: PATCH,
      body: { workspaceId: ["ws_demo"], memberId: "member_ayse", role: "admin" },
      cookie: "serai_workspace_id=ws_demo",
      error: "Workspace scope must be a string."
    },
    {
      label: "DELETE",
      handler: DELETE,
      body: { workspaceId: "ws_demo", projectId: { id: "proj_serai" }, memberId: "member_ayse" },
      cookie: "serai_workspace_id=ws_demo; serai_project_id=proj_serai",
      error: "Project scope must be a string."
    }
  ])("$label refuses a non-string body scope with 400 ($error) before any backend work", async ({ handler, body, cookie, error }) => {
    const getDbClient = vi.spyOn(dbModule, "getDbClient");

    const response = await handler(request(body, cookie ? { cookie } : {}));

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toEqual({ error });
    expect(getDbClient).not.toHaveBeenCalled();
  });

  it.each([
    {
      handler: POST,
      body: {
        workspaceId: "00000000-0000-4000-8000-000000000001",
        projectId: "00000000-0000-4000-8000-000000000002",
        inviteEmail: " NEW-EDITOR@EXAMPLE.INVALID ",
        role: "editor"
      },
      rpcName: "invite_workspace_member_with_receipt",
      rpcArgs: {
        target_workspace_id: "00000000-0000-4000-8000-000000000001",
        target_project_id: "00000000-0000-4000-8000-000000000002",
        target_user_id: null,
        target_invite_email: "new-editor@example.invalid",
        target_role: "editor",
        target_seat_template_key: null
      }
    },
    {
      handler: PATCH,
      body: {
        workspaceId: "00000000-0000-4000-8000-000000000001",
        projectId: "00000000-0000-4000-8000-000000000002",
        memberId: "00000000-0000-4000-8000-000000000777",
        role: "operator"
      },
      rpcName: "change_workspace_member_role_with_receipt",
      rpcArgs: {
        target_workspace_id: "00000000-0000-4000-8000-000000000001",
        target_project_id: "00000000-0000-4000-8000-000000000002",
        target_member_id: "00000000-0000-4000-8000-000000000777",
        target_role: "operator"
      }
    },
    {
      handler: DELETE,
      body: {
        workspaceId: "00000000-0000-4000-8000-000000000001",
        projectId: "00000000-0000-4000-8000-000000000002",
        memberId: "00000000-0000-4000-8000-000000000777",
        reason: "offboarded"
      },
      rpcName: "disable_workspace_member_with_receipt",
      rpcArgs: {
        target_workspace_id: "00000000-0000-4000-8000-000000000001",
        target_project_id: "00000000-0000-4000-8000-000000000002",
        target_member_id: "00000000-0000-4000-8000-000000000777",
        target_reason: "offboarded"
      }
    }
  ])("routes live $rpcName through the receipt-backed Supabase RPC", async ({ handler, body, rpcName, rpcArgs }) => {
    const rpc = vi.fn().mockResolvedValue({
      data: [{ receipt: { id: "00000000-0000-4000-8000-000000000888", tool_name: rpcName } }],
      error: null
    });
    vi.spyOn(dbModule, "getDbClient").mockResolvedValue({
      kind: "supabase",
      url: "https://example.supabase.co",
      client: liveClient({ rpc }) as any
    });
    vi.spyOn(dashboardDao, "getMembersDashboard").mockResolvedValue({
      kind: "ok",
      data: {
        source: "supabase",
        workspaceId: "00000000-0000-4000-8000-000000000001",
        projectId: "00000000-0000-4000-8000-000000000002",
        members: []
      }
    });

    const response = await handler(request(body));

    expect(response.status).toBe(200);
    expect(rpc).toHaveBeenCalledWith(rpcName, rpcArgs);
    await expect(response.json()).resolves.toMatchObject({
      data: { source: "supabase" },
      receipt: { id: "00000000-0000-4000-8000-000000000888" }
    });
  });

  it.each([
    {
      label: "POST",
      handler: POST,
      body: {
        workspaceId: "00000000-0000-4000-8000-000000000001",
        projectId: "00000000-0000-4000-8000-000000000002",
        inviteEmail: "new-editor@example.invalid",
        role: "editor"
      },
      expected: "Could not invite member."
    },
    {
      label: "PATCH",
      handler: PATCH,
      body: {
        workspaceId: "00000000-0000-4000-8000-000000000001",
        projectId: "00000000-0000-4000-8000-000000000002",
        memberId: "00000000-0000-4000-8000-000000000777",
        role: "operator"
      },
      expected: "Could not update member."
    },
    {
      label: "DELETE",
      handler: DELETE,
      body: {
        workspaceId: "00000000-0000-4000-8000-000000000001",
        projectId: "00000000-0000-4000-8000-000000000002",
        memberId: "00000000-0000-4000-8000-000000000777",
        reason: "offboarded"
      },
      expected: "Could not disable member."
    }
  ])("$label does not disclose live member RPC backend errors", async ({ handler, body, expected }) => {
    const raw = 'permission denied for function invite_workspace_member_with_receipt';
    const rpc = vi.fn().mockResolvedValue({
      data: null,
      error: { message: raw, code: "42501" }
    });
    const dashboard = vi.spyOn(dashboardDao, "getMembersDashboard");
    vi.spyOn(dbModule, "getDbClient").mockResolvedValue({
      kind: "supabase",
      url: "https://example.supabase.co",
      client: liveClient({ rpc }) as any
    });

    const response = await handler(request(body));

    expect(response.status).toBe(400);
    const payload = await response.json();
    expect(payload.error).toBe(expected);
    expect(JSON.stringify(payload)).not.toContain("invite_workspace_member_with_receipt");
    expect(JSON.stringify(payload)).not.toContain("42501");
    expect(dashboard).not.toHaveBeenCalled();
  });

  it.each([
    ["POST", POST],
    ["PATCH", PATCH],
    ["DELETE", DELETE]
  ] as const)("%s answers a null JSON body with 400 instead of throwing", async (method, handler) => {
    const response = await handler(
      new Request("http://localhost/api/members", {
        method,
        headers: { "content-type": "application/json" },
        body: "null"
      })
    );
    expect(response.status).toBe(400);
  });

  // Maintainer follow-up to the null-body fix: the other non-object JSON values, and fields whose
  // JSON type is not the string the handlers cast them to, must also end in the validation 400.
  const rawMemberRequest = (method: string, body: string): Request =>
    new Request("http://localhost/api/members", {
      method,
      headers: { "content-type": "application/json" },
      body
    });

  describe.each([
    ["POST", POST, "workspaceId and userId or inviteEmail are required."],
    ["PATCH", PATCH, "workspaceId and memberId are required."],
    ["DELETE", DELETE, "workspaceId and memberId are required."]
  ] as const)("%s body shape validation", (method, handler, expected) => {
    it.each(["null", "[]", "[{\"workspaceId\":\"ws_demo\"}]", "\"ws_demo\"", "7", "true"])(
      "answers the non-object JSON body %s with the required-fields 400",
      async (raw) => {
        const response = await handler(rawMemberRequest(method, raw));
        expect(response.status).toBe(400);
        await expect(response.json()).resolves.toEqual({ error: expected });
      }
    );

    // A present non-string scope is refused by the shared resolver, not read as absent.
    it.each([
      [{ workspaceId: 7 }, "Workspace scope must be a string."],
      [{ workspaceId: ["ws_demo"] }, "Workspace scope must be a string."],
      [{ workspaceId: DEMO_WORKSPACE_ID, projectId: { id: 1 } }, "Project scope must be a string."]
    ] as const)("answers the non-string scope %j with the fixed scope 400 instead of throwing", async (body, error) => {
      const response = await handler(rawMemberRequest(method, JSON.stringify(body)));
      expect(response.status).toBe(400);
      await expect(response.json()).resolves.toEqual({ error });
    });

    it.each([
      { workspaceId: DEMO_WORKSPACE_ID, userId: 7, inviteEmail: ["a@example.test"], memberId: 7 },
      { workspaceId: DEMO_WORKSPACE_ID, userId: {}, memberId: [] }
    ])("answers non-string fields %j with the required-fields 400 instead of throwing", async (body) => {
      const response = await handler(rawMemberRequest(method, JSON.stringify(body)));
      expect(response.status).toBe(400);
      const payload = await response.json();
      expect(payload).toEqual({ error: expected });
      expect(JSON.stringify(payload)).not.toContain("example.test");
    });
  });

  describe("live POST seat template resolution", () => {
    const workspaceId = "00000000-0000-4000-8000-000000000001";
    const projectId = "00000000-0000-4000-8000-000000000002";

    async function postLiveInvite(input: { body?: Partial<{ role: string; seatTemplateKey: string }>; seatTemplates?: Row[] }) {
      const rpc = vi.fn().mockResolvedValue({
        data: [{ receipt: { id: "00000000-0000-4000-8000-000000000888", tool_name: "invite_workspace_member_with_receipt" } }],
        error: null
      });
      vi.spyOn(dbModule, "getDbClient").mockResolvedValue({
        kind: "supabase",
        url: "https://example.supabase.co",
        client: liveClient({ rpc, seatTemplates: input.seatTemplates }) as any
      });
      vi.spyOn(dashboardDao, "getMembersDashboard").mockResolvedValue({
        kind: "ok",
        data: {
          source: "supabase",
          workspaceId,
          projectId,
          members: []
        }
      });

      const response = await POST(
        request({
          workspaceId,
          projectId,
          inviteEmail: "new-editor@example.invalid",
          role: "editor",
          ...input.body
        })
      );

      expect(response.status).toBe(200);
      return rpc;
    }

    it("clamps a live invite role above a workspace template's base role", async () => {
      const rpc = await postLiveInvite({
        body: { role: "admin", seatTemplateKey: "ops-seat" },
        seatTemplates: [
          {
            id: "tpl_ops",
            workspace_id: workspaceId,
            key: "ops-seat",
            label: "Ops Seat",
            base_role: "operator",
            status: "active"
          }
        ]
      });

      expect(rpc).toHaveBeenCalledWith("invite_workspace_member_with_receipt", {
        target_workspace_id: workspaceId,
        target_project_id: projectId,
        target_user_id: null,
        target_invite_email: "new-editor@example.invalid",
        target_role: "operator",
        target_seat_template_key: "ops-seat"
      });
    });

    it("keeps an explicit live invite role below a workspace template's base role", async () => {
      const rpc = await postLiveInvite({
        body: { role: "viewer", seatTemplateKey: "admin-seat" },
        seatTemplates: [
          {
            id: "tpl_admin",
            workspace_id: workspaceId,
            key: "admin-seat",
            label: "Admin Seat",
            base_role: "admin",
            status: "active"
          }
        ]
      });

      expect(rpc).toHaveBeenCalledWith("invite_workspace_member_with_receipt", {
        target_workspace_id: workspaceId,
        target_project_id: projectId,
        target_user_id: null,
        target_invite_email: "new-editor@example.invalid",
        target_role: "viewer",
        target_seat_template_key: "admin-seat"
      });
    });

    it("clamps a live invite role to a built-in system position's base role", async () => {
      const rpc = await postLiveInvite({
        body: { role: "admin", seatTemplateKey: "operator" }
      });

      expect(rpc).toHaveBeenCalledWith("invite_workspace_member_with_receipt", {
        target_workspace_id: workspaceId,
        target_project_id: projectId,
        target_user_id: null,
        target_invite_email: "new-editor@example.invalid",
        target_role: "operator",
        target_seat_template_key: "operator"
      });
    });

    it("finds a live workspace template by the label-style key it was created from", async () => {
      const rpc = await postLiveInvite({
        body: { role: "admin", seatTemplateKey: "Code Reviewer" },
        seatTemplates: [
          {
            id: "tpl_code_reviewer",
            workspace_id: workspaceId,
            key: "code-reviewer",
            label: "Code Reviewer",
            base_role: "operator",
            status: "active"
          }
        ]
      });

      expect(rpc).toHaveBeenCalledWith("invite_workspace_member_with_receipt", {
        target_workspace_id: workspaceId,
        target_project_id: projectId,
        target_user_id: null,
        target_invite_email: "new-editor@example.invalid",
        target_role: "operator",
        target_seat_template_key: "code-reviewer"
      });
    });

    it("passes an unknown live template key through without clamping the role", async () => {
      const rpc = await postLiveInvite({
        body: { role: "admin", seatTemplateKey: "missing-seat" }
      });

      expect(rpc).toHaveBeenCalledWith("invite_workspace_member_with_receipt", {
        target_workspace_id: workspaceId,
        target_project_id: projectId,
        target_user_id: null,
        target_invite_email: "new-editor@example.invalid",
        target_role: "admin",
        target_seat_template_key: "missing-seat"
      });
    });

    it("does not fall through to the invite RPC when live seat template lookup errors", async () => {
      const rpc = vi.fn().mockResolvedValue({
        data: [{ receipt: { id: "00000000-0000-4000-8000-000000000888", tool_name: "invite_workspace_member_with_receipt" } }],
        error: null
      });
      vi.spyOn(dbModule, "getDbClient").mockResolvedValue({
        kind: "supabase",
        url: "https://example.supabase.co",
        client: liveClient({
          rpc,
          tableErrors: {
            seat_templates: {
              code: "42P01",
              message: 'relation "public.seat_templates" does not exist'
            }
          }
        }) as any
      });
      const dashboard = vi.spyOn(dashboardDao, "getMembersDashboard");

      const response = await POST(
        request({
          workspaceId,
          projectId,
          inviteEmail: "new-editor@example.invalid",
          role: "admin",
          seatTemplateKey: "admin"
        })
      );

      expect(response.status).toBe(503);
      await expect(response.json()).resolves.toEqual({ error: "Could not resolve seat template." });
      expect(rpc).not.toHaveBeenCalled();
      expect(dashboard).not.toHaveBeenCalled();
    });

    it("keeps live invite behavior unchanged when no seat template key is provided", async () => {
      const rpc = await postLiveInvite({
        body: { role: "editor" }
      });

      expect(rpc).toHaveBeenCalledWith("invite_workspace_member_with_receipt", {
        target_workspace_id: workspaceId,
        target_project_id: projectId,
        target_user_id: null,
        target_invite_email: "new-editor@example.invalid",
        target_role: "editor",
        target_seat_template_key: null
      });
    });
  });

  it.each([
    {
      handler: POST,
      body: {
        inviteEmail: " NEW-EDITOR@EXAMPLE.INVALID ",
        role: "editor"
      },
      rpcName: "invite_workspace_member_with_receipt",
      rpcArgs: {
        target_workspace_id: "00000000-0000-4000-8000-000000000001",
        target_project_id: "00000000-0000-4000-8000-000000000002",
        target_user_id: null,
        target_invite_email: "new-editor@example.invalid",
        target_role: "editor",
        target_seat_template_key: null
      }
    },
    {
      handler: PATCH,
      body: {
        memberId: "00000000-0000-4000-8000-000000000777",
        role: "operator"
      },
      rpcName: "change_workspace_member_role_with_receipt",
      rpcArgs: {
        target_workspace_id: "00000000-0000-4000-8000-000000000001",
        target_project_id: "00000000-0000-4000-8000-000000000002",
        target_member_id: "00000000-0000-4000-8000-000000000777",
        target_role: "operator"
      }
    },
    {
      handler: DELETE,
      body: {
        memberId: "00000000-0000-4000-8000-000000000777",
        reason: "offboarded"
      },
      rpcName: "disable_workspace_member_with_receipt",
      rpcArgs: {
        target_workspace_id: "00000000-0000-4000-8000-000000000001",
        target_project_id: "00000000-0000-4000-8000-000000000002",
        target_member_id: "00000000-0000-4000-8000-000000000777",
        target_reason: "offboarded"
      }
    }
  ])("routes live $rpcName through the active request scope when the body omits scope", async ({ handler, body, rpcName, rpcArgs }) => {
    const rpc = vi.fn().mockResolvedValue({
      data: [{ receipt: { id: "00000000-0000-4000-8000-000000000888", tool_name: rpcName } }],
      error: null
    });
    vi.spyOn(dbModule, "getDbClient").mockResolvedValue({
      kind: "supabase",
      url: "https://example.supabase.co",
      client: liveClient({ rpc }) as any
    });
    vi.spyOn(dashboardDao, "getMembersDashboard").mockResolvedValue({
      kind: "ok",
      data: {
        source: "supabase",
        workspaceId: "00000000-0000-4000-8000-000000000001",
        projectId: "00000000-0000-4000-8000-000000000002",
        members: []
      }
    });

    const response = await handler(
      request(body, {
        cookie:
          "serai_workspace_id=00000000-0000-4000-8000-000000000001; serai_project_id=00000000-0000-4000-8000-000000000002"
      })
    );

    expect(response.status).toBe(200);
    expect(rpc).toHaveBeenCalledWith(rpcName, rpcArgs);
  });

  it("canonicalizes workspace and project aliases before calling live member RPCs", async () => {
    const rpc = vi.fn().mockResolvedValue({
      data: [{ receipt: { id: "00000000-0000-4000-8000-000000000888" } }],
      error: null
    });
    const dashboard = vi.spyOn(dashboardDao, "getMembersDashboard").mockResolvedValue({
      kind: "ok",
      data: {
        source: "supabase",
        workspaceId: "00000000-0000-4000-8000-000000000101",
        projectId: "00000000-0000-4000-8000-000000000202",
        members: []
      }
    });
    vi.spyOn(dbModule, "getDbClient").mockResolvedValue({
      kind: "supabase",
      url: "https://example.supabase.co",
      client: liveClient({
        rpc,
        workspaces: [
          {
            id: "00000000-0000-4000-8000-000000000101",
            owner_id: "00000000-0000-4000-8000-000000000001",
            slug: "operations",
            name: "Operations"
          }
        ],
        projects: [
          {
            id: "00000000-0000-4000-8000-000000000202",
            workspace_id: "00000000-0000-4000-8000-000000000101",
            owner_id: "00000000-0000-4000-8000-000000000001",
            slug: "member-admin",
            name: "Member Admin"
          }
        ]
      }) as any
    });

    const response = await POST(
      request(
        {
          inviteEmail: "new-editor@example.invalid",
          role: "editor"
        },
        { cookie: "serai_workspace_id=operations; serai_project_id=member-admin" }
      )
    );

    expect(response.status).toBe(200);
    expect(rpc).toHaveBeenCalledWith("invite_workspace_member_with_receipt", {
      target_workspace_id: "00000000-0000-4000-8000-000000000101",
      target_project_id: "00000000-0000-4000-8000-000000000202",
      target_user_id: null,
      target_invite_email: "new-editor@example.invalid",
      target_role: "editor",
      target_seat_template_key: null
    });
    expect(dashboard).toHaveBeenCalledWith({
      workspaceId: "00000000-0000-4000-8000-000000000101",
      projectId: "00000000-0000-4000-8000-000000000202"
    });
  });

  it("rejects a live project id that does not belong to the resolved workspace before RPC execution", async () => {
    const rpc = vi.fn();
    vi.spyOn(dbModule, "getDbClient").mockResolvedValue({
      kind: "supabase",
      url: "https://example.supabase.co",
      client: liveClient({
        rpc,
        workspaces: [
          {
            id: "00000000-0000-4000-8000-000000000101",
            owner_id: "00000000-0000-4000-8000-000000000001",
            slug: "operations",
            name: "Operations"
          }
        ],
        projects: [
          {
            id: "00000000-0000-4000-8000-000000000303",
            workspace_id: "00000000-0000-4000-8000-000000000999",
            owner_id: "00000000-0000-4000-8000-000000000001",
            slug: "external-project",
            name: "External Project"
          }
        ]
      }) as any
    });

    const response = await POST(
      request(
        {
          inviteEmail: "new-editor@example.invalid",
          role: "editor"
        },
        {
          cookie:
            "serai_workspace_id=operations; serai_project_id=00000000-0000-4000-8000-000000000303"
        }
      )
    );

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toEqual({ error: "Project not found." });
    expect(rpc).not.toHaveBeenCalled();
  });

  it("pins the database guard for member lifecycle project/workspace mismatches", () => {
    const migration = readFileSync(
      new URL("../../../supabase/migrations/20260528001200_member_lifecycle_project_scope_guard.sql", import.meta.url),
      "utf8"
    );

    expect(migration).toContain("create or replace function assert_member_lifecycle_project_scope");
    expect(migration).toMatch(/from projects[\s\S]*id = target_project_id[\s\S]*workspace_id = target_workspace_id/);
    expect(migration).toMatch(/ensure_web_receipt_actor[\s\S]*perform assert_member_lifecycle_project_scope/);
    expect(migration).toMatch(/insert_member_lifecycle_receipt[\s\S]*perform assert_member_lifecycle_project_scope/);
  });

  it("pins database-side receipt chain allocation for member lifecycle RPCs", () => {
    const migration = readFileSync(
      new URL("../../../supabase/migrations/20260528001300_sequence_member_lifecycle_receipts.sql", import.meta.url),
      "utf8"
    );

    expect(migration).toContain("create or replace function insert_member_lifecycle_receipt");
    expect(migration).toContain("pg_advisory_xact_lock");
    expect(migration).toMatch(/select prior\.receipt_hash, prior\.sequence[\s\S]*prior\.sequence is not null[\s\S]*order by prior\.sequence desc[\s\S]*for update/);
    expect(migration).toMatch(/next_sequence := coalesce\(previous_sequence, 0\) \+ 1/);
    expect(migration).toMatch(/previous_receipt_hash[\s\S]*receipt_hash[\s\S]*sequence/);
  });

  it("keeps member lifecycle requests bound to the active route scope in the client", () => {
    const clientSource = readFileSync(
      new URL("../app/app/workspace/members/members-client.tsx", import.meta.url),
      "utf8"
    );
    const pageSource = readFileSync(
      new URL("../app/app/workspace/members/page.tsx", import.meta.url),
      "utf8"
    );

    expect(clientSource).toContain("useEffect");
    expect(clientSource).not.toContain("workspaceId: data.workspaceId");
    expect(clientSource).not.toContain("projectId: data.projectId");
    expect(clientSource).toContain("const scope = useHubScope()");
    // Invite request body carries the email + role (whitespace-tolerant so re-indentation can't rot it).
    expect(clientSource).toMatch(/body: JSON\.stringify\(\{\s*inviteEmail: email,\s*role,/);
    expect(clientSource).toMatch(/body: JSON\.stringify\(\{\s*\.\.\.payload\s*\}\)/);
    expect(clientSource).toContain('hubKeys.dashboard(queryScope, "members")');
    expect(pageSource).toContain("return <MembersClient />");
  });

  // A144 / A142 role matrix. NOTHING here stubs actor-auth: the caller is a verified Supabase
  // session owner, the seat that owner holds comes from the seeded runtime dataset, and the real
  // `withWebMutationAuth` / `authorizeWebViewer` produce the verdict. Deleting
  // `memberMutationAuthError` from the route turns the denial cases red (verified locally by
  // commenting the call out), and the payload projection cases run against a real viewer seat.
  describe("member role matrix (real authorization wall)", () => {
    function sessionAs(ownerId: string | null, rpc = vi.fn()) {
      const seat = seatSessionClient({ ownerId, rpc });
      vi.spyOn(dbModule, "getDbClient").mockResolvedValue(seat.db);
      return seat;
    }

    function scopedRequest(body?: unknown) {
      return request(body, {
        cookie: `serai_workspace_id=${DEMO_WORKSPACE_ID}; serai_project_id=${DEMO_PROJECT_ID}`
      });
    }

    const mutationCases = [
      {
        label: "POST",
        handler: POST,
        body: { inviteEmail: "blocked@example.invalid", role: "editor" },
        rpcName: "invite_workspace_member_with_receipt"
      },
      {
        label: "PATCH",
        handler: PATCH,
        body: { memberId: "member_ayse", role: "operator" },
        rpcName: "change_workspace_member_role_with_receipt"
      },
      {
        label: "DELETE",
        handler: DELETE,
        body: { memberId: "member_ayse", reason: "blocked" },
        rpcName: "disable_workspace_member_with_receipt"
      }
    ] as const;

    it("the seeded dataset really carries the seats this matrix asserts on", () => {
      const seatFor = (userId: string) =>
        memberDataset.members.find(
          (member) => member.workspaceId === DEMO_WORKSPACE_ID && member.userId === userId
        );
      expect(seatFor(SEAT_OWNER_IDS.viewer)?.role).toBe("viewer");
      expect(seatFor(SEAT_OWNER_IDS.operator)?.role).toBe("operator");
      expect(seatFor(SEAT_OWNER_IDS.editor)?.role).toBe("editor");
      expect(seatFor(SEAT_OWNER_IDS.admin)?.role).toBe("admin");
      expect(
        memberDataset.workspaces.find((workspace) => workspace.id === DEMO_WORKSPACE_ID)?.ownerId
      ).toBe(SEAT_OWNER_IDS.owner);
      expect(seatFor(NON_MEMBER_OWNER_ID)).toBeUndefined();
    });

    it.each(mutationCases)(
      "$label rejects a real read-only viewer seat before any member mutation work",
      async ({ handler, body }) => {
        const seat = sessionAs(SEAT_OWNER_IDS.viewer);
        const dashboard = vi.spyOn(dashboardDao, "getMembersDashboard");

        const response = await handler(scopedRequest(body));

        expect(response.status).toBe(403);
        await expect(response.json()).resolves.toEqual({
          error: "This action requires a write-capable role."
        });
        expect(dashboard).not.toHaveBeenCalled();
        expect(seat.rpc).not.toHaveBeenCalled();
      }
    );

    it.each(mutationCases)(
      "$label rejects a real read-only operator seat before any member mutation work",
      async ({ handler, body }) => {
        const seat = sessionAs(SEAT_OWNER_IDS.operator);
        const dashboard = vi.spyOn(dashboardDao, "getMembersDashboard");

        const response = await handler(scopedRequest(body));

        expect(response.status).toBe(403);
        await expect(response.json()).resolves.toEqual({
          error: "This action requires a write-capable role."
        });
        expect(dashboard).not.toHaveBeenCalled();
        expect(seat.rpc).not.toHaveBeenCalled();
      }
    );

    it.each(mutationCases)(
      "$label rejects an authenticated non-member with the membership denial",
      async ({ handler, body }) => {
        const seat = sessionAs(NON_MEMBER_OWNER_ID);
        const dashboard = vi.spyOn(dashboardDao, "getMembersDashboard");

        const response = await handler(scopedRequest(body));

        expect(response.status).toBe(403);
        await expect(response.json()).resolves.toEqual({
          error: "You do not have access to this workspace."
        });
        expect(dashboard).not.toHaveBeenCalled();
        expect(seat.rpc).not.toHaveBeenCalled();
      }
    );

    it.each(mutationCases)(
      "$label rejects an unauthenticated caller with 401 before any member mutation work",
      async ({ handler, body }) => {
        const seat = sessionAs(null);
        const dashboard = vi.spyOn(dashboardDao, "getMembersDashboard");

        const response = await handler(scopedRequest(body));

        expect(response.status).toBe(401);
        await expect(response.json()).resolves.toEqual({ error: "Authentication required." });
        expect(dashboard).not.toHaveBeenCalled();
        expect(seat.rpc).not.toHaveBeenCalled();
      }
    );

    it.each(
      mutationCases.flatMap((mutation) =>
        (["owner", "admin", "editor"] as const).map((role) => ({ ...mutation, role }))
      )
    )("$label admits a real write-capable $role seat through the wall", async ({ handler, body, rpcName, role }) => {
      const rpc = vi.fn().mockResolvedValue({
        data: [{ receipt: { id: "00000000-0000-4000-8000-000000000888", tool_name: rpcName } }],
        error: null
      });
      const seat = sessionAs(SEAT_OWNER_IDS[role], rpc);
      vi.spyOn(dashboardDao, "getMembersDashboard").mockResolvedValue({
        kind: "ok",
        data: {
          source: "supabase",
          workspaceId: DEMO_WORKSPACE_ID,
          projectId: DEMO_PROJECT_ID,
          members: []
        }
      });

      const response = await handler(scopedRequest(body));

      expect(response.status).toBe(200);
      expect(seat.rpc).toHaveBeenCalledWith(rpcName, expect.objectContaining({
        target_workspace_id: DEMO_WORKSPACE_ID,
        target_project_id: DEMO_PROJECT_ID
      }));
      await expect(response.json()).resolves.toMatchObject({
        receipt: { id: "00000000-0000-4000-8000-000000000888" }
      });
    });

    it.each([
      ["owner", SEAT_OWNER_IDS.owner, true],
      ["admin", SEAT_OWNER_IDS.admin, true],
      ["editor", SEAT_OWNER_IDS.editor, true],
      ["operator", SEAT_OWNER_IDS.operator, true],
      ["viewer", SEAT_OWNER_IDS.viewer, false]
    ] as const)(
      "GET member identity fields are role-projected for a real %s seat",
      async (_role, ownerId, exposesIdentity) => {
        sessionAs(ownerId);
        vi.spyOn(dashboardDao, "getMembersDashboard").mockResolvedValue({
          kind: "ok",
          data: {
            source: "supabase",
            workspaceId: DEMO_WORKSPACE_ID,
            projectId: DEMO_PROJECT_ID,
            members: [{
              id: "member_sensitive",
              userId: "user_sensitive",
              inviteEmail: "pending@example.invalid",
              role: "editor",
              status: "invited",
              seatTemplateKey: "editor",
              seatTemplateLabel: "Editor",
              createdAt: "2026-05-20T12:00:00.000Z"
            }]
          }
        });

        const response = await GET(scopedRequest());

        expect(response.status).toBe(200);
        const payload = await response.json();
        const member = payload.data.members[0];
        expect(Object.hasOwn(member, "userId")).toBe(exposesIdentity);
        expect(Object.hasOwn(member, "inviteEmail")).toBe(exposesIdentity);
        // Belt and braces: the redacted fields must not survive anywhere in the viewer payload.
        expect(JSON.stringify(payload).includes("pending@example.invalid")).toBe(exposesIdentity);
        expect(JSON.stringify(payload).includes("user_sensitive")).toBe(exposesIdentity);
        expect(member).toMatchObject({
          id: "member_sensitive",
          role: "editor",
          status: "invited",
          seatTemplateKey: "editor",
          seatTemplateLabel: "Editor",
          createdAt: "2026-05-20T12:00:00.000Z"
        });
      }
    );

    it("GET refuses an authenticated non-member with 403 and loads no dashboard", async () => {
      sessionAs(NON_MEMBER_OWNER_ID);
      const dashboard = vi.spyOn(dashboardDao, "getMembersDashboard");

      const response = await GET(scopedRequest());

      expect(response.status).toBe(403);
      await expect(response.json()).resolves.toEqual({
        error: "You do not have access to this workspace."
      });
      expect(dashboard).not.toHaveBeenCalled();
    });
  });
});
