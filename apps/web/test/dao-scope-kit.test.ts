import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createDemoDataset } from "@serai/core";
import type { DbClient } from "../lib/db";
import { getControlPlaneOverview } from "../lib/dao/control-plane-overview";
import { getApprovalsDashboard, getReceiptsDashboard } from "../lib/dao/dashboard";
import { getMemoryDashboard } from "../lib/dao/memory-page";
import { getOperatingMode } from "../lib/dao/operating-mode";
import { listSkillDashboard, recordSkillCandidateAction } from "../lib/dao/skills";
import { getSoulDashboard } from "../lib/dao/soul-page";
import { listTrustPresets } from "../lib/dao/trust-presets";
import { isUuid, normalizeProjectReference, normalizeWorkspaceReference } from "../lib/scope-resolver";
import { ageMinutesFloor, applyGlobalOrProjectScope, coerceReceiptStatus } from "../lib/dao/scope-kit";

const mocks = vi.hoisted(() => ({
  getRequestDbClient: vi.fn(),
  resolveWebScope: vi.fn(),
  authorizeWebViewer: vi.fn(),
  loadRuntimeStore: vi.fn(),
  loadRuntimeStoreSnapshot: vi.fn()
}));
vi.mock("../lib/request-context", async () => ({
  ...await vi.importActual<typeof import("../lib/request-context")>("../lib/request-context"),
  getRequestDbClient: mocks.getRequestDbClient
}));
vi.mock("../lib/scope-resolver", async () => ({
  ...await vi.importActual<typeof import("../lib/scope-resolver")>("../lib/scope-resolver"),
  resolveWebScope: mocks.resolveWebScope
}));
vi.mock("../lib/actor-auth", async () => ({
  ...await vi.importActual<typeof import("../lib/actor-auth")>("../lib/actor-auth"),
  authorizeWebViewer: mocks.authorizeWebViewer
}));
vi.mock("../lib/runtime-store", async () => ({
  ...await vi.importActual<typeof import("../lib/runtime-store")>("../lib/runtime-store"),
  loadRuntimeStore: mocks.loadRuntimeStore,
  loadRuntimeStoreSnapshot: mocks.loadRuntimeStoreSnapshot
}));

type Row = Record<string, unknown>;
type FilterCall = ["or", string] | ["eq", string, unknown] | ["is", string, unknown] | ["not", string, unknown];
type RecordedQuery = {
  table: string;
  calls: FilterCall[];
  read: boolean;
  selectOptions?: { count?: "exact" | "planned" | "estimated" };
};

// Record the wire filters emitted by the real DAO entry points. Each builder keeps its own
// calls so two reads of the same table cannot hide an incorrectly scoped sibling read.
function recordingClient(tables: Record<string, Row[]> = {}, counts: Record<string, number> = {}) {
  const queries: RecordedQuery[] = [];
  class Query {
    readonly calls: FilterCall[] = [];
    read = true;
    selectOptions?: { count?: "exact" | "planned" | "estimated" };
    constructor(readonly table: string) { queries.push(this); }
    select(_columns?: string, options?: { count?: "exact" | "planned" | "estimated" }) {
      this.selectOptions = options;
      return this;
    }
    insert() { this.read = false; return this; }
    update() { this.read = false; return this; }
    upsert() { this.read = false; return this; }
    eq(column: string, value: unknown) { this.calls.push(["eq", column, value]); return this; }
    is(column: string, value: unknown) { this.calls.push(["is", column, value]); return this; }
    or(filter: string) { this.calls.push(["or", filter]); return this; }
    neq() { return this; }
    in() { return this; }
    not(column: string, _operator: string, value: unknown) { this.calls.push(["not", column, value]); return this; }
    order() { return this; }
    limit() { return this; }
    async maybeSingle() { return { data: tables[this.table]?.[0] ?? null, error: null }; }
    async single() { return { data: tables[this.table]?.[0] ?? { id: "00000000-0000-4000-8000-000000000999" }, error: null }; }
    then(resolve: (result: { data: Row[]; error: null; count: number }) => unknown) {
      const data = tables[this.table] ?? [];
      return Promise.resolve({ data, error: null, count: counts[this.table] ?? data.length }).then(resolve);
    }
  }
  const client = {
    from: (table: string) => new Query(table),
    rpc: async () => ({ data: [], error: null }),
    auth: { getUser: async () => ({ data: { user: { id: "user_fixture" } }, error: null }) }
  };
  mocks.getRequestDbClient.mockResolvedValue({ kind: "supabase", client } as unknown as DbClient);
  return { queries, client };
}

function projectScope(projectId?: string, workspaceId = "ws_fixture") {
  mocks.resolveWebScope.mockResolvedValue({
    source: "supabase", workspaceId, projectId, ownerId: "user_fixture"
  });
}

function expectWorkspaceRead(read: RecordedQuery, workspaceId: string) {
  const column = read.table === "workspaces" ? "id" : "workspace_id";
  expect(read.calls.filter((call) => call[0] === "eq" && call[1] === column), read.table)
    .toEqual([["eq", column, workspaceId]]);
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-10-02T12:00:00.000Z"));
  projectScope();
  mocks.authorizeWebViewer.mockResolvedValue({
    viewer: { role: "owner" },
    role: "owner",
    ownedSeatId: "00000000-0000-4000-8000-000000000004"
  });
  const store = { snapshot: () => ({ workspaces: [], members: [], resourcePermissions: [] }) };
  mocks.loadRuntimeStore.mockResolvedValue(store);
  mocks.loadRuntimeStoreSnapshot.mockResolvedValue(store);
});
afterEach(() => { vi.useRealTimers(); });

describe("getReceiptsDashboard", () => {
  it("keeps the receipt window bounded while reporting the exact ledger total", async () => {
    const receiptRows = Array.from({ length: 50 }, (_, index) => ({
      id: `receipt-${index}`,
      actor_id: "actor-fixture",
      tool_name: "fixture.read",
      scope: "global",
      status: "executed",
      receipt_hash: `hash-${index}`,
      started_at: "2026-10-02T11:59:00.000Z"
    }));
    const { queries } = recordingClient({ tool_call_receipts: receiptRows }, { tool_call_receipts: 73 });

    const result = await getReceiptsDashboard();

    expect(result.kind).toBe("ok");
    if (result.kind !== "ok") throw new Error("expected live receipt dashboard");
    expect(result.data.receipts).toHaveLength(50);
    expect(result.data.total).toBe(73);
    expect(queries.find((query) => query.table === "tool_call_receipts")?.selectOptions).toEqual({ count: "exact" });
  });
});

type Unscoped = "all" | "global-only";

describe("applyGlobalOrProjectScope", () => {
  describe.each(["all", "global-only"] as const)("unscoped mode %s", (unscoped) => {
    it.each([undefined, "", "00000000-0000-4000-8000-000000000002", "AAAAAAAA-AAAA-4AAA-BAAA-AAAAAAAAAAAA"])("preserves filter bytes and chaining for project %j", (projectId) => {
      const { client } = recordingClient();
      const query = client.from("fixture");
      const scoped = applyGlobalOrProjectScope(query, projectId, { unscoped });
      expect(scoped).toBe(query);
      expect(query.calls).toEqual(projectId
        ? [["or", "scope.eq.global,project_id.eq." + projectId]]
        : unscoped === "global-only" ? [["eq", "scope", "global"]] : []);
      expect(scoped.eq("workspace_id", "ws_fixture")).toBe(query);
      expect(query.calls.at(-1)).toEqual(["eq", "workspace_id", "ws_fixture"]);
    });
  });

  describe.each(["all", "global-only"] as const)("invalid projects in unscoped mode %s", (unscoped) => {
    it.each([
      "proj_serai", "not-a-uuid", "00000000-0000-6000-8000-000000000001",
      "x),workspace_id.neq.ws_fixture", "00000000-0000-4000-8000-000000000002,scope.eq.project",
      "(00000000-0000-4000-8000-000000000002)", " ", "\t",
      " 00000000-0000-4000-8000-000000000002", "00000000-0000-4000-8000-000000000002 ",
      "00000000-0000-4000-8000-000000000002\n", "00000000-0000-4000-8000-000000000002\r\n",
      "00000000-0000-4000-8000-000000000002\n,scope.eq.global"
    ])("rejects malformed project %j before emitting an or filter", (projectId) => {
      const { client } = recordingClient();
      const query = client.from("fixture");
      expect(() => applyGlobalOrProjectScope(query, projectId, { unscoped }))
        .toThrow(/^Project scope must be a valid UUID\.$/);
      expect(query.calls).toEqual([]);
    });
  });
});
const READ_CASES: Array<{
  name: string;
  load: () => Promise<{ kind: string }>;
  tables: Array<[string, Unscoped]>;
}> = [
  { name: "dashboard receipts", load: getReceiptsDashboard, tables: [["tool_call_receipts", "all"]] },
  { name: "dashboard approvals", load: getApprovalsDashboard, tables: [["approval_requests", "all"]] },
  { name: "overview", load: getControlPlaneOverview, tables: [
    ["approval_requests", "all"], ["tool_call_receipts", "all"], ["skill_packages", "all"],
    ["skill_candidates", "all"], ["skill_forge_reviews", "all"], ["resource_versions", "all"], ["checkpoints", "all"]
  ] },
  { name: "memory", load: getMemoryDashboard, tables: [["memory_provider_connections", "global-only"], ["memory_offload_candidates", "global-only"], ["memories", "global-only"]] },
  { name: "soul", load: getSoulDashboard, tables: [["soul_profiles", "global-only"], ["soul_events", "global-only"]] },
  { name: "trust presets", load: listTrustPresets, tables: [["tool_trust_presets", "global-only"]] },
  { name: "operating mode", load: getOperatingMode, tables: [["tool_trust_presets", "global-only"], ["agent_harness_profiles", "global-only"]] },
  { name: "skills", load: listSkillDashboard, tables: [
    ["skill_candidates", "global-only"], ["skill_usage_records", "global-only"], ["skill_forge_reviews", "global-only"],
    ["skill_forge_clusters", "global-only"], ["skill_forge_feedback", "global-only"], ["skill_improvements", "global-only"],
    ["hook_events", "global-only"], ["skill_outcome_events", "global-only"], ["skill_attribution_events", "global-only"],
    ["resource_versions", "global-only"], ["skill_support_files", "all"]
  ] }
];

describe.each(["ws_fixture", "ws_other_fixture"])("workspace %s", (workspaceId) => {
  describe.each(READ_CASES)("$name project scope on the wire", ({ load, tables }) => {
    it.each([undefined, "", "00000000-0000-4000-8000-000000000002", "AAAAAAAA-AAAA-4AAA-BAAA-AAAAAAAAAAAA"])("preserves every table's filter for project %j", async (projectId) => {
      projectScope(projectId, workspaceId);
      const { queries } = recordingClient({ skill_candidates: [{
        id: "00000000-0000-4000-8000-000000000301", name: "fixture-skill", workspace_id: workspaceId,
        scope: "global", status: "candidate", origin: "agent", source_receipt_ids: [], evidence: {},
        created_at: "2026-10-01T12:00:00.000Z", updated_at: "2026-10-01T12:00:00.000Z"
      }] });

      expect((await load()).kind).toBe("ok");
      for (const [table, unscoped] of tables) {
        const reads = queries.filter((query) => query.read && query.table === table);
        expect(reads.length, table).toBeGreaterThan(0);
        const expected: FilterCall[] = projectId
          ? [["or", "scope.eq.global,project_id.eq." + projectId]]
          : unscoped === "global-only" ? [["eq", "scope", "global"]] : [];
        for (const read of reads) {
          expectWorkspaceRead(read, workspaceId);
          expect(read.calls.filter((call) => call[0] === "or" || call[1] === "scope"), table).toEqual(expected);
        }
      }
    });
  });

  describe.each([undefined, "", "00000000-0000-4000-8000-000000000002", "AAAAAAAA-AAAA-4AAA-BAAA-AAAAAAAAAAAA"])(
    "mutation-side skill reads for project %j",
    (projectId) => {
      it("keeps live-name and checkpoint reads inside the workspace and project scope", async () => {
        projectScope(projectId, workspaceId);
        const skillId = "00000000-0000-4000-8000-0000000003aa";
        const actorId = "00000000-0000-4000-8000-000000000004";
        const candidate = {
          id: skillId, workspace_id: workspaceId, project_id: projectId || null, scope: projectId ? "project" : "global",
          session_id: null, actor_id: actorId, name: "fixture-skill", description: "Lifecycle fixture",
          trigger_reason: "Repeated workflow", status: "active", origin: "agent", source_receipt_ids: [],
          evidence: {}, metadata: {}, draft_manifest: {}, draft_content: "# Fixture\n\nOriginal body.\n",
          embedding: null, duplicate_of: null, model_provider: null, model_name: null, draft_prompt_hash: null,
          // Persisted rows start at revision zero; mutation reads require the database CAS token.
          revision: 0,
          validation_result: {}, created_at: "2026-10-01T12:00:00.000Z", updated_at: "2026-10-01T12:00:00.000Z"
        };
        const access = createDemoDataset();
        access.actors = [{
          id: actorId, workspaceId, projectId: projectId || undefined, ownerId: "user_fixture",
          surface: "codex", label: "Fixture seat", displayName: "Fixture seat",
          runtimeFamily: "coding-agent", connectionMode: "cli", capabilities: []
        }];
        access.members = [{
          id: "member_fixture", workspaceId, userId: "user_fixture", role: "owner",
          status: "active", createdAt: "2026-10-01T12:00:00.000Z"
        }];
        mocks.loadRuntimeStore.mockResolvedValue({ snapshot: () => access });
        // The action now asks core whether this viewer is in the skill's audience, so the stubbed
        // wall has to hand back a viewer shaped like the real one: bound to a workspace and owner.
        mocks.authorizeWebViewer.mockResolvedValue({
          viewer: { workspaceId, projectId: projectId || undefined, ownerId: "user_fixture", role: "owner" },
          role: "owner",
          ownedSeatId: "00000000-0000-4000-8000-000000000004"
        });
        const { queries } = recordingClient({
          skill_candidates: [candidate],
          skill_usage_records: [], resource_versions: [], checkpoints: [],
          agent_identities: [{ id: actorId, owner_id: "user_fixture", surface: "codex" }]
        });

        const result = await recordSkillCandidateAction({
          skillId, action: "edit", actorId, draftContent: "# Fixture\n\nRevised body.\n"
        });
        expect(result.kind).toBe("ok");

        for (const read of queries.filter((query) => query.read)) expectWorkspaceRead(read, workspaceId);
        for (const table of ["skill_candidates", "checkpoints"] as const) {
          const reads = queries.filter((query) => query.read && query.table === table &&
            (table === "checkpoints" || query.calls.some((call) => call[0] === "not" && call[1] === "status")));
          expect(reads.length, table).toBeGreaterThan(0);
          const expected = projectId
            ? ["or", `scope.eq.global,project_id.eq.${projectId}`]
            : ["eq", "scope", "global"];
          for (const read of reads) {
            expect(read.calls.filter((call) => call[0] === "or" || call[1] === "scope"), table).toEqual([expected]);
          }
        }
      });
    }
  );
});

describe("isUuid", () => {
  it.each([
    [undefined, false], ["", false], ["ws_demo", false], ["proj_serai", false],
    ["00000000-0000-1000-8000-000000000001", true], ["AAAAAAAA-AAAA-4AAA-BAAA-AAAAAAAAAAAA", true],
    ["00000000-0000-5000-9000-000000000001", true], ["00000000-0000-6000-8000-000000000001", false],
    ["00000000-0000-4000-7000-000000000001", false], [" 00000000-0000-4000-8000-000000000001", false]
  ] as const)("recognizes %j as UUID: %j", (value, expected) => { expect(isUuid(value)).toBe(expected); });
});

describe("normalizeWorkspaceReference", () => {
  it.each([
    [undefined, undefined], ["", ""], ["ws_demo", "northwind"], ["northwind", "northwind"], ["other", "other"],
    ["00000000-0000-4000-8000-000000000001", "00000000-0000-4000-8000-000000000001"]
  ] as const)("normalizes %j to %j", (value, expected) => { expect(normalizeWorkspaceReference(value)).toBe(expected); });
});

describe("normalizeProjectReference", () => {
  it.each([
    [undefined, undefined], [null, undefined], ["", ""], ["proj_serai", "serai"], ["serai", "serai"], ["other", "other"],
    ["00000000-0000-4000-8000-000000000002", "00000000-0000-4000-8000-000000000002"]
  ] as const)("normalizes %j to %j", (value, expected) => { expect(normalizeProjectReference(value)).toBe(expected); });
});

const AGE_CASES = [
  [undefined, 0], [null, 0], ["", 0], ["invalid ISO", 0], ["2026-10-02T12:01:00.000Z", 0],
  ["2026-10-02T12:00:00.000Z", 0], ["2026-10-02T11:59:00.001Z", 0],
  ["2026-10-02T11:59:00.000Z", 1], ["2026-10-02T11:58:30.000Z", 1]
] as const;

describe("ageMinutesFloor", () => {
  it.each(AGE_CASES)("coerces %j to %j minutes", (value, expected) => { expect(ageMinutesFloor(value)).toBe(expected); });
});

describe("floor ages in memory, soul and overview projections", () => {
  it.each(AGE_CASES)("projects %j as %j minutes", async (value, expected) => {
    recordingClient({
      memory_provider_connections: [{ id: "connection", agent_caller: "fixture", last_synced_at: value }],
      soul_profiles: [{ id: "profile", updated_at: value }],
      soul_events: [{ id: "event", created_at: value }],
      tool_call_receipts: [{ id: "receipt", started_at: value }]
    });
    const [memory, soul, overview] = await Promise.all([getMemoryDashboard(), getSoulDashboard(), getControlPlaneOverview()]);
    if (memory.kind !== "ok" || soul.kind !== "ok" || overview.kind !== "ok") throw new Error("expected live projections");
    expect(memory.data.connection?.updatedMinAgo).toBe(expected);
    expect(soul.data.profiles[0]?.updatedMinAgo).toBe(expected);
    expect(soul.data.events[0]?.ageMinAgo).toBe(expected);
    expect(overview.data.receiptLedger.rows[0]?.ageMinAgo).toBe(expected);
  });
});

const RECEIPT_STATUS_CASES = [
  ["planned", "planned"], ["blocked", "blocked"], ["executed", "executed"], ["failed", "failed"],
  [undefined, "planned"], [null, "planned"], ["", "planned"], ["committed", "planned"], ["EXECUTED", "planned"],
  [42, "planned"], [{ status: "executed" }, "planned"]
] as const;

describe("coerceReceiptStatus", () => {
  it.each(RECEIPT_STATUS_CASES)("coerces %j to %j", (value, expected) => { expect(coerceReceiptStatus(value)).toBe(expected); });
});

describe("receipt statuses in dashboard and overview projections", () => {
  it.each(RECEIPT_STATUS_CASES)("projects %j as %j", async (value, expected) => {
    recordingClient({ tool_call_receipts: [{ id: "receipt", status: value, started_at: "2026-10-02T11:58:30.000Z" }] });
    const [dashboard, overview] = await Promise.all([getReceiptsDashboard(), getControlPlaneOverview()]);
    if (dashboard.kind !== "ok" || overview.kind !== "ok") throw new Error("expected live projections");
    expect(dashboard.data.receipts[0]?.status).toBe(expected);
    expect(overview.data.receiptLedger.rows[0]?.status).toBe(expected);
    // The dashboard deliberately rounds; the shared floor helper must never replace it.
    expect(dashboard.data.receipts[0]?.ageMinAgo).toBe(2);
    expect(overview.data.receiptLedger.rows[0]?.ageMinAgo).toBe(1);
  });
});
