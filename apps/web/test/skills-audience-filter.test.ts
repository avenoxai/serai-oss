import { createDemoDataset, InMemoryHubStore, type HubDataset, type SkillOrigin } from "@serai/core";
import type { NextRequest } from "next/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { DbClient } from "../lib/db";

// RDM1001-15. The web skills DAO loaded candidates by workspace + project only; the audience
// marking was read, but only to label each row. A member outside a seat-private draft's audience
// therefore received the draft (name, description, receipts, support files, improvements) through
// GET /api/skills, and a write-capable one could approve or edit it by id through
// POST /api/skills/actions and get the full candidate, body included, in the answer.
//
// The DAO stays REAL in this suite and the audience rule is core's own (`isAudienceReadable`), so
// what is pinned here is the wiring: which viewer, which snapshot, and that every derived section
// of the dashboard is computed from the visible set. Only the request seams are replaced.
const mocks = vi.hoisted(() => ({
  getRequestDbClient: vi.fn(),
  resolveWebScope: vi.fn(),
  requireWebScope: vi.fn(),
  loadRuntimeStore: vi.fn(),
  loadRuntimeStoreSnapshot: vi.fn()
}));

vi.mock("../lib/request-context", async () => {
  const actual = await vi.importActual<typeof import("../lib/request-context")>("../lib/request-context");
  return { ...actual, getRequestDbClient: mocks.getRequestDbClient };
});
vi.mock("../lib/scope-resolver", async () => {
  const actual = await vi.importActual<typeof import("../lib/scope-resolver")>("../lib/scope-resolver");
  return { ...actual, resolveWebScope: mocks.resolveWebScope, requireWebScope: mocks.requireWebScope };
});
vi.mock("../lib/runtime-store", async () => {
  const actual = await vi.importActual<typeof import("../lib/runtime-store")>("../lib/runtime-store");
  return {
    ...actual,
    loadRuntimeStore: mocks.loadRuntimeStore,
    loadRuntimeStoreSnapshot: mocks.loadRuntimeStoreSnapshot
  };
});

const {
  decideSkillImprovement,
  listSkillDashboard,
  recordSkillCandidateAction,
  recordSkillCurationRun,
  recordSkillForgeReview,
  recordSkillRecommendationDismissal
} = await import("../lib/dao/skills");
const { GET } = await import("../app/api/skills/route");

const WORKSPACE_ID = "ws_demo";
const PROJECT_ID = "00000000-0000-4000-8000-000000000002";
const PUBLIC_ID = "00000000-0000-4000-8000-0000000003a1";
const PRIVATE_ID = "00000000-0000-4000-8000-0000000003a2";
const ORPHAN_ID = "00000000-0000-4000-8000-0000000003a3";
const PRIVATE_CLUSTER_ID = "00000000-0000-4000-8000-0000000003a4";

// Demo seats: user_avenox owns the workspace, user_ayse is an editor, user_reader is a viewer.
// The private draft belongs to user_ayse's seat. A second editor is added so the action path has a
// write-capable member who is NOT in the draft's audience.
const WORKSPACE_OWNER = "user_avenox";
const SEAT_OWNER = "user_ayse";
const OUTSIDE_VIEWER = "user_reader";
const OUTSIDE_EDITOR = "user_second_editor";

const PUBLIC_NAME = "zeta-shared-release-runbook";
const PRIVATE_NAME = "omega-private-draft-procedure";
const PRIVATE_DESCRIPTION = "Seat-private notes on the omega rollout.";
const PRIVATE_SUPPORT_PATH = "references/omega-private-notes.md";
const PRIVATE_IMPROVEMENT_DETAIL = "omega procedure references a retired tool";
const ORPHAN_NAME = "sigma-orphan-private-usage";

function seatPrivateMarking(resourceId: string): HubDataset["resourceMarkings"][number] {
  return {
    id: `marking_${resourceId}`,
    workspaceId: WORKSPACE_ID,
    resourceKind: "skill",
    resourceId,
    audience: "seat-private",
    seatOwnerId: SEAT_OWNER,
    projectId: PROJECT_ID,
    createdAt: "2026-05-20T12:00:00.000Z",
    updatedAt: "2026-05-20T12:00:00.000Z"
  };
}

function audienceDataset(overrides: Partial<HubDataset> = {}): HubDataset {
  const demo = createDemoDataset();
  const template = demo.members.find((member) => member.workspaceId === WORKSPACE_ID && member.userId === SEAT_OWNER);
  if (!template) throw new Error("demo dataset no longer seats user_ayse; pick another editor fixture");
  return {
    ...demo,
    members: [...demo.members, { ...template, id: "member_second_editor", userId: OUTSIDE_EDITOR, role: "editor" }],
    resourceMarkings: [...demo.resourceMarkings, seatPrivateMarking(PRIVATE_ID), seatPrivateMarking(ORPHAN_ID)],
    // complete-marking-set: the fixture holds every marking of the workspace in memory.
    resourceMarkingHorizons: [],
    ...overrides
  };
}

function candidateRow(id: string, name: string, description: string, origin: SkillOrigin = "agent") {
  return {
    id,
    workspace_id: WORKSPACE_ID,
    project_id: PROJECT_ID,
    scope: "project",
    session_id: null,
    actor_id: null,
    name,
    description,
    trigger_reason: "repeated workflow",
    status: "draft",
    origin,
    source_receipt_ids: [],
    evidence: {},
    metadata: {},
    revision: 0,
    draft_manifest: {},
    draft_content: `# ${name}\n\nUse this for repeated dashboard flows.\n`,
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

function usageRow(skillId: string, name: string) {
  return {
    id: `usage_${skillId}`,
    workspace_id: WORKSPACE_ID,
    project_id: PROJECT_ID,
    scope: "project",
    skill_id: skillId,
    name,
    origin: "agent",
    lifecycle_state: "active",
    agent_created: true,
    pinned: false,
    view_count: 1,
    use_count: 1,
    patch_count: 0,
    last_viewed_at: null,
    last_used_at: null,
    last_patched_at: null,
    outcomes: null,
    last_outcome_at: null,
    archived_at: null,
    metadata: {},
    created_at: "2026-05-20T12:00:00.000Z",
    updated_at: "2026-05-20T12:00:00.000Z"
  };
}

/** A tenant client that answers every table read with its fixture rows, whatever the filter. */
function tenantClient(userId: string, privateOrigin: SkillOrigin = "agent") {
  const tables: Record<string, Record<string, unknown>[]> = {
    skill_candidates: [
      candidateRow(PUBLIC_ID, PUBLIC_NAME, "Shared release steps."),
      candidateRow(PRIVATE_ID, PRIVATE_NAME, PRIVATE_DESCRIPTION, privateOrigin)
    ],
    skill_usage_records: [
      usageRow(PUBLIC_ID, PUBLIC_NAME),
      usageRow(PRIVATE_ID, PRIVATE_NAME),
      // A usage row whose candidate is outside the loaded window: judged by its own marking.
      usageRow(ORPHAN_ID, ORPHAN_NAME)
    ],
    skill_support_files: [{ candidate_id: PRIVATE_ID, path: PRIVATE_SUPPORT_PATH }],
    skill_improvements: [
      {
        id: "00000000-0000-4000-8000-0000000007a2",
        workspace_id: WORKSPACE_ID,
        project_id: PROJECT_ID,
        scope: "project",
        skill_id: PRIVATE_ID,
        cluster_id: null,
        cluster_revision: null,
        recommended_action: null,
        skill_name: PRIVATE_NAME,
        sources: [{ kind: "staleness", detail: PRIVATE_IMPROVEMENT_DETAIL }],
        verdict: null,
        status: "open",
        resolved_by: null,
        dismiss_reason: null,
        created_at: "2026-05-20T12:00:00.000Z",
        updated_at: "2026-05-20T12:00:00.000Z"
      }
    ],
    skill_forge_clusters: [{
      id: PRIVATE_CLUSTER_ID, workspace_id: WORKSPACE_ID, project_id: PROJECT_ID, scope: "project",
      workflow_fingerprint: "private-workflow", correction_hash: null, observation_ids: [],
      observation_count: 2, session_count: 2, actor_ids: [], signal_kinds: ["tool-sequence"],
      recommended_action: "improve", recommended_skill_id: PRIVATE_ID, confidence: 0.9, metadata: {},
      created_at: "2026-05-20T12:00:00.000Z", updated_at: "2026-05-20T12:00:00.000Z"
    }],
    resource_scope_bindings: [{ resource_id: PRIVATE_ID, audience: "seat-private" }]
  };
  const writes: { table: string; mode: string }[] = [];
  const inserted: { table: string; row: unknown }[] = [];

  function builder(table: string) {
    let mode: "select" | "insert" | "update" | "upsert" | "delete" = "select";
    let payload: unknown;
    const execute = () => {
      if (mode !== "select") {
        writes.push({ table, mode });
        return { data: Array.isArray(payload) ? payload[0] ?? null : payload ?? null, error: null };
      }
      return { data: tables[table] ?? [], error: null };
    };
    const chain: Record<string, unknown> = {
      select() { return chain; },
      delete() { mode = "delete"; return chain; },
      insert(row: unknown) { mode = "insert"; payload = row; inserted.push({ table, row }); return chain; },
      update(row: unknown) { mode = "update"; payload = row; return chain; },
      upsert(row: unknown) { mode = "upsert"; payload = row; return chain; },
      eq() { return chain; },
      is() { return chain; },
      or() { return chain; },
      not() { return chain; },
      in() { return chain; },
      order() { return chain; },
      limit() { return chain; },
      async maybeSingle() {
        const result = execute();
        if (table === "skill_candidates" && mode === "select") {
          // The action path reads one candidate by id; this suite only ever targets the private one.
          return { data: (tables.skill_candidates ?? []).find((row) => row.id === PRIVATE_ID) ?? null, error: null };
        }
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
      auth: {
        getUser: async () => ({
          data: { user: { id: userId, email: `${userId}@example.invalid`, user_metadata: {} } },
          error: null
        })
      },
      from: (table: string) => builder(table)
    },
    writes,
    inserted
  };
}

function sessionAs(userId: string, privateOrigin?: SkillOrigin) {
  const tenant = tenantClient(userId, privateOrigin);
  mocks.getRequestDbClient.mockResolvedValue({
    kind: "supabase",
    url: "https://example.supabase.co",
    client: tenant.client
  } as unknown as DbClient);
  return tenant;
}

function useDataset(dataset: HubDataset) {
  mocks.loadRuntimeStore.mockResolvedValue({ snapshot: () => dataset });
  mocks.loadRuntimeStoreSnapshot.mockResolvedValue({ snapshot: () => dataset });
}

async function dashboardFor(userId: string) {
  sessionAs(userId);
  const result = await listSkillDashboard({ workspaceId: WORKSPACE_ID, projectId: PROJECT_ID });
  if (result.kind !== "ok") throw new Error(`expected an ok dashboard, got ${JSON.stringify(result)}`);
  return result.data;
}

const PRIVATE_STRINGS = [
  PRIVATE_ID,
  PRIVATE_NAME,
  PRIVATE_DESCRIPTION,
  PRIVATE_SUPPORT_PATH,
  PRIVATE_IMPROVEMENT_DETAIL,
  ORPHAN_ID,
  ORPHAN_NAME
];

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubEnv("SERAI_ACCESS_MODE", "open");
  const scope = {
    source: "supabase",
    workspaceId: WORKSPACE_ID,
    projectId: PROJECT_ID,
    ownerId: WORKSPACE_OWNER,
    workspaceName: "Northwind",
    projectName: "Serai Agent Hub"
  };
  mocks.resolveWebScope.mockResolvedValue(scope);
  mocks.requireWebScope.mockResolvedValue(scope);
  useDataset(audienceDataset());
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("listSkillDashboard audience filter (RDM1001-15)", () => {
  it.each([
    ["a read-only member", OUTSIDE_VIEWER],
    ["a write-capable member", OUTSIDE_EDITOR]
  ])("hides a seat-private draft and everything derived from it from %s outside its audience", async (_label, userId) => {
    const dashboard = await dashboardFor(userId);

    expect(dashboard.skills.map((row) => row.id)).toEqual([PUBLIC_ID]);
    expect(dashboard.skillImprovements).toEqual([]);
    expect(dashboard.skillImprovementInbox).toEqual([]);
    expect(dashboard.stats.find((stat) => stat.label === "Candidates")?.value).toBe("1");
    // The orphan usage row and the private one are both agent-created; neither may be counted.
    expect(dashboard.stats.find((stat) => stat.label === "Agent-created")?.value).toBe("1");
    const serialized = JSON.stringify(dashboard);
    expect(serialized).toContain(PUBLIC_NAME);
    for (const secret of PRIVATE_STRINGS) expect(serialized).not.toContain(secret);
  });

  it.each([
    ["the seat that owns the draft", SEAT_OWNER],
    ["the workspace owner", WORKSPACE_OWNER]
  ])("still shows the draft, its marking and its improvement to %s", async (_label, userId) => {
    const dashboard = await dashboardFor(userId);

    expect(dashboard.skills.map((row) => row.id).sort()).toEqual([PUBLIC_ID, PRIVATE_ID].sort());
    expect(dashboard.skills.find((row) => row.id === PRIVATE_ID)).toMatchObject({
      name: PRIVATE_NAME,
      audience: "seat-private",
      supportFiles: [PRIVATE_SUPPORT_PATH]
    });
    expect(dashboard.skillImprovementInbox.map((row) => row.skillId)).toEqual([PRIVATE_ID]);
    expect(dashboard.stats.find((stat) => stat.label === "Candidates")?.value).toBe("2");
  });

  it("fails closed for a non-owner when the snapshot cannot vouch for the markings", async () => {
    // An unreadable marking set must not widen to the scope audience: every skill, the unmarked
    // public one included, drops to core's owner-only stand-in.
    useDataset(audienceDataset({ resourceMarkings: [], resourceMarkingHorizons: [{ workspaceId: WORKSPACE_ID, state: "unavailable" }] }));

    const member = await dashboardFor(OUTSIDE_EDITOR);
    expect(member.skills).toEqual([]);

    const owner = await dashboardFor(WORKSPACE_OWNER);
    expect(owner.skills.map((row) => row.id).sort()).toEqual([PUBLIC_ID, PRIVATE_ID].sort());
  });

  it("hydrates the audience section, so a live snapshot can answer the question at all", async () => {
    await dashboardFor(OUTSIDE_VIEWER);

    expect(mocks.loadRuntimeStore).toHaveBeenCalledWith(
      { workspaceId: WORKSPACE_ID, projectId: PROJECT_ID },
      { sections: expect.arrayContaining(["kernel", "resourceAudience"]) }
    );
  });

  it("answers a non-member with the wall's 403 before any tenant read", async () => {
    const tenant = sessionAs("user_ghost_not_a_member");
    const from = vi.spyOn(tenant.client, "from");

    const result = await listSkillDashboard({ workspaceId: WORKSPACE_ID, projectId: PROJECT_ID });

    expect(result).toEqual({ kind: "error", message: "You do not have access to this workspace.", status: 403 });
    expect(from).not.toHaveBeenCalled();
  });
});

describe("GET /api/skills audience filter (RDM1001-15)", () => {
  function getRequest(): NextRequest {
    return new Request("http://localhost/api/skills", {
      headers: { cookie: `serai_workspace_id=${WORKSPACE_ID}; serai_project_id=${PROJECT_ID}` }
    }) as NextRequest;
  }

  it("serves a member outside the audience the dashboard without the private draft", async () => {
    sessionAs(OUTSIDE_VIEWER);

    const response = await GET(getRequest());

    expect(response.status).toBe(200);
    const text = JSON.stringify(await response.json());
    expect(text).toContain(PUBLIC_NAME);
    for (const secret of PRIVATE_STRINGS) expect(text).not.toContain(secret);
  });

  it("serves the owning seat the private draft", async () => {
    sessionAs(SEAT_OWNER);

    const response = await GET(getRequest());

    expect(response.status).toBe(200);
    expect(JSON.stringify(await response.json())).toContain(PRIVATE_NAME);
  });
});

describe("recordSkillCandidateAction audience gate (RDM1001-15)", () => {
  it.each(["approve", "edit", "archive", "restore"] as const)(
    "answers %s on a draft outside the editor's audience like a missing skill and writes nothing",
    async (action) => {
      const tenant = sessionAs(OUTSIDE_EDITOR);

      const result = await recordSkillCandidateAction({
        workspaceId: WORKSPACE_ID,
        projectId: PROJECT_ID,
        skillId: PRIVATE_ID,
        action,
        description: "rewritten by an outsider"
      });

      expect(result).toMatchObject({ kind: "error", status: 404, code: "skill_not_found" });
      expect(tenant.writes).toEqual([]);
      for (const secret of PRIVATE_STRINGS) expect(JSON.stringify(result)).not.toContain(secret);
    }
  );

  it("does not reveal the origin of a hidden skill through the curation-origin refusal", async () => {
    // An imported skill answers 403 "only apply to agent-created skills" to a seat that may see it.
    // To a seat that may not, that wording would confirm the id and name its origin class.
    sessionAs(OUTSIDE_EDITOR, "imported");

    const result = await recordSkillCandidateAction({
      workspaceId: WORKSPACE_ID,
      projectId: PROJECT_ID,
      skillId: PRIVATE_ID,
      action: "approve"
    });

    expect(result).toMatchObject({ kind: "error", status: 404, code: "skill_not_found" });
  });

  it("still lets the owning seat reach the action for its own draft", async () => {
    sessionAs(SEAT_OWNER, "imported");

    const result = await recordSkillCandidateAction({
      workspaceId: WORKSPACE_ID,
      projectId: PROJECT_ID,
      skillId: PRIVATE_ID,
      action: "approve"
    });

    // Past the audience gate, so the origin rule is the one that answers.
    expect(result).toMatchObject({ kind: "error", status: 403 });
    expect(result).not.toMatchObject({ code: "skill_not_found" });
  });

  it("hydrates the audience section for the action's snapshot", async () => {
    sessionAs(OUTSIDE_EDITOR);

    await recordSkillCandidateAction({ workspaceId: WORKSPACE_ID, projectId: PROJECT_ID, skillId: PRIVATE_ID, action: "approve" });

    expect(mocks.loadRuntimeStore).toHaveBeenCalledWith(
      { workspaceId: WORKSPACE_ID, projectId: PROJECT_ID },
      { sections: expect.arrayContaining(["kernel", "resourceAudience"]) }
    );
  });
});

describe("skill mutation audience gate (DO-3762)", () => {
  it("dismissal treats a recommendation for a hidden skill as missing and writes nothing", async () => {
    const tenant = sessionAs(OUTSIDE_EDITOR);
    const result = await recordSkillRecommendationDismissal({
      workspaceId: WORKSPACE_ID, projectId: PROJECT_ID,
      recommendationId: PRIVATE_CLUSTER_ID, reason: "not-useful"
    });
    expect(result).toMatchObject({ kind: "error", status: 404 });
    expect(tenant.writes).toEqual([]);
  });

  it("forge review and curation never plan over the hidden candidate", async () => {
    for (const run of [
      () => recordSkillForgeReview({ workspaceId: WORKSPACE_ID, projectId: PROJECT_ID }),
      () => recordSkillCurationRun({ workspaceId: WORKSPACE_ID, projectId: PROJECT_ID })
    ]) {
      sessionAs(OUTSIDE_EDITOR);
      const result = await run();
      expect(JSON.stringify(result)).not.toContain(PRIVATE_ID);
      expect(JSON.stringify(result)).not.toContain(PRIVATE_NAME);
    }
  });

  it("dismissal still reaches the recommendation for the seat inside the hidden skill's audience", async () => {
    sessionAs(SEAT_OWNER);
    const result = await recordSkillRecommendationDismissal({
      workspaceId: WORKSPACE_ID, projectId: PROJECT_ID,
      recommendationId: PRIVATE_CLUSTER_ID, reason: "not-useful"
    });
    expect(result).not.toMatchObject({ status: 404 });
  });

  describe("improvement decisions", () => {
    const IMPROVEMENT_ID = "00000000-0000-4000-8000-0000000003a5";

    // An admin, not the owner: the workspace owner keeps the privileged fallback even past a
    // seat-private ceiling, an admin does not.
    const ADMIN = "user_skill_admin";

    function storeWithImprovement(maxAudience?: "seat-private"): InMemoryHubStore {
      const dataset = audienceDataset();
      const template = dataset.members.find((member) => member.workspaceId === WORKSPACE_ID && member.userId === SEAT_OWNER)!;
      dataset.members.push({ ...template, id: "member_skill_admin", userId: ADMIN, role: "admin" });
      dataset.resourceMarkings = dataset.resourceMarkings.map((marking) => marking.resourceId === PRIVATE_ID
        ? { ...marking, maxAudience }
        : marking);
      dataset.skillImprovements = [{
        id: IMPROVEMENT_ID,
        workspaceId: WORKSPACE_ID,
        projectId: PROJECT_ID,
        scope: "project",
        skillId: PRIVATE_ID,
        skillName: PRIVATE_NAME,
        sources: [{ kind: "curation", detail: PRIVATE_IMPROVEMENT_DETAIL }],
        verdict: null,
        status: "open",
        createdAt: "2026-05-20T12:00:00.000Z",
        updatedAt: "2026-05-20T12:00:00.000Z"
      } as HubDataset["skillImprovements"][number]];
      const store = new InMemoryHubStore(dataset);
      mocks.loadRuntimeStore.mockResolvedValue(store);
      return store;
    }

    const dismiss = () => decideSkillImprovement({
      workspaceId: WORKSPACE_ID,
      projectId: PROJECT_ID,
      improvementId: IMPROVEMENT_ID,
      resolution: "dismissed",
      reason: "not a workflow we run"
    });

    it("answers not-found to a governance seat a seat-private ceiling keeps out, and decides nothing", async () => {
      const store = storeWithImprovement("seat-private");
      sessionAs(ADMIN);

      const result = await dismiss();

      expect(result).toMatchObject({ kind: "error", status: 404, code: "improvement_not_found" });
      expect(JSON.stringify(result)).not.toContain(PRIVATE_NAME);
      expect(store.snapshot().skillImprovements.find((row) => row.id === IMPROVEMENT_ID)?.status).toBe("open");
    });

    it("still lets the governance seat decide when the skill carries no ceiling", async () => {
      const store = storeWithImprovement();
      sessionAs(ADMIN);

      await dismiss();

      expect(store.snapshot().skillImprovements.find((row) => row.id === IMPROVEMENT_ID)?.status).toBe("dismissed");
    });
  });
});

describe("recordSkillCurationRun audience gate (RDM1001-15)", () => {
  // The run is a write (it persists to skill_curation_runs), so the caller holds a write-capable
  // seat; that seat must still not learn the names or ids of skills outside its audience, neither
  // from the plan it is answered with nor from the plan row it persists for the workspace.
  async function curationRunAs(userId: string) {
    const tenant = sessionAs(userId);
    const result = await recordSkillCurationRun({
      workspaceId: WORKSPACE_ID,
      projectId: PROJECT_ID,
      staleAfterDays: 30,
      archiveAfterDays: 90
    });
    if (result.kind !== "ok") throw new Error(`expected an ok curation run, got ${JSON.stringify(result)}`);
    const persisted = tenant.inserted.filter((write) => write.table === "skill_curation_runs");
    expect(persisted).toHaveLength(1);
    return { plan: result.result.plan, persisted: persisted[0]!.row as { actions: unknown; summary: unknown } };
  }

  it("plans and persists only the skills a write-capable member outside the draft's audience may read", async () => {
    const { plan, persisted } = await curationRunAs(OUTSIDE_EDITOR);

    // The visible skill is still planned, so the filter did not simply drop everything.
    expect(plan.actions.map((action) => action.skillId)).toContain(PUBLIC_ID);
    for (const action of plan.actions) expect([PRIVATE_ID, ORPHAN_ID]).not.toContain(action.skillId);
    const answered = JSON.stringify(plan);
    const stored = JSON.stringify(persisted);
    expect(stored).toContain(PUBLIC_ID);
    for (const secret of PRIVATE_STRINGS) {
      expect(answered).not.toContain(secret);
      expect(stored).not.toContain(secret);
    }
  });

  it.each([
    ["the seat that owns the draft", SEAT_OWNER],
    ["the workspace owner", WORKSPACE_OWNER]
  ])("still plans the private draft for %s", async (_label, userId) => {
    const { plan, persisted } = await curationRunAs(userId);

    const planned = plan.actions.map((action) => action.skillId);
    expect(planned).toEqual(expect.arrayContaining([PUBLIC_ID, PRIVATE_ID]));
    expect(JSON.stringify(persisted)).toContain(PRIVATE_NAME);
  });

  it("hydrates the audience section for the write wall's snapshot", async () => {
    await curationRunAs(OUTSIDE_EDITOR);

    // Every snapshot this run reads, the write wall's included, can vouch for a marking: a
    // kernel-only one would answer core's owner-only stand-in for every skill.
    expect(mocks.loadRuntimeStore).toHaveBeenCalled();
    for (const [, options] of mocks.loadRuntimeStore.mock.calls) {
      expect((options as { sections: string[] }).sections).toEqual(expect.arrayContaining(["kernel", "resourceAudience"]));
    }
  });

  it("refuses a read-only member before any plan is built or persisted", async () => {
    const tenant = sessionAs(OUTSIDE_VIEWER);

    const result = await recordSkillCurationRun({ workspaceId: WORKSPACE_ID, projectId: PROJECT_ID });

    expect(result).toMatchObject({ kind: "error", status: 403 });
    expect(tenant.inserted).toEqual([]);
    for (const secret of PRIVATE_STRINGS) expect(JSON.stringify(result)).not.toContain(secret);
  });
});
