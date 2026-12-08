import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// Regression coverage for the listProjects error-disclosure leak: on a backend (PostgREST)
// fault of the `projects` SELECT, listProjects used to return result.error.message verbatim.
// The dashboards/projects route surfaces that through dashboardResultJson, which echoes the
// message to the client with NO allowlist (unlike the detail route's projectErrorResponse) —
// leaking raw relation/permission/schema internals. The DAO must curate at the source, mirroring
// backendScopeError() in scope-resolver.ts (which the Jun-20 sanitization sweep already applied to
// the scope-resolution path but not to this sibling query-error path).

const mocks = vi.hoisted(() => ({
  getRequestDbClient: vi.fn(),
  resolveWebScope: vi.fn(),
  authorizeWebSession: vi.fn()
}));

vi.mock("../lib/request-context", () => ({ getRequestDbClient: mocks.getRequestDbClient }));
vi.mock("../lib/scope-resolver", () => ({ resolveWebScope: mocks.resolveWebScope }));
vi.mock("../lib/actor-auth", async (importOriginal) => ({
  ...await importOriginal<typeof import("../lib/actor-auth")>(),
  authorizeWebSession: mocks.authorizeWebSession
}));

import { GET as getProject, PATCH as patchProject } from "../app/api/projects/[projectId]/route";
import { listProjects } from "../lib/dao/projects";

// A minimal chainable Supabase query that terminates in a thenable resolving to {data,error}.
// listProjects awaits .from("projects").select().eq().order().limit() directly.
function projectsClient(result: { data: unknown; error: { message: string } | null }) {
  const query = {
    select: () => query,
    eq: () => query,
    order: () => query,
    limit: () => query,
    then: <T>(onFulfilled: (value: typeof result) => T) => Promise.resolve(result).then(onFulfilled)
  };
  return { from: () => query };
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.authorizeWebSession.mockResolvedValue("user_1");
  // Scope resolves cleanly so control reaches the projects SELECT (the path under test).
  mocks.resolveWebScope.mockResolvedValue({ source: "supabase", workspaceId: "ws_user", projectId: "proj_user" });
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("listProjects backend-error sanitization", () => {
  it("returns a curated message and logs the raw fault instead of echoing it to the client", async () => {
    const raw = 'relation "public.projects" does not exist';
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => undefined);
    mocks.getRequestDbClient.mockResolvedValue({
      kind: "supabase",
      client: projectsClient({ data: null, error: { message: raw } })
    });

    const result = await listProjects({ workspaceId: "ws_user" });

    expect(result.kind).toBe("error");
    if (result.kind !== "error") return;
    // The raw PostgREST string never reaches the caller (and thus never the client via the envelope).
    expect(result.message).toBe("Could not load projects.");
    expect(result.message).not.toContain("relation");
    expect(result.message).not.toContain("public.projects");
    // The detail is preserved server-side for debugging.
    expect(consoleError).toHaveBeenCalledWith("[projects.list] query failed", { name: "object", message: raw });
  });

  it("also curates a permission-denied fault (no table/role internals leak)", async () => {
    const raw = "permission denied for table public.projects";
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    mocks.getRequestDbClient.mockResolvedValue({
      kind: "supabase",
      client: projectsClient({ data: null, error: { message: raw } })
    });

    const result = await listProjects({ workspaceId: "ws_user" });

    expect(result.kind).toBe("error");
    if (result.kind !== "error") return;
    expect(result.message).toBe("Could not load projects.");
    expect(result.message).not.toContain("permission denied");
  });

  it("still returns ok-mapped rows on a successful query (fix preserves the happy path)", async () => {
    mocks.getRequestDbClient.mockResolvedValue({
      kind: "supabase",
      client: projectsClient({
        data: [
          {
            id: "proj_user",
            workspace_id: "ws_user",
            owner_id: "user_1",
            slug: "default",
            name: "Default Project",
            created_at: "2026-06-01T00:00:00.000Z"
          }
        ],
        error: null
      })
    });

    const result = await listProjects({ workspaceId: "ws_user" });

    expect(result.kind).toBe("ok");
    if (result.kind !== "ok") return;
    expect(result.data).toEqual([
      {
        id: "proj_user",
        workspaceId: "ws_user",
        ownerId: "user_1",
        slug: "default",
        name: "Default Project",
        createdAt: "2026-06-01T00:00:00.000Z"
      }
    ]);
  });
});

// GET/PATCH /api/projects/[projectId] read ?workspaceId= (or the scope cookie) and resolve it before
// touching the table. A workspace the caller cannot see comes back from the resolver as
// "Workspace not found." with no status of its own; every route that goes through requireWebScope
// answers that 403, but the detail route's error mapper did not know the message and reported 500.
describe("project detail route: a workspace the caller cannot see", () => {
  const PROJECT_ID = "6f1c2d3e-4a5b-4c6d-8e7f-0a1b2c3d4e5f";

  function liveWithUnknownWorkspace() {
    const from = vi.fn();
    mocks.getRequestDbClient.mockResolvedValue({ kind: "supabase", client: { from } });
    mocks.resolveWebScope.mockResolvedValue({ error: "Workspace not found." });
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    return from;
  }

  it("GET answers 403 and reads no project", async () => {
    const from = liveWithUnknownWorkspace();

    const response = await getProject(
      new Request(`http://localhost/api/projects/${PROJECT_ID}?workspaceId=ws_other`),
      { params: Promise.resolve({ projectId: PROJECT_ID }) }
    );

    expect(response.status).toBe(403);
    await expect(response.json()).resolves.toEqual({ error: "Workspace not found." });
    expect(from).not.toHaveBeenCalled();
  });

  it("PATCH answers 403 and writes nothing", async () => {
    const from = liveWithUnknownWorkspace();

    const response = await patchProject(
      new Request(`http://localhost/api/projects/${PROJECT_ID}?workspaceId=ws_other`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ name: "Renamed" })
      }),
      { params: Promise.resolve({ projectId: PROJECT_ID }) }
    );

    expect(response.status).toBe(403);
    await expect(response.json()).resolves.toEqual({ error: "Workspace not found." });
    expect(from).not.toHaveBeenCalled();
  });
});
