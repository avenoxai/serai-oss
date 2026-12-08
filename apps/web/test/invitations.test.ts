import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createDemoDataset, InMemoryHubStore } from "@serai/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { POST as claimAgent } from "../app/api/agents/claim/route";
import { GET as listInvitations, POST as mintInvitation } from "../app/api/invitations/route";
import { DELETE as revokeInvitation } from "../app/api/invitations/[id]/route";
import { __resetClaimRateLimiterForTesting } from "../lib/claim-rate-limiter";
import * as dbModule from "../lib/db";
import * as runtimeModule from "../lib/runtime-store";

function invitationRequest(body: unknown): Request {
  return new Request("http://localhost/api/invitations", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body)
  });
}

// The demo workspace/project as the user-bound (RLS) client sees them. WEB-1b: the invitation
// routes resolve the caller's scope through this client before the service-role store hydrates.
const RLS_ROWS: Record<string, Array<Record<string, unknown>>> = {
  workspaces: [{ id: "ws_demo", owner_id: "user_avenox", slug: "northwind", name: "Northwind", created_at: "2026-05-25T00:00:00.000Z" }],
  projects: [{ id: "proj_serai", workspace_id: "ws_demo", owner_id: "user_avenox", slug: "serai", name: "Serai", created_at: "2026-05-25T00:00:00.000Z" }]
};

function rlsFrom(table: string) {
  const filters: Array<[string, unknown]> = [];
  const builder = {
    select: () => builder,
    eq: (column: string, value: unknown) => {
      filters.push([column, value]);
      return builder;
    },
    order: () => builder,
    limit: () => builder,
    maybeSingle: async () => ({
      data: (RLS_ROWS[table] ?? []).find((row) => filters.every(([column, value]) => row[column] === value)) ?? null,
      error: null
    })
  };
  return builder;
}

function supabaseDb(userId: string | null) {
  return {
    kind: "supabase" as const,
    url: "https://example.supabase.co",
    client: {
      auth: {
        getUser: vi.fn().mockResolvedValue(userId
          ? { data: { user: { id: userId, email: `${userId}@example.com` } }, error: null }
          : { data: { user: null }, error: { message: "no session" } })
      },
      from: rlsFrom
    }
  } as any;
}

// Open-product precondition: this suite pins the invitation route's seat gate. The access flag
// fails safe to "closed" when unset, which would deny at the actor wall with the launch message
// before the write-capability check could be reached.
beforeEach(() => {
  vi.stubEnv("SERAI_ACCESS_MODE", "open");
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("/api/invitations authorization", () => {
  it.each([
    [
      "list",
      () => listInvitations(new Request("http://localhost/api/invitations?workspaceId=ws_demo"))
    ],
    [
      "mint",
      () => mintInvitation(invitationRequest({ workspaceId: "ws_demo", seatRole: "viewer" }))
    ],
    [
      "revoke",
      () => revokeInvitation(
        new Request("http://localhost/api/invitations/invitation_1?workspaceId=ws_demo", { method: "DELETE" }),
        { params: Promise.resolve({ id: "invitation_1" }) }
      )
    ]
  ])("denies a closed-beta stranger before runtime-store hydration on %s", async (_label, invoke) => {
    vi.stubEnv("SERAI_ACCESS_MODE", "closed");
    vi.stubEnv("SERAI_ACCESS_ALLOWLIST", "operator@serai.run");
    vi.spyOn(dbModule, "getDbClient").mockResolvedValue(supabaseDb("stranger"));
    const load = vi.spyOn(runtimeModule, "loadRuntimeStore").mockRejectedValue(
      new Error("closed-mode invitation request hydrated tenant state")
    );

    const response = await invoke();

    expect(response.status).toBe(403);
    await expect(response.json()).resolves.toMatchObject({
      error: expect.stringMatching(/private beta/i)
    });
    expect(load).not.toHaveBeenCalled();
  });

  it("returns 401 before an unauthenticated caller can mint", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    vi.spyOn(dbModule, "getDbClient").mockResolvedValue(supabaseDb(null));
    vi.spyOn(runtimeModule, "loadRuntimeStore").mockResolvedValue(store as any);

    const response = await mintInvitation(invitationRequest({ workspaceId: "ws_demo", seatRole: "viewer" }));
    expect(response.status).toBe(401);
    await expect(response.json()).resolves.toEqual({ error: "Authentication required." });
    expect(store.snapshot().joinInvitations).toEqual([]);
  });

  it("returns 403 for a viewer and never reaches the mint capability", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    vi.spyOn(dbModule, "getDbClient").mockResolvedValue(supabaseDb("user_reader"));
    vi.spyOn(runtimeModule, "loadRuntimeStore").mockResolvedValue(store as any);

    const response = await mintInvitation(invitationRequest({ workspaceId: "ws_demo", seatRole: "viewer" }));
    expect(response.status).toBe(403);
    expect((await response.json()).error).toMatch(/write-capable role/i);
    expect(store.snapshot().joinInvitations).toEqual([]);
  });

  it("lets an owner mint and returns plaintext once without exposing its hash", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    vi.spyOn(dbModule, "getDbClient").mockResolvedValue(supabaseDb("user_avenox"));
    vi.spyOn(runtimeModule, "loadRuntimeStore").mockResolvedValue(store as any);

    const response = await mintInvitation(invitationRequest({
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      seatRole: "operator",
      ttlMinutes: 30
    }));
    expect(response.status).toBe(201);
    const payload = await response.json();
    expect(payload.data.invitation).toMatchObject({
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      seatRole: "operator",
      code: expect.stringMatching(/^SERAI-JOIN-/)
    });
    expect(JSON.stringify(payload)).not.toContain("codeHash");
  });

  it("also applies the owner/admin wall to list", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    vi.spyOn(dbModule, "getDbClient").mockResolvedValue(supabaseDb("user_reader"));
    vi.spyOn(runtimeModule, "loadRuntimeStore").mockResolvedValue(store as any);
    const response = await listInvitations(new Request("http://localhost/api/invitations?workspaceId=ws_demo"));
    expect(response.status).toBe(403);
  });
});

// join_invitations.id is a uuid: on the Supabase store a non-uuid id reaches the revoke RPC, which Postgres
// refuses (22P02) and the route reported as the generic 500. The stub store fails any id it is handed.
describe("revoking an invitation with an id that is not a uuid", () => {
  const typeError = new Error('revoke_join_invitation failed: invalid input syntax for type uuid: "invitation_1"');

  function hostedStore() {
    const store = new InMemoryHubStore(createDemoDataset());
    const revoke = vi.spyOn(store, "revokeJoinInvitation").mockRejectedValue(typeError);
    vi.spyOn(dbModule, "getDbClient").mockResolvedValue(supabaseDb("user_avenox"));
    vi.spyOn(runtimeModule, "loadRuntimeStore").mockResolvedValue(store as any);
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    return revoke;
  }

  const revoke = (id: string) =>
    revokeInvitation(
      new Request(`http://localhost/api/invitations/probe?workspaceId=ws_demo`, { method: "DELETE" }),
      { params: Promise.resolve({ id }) }
    );

  it.each(["invitation_1", "x".repeat(300)])("answers 404 for %j without reaching the store", async (id) => {
    const store = hostedStore();

    const response = await revoke(id);

    expect({ status: response.status, code: (await response.json()).code }).toEqual({ status: 404, code: "invitation_not_found" });
    expect(store).not.toHaveBeenCalled();
  });

  // The non-uuid 404 must sit behind the session and owner/admin walls: a caller without them gets the
  // same 401 or 403 any other revoke gets, never the invitation-not-found answer.
  it.each([
    ["no session", null, 401, "Authentication required."],
    ["a viewer", "user_reader", 403, expect.stringMatching(/write-capable role/i)],
    ["an editor", "user_ayse", 403, "Join invitations require an owner or admin role."]
  ] as const)("answers a non-uuid id from a caller with %s with the wall, not the 404", async (_label, userId, status, error) => {
    const store = hostedStore();
    vi.spyOn(dbModule, "getDbClient").mockResolvedValue(supabaseDb(userId));

    const response = await revoke("not-a-uuid");

    expect({ status: response.status, body: await response.json() }).toEqual({ status, body: { error } });
    expect(store).not.toHaveBeenCalled();
  });

  it("keeps answering a well-formed uuid with the store verdict", async () => {
    const store = hostedStore();

    const response = await revoke("11111111-1111-4111-8111-111111111111");

    expect(store).toHaveBeenCalledTimes(1);
    expect(response.status).toBe(500);
  });
});

describe("agent claim explicit scope", () => {
  it("removes the oldest-workspace fallback and returns typed candidates", async () => {
    const rpc = vi.fn();
    const query = {
      select: vi.fn().mockReturnThis(),
      order: vi.fn().mockReturnThis(),
      limit: vi.fn().mockResolvedValue({
        data: [
          { id: "ws_alpha", name: "Alpha" },
          { id: "ws_beta", name: "Beta" }
        ],
        error: null
      })
    };
    vi.spyOn(dbModule, "getDbClient").mockResolvedValue({
      kind: "supabase",
      url: "https://example.supabase.co",
      client: {
        auth: { getUser: vi.fn().mockResolvedValue({ data: { user: { id: "user_test" } }, error: null }) },
        from: vi.fn().mockReturnValue(query),
        rpc
      }
    } as any);

    const response = await claimAgent(new Request("http://localhost/api/agents/claim", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ claimCode: "SERAI-AB23-CD45-EF67" })
    }));
    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toEqual({
      error: "workspaceId is required when invitationCode is not supplied.",
      code: "workspace_required",
      candidates: [
        { workspaceId: "ws_alpha", name: "Alpha" },
        { workspaceId: "ws_beta", name: "Beta" }
      ]
    });
    expect(rpc).not.toHaveBeenCalled();
    expect(query.select).toHaveBeenCalledWith("id, name, created_at");
  });

  it("pins the panel to send workspaceId on manual and automatic claims", () => {
    const appRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
    const source = readFileSync(resolve(appRoot, "components/panels/panel-connect-agent.tsx"), "utf8");
    expect(source).toContain("JSON.stringify({ claimCode: code, workspaceId");
    expect(source).toContain("JSON.stringify({ claimCode: trimmed, workspaceId })");
    expect(source).toContain("Target workspace");
    expect(source).toContain('fetch("/api/invitations"');
  });
});

describe("a non-string body projectId on invitation mint and agent claim", () => {
  beforeEach(() => {
    __resetClaimRateLimiterForTesting();
  });

  function claimDb() {
    const rpc = vi.fn().mockResolvedValue({ data: [{ agent_id: "agent_claimed", target_workspace_id: "ws_alpha" }], error: null });
    const query = {
      select: vi.fn().mockReturnThis(),
      order: vi.fn().mockReturnThis(),
      limit: vi.fn().mockResolvedValue({ data: [], error: null })
    };
    vi.spyOn(dbModule, "getDbClient").mockResolvedValue({
      kind: "supabase",
      url: "https://example.supabase.co",
      client: {
        auth: { getUser: vi.fn().mockResolvedValue({ data: { user: { id: "user_typed_scope" } }, error: null }) },
        from: vi.fn().mockReturnValue(query),
        rpc
      }
    } as any);
    return rpc;
  }

  const claim = (projectId: unknown) =>
    claimAgent(new Request("http://localhost/api/agents/claim", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ claimCode: "SERAI-AB23-CD45-EF67", workspaceId: "ws_alpha", projectId })
    }));

  // Read as absent, these values mint a workspace-level invitation (201) instead of one for the
  // named project.
  it.each([[7], [["proj_serai"]], [{ id: "proj_serai" }]])("mint refuses projectId %j with 400", async (projectId) => {
    const store = new InMemoryHubStore(createDemoDataset());
    vi.spyOn(dbModule, "getDbClient").mockResolvedValue(supabaseDb("user_avenox"));
    vi.spyOn(runtimeModule, "loadRuntimeStore").mockResolvedValue(store as any);

    const response = await mintInvitation(invitationRequest({ workspaceId: "ws_demo", projectId, seatRole: "operator" }));

    expect({ status: response.status, body: await response.json() }).toEqual({
      status: 400,
      body: { error: "Project scope must be a string." }
    });
    expect(store.snapshot().joinInvitations).toEqual([]);
  });

  it("mint still reads a null projectId as absent and mints a workspace-level invitation", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    vi.spyOn(dbModule, "getDbClient").mockResolvedValue(supabaseDb("user_avenox"));
    vi.spyOn(runtimeModule, "loadRuntimeStore").mockResolvedValue(store as any);

    const response = await mintInvitation(invitationRequest({ workspaceId: "ws_demo", projectId: null, seatRole: "operator" }));

    expect(response.status).toBe(201);
    const payload = await response.json();
    expect(payload.data.invitation.workspaceId).toBe("ws_demo");
    expect(payload.data.invitation.projectId).toBeUndefined();
  });

  // Read as absent, these values claim the agent with no target project (the workspace default)
  // instead of the named one.
  it.each([[7], [["proj_beta"]], [false]])("claim refuses projectId %j with 400 before the claim RPC", async (projectId) => {
    const rpc = claimDb();

    const response = await claim(projectId);

    expect({ status: response.status, body: await response.json() }).toEqual({
      status: 400,
      body: { error: "Project scope must be a string." }
    });
    expect(rpc).not.toHaveBeenCalled();
  });

  it("claim still reads a null projectId as absent", async () => {
    const rpc = claimDb();

    const response = await claim(null);

    expect(response.status).toBe(200);
    expect(rpc).toHaveBeenCalledWith("claim_agent", expect.objectContaining({
      p_target_workspace_id: "ws_alpha",
      p_target_project_id: null
    }));
  });
});
