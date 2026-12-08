import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { InMemoryHubStore, createDemoDataset } from "@serai/core";
import type { NextRequest } from "next/server";

// WEB-1b (review F2 of wave-vq-0924 Q2-sec). Six handlers ran only the workspace-free session wall
// (authorizeWebSession) and then hydrated the service-role runtime store for a workspace the caller
// named in the query, body or path: any allowlisted beta user could make the hub load a tenant they
// do not belong to, and time it. Each must now resolve the caller's own scope through the RLS-bound
// resolver first, and hydrate only that.

const mocks = vi.hoisted(() => ({
  getRequestDbClient: vi.fn(),
  getDbClient: vi.fn(),
  loadRuntimeStore: vi.fn(),
  loadRuntimeStoreSnapshot: vi.fn()
}));

vi.mock("../lib/request-context", async (importOriginal) => ({
  ...await importOriginal<typeof import("../lib/request-context")>(),
  getRequestDbClient: mocks.getRequestDbClient
}));

vi.mock("../lib/db", async (importOriginal) => ({
  ...await importOriginal<typeof import("../lib/db")>(),
  getDbClient: mocks.getDbClient
}));

vi.mock("../lib/runtime-store", async (importOriginal) => ({
  ...await importOriginal<typeof import("../lib/runtime-store")>(),
  loadRuntimeStore: mocks.loadRuntimeStore,
  loadRuntimeStoreSnapshot: mocks.loadRuntimeStoreSnapshot
}));

import { GET as listInvitations, POST as mintInvitation } from "../app/api/invitations/route";
import { DELETE as revokeInvitation } from "../app/api/invitations/[id]/route";
import { GET as listAgents } from "../app/api/agents/route";
import { GET as getWorkspace, PATCH as patchWorkspace } from "../app/api/workspaces/[workspaceId]/route";

type Row = Record<string, unknown>;

// What RLS lets user_avenox see. The foreign workspace exists, but not for this caller.
const FOREIGN_WORKSPACE = "11111111-1111-4111-8111-111111111111";
const VISIBLE: Record<string, Row[]> = {
  workspaces: [{ id: "ws_demo", owner_id: "user_avenox", slug: "northwind", name: "Northwind", created_at: "2026-05-25T00:00:00.000Z" }],
  projects: [{ id: "proj_serai", workspace_id: "ws_demo", owner_id: "user_avenox", slug: "serai", name: "Serai", created_at: "2026-05-25T00:00:00.000Z" }],
  workspace_members: [{ workspace_id: "ws_demo", user_id: "user_avenox", status: "active", created_at: "2026-05-25T00:00:00.000Z" }],
  agent_enrollments: []
};

function rlsClient(events: string[]) {
  const query = (table: string) => {
    const filters: Array<[string, unknown]> = [];
    const rows = () => (VISIBLE[table] ?? []).filter((row) => filters.every(([column, value]) => row[column] === value));
    const builder = {
      select: () => builder,
      eq: (column: string, value: unknown) => {
        filters.push([column, value]);
        return builder;
      },
      neq: () => builder,
      in: () => builder,
      order: () => builder,
      limit: () => builder,
      range: async () => ({ data: rows(), error: null }),
      maybeSingle: async () => ({ data: rows()[0] ?? null, error: null }),
      then: <T>(onFulfilled: (value: { data: Row[]; error: null }) => T) => Promise.resolve({ data: rows(), error: null }).then(onFulfilled)
    };
    return builder;
  };
  return {
    kind: "supabase" as const,
    url: "https://example.supabase.co",
    client: {
      auth: {
        getUser: vi.fn(async () => {
          events.push("session");
          return { data: { user: { id: "user_avenox", email: "operator@serai.run", user_metadata: {} } }, error: null };
        })
      },
      from: vi.fn((table: string) => {
        events.push(`scope:${table}`);
        return query(table);
      }),
      rpc: vi.fn(() => {
        throw new Error("the wall test reached an RPC");
      })
    }
  };
}

function jsonRequest(url: string, method: string, body?: unknown): NextRequest {
  return new Request(url, {
    method,
    headers: body === undefined ? undefined : { "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body)
  }) as NextRequest;
}

describe("session-only handlers resolve the caller's scope before hydrating (WEB-1b)", () => {
  let events: string[];

  beforeEach(() => {
    vi.clearAllMocks();
    events = [];
    vi.stubEnv("SERAI_ACCESS_MODE", "open");
    const db = rlsClient(events);
    mocks.getRequestDbClient.mockResolvedValue(db);
    mocks.getDbClient.mockResolvedValue(db);
    const hydrate = async () => {
      events.push("hydrate");
      return new InMemoryHubStore(createDemoDataset());
    };
    mocks.loadRuntimeStore.mockImplementation(hydrate);
    mocks.loadRuntimeStoreSnapshot.mockImplementation(hydrate);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it.each([
    ["GET /api/invitations", () => listInvitations(jsonRequest(`http://localhost/api/invitations?workspaceId=${FOREIGN_WORKSPACE}`, "GET"))],
    ["POST /api/invitations", () => mintInvitation(jsonRequest("http://localhost/api/invitations", "POST", { workspaceId: FOREIGN_WORKSPACE, seatRole: "viewer" }))],
    [
      "DELETE /api/invitations/[id]",
      () => revokeInvitation(
        jsonRequest(`http://localhost/api/invitations/invitation_1?workspaceId=${FOREIGN_WORKSPACE}`, "DELETE"),
        { params: Promise.resolve({ id: "invitation_1" }) }
      )
    ],
    ["GET /api/agents", () => listAgents(new Request(`http://localhost/api/agents?workspaceId=${FOREIGN_WORKSPACE}`))],
    [
      "GET /api/workspaces/[workspaceId]",
      () => getWorkspace(jsonRequest(`http://localhost/api/workspaces/${FOREIGN_WORKSPACE}`, "GET"), { params: Promise.resolve({ workspaceId: FOREIGN_WORKSPACE }) })
    ],
    [
      "PATCH /api/workspaces/[workspaceId] (gardener)",
      () => patchWorkspace(
        jsonRequest(`http://localhost/api/workspaces/${FOREIGN_WORKSPACE}`, "PATCH", { gardener: { enabled: true, intervalHours: 24, maxRecommendations: 5, repairAdapter: "codex" } }),
        { params: Promise.resolve({ workspaceId: FOREIGN_WORKSPACE }) }
      )
    ]
  ])("%s refuses a workspace the caller cannot see without hydrating it", async (_label, invoke) => {
    const response = await invoke();

    expect(response.status).toBe(403);
    await expect(response.json()).resolves.toMatchObject({ error: "Workspace not found." });
    expect(mocks.loadRuntimeStore).not.toHaveBeenCalled();
    expect(mocks.loadRuntimeStoreSnapshot).not.toHaveBeenCalled();
  });

  it("mints for a member, hydrating only the resolved canonical scope after the scope lookup", async () => {
    const response = await mintInvitation(jsonRequest("http://localhost/api/invitations", "POST", {
      workspaceId: "northwind",
      projectId: "serai",
      seatRole: "viewer"
    }));

    expect(response.status).toBe(201);
    // Content and current principal authority each load only the already-resolved scope.
    expect(mocks.loadRuntimeStore).toHaveBeenCalledTimes(2);
    expect(mocks.loadRuntimeStore.mock.calls.map(([scope]) => scope)).toEqual([
      { workspaceId: "ws_demo", projectId: "proj_serai" },
      { workspaceId: "ws_demo", projectId: "proj_serai" }
    ]);
    expect(mocks.loadRuntimeStore.mock.calls[1]![1]).toEqual({ sections: ["kernel", "resourceAudience"] });
    const payload = (await response.json()) as { data: { invitation: { workspaceId: string; projectId?: string } } };
    expect(payload.data.invitation).toMatchObject({ workspaceId: "ws_demo", projectId: "proj_serai" });
    expect(events.indexOf("scope:workspaces")).toBeGreaterThanOrEqual(0);
    expect(events.indexOf("scope:workspaces")).toBeLessThan(events.indexOf("hydrate"));
  });

  it("keeps a workspace-level invitation workspace-level (no default project is invented)", async () => {
    const response = await listInvitations(jsonRequest("http://localhost/api/invitations?workspaceId=ws_demo", "GET"));

    expect(response.status).toBe(200);
    expect(mocks.loadRuntimeStore.mock.calls[0]![0]).toEqual({ workspaceId: "ws_demo", projectId: undefined });
  });
});
