import { createDemoDataset } from "@serai/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../lib/db", () => ({ getDbClient: vi.fn() }));
vi.mock("../lib/scope-resolver", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../lib/scope-resolver")>();
  return { ...actual, resolveWebScope: vi.fn() };
});
// The candidate mutator clears the F-WEB-SKILL-MUTATION-AUTH-WALL-001 write wall before it
// touches tenant rows, so these lifecycle cases run as an authorized workspace owner. The wall's
// own contract (401 / 403 / viewer denial) is pinned in api-skills-actions-authz.test.ts.
vi.mock("../lib/runtime-store", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../lib/runtime-store")>();
  return { ...actual, loadRuntimeStore: vi.fn() };
});

import { getDbClient } from "../lib/db";
import { loadRuntimeStore } from "../lib/runtime-store";
import { resolveWebScope } from "../lib/scope-resolver";
import { recordSkillCandidateAction } from "../lib/dao/skills";

const WORKSPACE_ID = "00000000-0000-4000-8000-000000000001";
const PROJECT_ID = "00000000-0000-4000-8000-000000000002";
const OWNER_ID = "00000000-0000-4000-8000-000000000003";
const ACTOR_ID = "00000000-0000-4000-8000-000000000004";
const FORGED_ACTOR_ID = "00000000-0000-4000-8000-000000000005";
const SKILL_ID = "00000000-0000-4000-8000-0000000003aa";

const baseCandidateRow = {
  id: SKILL_ID,
  workspace_id: WORKSPACE_ID,
  project_id: PROJECT_ID,
  scope: "project",
  session_id: null,
  actor_id: ACTOR_ID,
  name: "agent skill",
  description: "Lifecycle fixture",
  trigger_reason: "repeated workflow",
  status: "active",
  origin: "agent",
  source_receipt_ids: [],
  evidence: {},
  metadata: {},
  revision: 0,
  draft_manifest: {},
  draft_content: "# Agent Skill\n\nUse this for repeated test workflows.\n",
  embedding: null,
  duplicate_of: null,
  model_provider: null,
  model_name: null,
  draft_prompt_hash: null,
  validation_result: {},
  created_at: "2026-05-20T12:00:00.000Z",
  updated_at: "2026-05-20T12:00:00.000Z"
};

const baseUsageRow = {
  id: "00000000-0000-4000-8000-0000000004aa",
  workspace_id: WORKSPACE_ID,
  project_id: PROJECT_ID,
  scope: "project",
  skill_id: SKILL_ID,
  name: "agent skill",
  origin: "agent",
  lifecycle_state: "active",
  agent_created: true,
  pinned: false,
  view_count: 0,
  use_count: 0,
  patch_count: 0,
  last_viewed_at: null,
  last_used_at: null,
  last_patched_at: null,
  archived_at: null,
  metadata: {},
  created_at: "2026-05-20T12:00:00.000Z",
  updated_at: "2026-05-20T12:00:00.000Z"
};

// `identities` switches the agent_identities table from the single fixed row to a real filtered
// table: `eq` / `is` are applied, so a lookup for a seat another owner holds finds nothing — the
// property the cross-seat cases below depend on.
function fakeClient(options: { identities?: Record<string, unknown>[]; workspaceWide?: boolean } = {}) {
  const scopeColumns = options.workspaceWide ? { project_id: null, scope: "global" } : {};
  let candidateRow = { ...baseCandidateRow, ...scopeColumns };
  let usageRow = { ...baseUsageRow, ...scopeColumns };
  const deleteOrder: string[] = [];
  const inserts: Record<string, Record<string, unknown>[]> = {};
  const upserts: Record<string, Record<string, unknown>[]> = {};
  const updates: Record<string, Record<string, unknown>[]> = {};

  function rowsFor(table: string): Record<string, unknown>[] {
    if (table === "skill_candidates") return [candidateRow];
    if (table === "skill_usage_records") return [usageRow];
    if (table === "agent_identities") {
      if (options.identities) return options.identities;
      return [{ id: ACTOR_ID, workspace_id: WORKSPACE_ID, project_id: PROJECT_ID, owner_id: OWNER_ID, surface: "codex" }];
    }
    return [];
  }

  function push(target: Record<string, Record<string, unknown>[]>, table: string, row: Record<string, unknown>) {
    target[table] = [...(target[table] ?? []), row];
  }

  function applyPatch(table: string, patch: Record<string, unknown>) {
    if (table === "skill_candidates") candidateRow = { ...candidateRow, ...patch };
    if (table === "skill_usage_records") usageRow = { ...usageRow, ...patch };
  }

  function builder(table: string) {
    let mode: "select" | "insert" | "update" | "upsert" | "delete" = "select";
    let payload: Record<string, unknown> | Record<string, unknown>[] | undefined;
    const excluded: { column: string; values: string[] }[] = [];
    const identityFilters: { column: string; value: unknown }[] = [];
    const filterIdentities = table === "agent_identities" && options.identities !== undefined;
    const execute = () => {
      if (mode === "delete") {
        deleteOrder.push(table);
        return { data: null, error: null };
      }
      if (mode === "insert") {
        const records = Array.isArray(payload) ? payload : [payload ?? {}];
        for (const row of records) push(inserts, table, row);
        return { data: records.length === 1 ? records[0] : records, error: null };
      }
      if (mode === "upsert") {
        const records = Array.isArray(payload) ? payload : [payload ?? {}];
        for (const row of records) {
          push(upserts, table, row);
          applyPatch(table, row);
        }
        return { data: records.length === 1 ? records[0] : records, error: null };
      }
      if (mode === "update") {
        const patch = Array.isArray(payload) ? payload[0] ?? {} : payload ?? {};
        push(updates, table, patch);
        applyPatch(table, patch);
        return { data: table === "skill_candidates" ? candidateRow : usageRow, error: null };
      }
      return {
        data: rowsFor(table)
          .filter((row) => excluded.every(({ column, values }) => !values.includes(String(row[column] ?? ""))))
          .filter((row) => identityFilters.every(({ column, value }) => (row[column] ?? null) === value)),
        error: null
      };
    };
    const chain: Record<string, unknown> = {
      select() { return chain; },
      delete() { mode = "delete"; return chain; },
      insert(row: Record<string, unknown> | Record<string, unknown>[]) { mode = "insert"; payload = row; return chain; },
      update(row: Record<string, unknown>) { mode = "update"; payload = row; return chain; },
      upsert(row: Record<string, unknown> | Record<string, unknown>[]) { mode = "upsert"; payload = row; return chain; },
      eq(column: string, value: unknown) {
        if (filterIdentities) identityFilters.push({ column, value });
        return chain;
      },
      is(column: string, value: unknown) {
        if (filterIdentities) identityFilters.push({ column, value });
        return chain;
      },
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

  return {
    client: {
      auth: { getUser: async () => ({ data: { user: { id: OWNER_ID } }, error: null }) },
      from: (table: string) => builder(table)
    },
    deleteOrder,
    inserts,
    upserts,
    updates,
    currentCandidate: () => candidateRow,
    currentUsage: () => usageRow
  };
}

// The seat dataset the write wall authorizes against: OWNER_ID owns WORKSPACE_ID.
const authDataset = (() => {
  const demo = createDemoDataset();
  return {
    ...demo,
    workspaces: [{ ...demo.workspaces[0], id: WORKSPACE_ID, ownerId: OWNER_ID }],
    members: []
  };
})();

describe("recordSkillCandidateAction lifecycle governance", () => {
  beforeEach(() => {
    // Post-launch behavior: setup-env.ts clears SERAI_ACCESS_MODE, which fails safe to closed
    // beta and would deny the write wall before it can evaluate the seat.
    vi.stubEnv("SERAI_ACCESS_MODE", "open");
    vi.mocked(loadRuntimeStore).mockResolvedValue({
      snapshot: () => authDataset
    } as unknown as Awaited<ReturnType<typeof loadRuntimeStore>>);
    vi.mocked(resolveWebScope).mockResolvedValue({
      source: "supabase",
      workspaceId: WORKSPACE_ID,
      projectId: PROJECT_ID,
      ownerId: OWNER_ID,
      workspaceName: "Workspace",
      projectName: "Serai"
    } as unknown as Awaited<ReturnType<typeof resolveWebScope>>);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.clearAllMocks();
  });

  it("archives without hard-deleting and writes receipt, version, and tombstone records", async () => {
    const fake = fakeClient();
    vi.mocked(getDbClient).mockResolvedValue({ kind: "supabase", url: "https://x.supabase.co", client: fake.client } as never);

    const result = await recordSkillCandidateAction({ skillId: SKILL_ID, action: "archive", actorId: ACTOR_ID });

    expect(result.kind).toBe("ok");
    expect(fake.deleteOrder).toEqual([]);
    expect(fake.currentCandidate().status).toBe("archived");
    expect(fake.currentUsage().lifecycle_state).toBe("archived");
    expect(fake.inserts.tool_call_receipts?.some((row) => row.tool_name === "hub_skill_lifecycle_archive")).toBe(true);
    expect(fake.inserts.resource_versions?.some((row) => row.operation === "archive")).toBe(true);
    expect(fake.inserts.skill_tombstones?.[0]).toMatchObject({ archived_skill_id: SKILL_ID });
  });

  it("restores an archived skill through a receipt-backed version instead of recreating it", async () => {
    const fake = fakeClient();
    vi.mocked(getDbClient).mockResolvedValue({ kind: "supabase", url: "https://x.supabase.co", client: fake.client } as never);
    await recordSkillCandidateAction({ skillId: SKILL_ID, action: "archive", actorId: ACTOR_ID });

    const result = await recordSkillCandidateAction({ skillId: SKILL_ID, action: "restore", actorId: ACTOR_ID });

    expect(result.kind).toBe("ok");
    expect(fake.deleteOrder).toEqual([]);
    expect(fake.currentCandidate().status).toBe("active");
    expect(fake.currentUsage().lifecycle_state).toBe("active");
    expect(fake.inserts.tool_call_receipts?.some((row) => row.tool_name === "hub_skill_lifecycle_reactivate")).toBe(true);
    expect(fake.inserts.resource_versions?.some((row) => row.operation === "restore")).toBe(true);
  });

  it("approves through a hub_install_skill receipt and an update-operation version without hard-deleting", async () => {
    const fake = fakeClient();
    vi.mocked(getDbClient).mockResolvedValue({ kind: "supabase", url: "https://x.supabase.co", client: fake.client } as never);

    const result = await recordSkillCandidateAction({ skillId: SKILL_ID, action: "approve", actorId: ACTOR_ID });

    expect(result.kind).toBe("ok");
    expect(fake.deleteOrder).toEqual([]);
    expect(fake.currentCandidate().status).toBe("active");
    expect(fake.inserts.tool_call_receipts?.some((row) => row.tool_name === "hub_install_skill")).toBe(true);
    expect(
      fake.inserts.resource_versions?.some((row) => row.resource_kind === "skill" && row.operation === "update")
    ).toBe(true);
  });

  it("attributes lifecycle receipts to an actor owned by the authenticated user, never a client-supplied UUID", async () => {
    const fake = fakeClient();
    vi.mocked(getDbClient).mockResolvedValue({ kind: "supabase", url: "https://x.supabase.co", client: fake.client } as never);

    const result = await recordSkillCandidateAction({
      skillId: SKILL_ID,
      action: "approve",
      actorId: FORGED_ACTOR_ID
    });

    expect(result.kind).toBe("ok");
    const receipt = fake.inserts.tool_call_receipts?.find((row) => row.tool_name === "hub_install_skill");
    expect(receipt?.actor_id).toBe(ACTOR_ID);
    expect(receipt?.actor_id).not.toBe(FORGED_ACTOR_ID);
  });

  describe("cross-seat attribution", () => {
    const OTHER_OWNER_ID = "00000000-0000-4000-8000-000000000013";
    const OTHER_PROJECT_ID = "00000000-0000-4000-8000-000000000012";
    const WALL_SEAT_ID = "00000000-0000-4000-8000-000000000021";
    const SECOND_OWN_SEAT_ID = "00000000-0000-4000-8000-000000000022";
    const GLOBAL_OWN_SEAT_ID = "00000000-0000-4000-8000-000000000023";
    const OTHER_PROJECT_SEAT_ID = "00000000-0000-4000-8000-000000000024";
    const VICTIM_SEAT_ID = "00000000-0000-4000-8000-000000000025";

    const identity = (id: string, ownerId: string, projectId: string | null, surface: string) =>
      ({ id, workspace_id: WORKSPACE_ID, project_id: projectId, owner_id: ownerId, surface, created_at: "2026-05-20T12:00:00.000Z" });
    const seat = (id: string, ownerId: string, projectId: string | undefined, surface: string) => ({
      ...createDemoDataset().actors[0]!,
      id, workspaceId: WORKSPACE_ID, projectId, ownerId, surface, scope: projectId ? "project" : "global"
    });
    const victimIdentity = identity(VICTIM_SEAT_ID, OTHER_OWNER_ID, PROJECT_ID, "codex");
    const victimSeat = seat(VICTIM_SEAT_ID, OTHER_OWNER_ID, PROJECT_ID, "codex");

    function arrange(input: {
      seats: ReturnType<typeof seat>[];
      identities: Record<string, unknown>[];
      projectId?: string;
    }) {
      const fake = fakeClient({ identities: input.identities, workspaceWide: "projectId" in input && !input.projectId });
      vi.mocked(getDbClient).mockResolvedValue({ kind: "supabase", url: "https://x.supabase.co", client: fake.client } as never);
      vi.mocked(loadRuntimeStore).mockResolvedValue({
        snapshot: () => ({ ...authDataset, actors: input.seats })
      } as unknown as Awaited<ReturnType<typeof loadRuntimeStore>>);
      if ("projectId" in input) {
        vi.mocked(resolveWebScope).mockResolvedValue({
          source: "supabase",
          workspaceId: WORKSPACE_ID,
          projectId: input.projectId,
          ownerId: OWNER_ID,
          workspaceName: "Workspace",
          projectName: "Serai"
        } as unknown as Awaited<ReturnType<typeof resolveWebScope>>);
      }
      return fake;
    }

    // Every durable row the action writes that names an actor.
    function attributedActorIds(fake: ReturnType<typeof fakeClient>): string[] {
      return [
        ...(fake.inserts.tool_call_receipts ?? []),
        ...(fake.inserts.resource_versions ?? [])
      ].map((row) => String(row.actor_id));
    }

    const actions = ["archive", "restore", "approve"] as const;

    async function runAction(fake: ReturnType<typeof fakeClient>, action: typeof actions[number], actorId: string | undefined) {
      if (action === "restore") {
        const archived = await recordSkillCandidateAction({ skillId: SKILL_ID, action: "archive", actorId });
        expect(archived.kind).toBe("ok");
        for (const table of Object.keys(fake.inserts)) delete fake.inserts[table];
      }
      return recordSkillCandidateAction({ skillId: SKILL_ID, action, actorId });
    }

    it.each(actions)("%s names the session owner's seat when the client names another owner's seat", async (action) => {
      const fake = arrange({
        seats: [victimSeat, seat(WALL_SEAT_ID, OWNER_ID, PROJECT_ID, "codex")],
        identities: [victimIdentity, identity(WALL_SEAT_ID, OWNER_ID, PROJECT_ID, "codex")]
      });

      const result = await runAction(fake, action, VICTIM_SEAT_ID);

      expect(result.kind).toBe("ok");
      const actorIds = attributedActorIds(fake);
      expect(actorIds.length).toBeGreaterThanOrEqual(2);
      expect(new Set(actorIds)).toEqual(new Set([WALL_SEAT_ID]));
    });

    it.each(actions)("%s names the seat the write wall resolved, not another seat of the same owner the client picks", async (action) => {
      const fake = arrange({
        seats: [seat(WALL_SEAT_ID, OWNER_ID, PROJECT_ID, "codex"), seat(SECOND_OWN_SEAT_ID, OWNER_ID, PROJECT_ID, "claude-code")],
        identities: [identity(WALL_SEAT_ID, OWNER_ID, PROJECT_ID, "codex"), identity(SECOND_OWN_SEAT_ID, OWNER_ID, PROJECT_ID, "claude-code")]
      });

      const result = await runAction(fake, action, SECOND_OWN_SEAT_ID);

      expect(result.kind).toBe("ok");
      expect(new Set(attributedActorIds(fake))).toEqual(new Set([WALL_SEAT_ID]));
    });

    it.each(actions)("%s falls back to a seat the session owner holds when the snapshot carries none, never the named one", async (action) => {
      const fake = arrange({
        seats: [victimSeat],
        identities: [victimIdentity, identity(GLOBAL_OWN_SEAT_ID, OWNER_ID, null, "codex")]
      });

      const result = await runAction(fake, action, VICTIM_SEAT_ID);

      expect(result.kind).toBe("ok");
      expect(new Set(attributedActorIds(fake))).toEqual(new Set([GLOBAL_OWN_SEAT_ID]));
    });

    it.each(["archive", "approve"] as const)("%s is refused with 403 and records no receipt when the session owner holds no seat", async (action) => {
      const fake = arrange({ seats: [victimSeat], identities: [victimIdentity] });

      const result = await recordSkillCandidateAction({ skillId: SKILL_ID, action, actorId: VICTIM_SEAT_ID });

      expect(result).toMatchObject({ kind: "error", status: 403, message: "Skill lifecycle actions require a persisted agent identity." });
      expect(fake.inserts.tool_call_receipts ?? []).toEqual([]);
      expect(fake.inserts.resource_versions ?? []).toEqual([]);
      // A refused action leaves the candidate exactly as it was: no unreceipted status change.
      expect(fake.updates.skill_candidates ?? []).toEqual([]);
      expect(fake.upserts.skill_candidates ?? []).toEqual([]);
      expect(fake.currentCandidate().status).toBe(baseCandidateRow.status);
    });

    it.each(actions)("%s in a workspace-wide scope does not name a seat bound to a project", async (action) => {
      // With no project in scope the wall accepts any seat of the owner, including one bound to
      // a project. A workspace-wide action is attributed to a workspace-wide seat.
      const fake = arrange({
        projectId: undefined,
        seats: [seat(OTHER_PROJECT_SEAT_ID, OWNER_ID, OTHER_PROJECT_ID, "codex"), seat(GLOBAL_OWN_SEAT_ID, OWNER_ID, undefined, "codex")],
        identities: [identity(OTHER_PROJECT_SEAT_ID, OWNER_ID, OTHER_PROJECT_ID, "codex"), identity(GLOBAL_OWN_SEAT_ID, OWNER_ID, null, "codex")]
      });

      const result = await runAction(fake, action, OTHER_PROJECT_SEAT_ID);

      expect(result.kind).toBe("ok");
      expect(new Set(attributedActorIds(fake))).toEqual(new Set([GLOBAL_OWN_SEAT_ID]));
    });
  });
});
