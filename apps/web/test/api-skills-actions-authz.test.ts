import { expectedPublicFailure } from "./helpers/public-failure";
import { createDemoDataset, type SkillOrigin } from "@serai/core";
import type { NextRequest } from "next/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { DbClient } from "../lib/db";
import { isDashboardCuratableOrigin } from "../lib/skill-curation-origin";

// POST /api/skills/actions is a durable curation write (approve / edit / archive / restore).
// Its sibling skill mutators all clear the F-WEB-SKILL-MUTATION-AUTH-WALL-001 wall inside the
// DAO; this suite pins that the candidate-action mutator does the same, end-to-end through the
// route. Module seams follow the api-toplevel-authz suite (request db client + runtime store +
// scope resolution), but the DAO stays REAL — it owns the wall — so the assertion that nothing
// is "touched" on a rejected path is made against the tenant Supabase client itself.
const mocks = vi.hoisted(() => ({
  getRequestDbClient: vi.fn(),
  resolveWebScope: vi.fn(),
  loadRuntimeStore: vi.fn()
}));

vi.mock("../lib/request-context", async () => {
  const actual = await vi.importActual<typeof import("../lib/request-context")>("../lib/request-context");
  return { ...actual, getRequestDbClient: mocks.getRequestDbClient };
});
vi.mock("../lib/scope-resolver", async () => {
  const actual = await vi.importActual<typeof import("../lib/scope-resolver")>("../lib/scope-resolver");
  return { ...actual, resolveWebScope: mocks.resolveWebScope };
});
vi.mock("../lib/runtime-store", async () => {
  const actual = await vi.importActual<typeof import("../lib/runtime-store")>("../lib/runtime-store");
  return { ...actual, loadRuntimeStore: mocks.loadRuntimeStore };
});

const { POST } = await import("../app/api/skills/actions/route");

const WORKSPACE_ID = "ws_demo";
const PROJECT_ID = "00000000-0000-4000-8000-000000000002";
const SKILL_ID = "00000000-0000-4000-8000-0000000003aa";
// Demo seats: user_avenox owns the workspace, user_ayse is an editor (write-capable),
// user_reader holds a read-only viewer seat, and user_ghost_not_a_member holds none.
const dataset = createDemoDataset();

function candidateRow(origin: SkillOrigin = "agent") {
  return {
    id: SKILL_ID,
    workspace_id: WORKSPACE_ID,
    project_id: PROJECT_ID,
    scope: "project",
    session_id: null,
    actor_id: null,
    name: "agent skill",
    description: "Curation fixture",
    trigger_reason: "repeated workflow",
    status: "active",
    origin,
    source_receipt_ids: [],
    evidence: {},
    metadata: {},
    revision: 0,
    draft_manifest: {},
    draft_content: "# Agent Skill\n\nUse this for repeated dashboard curation flows.\n",
    embedding: null,
    duplicate_of: null,
    model_provider: null,
    model_name: null,
    draft_prompt_hash: null,
    validation_result: {},
    created_at: "2026-05-20T12:00:00.000Z",
    updated_at: "2026-05-20T12:00:00.000Z"
  };
}

/**
 * A live-looking tenant client. `from` is a spy: every rejected request must leave it at zero
 * calls, which is what "the wall runs before any tenant read or write" means in practice.
 */
function tenantClient(userId: string | null, origin?: SkillOrigin) {
  let candidate = candidateRow(origin);
  const updates: Record<string, Record<string, unknown>[]> = {};
  const upserts: Record<string, Record<string, unknown>[]> = {};

  function rowsFor(table: string): Record<string, unknown>[] {
    return table === "skill_candidates" ? [candidate] : [];
  }

  function builder(table: string) {
    let mode: "select" | "insert" | "update" | "upsert" | "delete" = "select";
    let payload: Record<string, unknown> | Record<string, unknown>[] | undefined;
    const excluded: { column: string; values: string[] }[] = [];
    const execute = () => {
      if (mode === "update" || mode === "upsert") {
        const patch = Array.isArray(payload) ? payload[0] ?? {} : payload ?? {};
        const target = mode === "update" ? updates : upserts;
        target[table] = [...(target[table] ?? []), patch];
        if (table === "skill_candidates") candidate = { ...candidate, ...patch };
        return { data: table === "skill_candidates" ? candidate : patch, error: null };
      }
      if (mode === "insert") return { data: payload ?? {}, error: null };
      if (mode === "delete") return { data: null, error: null };
      return {
        data: rowsFor(table).filter((row) => excluded.every(({ column, values }) => !values.includes(String(row[column] ?? "")))),
        error: null
      };
    };
    const chain: Record<string, unknown> = {
      select() { return chain; },
      delete() { mode = "delete"; return chain; },
      insert(row: Record<string, unknown> | Record<string, unknown>[]) { mode = "insert"; payload = row; return chain; },
      update(row: Record<string, unknown>) { mode = "update"; payload = row; return chain; },
      upsert(row: Record<string, unknown> | Record<string, unknown>[]) { mode = "upsert"; payload = row; return chain; },
      eq() { return chain; },
      is() { return chain; },
      or() { return chain; },
      // `readScopedLiveSkillNames` pushes its archived/deprecated predicate into the QUERY, so
      // this one is applied for real: a fake that swallowed it would hand the DAO rows the
      // database would never return and make a liveness assertion meaningless.
      not(column: string, operator: string, value: string) {
        if (operator !== "in") throw new Error(`fake client: unsupported not(${operator})`);
        excluded.push({
          column,
          values: value.replace(/^\(|\)$/g, "").split(",").map((entry) => entry.trim().replace(/^"|"$/g, ""))
        });
        return chain;
      },
      in() { return chain; },
      order() { return chain; },
      limit() { return chain; },
      async maybeSingle() {
        const result = execute();
        return { data: Array.isArray(result.data) ? result.data[0] ?? null : result.data, error: result.error };
      },
      async single() {
        const result = execute();
        return { data: Array.isArray(result.data) ? result.data[0] ?? null : result.data, error: result.error };
      },
      then(onFulfilled: (value: { data: unknown; error: null }) => unknown) {
        return Promise.resolve(execute()).then(onFulfilled);
      }
    };
    return chain;
  }

  const from = vi.fn((table: string) => builder(table));
  const client = {
    auth: {
      getUser: async () => userId
        ? { data: { user: { id: userId, email: `${userId}@example.invalid`, user_metadata: {} } }, error: null }
        : { data: { user: null }, error: { message: "no session" } }
    },
    from
  };
  return { client, from, updates, upserts, currentCandidate: () => candidate };
}

function sessionAs(userId: string | null, origin?: SkillOrigin) {
  const tenant = tenantClient(userId, origin);
  mocks.getRequestDbClient.mockResolvedValue({
    kind: "supabase",
    url: "https://example.supabase.co",
    client: tenant.client
  } as unknown as DbClient);
  return tenant;
}

function actionRequest(body: Record<string, unknown>): NextRequest {
  return new Request("http://localhost/api/skills/actions", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      cookie: `serai_workspace_id=${WORKSPACE_ID}; serai_project_id=${PROJECT_ID}`
    },
    body: JSON.stringify(body)
  }) as NextRequest;
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubEnv("SERAI_ACCESS_MODE", "open");
  // Scope resolution succeeds for every case, so a 401/403 can only come from the write wall
  // itself — never from a scope lookup that happens to fail for the same user.
  mocks.resolveWebScope.mockResolvedValue({
    source: "supabase",
    workspaceId: WORKSPACE_ID,
    projectId: PROJECT_ID,
    ownerId: "user_avenox",
    workspaceName: "Northwind",
    projectName: "Serai Agent Hub"
  });
  mocks.loadRuntimeStore.mockResolvedValue({ snapshot: () => dataset });
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("POST /api/skills/actions write wall", () => {
  it("returns 401 without a session and never touches the tenant store", async () => {
    const tenant = sessionAs(null);

    const response = await POST(actionRequest({ skillId: SKILL_ID, action: "approve" }));

    expect(response.status).toBe(401);
    await expect(response.json()).resolves.toEqual({
      kind: "error",
      message: "Authentication required.",
      status: 401,
      failure: expectedPublicFailure("ACTOR_REQUIRED", "Authentication required.", "Sign in to the hub, then repeat the request.")
    });
    expect(tenant.from).not.toHaveBeenCalled();
  });

  it("returns 403 for an authenticated non-member and never touches the tenant store", async () => {
    const tenant = sessionAs("user_ghost_not_a_member");

    const response = await POST(actionRequest({ skillId: SKILL_ID, action: "approve" }));

    expect(response.status).toBe(403);
    const body = await response.json();
    expect(body).toEqual({
      kind: "error",
      message: "You do not have access to this workspace.",
      status: 403
    });
    // Non-enumerating: the denial must not confirm whether that skill exists in the workspace,
    // and must not leak any dashboard payload.
    expect(JSON.stringify(body)).not.toContain(SKILL_ID);
    expect(body).not.toHaveProperty("dashboard");
    expect(tenant.from).not.toHaveBeenCalled();
  });

  it.each(["approve", "edit", "archive", "restore"] as const)(
    "returns 403 for a read-only viewer seat on %s and never touches the tenant store",
    async (action) => {
      const tenant = sessionAs("user_reader");

      const response = await POST(actionRequest({ skillId: SKILL_ID, action, name: "renamed agent skill" }));

      expect(response.status).toBe(403);
      await expect(response.json()).resolves.toEqual({
        kind: "error",
        message: "This action requires a write-capable role.",
        status: 403
      });
      expect(tenant.from).not.toHaveBeenCalled();
    }
  );

  it("lets a write-capable member (editor seat) run the action against the tenant store", async () => {
    const tenant = sessionAs("user_ayse");

    const response = await POST(actionRequest({ skillId: SKILL_ID, action: "edit", name: "renamed agent skill" }));

    expect(response.status).toBe(201);
    await expect(response.json()).resolves.toMatchObject({
      kind: "ok",
      result: { action: "edit", skillId: SKILL_ID }
    });
    expect(tenant.from).toHaveBeenCalledWith("skill_candidates");
    expect(tenant.updates.skill_candidates?.[0]).toMatchObject({ name: "renamed-agent-skill" });
    expect(tenant.currentCandidate().name).toBe("renamed-agent-skill");
  });

  it("lets the workspace owner run the action", async () => {
    const tenant = sessionAs("user_avenox");

    const response = await POST(actionRequest({ skillId: SKILL_ID, action: "edit", name: "owner edited skill" }));

    expect(response.status).toBe(201);
    expect(tenant.updates.skill_candidates?.[0]).toMatchObject({ name: "owner-edited-skill" });
  });
});

// RDM1001-43: the DAO and the /skills buttons share one origin predicate. Run the real route for
// every origin so the server's verdict is pinned against that predicate, not just the button list.
// The origin check runs before any action branch, so every action is refused the same way.
describe("POST /api/skills/actions origin gate", () => {
  const refusedOrigins = ["human", "imported", "gardener", "hub-provided"] as const;
  const actions = ["approve", "archive", "restore", "edit"] as const;

  it.each(refusedOrigins.flatMap((origin) => actions.map((action) => [origin, action] as const)))(
    "refuses dashboard curation of a %s skill (%s) with 403 and writes nothing",
    async (origin, action) => {
      expect(isDashboardCuratableOrigin(origin)).toBe(false);
      const tenant = sessionAs("user_avenox", origin);

      const response = await POST(actionRequest({ skillId: SKILL_ID, action, name: "renamed agent skill" }));

      expect(response.status).toBe(403);
      await expect(response.json()).resolves.toEqual({
        kind: "error",
        message: "Dashboard curation actions only apply to agent-created skills.",
        status: 403
      });
      expect(tenant.updates.skill_candidates).toBeUndefined();
      expect(tenant.upserts).toEqual({});
      expect(tenant.currentCandidate().name).toBe("agent skill");
    }
  );

  it.each(["agent", "background-review"] as const)("passes the origin gate for a %s skill", async (origin) => {
    expect(isDashboardCuratableOrigin(origin)).toBe(true);
    const tenant = sessionAs("user_avenox", origin);

    const response = await POST(actionRequest({ skillId: SKILL_ID, action: "edit", name: "curated agent skill" }));

    expect(response.status).toBe(201);
    await expect(response.json()).resolves.toMatchObject({
      kind: "ok",
      result: { action: "edit", skillId: SKILL_ID }
    });
    expect(tenant.currentCandidate().name).toBe("curated-agent-skill");
  });
});
