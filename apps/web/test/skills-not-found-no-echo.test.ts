import { createDemoDataset } from "@serai/core";
import type { HubActor, HubDataset } from "@serai/core";
import type { NextRequest } from "next/server";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { DbClient } from "../lib/db";

// T26-P8 / PR #213 closeout. Two 404 refusals in the web skill DAO reflected a caller-supplied id
// into the response body (`Recommendation <id> was not found…`, `Skill <id> was not found.`), and
// every plain 503 producer relied on the route clamp's "503 means backend" rule instead of saying
// where the failure came from. This suite pins, at the route:
//   - a not-found answer never contains the submitted id, in any field, and carries a stable code;
//   - a backend failure is classified by origin (`errorOrigin: "backend"`), with the status and
//     the public copy unchanged.
//
// Seams follow `skills-actions-governed-edit.test.ts`: the request db client, the scope resolver and
// the runtime store loader are replaced; the routes, the DAO, the clamp and `@serai/core` are real.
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

const { POST: postAction } = await import("../app/api/skills/actions/route");
const { POST: postDismiss } = await import("../app/api/skills/dismiss/route");
const { POST: postReview } = await import("../app/api/skills/reviews/route");
const { POST: postCuration } = await import("../app/api/skills/curation/route");
const { SKILL_BACKEND_ERROR_MESSAGE } = await import("../lib/skill-dashboard-bounds");

const WORKSPACE_ID = "ws_demo";
const PROJECT_ID = "00000000-0000-4000-8000-000000000002";
const OTHER_PROJECT_ID = "00000000-0000-4000-8000-000000000099";
const SKILL_ID = "00000000-0000-4000-8000-0000000003aa";
const EDITOR_SEAT_ID = "00000000-0000-4000-8000-0000000004aa";

// Assembled at runtime: a credential-shaped literal must not sit in a tracked file.
const FAKE_SECRET = ["sk", "FAKE_TEST_TOKEN_xxxxxxxxxxxxxxxxxxxxx"].join("-");
// Raw driver text of the kind a PostgREST failure carries. No route may return any of it.
const RAW_DB_ERROR = `connection to 10.0.0.7 lost while running statement for ${FAKE_SECRET}`;

const HOSTILE_IDS = [
  ["a UUID", "7b0f6f0e-2f3c-4d55-9c1a-5a1d2c3b4e5f"],
  ["markup", "<script>alert(1)</script>"],
  ["a 4 KB string", "id_" + "A9".repeat(2048)],
  ["a token-shaped string", FAKE_SECRET]
] as const;

const SKILL_NOT_FOUND = {
  kind: "error",
  message: "Skill was not found in this scope.",
  status: 404,
  errorOrigin: "intentional",
  code: "skill_not_found"
};
const RECOMMENDATION_NOT_FOUND = {
  kind: "error",
  message: "Recommendation was not found in this scope.",
  status: 404,
  errorOrigin: "intentional",
  code: "recommendation_not_found"
};
const BACKEND_FAILURE = {
  kind: "error",
  message: SKILL_BACKEND_ERROR_MESSAGE,
  status: 503,
  errorOrigin: "backend"
};

function authDataset(): HubDataset {
  const dataset = createDemoDataset();
  const seat = {
    id: EDITOR_SEAT_ID,
    workspaceId: WORKSPACE_ID,
    projectId: PROJECT_ID,
    ownerId: "user_ayse",
    surface: "codex",
    label: "Ayse Codex",
    displayName: "Ayse Codex"
  } as HubActor;
  // Prepended: `authorizeWebViewer` takes the FIRST seat the verified owner holds in scope.
  dataset.actors = [seat, ...dataset.actors];
  return dataset;
}

function candidateRow(overrides: Record<string, unknown> = {}) {
  return {
    id: SKILL_ID,
    workspace_id: WORKSPACE_ID,
    project_id: PROJECT_ID,
    scope: "project",
    session_id: null,
    actor_id: null,
    name: "agent-skill",
    description: "Curation fixture",
    trigger_reason: "repeated workflow",
    status: "active",
    origin: "agent",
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
    updated_at: "2026-05-20T12:00:00.000Z",
    ...overrides
  };
}

type Operation = "select" | "insert" | "update" | "upsert" | "delete";
type Failure = (table: string, operation: Operation) => boolean;

/**
 * A live-looking tenant client: `rows` answers reads per table (everything else reads empty), and
 * `fails` makes the chosen table/operation answer with a raw driver error. Writes are recorded so a
 * refusal can be shown to have written nothing.
 */
function tenantClient(options: { rows?: Record<string, Record<string, unknown>[]>; fails?: Failure } = {}) {
  const writes: { table: string; operation: Operation }[] = [];
  function builder(table: string) {
    let operation: Operation = "select";
    const execute = () => {
      if (operation !== "select") writes.push({ table, operation });
      if (options.fails?.(table, operation)) return { data: null, error: { message: RAW_DB_ERROR } };
      if (operation === "select") return { data: options.rows?.[table] ?? [], error: null };
      return { data: operation === "delete" ? null : {}, error: null };
    };
    const chain: Record<string, unknown> = {
      select() { return chain; },
      delete() { operation = "delete"; return chain; },
      insert() { operation = "insert"; return chain; },
      update() { operation = "update"; return chain; },
      upsert() { operation = "upsert"; return chain; },
      eq() { return chain; },
      neq() { return chain; },
      is() { return chain; },
      or() { return chain; },
      not() { return chain; },
      in() { return chain; },
      gte() { return chain; },
      lte() { return chain; },
      gt() { return chain; },
      lt() { return chain; },
      order() { return chain; },
      limit() { return chain; },
      range() { return chain; },
      async maybeSingle() {
        const result = execute();
        return { data: Array.isArray(result.data) ? result.data[0] ?? null : result.data, error: result.error };
      },
      async single() {
        const result = execute();
        return { data: Array.isArray(result.data) ? result.data[0] ?? null : result.data, error: result.error };
      },
      then(onFulfilled: (value: { data: unknown; error: { message: string } | null }) => unknown) {
        return Promise.resolve(execute()).then(onFulfilled);
      }
    };
    return chain;
  }
  const client = {
    auth: {
      getUser: async () => ({
        data: { user: { id: "user_ayse", email: "user_ayse@example.invalid", user_metadata: {} } },
        error: null
      })
    },
    from: vi.fn((table: string) => builder(table))
  };
  return { client, writes };
}

function liveSession(options: Parameters<typeof tenantClient>[0] = {}) {
  const tenant = tenantClient(options);
  mocks.getRequestDbClient.mockResolvedValue({
    kind: "supabase",
    url: "https://example.supabase.co",
    client: tenant.client
  } as unknown as DbClient);
  return tenant;
}

function demoSession() {
  mocks.getRequestDbClient.mockResolvedValue({ kind: "demo", reason: "explicit-demo" } as unknown as DbClient);
}

function post(path: string, body: Record<string, unknown>, projectCookie = PROJECT_ID): NextRequest {
  return new Request(`http://localhost${path}`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      cookie: `serai_workspace_id=${WORKSPACE_ID}; serai_project_id=${projectCookie}`
    },
    body: JSON.stringify(body)
  }) as NextRequest;
}

/** The id must be absent from the raw bytes of the answer, not just from `message`. */
function expectNoEcho(raw: string, id: string): void {
  expect(raw).not.toContain(id);
  expect(raw).not.toContain(JSON.stringify(id).slice(1, -1));
  expect(raw).not.toContain("FAKE_TEST_TOKEN");
  expect(raw).not.toContain("<script>");
}

let consoleError: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubEnv("SERAI_ACCESS_MODE", "open");
  mocks.resolveWebScope.mockResolvedValue({
    source: "supabase",
    workspaceId: WORKSPACE_ID,
    projectId: PROJECT_ID,
    ownerId: "user_avenox",
    workspaceName: "Northwind",
    projectName: "Serai Agent Hub"
  });
  mocks.loadRuntimeStore.mockResolvedValue({ snapshot: () => authDataset() });
  consoleError = vi.spyOn(console, "error").mockImplementation(() => undefined);
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("POST /api/skills/dismiss — an unknown recommendation is not echoed", () => {
  it.each(HOSTILE_IDS)("live store: answers 404 with a stable code and without %s", async (_label, id) => {
    const tenant = liveSession();

    const response = await postDismiss(post("/api/skills/dismiss", { recommendationId: id, reason: "not-useful" }));
    const raw = await response.text();

    expect(response.status).toBe(404);
    expect(JSON.parse(raw)).toEqual(RECOMMENDATION_NOT_FOUND);
    expectNoEcho(raw, id);
    expect(tenant.writes).toEqual([]);
    // A deliberate refusal is not a backend failure: nothing is logged as one.
    expect(consoleError).not.toHaveBeenCalled();
  });

  it.each(HOSTILE_IDS)("demo store: answers 404 with a stable code and without %s", async (_label, id) => {
    demoSession();

    const response = await postDismiss(
      post("/api/skills/dismiss", { recommendationId: id, reason: "not-useful" }, "proj_serai")
    );
    const raw = await response.text();

    expect(response.status).toBe(404);
    expect(JSON.parse(raw)).toEqual(RECOMMENDATION_NOT_FOUND);
    expectNoEcho(raw, id);
  });
});

describe("POST /api/skills/actions — an unknown skill is not echoed", () => {
  const ACTIONS = ["edit", "approve", "archive", "restore"] as const;
  const MATRIX = ACTIONS.flatMap((action) => HOSTILE_IDS.map(([label, id]) => [action, label, id] as const));

  it.each(MATRIX)("%s: answers 404 with a stable code and without %s", async (action, _label, id) => {
    const tenant = liveSession();

    const response = await postAction(post("/api/skills/actions", { skillId: id, action, name: "renamed-skill" }));
    const raw = await response.text();

    expect(response.status).toBe(404);
    expect(JSON.parse(raw)).toEqual(SKILL_NOT_FOUND);
    expectNoEcho(raw, id);
    expect(tenant.writes).toEqual([]);
    expect(consoleError).not.toHaveBeenCalled();
  });

  it.each(ACTIONS)("%s: a skill of another project answers exactly like a missing one", async (action) => {
    // The row exists in the workspace but belongs to a different project. A second wording here
    // would tell the caller the id is real.
    const tenant = liveSession({ rows: { skill_candidates: [candidateRow({ project_id: OTHER_PROJECT_ID })] } });

    const response = await postAction(post("/api/skills/actions", { skillId: SKILL_ID, action }));
    const raw = await response.text();

    expect(response.status).toBe(404);
    expect(JSON.parse(raw)).toEqual(SKILL_NOT_FOUND);
    expectNoEcho(raw, SKILL_ID);
    expect(tenant.writes).toEqual([]);
  });
});

describe("/api/skills* — a backend failure is classified by origin, not by status number", () => {
  function expectBackendFailure(response: Response, raw: string): void {
    expect(response.status).toBe(503);
    expect(JSON.parse(raw)).toEqual(BACKEND_FAILURE);
    expect(raw).not.toContain("10.0.0.7");
    expect(raw).not.toContain("FAKE_TEST_TOKEN");
    // The detail stays server-side for the operator.
    // w9-web-log-redaction: this used to pin `message: RAW_DB_ERROR`, credential included. The host
    // and the statement wording stay; only the secret-shaped span is replaced.
    expect(consoleError).toHaveBeenCalledWith(
      "[skills.mutation] backend failure",
      { name: "string", message: RAW_DB_ERROR.split(FAKE_SECRET).join("[REDACTED:openai-key]"), status: 503 }
    );
    expect(JSON.stringify(consoleError.mock.calls)).not.toContain("FAKE_TEST_TOKEN");
  }

  it("actions: the skill read fails (the producer that was already explicit)", async () => {
    liveSession({ fails: (table, operation) => table === "skill_candidates" && operation === "select" });
    const response = await postAction(post("/api/skills/actions", { skillId: SKILL_ID, action: "approve" }));
    expectBackendFailure(response, await response.text());
  });

  it("actions: saving a metadata edit fails", async () => {
    liveSession({
      rows: { skill_candidates: [candidateRow()] },
      fails: (table, operation) => table === "skill_candidates" && operation === "update"
    });
    const response = await postAction(
      post("/api/skills/actions", { skillId: SKILL_ID, action: "edit", description: "A clearer description." })
    );
    expectBackendFailure(response, await response.text());
  });

  it("dismiss: reading the skill records fails", async () => {
    liveSession({ fails: (table, operation) => table === "skill_candidates" && operation === "select" });
    const response = await postDismiss(
      post("/api/skills/dismiss", { recommendationId: "cluster_any", reason: "not-useful" })
    );
    expectBackendFailure(response, await response.text());
  });

  it("reviews: reading the skill records fails", async () => {
    liveSession({ fails: (table, operation) => table === "skill_usage_records" && operation === "select" });
    const response = await postReview(post("/api/skills/reviews", { task: "Review the dashboard queue" }));
    expectBackendFailure(response, await response.text());
  });

  it("curation: reading the skill records fails", async () => {
    liveSession({ fails: (table, operation) => table === "skill_forge_reviews" && operation === "select" });
    const response = await postCuration(post("/api/skills/curation", {}));
    expectBackendFailure(response, await response.text());
  });

  it("curation: recording the run fails", async () => {
    liveSession({ fails: (table, operation) => table === "skill_curation_runs" && operation === "insert" });
    const response = await postCuration(post("/api/skills/curation", {}));
    expectBackendFailure(response, await response.text());
  });
});

describe("lib/dao/skills.ts — every 503 names its origin", () => {
  // The DAO's reads and row persistence live in two sibling modules (A-WEB-SKILLS-DAO-SPLIT). Both
  // pins below are about every result the DAO can build, so they read all three files.
  const source = ["lib/dao/skills.ts", "lib/dao/skills-read.ts", "lib/dao/skills-persistence.ts"]
    .map((relativePath) => readFileSync(resolve(process.cwd(), relativePath), "utf8"))
    .join("\n");

  it("has no 503 result literal left that omits errorOrigin", () => {
    // Every backend failure is built by `skillBackendFailure`, which sets `errorOrigin: "backend"`.
    // A new `{ …, status: 503 }` literal would go back to being classified by its status number.
    const literals = source.split("\n").filter((line) => /status:\s*503\b/.test(line));
    expect(literals.length).toBeGreaterThan(0);
    for (const line of literals) expect(line).toContain('errorOrigin: "backend"');
    expect(source).toContain("function skillBackendFailure(");
  });

  it("does not interpolate a caller-supplied id into a not-found message", () => {
    expect(source).not.toMatch(/\$\{[^}]*(skillId|recommendationId)[^}]*\}[^`]*(not found|not readable)/i);
    const projection = readFileSync(resolve(process.cwd(), "lib/dao/skills-projection.ts"), "utf8");
    expect(projection).not.toMatch(/\$\{[^}]*recommendationId[^}]*\}[^`]*not found/i);
  });
});

// skill_candidates.id is a uuid column. Postgres refuses a non-uuid literal with 22P02 instead of
// answering "no rows", so the stub reproduces that refusal; a stub that quietly filters would hide it.
describe("POST /api/skills/actions — a skill id that is not a uuid", () => {
  const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

  function uuidStrictSession() {
    const lookups: string[] = [];
    const from = vi.fn(() => {
      let id: string | undefined;
      const chain: Record<string, unknown> = {
        select() { return chain; },
        eq(column: string, value: string) {
          if (column === "id") id = value;
          return chain;
        },
        is() { return chain; },
        or() { return chain; },
        not() { return chain; },
        in() { return chain; },
        order() { return chain; },
        limit() { return chain; },
        async maybeSingle() {
          if (id !== undefined) lookups.push(id);
          return id !== undefined && !UUID.test(id)
            ? { data: null, error: { code: "22P02", message: `invalid input syntax for type uuid: "${id}"` } }
            : { data: null, error: null };
        }
      };
      return chain;
    });
    mocks.getRequestDbClient.mockResolvedValue({
      kind: "supabase",
      url: "https://example.supabase.co",
      client: {
        auth: {
          getUser: async () => ({
            data: { user: { id: "user_ayse", email: "user_ayse@example.invalid", user_metadata: {} } },
            error: null
          })
        },
        from
      }
    } as unknown as DbClient);
    return { lookups };
  }

  it.each(["not-a-uuid", "skill_repo_skeleton_completion", "x".repeat(300)])(
    "answers the skill-not-found 404 for %j without querying the table",
    async (id) => {
      const tenant = uuidStrictSession();

      const response = await postAction(post("/api/skills/actions", { skillId: id, action: "approve" }));

      expect(response.status).toBe(404);
      expect(await response.json()).toEqual(SKILL_NOT_FOUND);
      expect(tenant.lookups).toEqual([]);
    }
  );

  it("still looks a well-formed uuid up", async () => {
    const tenant = uuidStrictSession();

    const response = await postAction(post("/api/skills/actions", { skillId: SKILL_ID, action: "approve" }));

    expect(response.status).toBe(404);
    expect(tenant.lookups).toEqual([SKILL_ID]);
  });
});
