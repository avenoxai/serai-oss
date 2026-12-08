import { createDemoDataset } from "@serai/core";
import type { NextRequest } from "next/server";
import type { DbClient } from "../lib/db";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  getRequestDbClient: vi.fn(),
  requireWebScope: vi.fn(),
  loadRuntimeStoreSnapshot: vi.fn(),
  getMembersDashboard: vi.fn(),
  listProjects: vi.fn(),
  listSkillDashboard: vi.fn()
}));

vi.mock("../lib/request-context", async () => {
  const actual = await vi.importActual<typeof import("../lib/request-context")>("../lib/request-context");
  return { ...actual, getRequestDbClient: mocks.getRequestDbClient };
});
vi.mock("../lib/scope-resolver", async () => {
  const actual = await vi.importActual<typeof import("../lib/scope-resolver")>("../lib/scope-resolver");
  return { ...actual, requireWebScope: mocks.requireWebScope };
});
vi.mock("../lib/runtime-store", async () => {
  const actual = await vi.importActual<typeof import("../lib/runtime-store")>("../lib/runtime-store");
  return { ...actual, loadRuntimeStoreSnapshot: mocks.loadRuntimeStoreSnapshot };
});
vi.mock("../lib/dao/dashboard", () => ({ getMembersDashboard: mocks.getMembersDashboard }));
vi.mock("../lib/dao/projects", () => ({
  createProject: vi.fn(),
  listProjects: mocks.listProjects
}));
vi.mock("../lib/dao/skills", () => ({
  SKILL_DASHBOARD_ROW_LIMIT: 500,
  listSkillDashboard: mocks.listSkillDashboard
}));

const { GET: getMembers } = await import("../app/api/members/route");
const { GET: getProjects } = await import("../app/api/projects/route");
const { GET: getSkills } = await import("../app/api/skills/route");

const WORKSPACE_ID = "ws_demo";
const PROJECT_ID = "proj_serai";
const dataset = createDemoDataset();

function supabaseDb(userId: string | null): DbClient {
  return {
    kind: "supabase",
    url: "https://example.supabase.co",
    client: {
      auth: {
        getUser: async () => userId
          ? { data: { user: { id: userId } }, error: null }
          : { data: { user: null }, error: { message: "no session" } }
      }
    }
  } as unknown as DbClient;
}

function request(path: string): NextRequest {
  return new Request(`http://localhost${path}`, {
    headers: { cookie: `serai_workspace_id=${WORKSPACE_ID}; serai_project_id=${PROJECT_ID}` }
  }) as NextRequest;
}

function sessionAs(userId: string | null) {
  mocks.getRequestDbClient.mockResolvedValue(supabaseDb(userId));
}

// The fourth element is the DAO the route must not reach before the wall clears; the fifth
// pins the scope the DAO is actually called with once the wall clears, so a route can never
// authorize one scope and then read another.
const routes = [
  [
    "members",
    "/api/members",
    getMembers,
    mocks.getMembersDashboard,
    { workspaceId: WORKSPACE_ID, projectId: PROJECT_ID }
  ],
  [
    "projects",
    "/api/projects",
    getProjects,
    mocks.listProjects,
    { workspaceId: WORKSPACE_ID, limit: 200 }
  ],
  [
    "skills",
    "/api/skills",
    getSkills,
    mocks.listSkillDashboard,
    { workspaceId: WORKSPACE_ID, projectId: PROJECT_ID }
  ]
] as const;

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubEnv("SERAI_ACCESS_MODE", "open");
  mocks.requireWebScope.mockResolvedValue({
    source: "supabase",
    workspaceId: WORKSPACE_ID,
    projectId: PROJECT_ID
  });
  mocks.loadRuntimeStoreSnapshot.mockResolvedValue({ snapshot: () => dataset });
  mocks.getMembersDashboard.mockResolvedValue({
    kind: "ok",
    data: { source: "supabase", workspaceId: WORKSPACE_ID, projectId: PROJECT_ID, members: [] }
  });
  mocks.listProjects.mockResolvedValue({ kind: "ok", data: [] });
  mocks.listSkillDashboard.mockResolvedValue({
    kind: "ok",
    data: {
      skills: [],
      forgeClusters: [],
      skillImprovements: [],
      skillImprovementInbox: [],
      curationActions: []
    }
  });
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("top-level API membership walls", () => {
  it.each(routes)("GET /api/%s returns 401 before loading its DAO without a session", async (_name, path, get, dao) => {
    sessionAs(null);

    const response = await get(request(path));

    expect(response.status).toBe(401);
    expect(dao).not.toHaveBeenCalled();
  });

  it.each(routes)("GET /api/%s returns 403 before loading its DAO for a non-member", async (_name, path, get, dao) => {
    sessionAs("user_ghost_not_a_member");

    const response = await get(request(path));

    expect(response.status).toBe(403);
    expect(dao).not.toHaveBeenCalled();
  });

  it.each(routes)("GET /api/%s returns 200 for a workspace member", async (_name, path, get, dao, daoScope) => {
    sessionAs("user_reader");

    const response = await get(request(path));

    expect(response.status).toBe(200);
    expect(dao).toHaveBeenCalledOnce();
    expect(dao).toHaveBeenCalledWith(daoScope);
  });

  it("GET /api/projects authorizes on workspace membership, not the request's project cookie", async () => {
    sessionAs("user_reader");

    const response = await getProjects(request("/api/projects"));

    expect(response.status).toBe(200);
    // A stale/foreign project cookie must not reach scope resolution: the picker is the way
    // out of a bad project selection, so it resolves the workspace with projectId: null.
    expect(mocks.requireWebScope).toHaveBeenCalledWith(expect.anything(), {
      workspaceId: WORKSPACE_ID,
      projectId: null
    });
  });
});
