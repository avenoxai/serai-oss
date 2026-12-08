import { readFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { NextRequest } from "next/server";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createDemoDataset } from "@serai/core";
import * as projectsDao from "../lib/dao/projects";
import {
  createProject,
  listProjects,
  renameProject,
  slugifyProjectName,
  type ProjectRow
} from "../lib/dao/projects";
import { GET as getProjects, POST as postProject } from "../app/api/projects/route";
import {
  GET as getProject,
  PATCH as patchProject
} from "../app/api/projects/[projectId]/route";
import { resetDbClientForTesting } from "../lib/db";
import * as dbModule from "../lib/db";
import * as actorAuth from "../lib/actor-auth";
import * as runtimeStore from "../lib/runtime-store";
import {
  DEMO_WORKSPACE_ID,
  NON_MEMBER_OWNER_ID,
  SEAT_OWNER_IDS,
  seatSessionClient,
  seatedDataset
} from "./helpers/seat-session";

const appRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
async function readApp(relative: string): Promise<string> {
  return readFile(resolve(appRoot, relative), "utf8");
}

function request(url: string, init?: { method?: string; body?: unknown; headers?: Record<string, string> }): NextRequest {
  const method = init?.method ?? (init?.body ? "POST" : "GET");
  const body = init?.body !== undefined ? JSON.stringify(init.body) : undefined;
  return new Request(url, {
    method,
    headers: { ...(body ? { "content-type": "application/json" } : {}), ...(init?.headers ?? {}) },
    body
  }) as NextRequest;
}

const ENV_KEYS = [
  "NEXT_PUBLIC_SUPABASE_URL",
  "SUPABASE_SERVICE_ROLE_KEY",
  "NEXT_PUBLIC_SUPABASE_ANON_KEY",
  "SERAI_FORCE_DEMO",
  "SERAI_ACCESS_MODE",
  "SERAI_ACCESS_ALLOWLIST"
];

describe("slugifyProjectName", () => {
  it("kebab-cases and trims free-text", () => {
    expect(slugifyProjectName("Pipeline Migration")).toBe("pipeline-migration");
    expect(slugifyProjectName("  Brain   Trust  ")).toBe("brain-trust");
    expect(slugifyProjectName("MIXED 123 Case")).toBe("mixed-123-case");
  });

  it("strips characters that cannot appear in a slug", () => {
    expect(slugifyProjectName("Hub & Spoke (v2)!")).toBe("hub-spoke-v2");
    expect(slugifyProjectName("../../prod root!!")).toBe("prod-root");
  });

  it("falls back to 'project' when input reduces to nothing typeable", () => {
    expect(slugifyProjectName("!!!")).toBe("project");
    expect(slugifyProjectName("")).toBe("project");
    expect(slugifyProjectName("   ")).toBe("project");
  });

  it("caps the slug at 48 characters", () => {
    const long = "a".repeat(200);
    expect(slugifyProjectName(long).length).toBe(48);
  });
});

describe("lib/dao/projects (demo fallback)", () => {
  const original: Record<string, string | undefined> = {};
  beforeEach(() => {
    for (const key of ENV_KEYS) {
      original[key] = process.env[key];
      delete process.env[key];
    }
    resetDbClientForTesting();
  });
  afterEach(() => {
    vi.restoreAllMocks();
    for (const key of ENV_KEYS) {
      if (original[key] === undefined) delete process.env[key];
      else process.env[key] = original[key];
    }
    resetDbClientForTesting();
  });

  it("listProjects returns scoped demo data sorted by createdAt", async () => {
    const dataset = createDemoDataset();
    const expectedIds = dataset.projects
      .filter((project) => project.workspaceId === "ws_demo")
      .map((project) => project.id);
    expect(expectedIds.length).toBeGreaterThan(0);

    const result = await listProjects();
    expect(result.kind).toBe("demo");
    if (result.kind !== "demo") return;
    expect(result.data.length).toBe(expectedIds.length);
    expect(result.data.every((project: ProjectRow) => project.workspaceId === "ws_demo")).toBe(true);
  });

  it("createProject refuses to persist in demo mode (durable state requires Supabase)", async () => {
    const result = await createProject({ name: "Should not persist" });
    expect(result.kind).toBe("error");
    if (result.kind === "error") {
      expect(result.message).toMatch(/Demo mode/i);
    }
  });

  it("renameProject refuses to persist in demo mode", async () => {
    const result = await renameProject("proj_serai", "New Name");
    expect(result.kind).toBe("error");
    if (result.kind === "error") {
      expect(result.message).toMatch(/Demo mode/i);
    }
  });

  it("createProject rejects empty names without touching the backend", async () => {
    const blank = await createProject({ name: "   " });
    expect(blank.kind).toBe("error");
    if (blank.kind === "error") expect(blank.message).toMatch(/required/i);
  });

  it("renameProject rejects empty names without touching the backend", async () => {
    const blank = await renameProject("proj_serai", "   ");
    expect(blank.kind).toBe("error");
    if (blank.kind === "error") expect(blank.message).toMatch(/required/i);
  });
});

describe("/api/projects route source contract", () => {
  let listSrc = "";
  let detailSrc = "";
  let daoSrc = "";
  beforeAll(async () => {
    listSrc = await readApp("app/api/projects/route.ts");
    detailSrc = await readApp("app/api/projects/[projectId]/route.ts");
    daoSrc = await readApp("lib/dao/projects.ts");
  });

  it("exposes GET + POST on /api/projects with force-dynamic rendering", () => {
    expect(listSrc).toContain("export async function GET");
    expect(listSrc).toContain("export async function POST");
    expect(listSrc).toContain('export const dynamic = "force-dynamic"');
  });

  it("exposes GET + PATCH on the project detail route", () => {
    expect(detailSrc).toContain("export async function GET");
    expect(detailSrc).toContain("export async function PATCH");
  });

  it("never lets a client mutate slug, workspace_id, owner_id, or stable id on rename", () => {
    // The DAO update statement only patches `name`; no other column appears in the update payload.
    expect(daoSrc).toMatch(/\.update\(\{\s*name\s*\}\)/);
    expect(daoSrc).not.toMatch(/\.update\([^)]*\bslug\b/);
    expect(daoSrc).not.toMatch(/\.update\([^)]*\bworkspace_id\b/);
    expect(daoSrc).not.toMatch(/\.update\([^)]*\bowner_id\b/);
  });

  it("scopes list queries by workspace_id from the resolved scope", () => {
    expect(daoSrc).toContain("resolveWebScope(db");
    expect(daoSrc).toContain('.eq("workspace_id", scope.workspaceId)');
  });

  it("threads the active workspace request scope through list, create, detail, and rename", () => {
    expect(listSrc).toContain("scopeFromRequest(request)");
    expect(listSrc).toContain("listProjects({");
    expect(listSrc).toContain("workspaceId: scope.workspaceId");
    expect(listSrc).toContain("boundedIntegerParam");
    expect(listSrc).toContain("resolveWorkspaceProjectMutationScope(body, requestScope)");
    expect(listSrc).toContain("workspaceId: scope.workspaceId");
    expect(detailSrc).toContain("scopeFromRequest(_request)");
    expect(detailSrc).toContain("getProject(projectId, { workspaceId: scope.workspaceId })");
    expect(detailSrc).toContain("renameProject(projectId, name, { workspaceId: scope.workspaceId })");
  });

  it("sets owner_id from the authenticated user, not from the client body", () => {
    expect(daoSrc).toContain("authorizeWebSession(db)");
    expect(daoSrc).toMatch(/owner_id:\s*session\.ownerId/);
    expect(daoSrc).not.toMatch(/owner_id:\s*input\./);
    expect(daoSrc).not.toMatch(/owner_id:\s*body\./);
  });

  it("sanitizes caller-provided slugs before insert", () => {
    expect(daoSrc).toContain("slugifyProjectName(input.slug ?? name)");
    expect(daoSrc).not.toContain("(input.slug ?? slugifyProjectName(name))");
  });
});

describe("/api/projects route behavior (demo)", () => {
  const original: Record<string, string | undefined> = {};
  beforeEach(() => {
    for (const key of ENV_KEYS) {
      original[key] = process.env[key];
      delete process.env[key];
    }
    resetDbClientForTesting();
  });
  afterEach(() => {
    vi.restoreAllMocks();
    for (const key of ENV_KEYS) {
      if (original[key] === undefined) delete process.env[key];
      else process.env[key] = original[key];
    }
    resetDbClientForTesting();
  });

  it("GET returns the demo projects under the caller's resolved workspace", async () => {
    const response = await getProjects(request("http://localhost/api/projects"));
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.data.source).toBe("demo");
    expect(Array.isArray(body.data.projects)).toBe(true);
    expect(body.data.projects.length).toBeGreaterThan(0);
    for (const project of body.data.projects) {
      expect(project).toMatchObject({ id: expect.any(String), name: expect.any(String), slug: expect.any(String) });
      expect(project.workspaceId).toBe("ws_demo");
    }
  });

  it("GET honors the active workspace cookie instead of falling back to demo workspace", async () => {
    const response = await getProjects(
      request("http://localhost/api/projects", {
        headers: { cookie: "serai_workspace_id=ws_empty" }
      })
    );
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.data.projects).toEqual([]);
  });

  it("POST rejects an empty body with 400 before any backend call", async () => {
    const response = await postProject(request("http://localhost/api/projects", { body: {} }));
    expect(response.status).toBe(400);
  });

  it.each([null, [["Renamed"]], "Renamed", 7, { name: 7 }, { name: ["a"] }])(
    "POST answers a non-object body or non-string name (%j) with 400 instead of throwing",
    async (value) => {
      const response = await postProject(request("http://localhost/api/projects", { method: "POST", body: value }));
      expect(response.status).toBe(400);
    }
  );

  it("POST rejects a body workspace that disagrees with the active request scope", async () => {
    const response = await postProject(
      request("http://localhost/api/projects", {
        body: { workspaceId: "ws_body", name: "Cross Scope Project" },
        headers: { cookie: "serai_workspace_id=ws_demo" }
      })
    );

    expect(response.status).toBe(409);
    await expect(response.json()).resolves.toEqual({ error: "Workspace scope mismatch." });
  });

  it("POST surfaces the demo-write rejection rather than silently no-op'ing", async () => {
    const response = await postProject(
      request("http://localhost/api/projects", { body: { name: "New Project" } })
    );
    expect(response.status).toBe(400);
    const body = await response.json();
    expect(body.error).toMatch(/Demo mode/i);
  });

  it.each([
    { body: { name: "Typed Scope", workspaceId: 7 }, error: "Workspace scope must be a string." },
    { body: { name: "Typed Scope", workspaceId: "ws_demo", projectId: [] }, error: "Project scope must be a string." }
  ])("POST refuses a non-string body scope with 400 ($error) instead of throwing", async ({ body, error }) => {
    const response = await postProject(
      request("http://localhost/api/projects", { body, headers: { cookie: "serai_workspace_id=ws_demo" } })
    );

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toEqual({ error });
  });

  it.each([
    ["GET", () => getProjects(request("http://localhost/api/projects"))],
    [
      "POST",
      () => postProject(request("http://localhost/api/projects", { body: { name: "Still Closed" } }))
    ]
  ])("%s denies a pre-existing non-allowlisted session before any RLS query", async (_method, invoke) => {
    process.env.SERAI_ACCESS_MODE = "closed";
    process.env.SERAI_ACCESS_ALLOWLIST = "operator@serai.run";
    const from = vi.fn(() => {
      throw new Error("closed-mode project request reached an RLS query");
    });
    vi.spyOn(dbModule, "getDbClient").mockResolvedValue({
      kind: "supabase",
      url: "https://example.supabase.co",
      client: {
        auth: {
          getUser: vi.fn().mockResolvedValue({
            data: {
              user: {
                id: "user_existing",
                email: "stranger@example.com",
                user_metadata: {}
              }
            },
            error: null
          })
        },
        from
      }
    } as never);

    const response = await invoke();

    expect(response.status).toBe(403);
    await expect(response.json()).resolves.toMatchObject({ error: expect.stringMatching(/private beta/i) });
    expect(from).not.toHaveBeenCalled();
  });

  it("GET on the detail route returns a demo project or 404", async () => {
    const known = await getProject(request("http://localhost/api/projects/proj_serai"), {
      params: Promise.resolve({ projectId: "proj_serai" })
    });
    expect(known.status).toBe(200);
    const body = await known.json();
    expect(body.data.project.id).toBe("proj_serai");

    const missing = await getProject(request("http://localhost/api/projects/does_not_exist"), {
      params: Promise.resolve({ projectId: "does_not_exist" })
    });
    expect(missing.status).toBe(404);
  });

  it("GET on the detail route logs backend faults without echoing raw PostgREST details", async () => {
    const raw = "relation public.projects_shadow does not exist";
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => undefined);
    vi.spyOn(projectsDao, "getProject").mockResolvedValue({ kind: "error", message: raw });

    const response = await getProject(request("http://localhost/api/projects/proj_serai"), {
      params: Promise.resolve({ projectId: "proj_serai" })
    });

    expect(response.status).toBe(500);
    const body = (await response.json()) as { error: string };
    expect(body.error).toBe("Failed to load project.");
    expect(body.error).not.toContain("projects_shadow");
    expect(body.error).not.toContain("relation");
    expect(consoleError).toHaveBeenCalledWith("[projects.detail.GET] failed", { name: "string", message: raw });
  });

  it.each([null, [["Renamed"]], "Renamed", 7])("PATCH answers a non-object JSON body (%j) with 400 instead of throwing", async (value) => {
    const response = await patchProject(
      request("http://localhost/api/projects/proj_serai", { method: "PATCH", body: value }),
      { params: Promise.resolve({ projectId: "proj_serai" }) }
    );
    expect(response.status).toBe(400);
  });

  it("PATCH rejects an empty name and surfaces demo-mode for valid input", async () => {
    const blank = await patchProject(
      request("http://localhost/api/projects/proj_serai", { method: "PATCH", body: {} }),
      { params: Promise.resolve({ projectId: "proj_serai" }) }
    );
    expect(blank.status).toBe(400);

    const demoBlocked = await patchProject(
      request("http://localhost/api/projects/proj_serai", { method: "PATCH", body: { name: "Renamed" } }),
      { params: Promise.resolve({ projectId: "proj_serai" }) }
    );
    expect(demoBlocked.status).toBe(400);
    const body = await demoBlocked.json();
    expect(body.error).toMatch(/Demo mode/i);
  });

  it("PATCH logs backend faults without echoing raw Supabase details", async () => {
    const raw = "permission denied for function rename_project_internal";
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => undefined);
    vi.spyOn(projectsDao, "renameProject").mockResolvedValue({ kind: "error", message: raw });

    const response = await patchProject(
      request("http://localhost/api/projects/proj_serai", { method: "PATCH", body: { name: "Renamed" } }),
      { params: Promise.resolve({ projectId: "proj_serai" }) }
    );

    expect(response.status).toBe(500);
    const body = (await response.json()) as { error: string };
    expect(body.error).toBe("Failed to update project.");
    expect(body.error).not.toContain("permission denied");
    expect(body.error).not.toContain("rename_project_internal");
    expect(consoleError).toHaveBeenCalledWith("[projects.detail.PATCH] failed", { name: "string", message: raw });
  });

  it("PATCH rejects non-string names with 400 instead of throwing", async () => {
    const response = await patchProject(
      request("http://localhost/api/projects/proj_serai", { method: "PATCH", body: { name: 123 } }),
      { params: Promise.resolve({ projectId: "proj_serai" }) }
    );

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toEqual({ error: "Project name must be a string." });
  });

  describe("POST body slug type", () => {
    it.each([[7], [["typed-slug"]], [{ value: "typed-slug" }]])(
      "POST rejects a non-string slug (%j) with 400 instead of throwing",
      async (slug) => {
        const createSpy = vi.spyOn(projectsDao, "createProject");
        const response = await postProject(
          request("http://localhost/api/projects", { body: { name: "Typed Slug", slug } })
        );

        expect(response.status).toBe(400);
        await expect(response.json()).resolves.toEqual({ error: "Project slug must be a string." });
        expect(createSpy).not.toHaveBeenCalled();
      }
    );

    it("POST still reads a null slug as absent", async () => {
      const response = await postProject(
        request("http://localhost/api/projects", { body: { name: "New Project", slug: null } })
      );
      expect(response.status).toBe(400);
      expect((await response.json()).error).toMatch(/Demo mode/i);
    });
  });
});

// A143 / A142 role matrix. NOTHING in this block stubs actor-auth: the caller is a verified
// Supabase session owner, the seat that owner holds comes out of a real seeded dataset, and the
// verdict is produced by the real `withWebMutationAuth` / `authorizeWebViewer`. Removing the
// route's `await withWebMutationAuth(...)` turns the viewer and non-member cases red (verified
// by commenting the call out locally), which is the whole point of the matrix.
describe("/api/projects role matrix (real authorization wall)", () => {
  const original: Record<string, string | undefined> = {};
  const dataset = seatedDataset();

  beforeEach(() => {
    for (const key of ENV_KEYS) {
      original[key] = process.env[key];
      delete process.env[key];
    }
    // Post-launch contract; closed-beta denial for these routes lives above and in
    // direct-rls-access-wall.test.ts.
    process.env.SERAI_ACCESS_MODE = "open";
    resetDbClientForTesting();
    // Seat the runtime dataset the wall reads. Only the DATA seam is stubbed — the wall, the
    // scope resolver and the route wiring all stay real.
    vi.spyOn(runtimeStore, "loadRuntimeStoreSnapshot").mockResolvedValue({
      snapshot: () => dataset
    } as never);
    // The wall reads current principal authority through its own request-owned load.
    vi.spyOn(runtimeStore, "loadRuntimeStore").mockResolvedValue({
      snapshot: () => dataset
    } as never);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    for (const key of ENV_KEYS) {
      if (original[key] === undefined) delete process.env[key];
      else process.env[key] = original[key];
    }
    resetDbClientForTesting();
  });

  function sessionAs(ownerId: string | null) {
    const seat = seatSessionClient({ ownerId });
    vi.spyOn(dbModule, "getDbClient").mockResolvedValue(seat.db);
    return seat;
  }

  function projectsRequest(init?: { body?: unknown }) {
    return request("http://localhost/api/projects", {
      ...init,
      headers: { cookie: `serai_workspace_id=${DEMO_WORKSPACE_ID}` }
    });
  }

  function projectRows() {
    return [
      {
        id: "proj_serai",
        workspaceId: DEMO_WORKSPACE_ID,
        ownerId: SEAT_OWNER_IDS.owner,
        slug: "serai",
        name: "Serai Agent Hub",
        createdAt: "2026-05-20T12:00:00.000Z"
      }
    ];
  }

  it("the seeded dataset really carries one seat per role (matrix precondition)", () => {
    for (const [role, ownerId] of Object.entries(SEAT_OWNER_IDS)) {
      const seat = dataset.members.find(
        (member) => member.workspaceId === DEMO_WORKSPACE_ID && member.userId === ownerId
      );
      // The workspace owner holds the seat implicitly via workspaces[].ownerId, not a member row.
      if (role === "owner") {
        expect(dataset.workspaces.find((workspace) => workspace.id === DEMO_WORKSPACE_ID)?.ownerId).toBe(ownerId);
        continue;
      }
      expect(seat?.role).toBe(role);
      expect(seat?.status).toBe("active");
    }
    expect(
      dataset.members.some(
        (member) => member.workspaceId === DEMO_WORKSPACE_ID && member.userId === NON_MEMBER_OWNER_ID
      )
    ).toBe(false);
  });

  it.each([
    ["owner", SEAT_OWNER_IDS.owner, true],
    ["admin", SEAT_OWNER_IDS.admin, true],
    ["editor", SEAT_OWNER_IDS.editor, true],
    ["operator", SEAT_OWNER_IDS.operator, true],
    ["viewer", SEAT_OWNER_IDS.viewer, false]
  ] as const)(
    "GET projects ownerId exposure is role-projected for a real %s seat",
    async (_role, ownerId, exposesOwnerId) => {
      sessionAs(ownerId);
      vi.spyOn(projectsDao, "listProjects").mockResolvedValue({ kind: "ok", data: projectRows() });

      const response = await getProjects(projectsRequest());

      expect(response.status).toBe(200);
      const body = await response.json();
      expect(body.data.projects.length).toBeGreaterThan(0);
      for (const project of body.data.projects) {
        expect(Object.hasOwn(project, "ownerId")).toBe(exposesOwnerId);
        expect(project).toMatchObject({
          id: expect.any(String),
          workspaceId: DEMO_WORKSPACE_ID,
          slug: expect.any(String),
          name: expect.any(String),
          createdAt: expect.any(String)
        });
      }
    }
  );

  it("GET never leaks ownerId to a viewer even when the DAO returns it", async () => {
    sessionAs(SEAT_OWNER_IDS.viewer);
    vi.spyOn(projectsDao, "listProjects").mockResolvedValue({ kind: "ok", data: projectRows() });

    const response = await getProjects(projectsRequest());

    expect(response.status).toBe(200);
    expect(JSON.stringify(await response.json())).not.toContain(SEAT_OWNER_IDS.owner);
  });

  it("GET refuses an authenticated non-member with 403 and lists nothing", async () => {
    sessionAs(NON_MEMBER_OWNER_ID);
    const list = vi.spyOn(projectsDao, "listProjects");

    const response = await getProjects(projectsRequest());

    expect(response.status).toBe(403);
    await expect(response.json()).resolves.toEqual({ error: "You do not have access to this workspace." });
    expect(list).not.toHaveBeenCalled();
  });

  it("POST rejects a real read-only viewer seat before project creation", async () => {
    sessionAs(SEAT_OWNER_IDS.viewer);
    const create = vi.spyOn(projectsDao, "createProject");

    const response = await postProject(projectsRequest({ body: { name: "Blocked" } }));

    expect(response.status).toBe(403);
    await expect(response.json()).resolves.toEqual({
      error: "This action requires a write-capable role."
    });
    expect(create).not.toHaveBeenCalled();
  });

  it("POST rejects a real read-only operator seat before project creation", async () => {
    sessionAs(SEAT_OWNER_IDS.operator);
    const create = vi.spyOn(projectsDao, "createProject");

    const response = await postProject(projectsRequest({ body: { name: "Blocked" } }));

    expect(response.status).toBe(403);
    await expect(response.json()).resolves.toEqual({
      error: "This action requires a write-capable role."
    });
    expect(create).not.toHaveBeenCalled();
  });

  it("POST rejects an authenticated non-member with the membership denial", async () => {
    sessionAs(NON_MEMBER_OWNER_ID);
    const create = vi.spyOn(projectsDao, "createProject");

    const response = await postProject(projectsRequest({ body: { name: "Blocked" } }));

    expect(response.status).toBe(403);
    await expect(response.json()).resolves.toEqual({ error: "You do not have access to this workspace." });
    expect(create).not.toHaveBeenCalled();
  });

  it("POST rejects an unauthenticated caller with 401 before project creation", async () => {
    sessionAs(null);
    const create = vi.spyOn(projectsDao, "createProject");

    const response = await postProject(projectsRequest({ body: { name: "Blocked" } }));

    expect(response.status).toBe(401);
    await expect(response.json()).resolves.toEqual({ error: "Authentication required." });
    expect(create).not.toHaveBeenCalled();
  });

  it.each([
    ["editor", SEAT_OWNER_IDS.editor],
    ["admin", SEAT_OWNER_IDS.admin],
    ["owner", SEAT_OWNER_IDS.owner]
  ] as const)("POST admits a real write-capable %s seat through the wall", async (_role, ownerId) => {
    sessionAs(ownerId);
    // Pass-THROUGH observer, not a stub: the real implementation is what decides. It only lets
    // the suite keep the pre-existing ordering + scope assertions on the allowed path.
    const realMutationAuth = actorAuth.withWebMutationAuth;
    const authorize = vi
      .spyOn(actorAuth, "withWebMutationAuth")
      .mockImplementation((...args) => realMutationAuth(...args));
    const create = vi.spyOn(projectsDao, "createProject").mockResolvedValue({
      kind: "ok",
      data: {
        id: "proj_allowed",
        workspaceId: DEMO_WORKSPACE_ID,
        ownerId: SEAT_OWNER_IDS.owner,
        slug: "allowed",
        name: "Allowed",
        createdAt: "2026-05-20T12:00:00.000Z"
      }
    });

    const response = await postProject(projectsRequest({ body: { name: "Allowed" } }));

    expect(response.status).toBe(201);
    expect(authorize).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      expect.objectContaining({ workspaceId: DEMO_WORKSPACE_ID, projectId: undefined })
    );
    expect(create).toHaveBeenCalledWith(expect.objectContaining({ workspaceId: DEMO_WORKSPACE_ID, name: "Allowed" }));
    expect(authorize.mock.invocationCallOrder[0]).toBeLessThan(create.mock.invocationCallOrder[0]!);
  });
});

// projects.id is a uuid column. Postgres refuses a non-uuid literal with 22P02 before it can say "no
// rows", so a stub that only filters would hide the fault. This wrapper reproduces that refusal for
// `.eq("id", ...)` and leaves every other filter (the scope resolver's slug lookups) untouched.
function uuidStrictProjects(from: (table: string) => unknown) {
  return (table: string) => {
    const builder = from(table) as Record<string, (...args: unknown[]) => unknown>;
    if (table !== "projects") return builder;
    let refused: string | undefined;
    const wrap = new Proxy(builder, {
      get(target, prop: string) {
        if (prop === "eq") {
          return (column: string, value: unknown) => {
            if (column === "id" && typeof value === "string" && !/^[0-9a-f]{8}-([0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(value)) {
              refused = value;
            }
            target.eq!(column, value);
            return wrap;
          };
        }
        if (prop === "update") return () => wrap;
        if ((prop === "maybeSingle" || prop === "single") && refused !== undefined) {
          const value = refused;
          return async () => ({ data: null, error: { code: "22P02", message: `invalid input syntax for type uuid: "${value}"` } });
        }
        const member = target[prop];
        return typeof member === "function"
          ? (...args: unknown[]) => {
              const next = member.apply(target, args);
              return next === target ? wrap : next;
            }
          : member;
      }
    });
    return wrap;
  };
}

describe("/api/projects/[projectId] malformed id against a uuid column", () => {
  const original: Record<string, string | undefined> = {};
  beforeEach(() => {
    for (const key of ENV_KEYS) {
      original[key] = process.env[key];
      delete process.env[key];
    }
    process.env.SERAI_ACCESS_MODE = "open";
    resetDbClientForTesting();
    const seat = seatSessionClient({ ownerId: SEAT_OWNER_IDS.owner });
    seat.from.mockImplementation(uuidStrictProjects(seat.from.getMockImplementation()! as never) as never);
    vi.spyOn(dbModule, "getDbClient").mockResolvedValue(seat.db);
    vi.spyOn(console, "error").mockImplementation(() => undefined);
  });
  afterEach(() => {
    vi.restoreAllMocks();
    for (const key of ENV_KEYS) {
      if (original[key] === undefined) delete process.env[key];
      else process.env[key] = original[key];
    }
    resetDbClientForTesting();
  });

  const cookie = { cookie: `serai_workspace_id=${DEMO_WORKSPACE_ID}` };

  it.each(["not-a-uuid", "proj_serai", "x".repeat(300), "%27%3B--"])(
    "GET answers 404 for the id %j, as the demo store does, instead of a 500",
    async (projectId) => {
      const response = await getProject(request(`http://localhost/api/projects/${projectId}`, { headers: cookie }), {
        params: Promise.resolve({ projectId })
      });
      expect(response.status).toBe(404);
      await expect(response.json()).resolves.toEqual({ error: "Project not found." });
    }
  );

  it("PATCH answers 404 for a non-uuid id, with the owner's write wall still in front", async () => {
    const seated = seatedDataset();
    vi.spyOn(runtimeStore, "loadRuntimeStoreSnapshot").mockResolvedValue({ snapshot: () => seated } as never);
    vi.spyOn(runtimeStore, "loadRuntimeStore").mockResolvedValue({ snapshot: () => seated } as never);
    const response = await patchProject(
      request("http://localhost/api/projects/not-a-uuid", { method: "PATCH", body: { name: "Renamed" }, headers: cookie }),
      { params: Promise.resolve({ projectId: "not-a-uuid" }) }
    );
    expect(response.status).toBe(404);
    await expect(response.json()).resolves.toEqual({ error: "Project not found." });
  });

  // The non-uuid 404 must sit behind the session wall: a caller with no session learns nothing
  // about which ids are well-formed, and gets the same 401 any other unauthenticated call gets.
  it.each([
    [
      "GET",
      () =>
        getProject(request("http://localhost/api/projects/not-a-uuid", { headers: cookie }), {
          params: Promise.resolve({ projectId: "not-a-uuid" })
        })
    ],
    [
      "PATCH",
      () =>
        patchProject(
          request("http://localhost/api/projects/not-a-uuid", { method: "PATCH", body: { name: "Renamed" }, headers: cookie }),
          { params: Promise.resolve({ projectId: "not-a-uuid" }) }
        )
    ]
  ] as const)("%s answers an unauthenticated caller's non-uuid id with the 401, not the 404", async (_method, call) => {
    const seat = seatSessionClient({ ownerId: null });
    vi.spyOn(dbModule, "getDbClient").mockResolvedValue(seat.db);

    const response = await call();

    expect({ status: response.status, body: await response.json() }).toEqual({
      status: 401,
      body: { error: "Authentication required." }
    });
    expect(seat.getUser).toHaveBeenCalled();
    expect(seat.from.mock.calls.map(([table]) => table)).not.toContain("projects");
  });

  it("GET still answers 404 for a well-formed uuid that matches no project", async () => {
    const projectId = "11111111-1111-4111-8111-111111111111";
    const response = await getProject(request(`http://localhost/api/projects/${projectId}`, { headers: cookie }), {
      params: Promise.resolve({ projectId })
    });
    expect(response.status).toBe(404);
  });
});
