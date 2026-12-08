import { createDemoDataset } from "@serai/core";
import type { HubActor, HubDataset } from "@serai/core";
import type { NextRequest } from "next/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { DbClient } from "../lib/db";

// S6-F1(b). The rename-collision guard in `lib/dao/skills.ts` reads "every live skill name in
// scope" through `readScopedLiveSkillNames`. That read is window-bounded
// (`SKILL_DASHBOARD_ROW_LIMIT`, newest first), so WHERE the liveness predicate runs decides
// whether the guard can see a collision at all: filtering archived/deprecated rows out in JS
// AFTER the limit lets dead rows consume the whole window, and the live sibling that owns the
// requested slug falls off the end — the request then mints a second live candidate on one slug,
// which is exactly the state the 409 exists to prevent.
//
// The seams mirror the sibling `skills-actions-governed-edit` suite (request db client + runtime
// store + scope resolution mocked; the DAO and every `@serai/core` primitive REAL), with one
// deliberate difference: the tenant client below is an honest mini-PostgREST — it applies the
// server-side filters, THEN orders, THEN truncates to `.limit()`. A fake that ignores `.limit()`
// cannot observe this defect, because the defect IS the limit.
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
// The cap under test is the DAO's own, imported rather than restated: a changed cap must move the
// fixture with it, never leave the test asserting a stale window.
const { SKILL_DASHBOARD_ROW_LIMIT } = await import("../lib/dao/skills");

const WORKSPACE_ID = "ws_demo";
const PROJECT_ID = "00000000-0000-4000-8000-000000000002";
const SKILL_ID = "00000000-0000-4000-8000-0000000003aa";
const LIVE_SIBLING_ID = "00000000-0000-4000-8000-0000000005aa";
const EDITOR_SEAT_ID = "00000000-0000-4000-8000-0000000004aa";

const STORED_BODY = "# Agent Skill\n\nUse this for repeated dashboard curation flows.\n";
const REVISED_BODY = [
  "# Agent Skill",
  "",
  "Use this when the dashboard curation queue has more than five open candidates.",
  "",
  "1. Open the Skill Forge dashboard.",
  "2. Approve the candidates whose evidence names a receipt.",
  "3. Archive the rest with a reason.",
  ""
].join("\n");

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
    name: "rollback-runbook",
    description: "Curation fixture",
    trigger_reason: "repeated workflow",
    status: "active",
    origin: "agent",
    source_receipt_ids: [],
    evidence: {},
    metadata: {},
    revision: 0,
    draft_manifest: {},
    draft_content: STORED_BODY,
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

/**
 * A window of dead rows that is strictly NEWER than `liveUpdatedAt`, so on `updated_at desc` they
 * occupy every slot the bounded read has before the live row is reached. One more than the limit
 * on purpose: at exactly the limit the live row is still the (limit+1)-th and already invisible,
 * and one extra proves the window is full rather than borderline.
 */
function deadSiblings(count: number, status: "archived" | "deprecated" = "archived") {
  return Array.from({ length: count }, (_, index) => candidateRow({
    id: `00000000-0000-4000-8000-${String(index).padStart(12, "0")}`,
    name: `retired-runbook-${index}`,
    status,
    updated_at: `2026-06-${String((index % 28) + 1).padStart(2, "0")}T12:00:00.000Z`
  }));
}

type Filter = (row: Record<string, unknown>) => boolean;

/**
 * Honest-enough PostgREST: filters, then order, then limit — the order the server applies them.
 */
function tenantClient(userId: string | null, rows: Record<string, unknown>[]) {
  let candidate = rows[0] as Record<string, unknown>;
  const updates: Record<string, Record<string, unknown>[]> = {};
  const inserts: Record<string, Record<string, unknown>[]> = {};
  const upserts: Record<string, Record<string, unknown>[]> = {};
  const reads: { table: string; columns: string; limit?: number; statuses: string[] }[] = [];

  function rowsFor(table: string): Record<string, unknown>[] {
    if (table !== "skill_candidates") return [];
    return [candidate, ...rows.slice(1)];
  }

  function builder(table: string) {
    let mode: "select" | "insert" | "update" | "upsert" | "delete" = "select";
    let payload: Record<string, unknown> | Record<string, unknown>[] | undefined;
    const filters: Filter[] = [];
    let orderBy: { column: string; ascending: boolean } | undefined;
    let rowLimit: number | undefined;
    let columns = "";

    const execute = () => {
      if (mode === "update" || mode === "upsert") {
        const patch = Array.isArray(payload) ? payload[0] ?? {} : payload ?? {};
        const target = mode === "update" ? updates : upserts;
        target[table] = [...(target[table] ?? []), patch];
        if (table === "skill_candidates") candidate = { ...candidate, ...patch };
        return { data: table === "skill_candidates" ? candidate : patch, error: null };
      }
      if (mode === "insert") {
        const inserted = Array.isArray(payload) ? payload : payload ? [payload] : [];
        inserts[table] = [...(inserts[table] ?? []), ...inserted];
        return { data: payload ?? {}, error: null };
      }
      if (mode === "delete") return { data: null, error: null };
      let data = rowsFor(table).filter((row) => filters.every((filter) => filter(row)));
      if (orderBy) {
        const { column, ascending } = orderBy;
        data = [...data].sort((left, right) => {
          const a = String(left[column] ?? "");
          const b = String(right[column] ?? "");
          return ascending ? a.localeCompare(b) : b.localeCompare(a);
        });
      }
      if (typeof rowLimit === "number") data = data.slice(0, rowLimit);
      reads.push({ table, columns, limit: rowLimit, statuses: data.map((row) => String(row.status ?? "")) });
      return { data, error: null };
    };

    const chain: Record<string, unknown> = {
      select(selected?: string) { columns = selected ?? ""; return chain; },
      delete() { mode = "delete"; return chain; },
      insert(row: Record<string, unknown> | Record<string, unknown>[]) { mode = "insert"; payload = row; return chain; },
      update(row: Record<string, unknown>) { mode = "update"; payload = row; return chain; },
      upsert(row: Record<string, unknown> | Record<string, unknown>[]) { mode = "upsert"; payload = row; return chain; },
      eq(column: string, value: unknown) {
        filters.push((row) => String(row[column] ?? "") === String(value));
        return chain;
      },
      is(column: string, value: unknown) {
        filters.push((row) => (value === null ? row[column] === null || row[column] === undefined : row[column] === value));
        return chain;
      },
      in(column: string, values: unknown[]) {
        filters.push((row) => values.map((value) => String(value)).includes(String(row[column] ?? "")));
        return chain;
      },
      not(column: string, operator: string, value: string) {
        // Only the one operator this DAO uses; anything else must fail loudly rather than silently
        // pass every row and make a bounded read look correct.
        if (operator !== "in") throw new Error(`fake client: unsupported not(${operator})`);
        const list = value.replace(/^\(|\)$/g, "").split(",").map((entry) => entry.trim().replace(/^"|"$/g, ""));
        filters.push((row) => !list.includes(String(row[column] ?? "")));
        return chain;
      },
      or(expression: string) {
        // `scope.eq.global,project_id.eq.<id>` — the only shape `lib/dao/skills.ts` builds.
        const clauses = expression.split(",").map((clause) => {
          const [column = "", operator = "", value = ""] = clause.split(".");
          return { column, operator, value };
        });
        filters.push((row) => clauses.some(({ column, operator, value }) => operator === "eq" && String(row[column] ?? "") === value));
        return chain;
      },
      order(column: string, options?: { ascending?: boolean }) {
        orderBy = { column, ascending: options?.ascending !== false };
        return chain;
      },
      limit(count: number) { rowLimit = count; return chain; },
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
  return { client, from, updates, inserts, upserts, reads, currentCandidate: () => candidate };
}

function sessionAs(userId: string | null, rows: Record<string, unknown>[]) {
  const tenant = tenantClient(userId, rows);
  mocks.getRequestDbClient.mockResolvedValue({
    kind: "supabase",
    url: "https://example.supabase.co",
    client: tenant.client
  } as unknown as DbClient);
  return tenant;
}

function editRequest(body: Record<string, unknown>): NextRequest {
  return new Request("http://localhost/api/skills/actions", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      cookie: `serai_workspace_id=${WORKSPACE_ID}; serai_project_id=${PROJECT_ID}`
    },
    body: JSON.stringify({ skillId: SKILL_ID, action: "edit", ...body })
  }) as NextRequest;
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-09-22T10:30:00.000Z"));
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
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

describe("rename-collision scan is bounded AFTER the liveness filter", () => {
  it("still refuses when more than a full window of dead rows is newer than the live sibling", async () => {
    const liveSibling = candidateRow({
      id: LIVE_SIBLING_ID,
      name: "deploy-runbook",
      updated_at: "2026-01-02T12:00:00.000Z"
    });
    const tenant = sessionAs("user_ayse", [
      candidateRow({ updated_at: "2026-01-01T12:00:00.000Z" }),
      ...deadSiblings(SKILL_DASHBOARD_ROW_LIMIT + 1),
      liveSibling
    ]);

    const response = await POST(editRequest({ name: "deploy runbook", draftContent: REVISED_BODY }));

    expect(response.status).toBe(409);
    await expect(response.json()).resolves.toMatchObject({
      kind: "error",
      message: "Another live skill in this scope already uses that name. Pick a different name."
    });
    expect(tenant.updates.skill_candidates ?? []).toHaveLength(0);
    expect(tenant.inserts.tool_call_receipts ?? []).toHaveLength(0);
    expect(tenant.currentCandidate().name).toBe("rollback-runbook");
    expect(tenant.currentCandidate().draft_content).toBe(STORED_BODY);
  });

  it("spends the bounded window on live rows, never on dead ones", async () => {
    const liveSibling = candidateRow({
      id: LIVE_SIBLING_ID,
      name: "deploy-runbook",
      updated_at: "2026-01-02T12:00:00.000Z"
    });
    const tenant = sessionAs("user_ayse", [
      candidateRow({ updated_at: "2026-01-01T12:00:00.000Z" }),
      ...deadSiblings(SKILL_DASHBOARD_ROW_LIMIT + 1),
      liveSibling
    ]);

    await POST(editRequest({ name: "deploy runbook", draftContent: REVISED_BODY }));

    // The mechanism behind the refusal above, asserted on the wire rather than on a call count:
    // the read that truncates to the dashboard cap must come back with no archived/deprecated
    // row in it. If the predicate runs in JS after the limit, this window is all dead rows.
    // The liveness read is the narrow one: it selects `status` and deliberately never pulls the
    // heavy body column (see the DAO's doc comment), which separates it from the dashboard read
    // that legitimately returns archived rows within the same cap.
    const bounded = tenant.reads.filter((read) => read.table === "skill_candidates"
      && read.limit === SKILL_DASHBOARD_ROW_LIMIT
      && read.columns.includes("status")
      && !read.columns.includes("draft_content"));
    expect(bounded.length).toBeGreaterThan(0);
    for (const read of bounded) {
      expect(read.statuses.filter((status) => status === "archived" || status === "deprecated")).toEqual([]);
    }
  });

  it("still allows the rename when every colliding sibling is dead", async () => {
    const tenant = sessionAs("user_ayse", [
      candidateRow({ updated_at: "2026-01-01T12:00:00.000Z" }),
      ...deadSiblings(SKILL_DASHBOARD_ROW_LIMIT + 1),
      candidateRow({
        id: LIVE_SIBLING_ID,
        name: "deploy-runbook",
        status: "deprecated",
        updated_at: "2026-01-02T12:00:00.000Z"
      })
    ]);

    const response = await POST(editRequest({ name: "deploy runbook", draftContent: REVISED_BODY }));

    expect(response.status).toBe(201);
    expect(tenant.currentCandidate().name).toBe("deploy-runbook");
  });

  it("normalizes a punctuation-only rename instead of refusing it", async () => {
    // S6-F1(c): `slugifySkillName` falls back to "agent-skill" and never returns "", so the
    // `if (!slug) return 400` branch the guard used to carry was unreachable. This pins the real
    // observable behaviour that replaced the dead branch.
    const tenant = sessionAs("user_ayse", [candidateRow({ updated_at: "2026-01-01T12:00:00.000Z" })]);

    const response = await POST(editRequest({ name: "!!!", draftContent: REVISED_BODY }));

    expect(response.status).toBe(201);
    expect(tenant.currentCandidate().name).toBe("agent-skill");
  });
});
