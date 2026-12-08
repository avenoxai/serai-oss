import { readFileSync } from "node:fs";
import { createDemoDataset, hashReceipt, type ToolCallReceipt } from "@serai/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// A-WEB-SKILLS-DAO-SPLIT. `lib/dao/skills.ts` is split along read / persist / mutate:
//   skills-read.ts         the dashboard record read (`readSkillRecords`)
//   skills-persistence.ts  row mappers, lineage reads, insert/upsert helpers, the receipt chain
//   skills.ts              scope + actor resolution and the exported, auth-walled actions
//
// This suite froze the externally observable behaviour BEFORE the move and holds it after: every
// query the DAO issues is recorded through the public exports against a recording client, in order,
// with its table, column list, filters, ordering and limit. The DAO stays real; only the request
// seams (db client, scope resolution, runtime store hydration) are replaced.
vi.mock("../lib/db", () => ({ getDbClient: vi.fn() }));
vi.mock("../lib/scope-resolver", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../lib/scope-resolver")>();
  return { ...actual, resolveWebScope: vi.fn() };
});
vi.mock("../lib/runtime-store", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../lib/runtime-store")>();
  return { ...actual, loadRuntimeStore: vi.fn() };
});

import { getDbClient } from "../lib/db";
import { loadRuntimeStore } from "../lib/runtime-store";
import { resolveWebScope } from "../lib/scope-resolver";
import * as skillsDao from "../lib/dao/skills";
import {
  listSkillDashboard,
  recordSkillCandidateAction,
  recordSkillCurationRun,
  recordSkillForgeReview,
  recordSkillRecommendationDismissal
} from "../lib/dao/skills";

const WORKSPACE_ID = "00000000-0000-4000-8000-000000000001";
const PROJECT_ID = "00000000-0000-4000-8000-000000000002";
const OWNER_ID = "00000000-0000-4000-8000-000000000003";
const ACTOR_ID = "00000000-0000-4000-8000-000000000004";
const SKILL_ID = "00000000-0000-4000-8000-0000000003aa";
const CLUSTER_ID = "00000000-0000-4000-8000-0000000005aa";
const APPLICATION_RECEIPT_ID = "00000000-0000-4000-8000-0000000006aa";
const NOW = "2026-06-01T12:00:00.000Z";
const ROW_AT = "2026-05-20T12:00:00.000Z";

const candidateFixture = {
  id: SKILL_ID,
  workspace_id: WORKSPACE_ID,
  project_id: PROJECT_ID,
  scope: "project",
  session_id: null,
  actor_id: ACTOR_ID,
  name: "agent skill",
  description: "Split characterization fixture",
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
  created_at: ROW_AT,
  updated_at: ROW_AT
};

const usageFixture = {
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
  outcomes: null,
  last_outcome_at: null,
  archived_at: null,
  metadata: {},
  created_at: ROW_AT,
  updated_at: ROW_AT
};

const clusterFixture = {
  id: CLUSTER_ID,
  workspace_id: WORKSPACE_ID,
  project_id: PROJECT_ID,
  scope: "project",
  workflow_fingerprint: "fp-split",
  correction_hash: null,
  observation_ids: [],
  observation_count: 3,
  session_count: 2,
  actor_ids: [ACTOR_ID],
  signal_kinds: ["correction"],
  recommended_action: "create",
  recommended_skill_id: null,
  confidence: 0.8,
  metadata: {},
  created_at: ROW_AT,
  updated_at: ROW_AT
};

const attributionFixture = {
  id: "00000000-0000-4000-8000-0000000007aa",
  workspace_id: WORKSPACE_ID,
  project_id: PROJECT_ID,
  scope: "project",
  skill_id: SKILL_ID,
  event_kind: "application",
  evidence_class: "verified",
  source_kind: "tool_receipt",
  polarity: "positive",
  confidence: "0.5",
  receipt_ids: [APPLICATION_RECEIPT_ID],
  session_id: null,
  run_id: null,
  context_snapshot_id: null,
  context_render_id: null,
  source_event_id: null,
  source_hash: "hash-split",
  metadata: null,
  occurred_at: ROW_AT,
  created_at: ROW_AT
};

type Call = { method: string; args: unknown[] };
type Operation = { table: string; calls: Call[] };
type Answer = { data: unknown; error: { message: string; code?: string } | null };
type Responder = (operation: Operation, defaults: () => Answer) => Answer;

/** Durable columns whose VALUES are stable across runs: scope, authority and intent. Every other
 * written column is pinned by name only (ids and hashes are minted per run). */
const STABLE_WRITE_COLUMNS = [
  "workspace_id",
  "project_id",
  "owner_id",
  "scope",
  "actor_id",
  "session_id",
  "tool_name",
  "risk",
  "resource_kind",
  "resource_id",
  "operation",
  "lifecycle_state",
  "skill_id",
  "archived_skill_id",
  "cluster_id",
  "candidate_id",
  "action",
  "dry_run"
];
const WRITE_METHODS = new Set(["insert", "update", "upsert"]);

function describeCall(call: Call): string {
  if (WRITE_METHODS.has(call.method)) {
    const [value, options] = call.args as [Record<string, unknown> | Record<string, unknown>[], unknown];
    const describeRow = (row: Record<string, unknown>) => {
      const columns = Object.keys(row).sort().join(",");
      const stable = STABLE_WRITE_COLUMNS.filter((column) => column in row)
        .map((column) => `${column}=${JSON.stringify(row[column])}`)
        .join(",");
      return `{${columns}}[${stable}]`;
    };
    const rows = Array.isArray(value) ? `[${value.map(describeRow).join(",")}]` : describeRow(value);
    return `${call.method}${rows}${options === undefined ? "" : JSON.stringify(options)}`;
  }
  return `${call.method}(${call.args.map((arg) => JSON.stringify(arg)).join(",")})`;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function describeOperation(operation: Operation): string {
  return `${operation.table}: ${operation.calls.map(describeCall).join(".")}`;
}

function writeOf(operation: Operation): { method: string; row: Record<string, unknown> } | undefined {
  const call = operation.calls.find((item) => WRITE_METHODS.has(item.method));
  return call ? { method: call.method, row: call.args[0] as Record<string, unknown> } : undefined;
}

function hasCall(operation: Operation, method: string, ...args: unknown[]): boolean {
  return operation.calls.some(
    (call) => call.method === method && args.every((arg, index) => JSON.stringify(call.args[index]) === JSON.stringify(arg))
  );
}

function recordingClient(options: { userId?: string; respond?: Responder; tables?: Record<string, Record<string, unknown>[]> } = {}) {
  const operations: Operation[] = [];
  let candidate: Record<string, unknown> = { ...candidateFixture };
  const tables: Record<string, Record<string, unknown>[]> = {
    skill_usage_records: [usageFixture],
    agent_identities: [{ id: ACTOR_ID }],
    ...options.tables
  };

  function defaults(operation: Operation): Answer {
    const write = writeOf(operation);
    if (write) {
      if (operation.table === "skill_candidates" && write.method === "update") {
        candidate = { ...candidate, ...write.row };
        return { data: candidate, error: null };
      }
      return { data: write.row, error: null };
    }
    if (operation.table === "skill_candidates") return { data: [candidate], error: null };
    return { data: tables[operation.table] ?? [], error: null };
  }

  function builder(table: string) {
    const operation: Operation = { table, calls: [] };
    operations.push(operation);
    const answer = (): Answer => {
      const fallback = () => defaults(operation);
      return options.respond ? options.respond(operation, fallback) : fallback();
    };
    const first = (result: Answer): Answer => ({
      data: Array.isArray(result.data) ? result.data[0] ?? null : result.data,
      error: result.error
    });
    const record = (method: string) => (...args: unknown[]) => {
      operation.calls.push({ method, args });
      return chain;
    };
    const chain: Record<string, unknown> = {
      select: record("select"),
      insert: record("insert"),
      update: record("update"),
      upsert: record("upsert"),
      delete: record("delete"),
      eq: record("eq"),
      is: record("is"),
      or: record("or"),
      not: record("not"),
      in: record("in"),
      order: record("order"),
      limit: record("limit"),
      async maybeSingle() {
        operation.calls.push({ method: "maybeSingle", args: [] });
        return first(answer());
      },
      async single() {
        operation.calls.push({ method: "single", args: [] });
        return first(answer());
      },
      then(onFulfilled: (value: Answer) => unknown, onRejected?: (reason: unknown) => unknown) {
        return Promise.resolve(answer()).then(onFulfilled, onRejected);
      }
    };
    return chain;
  }

  return {
    client: {
      auth: { getUser: async () => ({ data: { user: { id: options.userId ?? OWNER_ID } }, error: null }) },
      from: (table: string) => builder(table)
    },
    operations,
    sequence: () => operations.map(describeOperation),
    writes: () => operations.filter((operation) => writeOf(operation)).map(describeOperation)
  };
}

type Recording = ReturnType<typeof recordingClient>;

// The seat dataset the walls authorize against: OWNER_ID owns WORKSPACE_ID.
const authDataset = (() => {
  const demo = createDemoDataset();
  return {
    ...demo,
    workspaces: [{ ...demo.workspaces[0], id: WORKSPACE_ID, ownerId: OWNER_ID }],
    members: []
  };
})();

function session(recording: Recording, scope: { projectId?: string; ownerId?: string } = { projectId: PROJECT_ID }) {
  vi.mocked(getDbClient).mockResolvedValue({ kind: "supabase", url: "https://x.supabase.co", client: recording.client } as never);
  vi.mocked(resolveWebScope).mockResolvedValue({
    source: "supabase",
    workspaceId: WORKSPACE_ID,
    projectId: scope.projectId,
    ownerId: scope.ownerId ?? OWNER_ID,
    workspaceName: "Workspace",
    projectName: scope.projectId ? "Serai" : undefined
  } as unknown as Awaited<ReturnType<typeof resolveWebScope>>);
}

const SCOPE_INPUT = { workspaceId: WORKSPACE_ID, projectId: PROJECT_ID };

/** The record read is the same nineteen queries wherever it is called from; a mutation re-reads
 * the dashboard after it writes, so the read appears as a suffix of every mutation sequence. */
async function dashboardReadSequence(scope: { projectId?: string } = { projectId: PROJECT_ID }, tables?: Record<string, Record<string, unknown>[]>) {
  const recording = recordingClient({ tables });
  session(recording, scope);
  const result = await listSkillDashboard(scope.projectId ? SCOPE_INPUT : { workspaceId: WORKSPACE_ID });
  return { result, recording };
}

const FULL_READ_TABLES = {
  skill_attribution_events: [attributionFixture],
  skill_forge_clusters: [clusterFixture]
};

const CANDIDATE_LIST_COLUMNS =
  "id, workspace_id, project_id, scope, session_id, actor_id, name, description, trigger_reason, status, origin, source_receipt_ids, evidence, metadata, duplicate_of, model_provider, model_name, draft_prompt_hash, validation_result, created_at, updated_at";
const CANDIDATE_ACTION_COLUMNS =
  "id, workspace_id, project_id, scope, session_id, actor_id, name, description, trigger_reason, status, origin, source_receipt_ids, evidence, metadata, draft_manifest, draft_content, embedding, duplicate_of, model_provider, model_name, draft_prompt_hash, validation_result, created_at, updated_at";
const USAGE_COLUMNS =
  "id, workspace_id, project_id, scope, skill_id, name, origin, lifecycle_state, agent_created, pinned, view_count, use_count, patch_count, last_viewed_at, last_used_at, last_patched_at, outcomes, last_outcome_at, archived_at, metadata, created_at, updated_at";
const IMPROVEMENT_COLUMNS =
  "id, workspace_id, project_id, scope, skill_id, cluster_id, cluster_revision, recommended_action, skill_name, sources, verdict, status, resolved_by, dismiss_reason, created_at, updated_at";
const VERSION_COLUMNS =
  "id, workspace_id, project_id, scope, resource_kind, resource_id, resource_name, version, operation, status, actor_id, parent_version_id, source_receipt_ids, content_hash, previous_content_hash, snapshot, change_summary, created_at";
const CHECKPOINT_COLUMNS =
  "id, workspace_id, project_id, scope, name, description, actor_id, status, resource_kinds, source_receipt_ids, checkpoint_hash, previous_checkpoint_hash, created_at";

const q = (value: unknown) => JSON.stringify(value);
const WS = `eq("workspace_id",${q(WORKSPACE_ID)})`;
const PROJECT_OR = `or(${q(`scope.eq.global,project_id.eq.${PROJECT_ID}`)})`;
const PROJECT_EQ = `eq("project_id",${q(PROJECT_ID)})`;
const GLOBAL_EQ = 'eq("scope","global")';
const PROJECT_NULL = 'is("project_id",null)';
const DESC = (column: string) => `order(${q(column)},{"ascending":false})`;

/** The ordered record read for one scope. `scoped` is the global-or-project filter the scope kit
 * emits for that scope and `exact` the exact project predicate the receipt/task reads use. */
function expectedRecordRead(scoped: string, exact: string): string[] {
  return [
    `skill_candidates: select(${q(CANDIDATE_LIST_COLUMNS)}).${WS}.${scoped}.${DESC("updated_at")}.limit(500)`,
    `skill_usage_records: select(${q(USAGE_COLUMNS)}).${WS}.${scoped}.${DESC("updated_at")}.limit(500)`,
    `skill_forge_reviews: select("id, action, target_skill_id, candidate_id, confidence, rationale, no_skill_reason, source_receipt_ids, signals, support_files, evidence, validation, created_at").${WS}.${scoped}.${DESC("created_at")}.limit(500)`,
    `skill_forge_clusters: select("id, workspace_id, project_id, scope, workflow_fingerprint, correction_hash, observation_ids, observation_count, session_count, actor_ids, signal_kinds, recommended_action, recommended_skill_id, confidence, metadata, created_at, updated_at").${WS}.${scoped}.${DESC("updated_at")}.limit(500)`,
    `skill_forge_feedback: select("id, workspace_id, project_id, scope, cluster_id, candidate_id, signal_kind, verdict, old_weight, new_weight, merge_threshold, reason_code, created_at, metadata").${WS}.${scoped}.${DESC("created_at")}.limit(500)`,
    `workspaces: select("settings").eq("id",${q(WORKSPACE_ID)}).maybeSingle()`,
    `tool_call_receipts: select("id, tool_name, status, metadata, started_at, completed_at").${WS}.eq("tool_name","hub_gardener_run").${exact}.${DESC("started_at")}.limit(1)`,
    `workflow_tasks: select("id, status, title, source_receipt_ids, metadata, updated_at").${WS}.${exact}.${DESC("updated_at")}.limit(100)`,
    `skill_improvements: select(${q(IMPROVEMENT_COLUMNS)}).${WS}.${scoped}.${DESC("updated_at")}.limit(200)`,
    `skill_improvements: select(${q(IMPROVEMENT_COLUMNS)}).${WS}.in("status",["open","in-progress"]).${scoped}.${DESC("updated_at")}.limit(500)`,
    `skill_support_files: select("candidate_id, path").${WS}.in("candidate_id",[${q(SKILL_ID)}])${scoped === GLOBAL_EQ ? "" : `.${scoped}`}`,
    `hook_events: select("id, workspace_id, project_id, scope, actor_id, surface, session_id, event_name, created_at, metadata").${WS}.${scoped}.${DESC("created_at")}.limit(${SKILL_ADOPTION_EVENT_ROW_LIMIT})`,
    `skill_outcome_events: select("id, workspace_id, project_id, scope, skill_id, outcome, recorded_at, session_id, inferred, created_at").${WS}.${scoped}.${DESC("recorded_at")}.limit(${SKILL_ADOPTION_EVENT_ROW_LIMIT})`,
    `skill_attribution_events: select("id, workspace_id, project_id, scope, skill_id, event_kind, evidence_class, source_kind, polarity, confidence, receipt_ids, session_id, run_id, context_snapshot_id, context_render_id, source_event_id, source_hash, metadata, occurred_at, created_at").${WS}.${scoped}.${DESC("occurred_at")}.limit(${SKILL_ADOPTION_ATTRIBUTION_ROW_LIMIT})`,
    `tool_call_receipts: select("id, workspace_id, project_id, actor_id, session_id, tool_name, risk, input_hash, status, started_at, completed_at").${WS}.in("id",[${q(APPLICATION_RECEIPT_ID)}])`,
    `tool_call_receipts: select("actor_id, session_id, metadata, started_at").${WS}.eq("tool_name","hub_evaluate_skill_forge").${exact}.${DESC("started_at")}.limit(${SKILL_ADOPTION_EVENT_ROW_LIMIT})`,
    `resource_scope_bindings: select("resource_id, audience").${WS}.eq("resource_kind","skill").in("resource_id",[${q(SKILL_ID)}])`,
    `resource_versions: select("workspace_id, project_id, scope, resource_kind, resource_id, created_at").${WS}.eq("resource_kind","skill").${scoped}.${DESC("created_at")}.limit(${SKILL_ADOPTION_EVENT_ROW_LIMIT})`,
    `agent_identities: select("id").${WS}.eq("owner_id",${q(OWNER_ID)}).limit(500)`
  ];
}

// Read from the projection module (where the DAO takes them from) so a retuned window moves the
// expectation with the constant instead of pinning a literal that would rot.
const { SKILL_ADOPTION_ATTRIBUTION_ROW_LIMIT, SKILL_ADOPTION_EVENT_ROW_LIMIT } = await import("../lib/dao/skills-projection");

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date(NOW));
  // setup-env.ts clears SERAI_ACCESS_MODE, which fails safe to closed beta and would deny the wall.
  vi.stubEnv("SERAI_ACCESS_MODE", "open");
  vi.mocked(loadRuntimeStore).mockResolvedValue({
    snapshot: () => authDataset
  } as unknown as Awaited<ReturnType<typeof loadRuntimeStore>>);
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.clearAllMocks();
});

describe("lib/dao/skills public surface", () => {
  it("keeps every runtime export resolvable from lib/dao/skills after the split", () => {
    expect(Object.keys(skillsDao).sort()).toEqual([
      "SKILL_DASHBOARD_ROW_LIMIT",
      "buildDemoSkillDashboard",
      "buildSkillDashboardFromRecords",
      "decideSkillImprovement",
      "demoReasonForSkillScopeError",
      "isSkillSignalKind",
      "listSkillDashboard",
      "recordSkillCandidateAction",
      "recordSkillCurationRun",
      "recordSkillForgeReview",
      "recordSkillRecommendationDismissal",
      "resolveSkillsView",
      "skillForgeRules"
    ]);
    expect(skillsDao.SKILL_DASHBOARD_ROW_LIMIT).toBe(500);
  });

  it("keeps the auth walls, the store hydration and the exported actions in skills.ts itself", () => {
    const source = readFileSync(new URL("../lib/dao/skills.ts", import.meta.url), "utf8");
    // The split modules take a client and a resolved scope from an already-authorized caller. They
    // must never grow their own way to a request client, a scope or a runtime store: that would be
    // a tenant read with no wall in front of it.
    for (const moved of ["skills-read.ts", "skills-persistence.ts"]) {
      const movedSource = readFileSync(new URL(`../lib/dao/${moved}`, import.meta.url), "utf8");
      expect(movedSource, moved).not.toMatch(/getRequestDbClient|getDbClient|resolveWebScope|loadRuntimeStore|flushRuntimeStore/);
      expect(movedSource, moved).not.toMatch(/authorizeWebViewer|authorizeWebSession/);
      expect(movedSource, moved).not.toMatch(/^export (async )?function (record|decide|list)/m);
    }
    for (const action of [
      "listSkillDashboard",
      "recordSkillCandidateAction",
      "recordSkillForgeReview",
      "recordSkillRecommendationDismissal",
      "recordSkillCurationRun",
      "decideSkillImprovement"
    ]) {
      expect(source).toContain(`export async function ${action}(`);
    }
    // DO-3762: the forge-review, dismissal and curation walls share one resolver that authorizes the
    // writer (requireWrite) and derives its audience predicate from the same snapshot, so the file
    // holds four direct wall calls and each of those three mutators calls the resolver.
    expect(source.match(/authorizeWebViewer\(/g) ?? []).toHaveLength(4);
    const resolver = source.slice(source.indexOf("async function resolveSkillMutationAudience("));
    expect(resolver.slice(0, resolver.indexOf("\n}\n"))).toMatch(/authorizeWebViewer\([\s\S]*requireWrite: options\.requireWrite \?\? true/);
    for (const mutator of ["recordSkillForgeReview", "recordSkillRecommendationDismissal", "recordSkillCurationRun"]) {
      const body = source.slice(source.indexOf(`export async function ${mutator}(`));
      expect(body.slice(0, body.indexOf("\n}\n")), mutator).toContain("await resolveSkillMutationAudience(db, scope, input.actorId)");
    }
  });
});

describe("listSkillDashboard record read: the frozen query sequence", () => {
  it("issues the same ordered queries for a project scope", async () => {
    const { result, recording } = await dashboardReadSequence({ projectId: PROJECT_ID }, FULL_READ_TABLES);
    expect(result.kind).toBe("ok");
    expect(recording.sequence()).toEqual(expectedRecordRead(PROJECT_OR, PROJECT_EQ));
    expect(recording.writes()).toEqual([]);
  });

  it("issues the same ordered queries for a workspace-global scope", async () => {
    const { result, recording } = await dashboardReadSequence({}, FULL_READ_TABLES);
    expect(result.kind).toBe("ok");
    expect(recording.sequence()).toEqual(expectedRecordRead(GLOBAL_EQ, PROJECT_NULL));
  });

  it("skips the candidate-keyed and receipt-keyed overlays when there is nothing to key them on", async () => {
    const recording = recordingClient({
      respond: (operation, defaults) => (operation.table === "skill_candidates" ? { data: [], error: null } : defaults())
    });
    session(recording);
    const result = await listSkillDashboard(SCOPE_INPUT);
    expect(result.kind).toBe("ok");
    const full = expectedRecordRead(PROJECT_OR, PROJECT_EQ);
    expect(recording.sequence()).toEqual(
      full.filter((line) =>
        !line.startsWith("skill_support_files:") &&
        !line.startsWith("resource_scope_bindings:") &&
        !line.includes('.in("id",')
      )
    );
  });

  it("hands the projection the rows it read, mapped", async () => {
    const { result } = await dashboardReadSequence({ projectId: PROJECT_ID }, FULL_READ_TABLES);
    if (result.kind !== "ok") throw new Error(`expected an ok dashboard, got ${JSON.stringify(result)}`);
    expect(result.data.skills.map((skill) => skill.id)).toContain(SKILL_ID);
  });

  it.each([
    "skill_candidates",
    "skill_usage_records",
    "skill_forge_reviews",
    "skill_forge_clusters",
    "skill_forge_feedback",
    "workspaces",
    "workflow_tasks",
    "skill_improvements",
    "skill_support_files",
    "hook_events",
    "skill_outcome_events",
    "tool_call_receipts"
  ])("fails the dashboard as a backend error when the %s read fails", async (table) => {
    const recording = recordingClient({
      tables: FULL_READ_TABLES,
      respond: (operation, defaults) =>
        operation.table === table ? { data: null, error: { message: `boom ${table}` } } : defaults()
    });
    session(recording);
    const result = await listSkillDashboard(SCOPE_INPUT);
    expect(result).toEqual({ kind: "error", message: `boom ${table}`, errorOrigin: "backend" });
  });

  it.each([
    ["the application receipt read", (operation: Operation) => operation.table === "tool_call_receipts" && hasCall(operation, "in", "id")],
    ["the no-skill closeout read", (operation: Operation) => hasCall(operation, "eq", "tool_name", "hub_evaluate_skill_forge")],
    // Only the open / in-progress read fails; the inbox read of the same table succeeds.
    [
      "the actionable improvements read",
      (operation: Operation) => operation.table === "skill_improvements" && hasCall(operation, "in", "status", ["open", "in-progress"])
    ]
  ])("fails the dashboard when %s fails", async (_label, matches) => {
    const recording = recordingClient({
      tables: FULL_READ_TABLES,
      respond: (operation, defaults) => (matches(operation) ? { data: null, error: { message: "boom receipts" } } : defaults())
    });
    session(recording);
    const result = await listSkillDashboard(SCOPE_INPUT);
    expect(result).toEqual({ kind: "error", message: "boom receipts", errorOrigin: "backend" });
  });

  it.each(["resource_scope_bindings", "resource_versions", "agent_identities"])(
    "keeps the dashboard when the best-effort %s overlay fails",
    async (table) => {
      const recording = recordingClient({
        tables: FULL_READ_TABLES,
        respond: (operation, defaults) =>
          operation.table === table ? { data: null, error: { message: `denied ${table}` } } : defaults()
      });
      session(recording);
      const result = await listSkillDashboard(SCOPE_INPUT);
      expect(result.kind).toBe("ok");
      expect(recording.sequence()).toHaveLength(expectedRecordRead(PROJECT_OR, PROJECT_EQ).length);
    }
  );

  it.each([
    ["an undefined-table code", { code: "42P01", message: "nope" }],
    ["a PostgREST schema-cache code", { code: "PGRST205", message: "nope" }],
    ["a relation-missing message", { message: 'relation "skill_attribution_events" does not exist' }],
    ["a schema-cache message naming the table", { message: "skill_attribution_events is not in the schema cache" }]
  ])("tolerates a missing attribution ledger reported as %s", async (_label, error) => {
    const recording = recordingClient({
      respond: (operation, defaults) =>
        operation.table === "skill_attribution_events" ? { data: null, error } : defaults()
    });
    session(recording);
    const result = await listSkillDashboard(SCOPE_INPUT);
    expect(result.kind).toBe("ok");
  });

  it("does not mistake any other attribution ledger failure for a missing table", async () => {
    const recording = recordingClient({
      respond: (operation, defaults) =>
        operation.table === "skill_attribution_events"
          ? { data: null, error: { code: "42501", message: "permission denied for skill_attribution_events" } }
          : defaults()
    });
    session(recording);
    const result = await listSkillDashboard(SCOPE_INPUT);
    expect(result).toEqual({
      kind: "error",
      message: "permission denied for skill_attribution_events",
      errorOrigin: "backend"
    });
  });

  it("reads application receipts in chunks of 200 ids, deduplicated", async () => {
    const ids = Array.from({ length: 401 }, (_unused, index) => `receipt-${index}`);
    const recording = recordingClient({
      tables: { skill_attribution_events: [{ ...attributionFixture, receipt_ids: [...ids, ids[0]] }] }
    });
    session(recording);
    const result = await listSkillDashboard(SCOPE_INPUT);
    expect(result.kind).toBe("ok");
    const chunks = recording.operations
      .filter((operation) => operation.table === "tool_call_receipts" && hasCall(operation, "in", "id"))
      .map((operation) => (operation.calls.find((call) => call.method === "in")?.args[1] as string[]).length);
    expect(chunks).toEqual([200, 200, 1]);
  });
});

describe("skill persistence: the frozen write sequence", () => {
  const VERSION_LINEAGE =
    `resource_versions: select(${q(VERSION_COLUMNS)}).${WS}.eq("resource_kind","skill").eq("resource_id",${q(SKILL_ID)}).order("version",{"ascending":false}).limit(50)`;
  const LATEST_CHECKPOINT = `checkpoints: select(${q(CHECKPOINT_COLUMNS)}).${WS}.${PROJECT_OR}.${DESC("created_at")}.limit(1)`;
  const USAGE_FOR_ACTION = `skill_usage_records: select(${q(USAGE_COLUMNS)}).${WS}.eq("skill_id",${q(SKILL_ID)}).maybeSingle()`;
  const CANDIDATE_FOR_ACTION = `skill_candidates: select(${q(`${CANDIDATE_ACTION_COLUMNS}, revision`)}).${WS}.eq("id",${q(SKILL_ID)}).maybeSingle()`;
  const LEDGER_HEAD =
    `tool_call_receipts: select("receipt_hash, sequence").${WS}.eq("actor_id",${q(ACTOR_ID)}).order("sequence",{"ascending":false}).limit(1).${PROJECT_EQ}.is("session_id",null).maybeSingle()`;
  const scopeCols = `workspace_id=${q(WORKSPACE_ID)},project_id=${q(PROJECT_ID)},owner_id=${q(OWNER_ID)},scope="project"`;
  const RECEIPT_COLUMNS =
    "actor_id,approval_id,completed_at,id,idempotency_key,input_hash,metadata,output_hash,owner_id,previous_receipt_hash,project_id,receipt_hash,request_hash,risk,safe_summary,scope,sequence,session_id,started_at,status,tool_name,workspace_id";
  const receiptInsert = (toolName: string) =>
    `tool_call_receipts: insert{${RECEIPT_COLUMNS}}[${scopeCols},actor_id=${q(ACTOR_ID)},session_id=null,tool_name=${q(toolName)},risk="write"]`;
  const VERSION_INSERT_COLUMNS =
    "actor_id,change_summary,content_hash,created_at,id,operation,owner_id,parent_version_id,previous_content_hash,project_id,resource_id,resource_kind,resource_name,scope,snapshot,source_receipt_ids,status,version,workspace_id";
  const versionInsert = (operation: string) =>
    `resource_versions: insert{${VERSION_INSERT_COLUMNS}}[${scopeCols},actor_id=${q(ACTOR_ID)},resource_kind="skill",resource_id=${q(SKILL_ID)},operation=${q(operation)}]`;
  const CANDIDATE_UPDATE =
    `skill_candidates: update{description,draft_content,draft_manifest,metadata,name,status,trigger_reason,updated_at,validation_result}[].${WS}.eq("id",${q(SKILL_ID)}).eq("revision",0).select(${q(CANDIDATE_ACTION_COLUMNS)}).single()`;
  const USAGE_SEED = (state: string) =>
    `skill_usage_records: upsert{agent_created,lifecycle_state,metadata,name,origin,owner_id,pinned,project_id,scope,skill_id,workspace_id}[${scopeCols},lifecycle_state=${q(state)},skill_id=${q(SKILL_ID)}]{"onConflict":"workspace_id,skill_id"}`;
  const ownedActorLookup = (projectFilter: string, by: string) =>
    `agent_identities: select("id").${WS}.eq("owner_id",${q(OWNER_ID)}).${by}.${projectFilter}.order("created_at",{"ascending":true}).limit(1).maybeSingle()`;
  const ACTOR_BY_ID = ownedActorLookup(PROJECT_EQ, `eq("id",${q(ACTOR_ID)})`);

  it.each([
    ["archive", { action: "archive" }],
    ["approve", { action: "approve" }],
    ["metadata edit", { action: "edit", description: "Concurrent description" }],
    ["body edit", { action: "edit", draftContent: "# Concurrent body\n\nA safe revised workflow body.\n" }]
  ] as const)("%s returns a fixed conflict and performs no later durable write", async (_label, action) => {
    const recording = recordingClient({
      respond: (operation, defaults) => {
        if (operation.table === "skill_candidates" && writeOf(operation)?.method === "update") {
          return { data: null, error: { code: "PGRST116", message: "zero rows, backend detail must not escape" } };
        }
        const answer = defaults();
        if (action.action === "approve" && operation.table === "skill_candidates" && !writeOf(operation)) {
          return { data: [{ ...candidateFixture, status: "draft" }], error: null };
        }
        return answer;
      }
    });
    session(recording);
    if ("draftContent" in action) {
      const bodyEditorDataset = {
        ...authDataset,
        actors: [{
          id: ACTOR_ID,
          workspaceId: WORKSPACE_ID,
          projectId: PROJECT_ID,
          ownerId: OWNER_ID,
          surface: "codex",
          label: "Fixture editor",
          displayName: "Fixture editor"
        }, ...authDataset.actors]
      };
      vi.mocked(loadRuntimeStore).mockResolvedValue({
        snapshot: () => bodyEditorDataset
      } as unknown as Awaited<ReturnType<typeof loadRuntimeStore>>);
    }

    const result = await recordSkillCandidateAction({
      ...SCOPE_INPUT,
      skillId: SKILL_ID,
      actorId: ACTOR_ID,
      ...action
    });

    expect(result).toEqual({
      kind: "error",
      message: "The skill candidate changed or was removed. Reload and try again.",
      status: 409,
      errorOrigin: "intentional"
    });
    expect(recording.writes().filter((write) =>
      write.startsWith("skill_usage_records:")
      || write.startsWith("tool_call_receipts:")
      || write.startsWith("resource_versions:")
    )).toEqual([]);
  });

  it("fails closed when the action read has no revision and performs no write", async () => {
    const { revision: _revision, ...withoutRevision } = candidateFixture;
    const recording = recordingClient({
      respond: (operation, defaults) =>
        operation.table === "skill_candidates" && !writeOf(operation) && hasCall(operation, "maybeSingle")
          ? { data: withoutRevision, error: null }
          : defaults()
    });
    session(recording);

    const result = await recordSkillCandidateAction({
      ...SCOPE_INPUT,
      skillId: SKILL_ID,
      actorId: ACTOR_ID,
      action: "archive"
    });

    expect(result).toMatchObject({ kind: "error", status: 503, errorOrigin: "backend" });
    expect(recording.writes()).toEqual([]);
  });

  /** Everything a mutation issues before it re-reads the dashboard. */
  function beforeDashboardReread(recording: Recording): string[] {
    const sequence = recording.sequence();
    const reread = sequence.lastIndexOf(
      `skill_candidates: select(${q(CANDIDATE_LIST_COLUMNS)}).${WS}.${PROJECT_OR}.${DESC("updated_at")}.limit(500)`
    );
    expect(reread, "the mutation must re-read the dashboard after it writes").toBeGreaterThan(0);
    return sequence.slice(0, reread);
  }

  it("archive: lineage reads, candidate update, usage rows, then receipt, version and tombstone", async () => {
    const recording = recordingClient();
    session(recording);
    const result = await recordSkillCandidateAction({ ...SCOPE_INPUT, skillId: SKILL_ID, action: "archive", actorId: ACTOR_ID });
    expect(result.kind).toBe("ok");
    const issued = beforeDashboardReread(recording);
    const prefix = [
      CANDIDATE_FOR_ACTION,
      ACTOR_BY_ID,
      USAGE_FOR_ACTION,
      VERSION_LINEAGE,
      LATEST_CHECKPOINT,
      CANDIDATE_UPDATE,
      USAGE_SEED("active"),
      `skill_usage_records: update{archived_at,lifecycle_state,metadata,updated_at}[lifecycle_state="archived"].${WS}.eq("skill_id",${q(SKILL_ID)})`,
      `skill_usage_records: upsert{agent_created,archived_at,created_at,id,last_outcome_at,last_patched_at,last_used_at,last_viewed_at,lifecycle_state,metadata,name,origin,outcomes,owner_id,patch_count,pinned,project_id,scope,skill_id,updated_at,use_count,view_count,workspace_id}[${scopeCols},lifecycle_state="archived",skill_id=${q(SKILL_ID)}]{"onConflict":"workspace_id,skill_id"}`
    ];
    expect(issued.slice(0, prefix.length)).toEqual(prefix);

    // The lifecycle snapshot is persisted kind by kind: every new receipt (each chained onto a
    // freshly read ledger head), then every new version, then checkpoints with their items, then
    // tombstones. How MANY receipts and versions core's lifecycle emits is core's business; the
    // order of kinds, the column sets and the scope stamps are this DAO's.
    const CHECKPOINT_INSERT =
      `checkpoints: insert{actor_id,checkpoint_hash,created_at,description,id,name,owner_id,previous_checkpoint_hash,project_id,resource_kinds,scope,source_receipt_ids,status,workspace_id}[${scopeCols},actor_id=${q(ACTOR_ID)}]`;
    const CHECKPOINT_ITEM =
      `checkpoint_items: upsert[{checkpoint_id,id,project_id,scope,version_id,workspace_id}[workspace_id=${q(WORKSPACE_ID)},project_id=${q(PROJECT_ID)},scope="project"]]{"onConflict":"checkpoint_id,version_id"}`;
    const TOMBSTONE_INSERT =
      `skill_tombstones: insert{archived_at,archived_skill_id,body_sha,canonical_key,cause,created_at,id,owner_id,project_id,reason,scope,slug,source_receipt_ids,superseded_by_skill_id,workspace_id}[${scopeCols},archived_skill_id=${q(SKILL_ID)}]`;
    const receiptShape = new RegExp(`^${escapeRegExp(receiptInsert("TOOL")).replace("TOOL", "[a-z_]+")}$`);
    const versionShape = new RegExp(`^${escapeRegExp(versionInsert("OPERATION")).replace("OPERATION", "[a-z-]+")}$`);
    const kinds = issued.slice(prefix.length).map((line) => {
      if (line === LEDGER_HEAD) return "L";
      if (receiptShape.test(line)) return "R";
      if (versionShape.test(line)) return "V";
      if (line === CHECKPOINT_INSERT) return "C";
      if (line === CHECKPOINT_ITEM) return "I";
      if (line === TOMBSTONE_INSERT) return "T";
      return `?<${line}>`;
    }).join("");
    expect(kinds).toMatch(/^(LR)+V+(CI+)*T$/);
    expect(issued).toContain(receiptInsert("hub_skill_lifecycle_archive"));
    expect(issued).toContain(versionInsert("archive"));
    // Batch serialization must retain every row's columns and scope. Compare exact linkage
    // against the real lifecycle's generated checkpoint and pre-archive resource versions, rather
    // than accepting an opaque array signature that could hide cross-workspace rows.
    const versionRows = recording.operations.filter(operation => operation.table === "resource_versions")
      .flatMap(operation => operation.calls.filter(call => call.method === "insert").map(call => call.args[0] as Record<string, unknown>));
    const checkpointVersions = versionRows.filter(version => version.operation === "update");
    expect(checkpointVersions).toHaveLength(1);
    const checkpoint = recording.operations.find(operation => operation.table === "checkpoints" && writeOf(operation))!;
    const checkpointRow = writeOf(checkpoint)!.row;
    expect(checkpointRow.source_receipt_ids).toEqual(checkpointVersions.map(version => version.id));
    const batches = recording.operations.filter(operation => operation.table === "checkpoint_items");
    expect(batches).toHaveLength(1);
    const upsert = batches[0]!.calls.find(call => call.method === "upsert")!;
    const rows = upsert.args[0] as Record<string, unknown>[];
    expect(upsert.args[1]).toEqual({ onConflict: "checkpoint_id,version_id" });
    expect(rows).toEqual(checkpointVersions.map(version => ({
      id: expect.stringMatching(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/),
      workspace_id: WORKSPACE_ID, project_id: PROJECT_ID, scope: "project",
      checkpoint_id: checkpointRow.id, version_id: version.id
    })));
    expect(new Set(rows.map(row => row.id)).size).toBe(rows.length);
    // The mutation's trailing dashboard re-read is the same frozen record read.
    expect(recording.sequence().slice(beforeDashboardReread(recording).length)).toEqual(
      expectedRecordRead(PROJECT_OR, PROJECT_EQ).filter((line) => !line.includes('.in("id",'))
    );
  });

  it("approve: the actor is resolved before the candidate update, then a hub_install_skill receipt and an update version", async () => {
    const recording = recordingClient({
      respond: (operation, defaults) =>
        operation.table === "skill_candidates" && !writeOf(operation) && hasCall(operation, "maybeSingle")
          ? { data: { ...candidateFixture, status: "draft" }, error: null }
          : defaults()
    });
    session(recording);
    const result = await recordSkillCandidateAction({ ...SCOPE_INPUT, skillId: SKILL_ID, action: "approve", actorId: ACTOR_ID });
    expect(result.kind).toBe("ok");
    expect(beforeDashboardReread(recording)).toEqual([
      CANDIDATE_FOR_ACTION,
      // Attribution comes first: an approval that names no persisted seat is refused before any write.
      ACTOR_BY_ID,
      CANDIDATE_UPDATE,
      USAGE_SEED("active"),
      USAGE_FOR_ACTION,
      VERSION_LINEAGE,
      LATEST_CHECKPOINT,
      LEDGER_HEAD,
      receiptInsert("hub_install_skill"),
      versionInsert("update")
    ]);
  });

  it("forge review: a sequenced receipt, then the review row, both stamped with the resolved scope", async () => {
    const recording = recordingClient();
    session(recording);
    const result = await recordSkillForgeReview({ ...SCOPE_INPUT, actorId: ACTOR_ID, task: "split characterization" });
    if (result.kind !== "ok") throw new Error(`expected an ok review, got ${JSON.stringify(result)}`);
    const writes = recording.writes();
    expect(writes[0]).toBe(receiptInsert("hub_evaluate_skill_forge").replace('risk="write"', 'risk="read"'));
    expect(writes.at(-1)).toBe(
      `skill_forge_reviews: insert{action,actor_id,candidate_id,confidence,evidence,id,no_skill_reason,owner_id,project_id,rationale,scope,session_id,signals,source_receipt_ids,support_files,surface,target_skill_id,task,validation,workspace_id}[${scopeCols},actor_id=${q(ACTOR_ID)},session_id=null,candidate_id=null,action=${q(result.result.evaluation.decision.action)}].select("id").single()`
    );
    expect(writes.slice(1, -1).every((line) => line.startsWith("skill_forge_clusters: upsert{"))).toBe(true);
    // The wall and the record read both precede the first write.
    const firstWrite = recording.operations.findIndex((operation) => writeOf(operation));
    expect(recording.sequence().slice(0, firstWrite - 2)).toEqual(
      expectedRecordRead(PROJECT_OR, PROJECT_EQ).filter((line) => !line.includes('.in("id",'))
    );
  });

  it("forge review with a recommendation: the cluster upsert sits between receipt and review, stamped with the resolved scope", async () => {
    const recording = recordingClient();
    session(recording);
    const result = await recordSkillForgeReview({
      ...SCOPE_INPUT,
      actorId: ACTOR_ID,
      task: "split characterization",
      toolCallCount: 9,
      explicitHumanRequest: true,
      correction: "always run the focused suite before the gate",
      workflowSummary: "run the focused suite, then the gate, then push",
      sourceReceiptIds: [APPLICATION_RECEIPT_ID]
    });
    if (result.kind !== "ok") throw new Error(`expected an ok review, got ${JSON.stringify(result)}`);
    expect(result.result.evaluation.recommendation, "the fixture must produce a recommendation").toBeDefined();
    const writes = recording.writes();
    expect(writes).toHaveLength(3);
    expect(writes[0]).toMatch(/^tool_call_receipts: insert\{/);
    expect(writes[1]).toBe(
      `skill_forge_clusters: upsert{actor_ids,centroid_embedding,confidence,correction_hash,created_at,id,metadata,observation_count,observation_ids,owner_id,project_id,recommended_action,recommended_skill_id,scope,session_count,signal_kinds,updated_at,workflow_fingerprint,workspace_id}[${scopeCols}]{"onConflict":"id"}`
    );
    expect(writes[2]).toMatch(/^skill_forge_reviews: insert\{/);
  });

  it("forge review in a workspace-global scope: the ledger head is read, and every row stamped, at project null", async () => {
    const recording = recordingClient();
    session(recording, {});
    const result = await recordSkillForgeReview({ workspaceId: WORKSPACE_ID, actorId: ACTOR_ID });
    expect(result.kind).toBe("ok");
    const globalCols = `workspace_id=${q(WORKSPACE_ID)},project_id=null,owner_id=${q(OWNER_ID)},scope="global"`;
    // The chain a global receipt extends is the actor's global chain: never a project's.
    expect(recording.sequence()).toContain(LEDGER_HEAD.replace(PROJECT_EQ, PROJECT_NULL));
    expect(recording.sequence()).not.toContain(LEDGER_HEAD);
    const writes = recording.writes();
    expect(writes.length).toBeGreaterThanOrEqual(2);
    for (const line of writes) expect(line).toContain(`[${globalCols}`);
    expect(writes[0]).toBe(
      receiptInsert("hub_evaluate_skill_forge").replace('risk="write"', 'risk="read"').replace(scopeCols, globalCols)
    );
  });

  describe("edit: the rename guard's live-name read", () => {
    const LIVE_NAMES =
      `skill_candidates: select("id, name, status").${WS}.not("status","in","(archived,deprecated)").${PROJECT_OR}.${DESC("updated_at")}.limit(500)`;
    const edit = {
      ...SCOPE_INPUT,
      skillId: SKILL_ID,
      action: "edit" as const,
      actorId: ACTOR_ID,
      name: "renamed skill",
      draftContent: "# Renamed Skill\n\nUse this for repeated test workflows after the rename.\n"
    };

    it("is the first read after the candidate lookup, workspace- and scope-bounded, live rows only", async () => {
      const recording = recordingClient();
      session(recording);
      await recordSkillCandidateAction(edit);
      expect(recording.sequence().slice(0, 2)).toEqual([CANDIDATE_FOR_ACTION, LIVE_NAMES]);
    });

    it("refuses a rename onto a slug another live skill owns and writes nothing", async () => {
      const recording = recordingClient({
        respond: (operation, defaults) =>
          operation.table === "skill_candidates" && hasCall(operation, "select", "id, name, status")
            ? { data: [{ id: "00000000-0000-4000-8000-0000000003bb", name: "Renamed  Skill", status: "active" }], error: null }
            : defaults()
      });
      session(recording);
      const result = await recordSkillCandidateAction(edit);
      expect(result).toMatchObject({ kind: "error", status: 409 });
      expect(recording.sequence()).toEqual([CANDIDATE_FOR_ACTION, LIVE_NAMES]);
      expect(recording.writes()).toEqual([]);
    });

    it("answers a failed live-name read as a backend failure and writes nothing", async () => {
      const recording = recordingClient({
        respond: (operation, defaults) =>
          operation.table === "skill_candidates" && hasCall(operation, "select", "id, name, status")
            ? { data: null, error: { message: "upstream unavailable" } }
            : defaults()
      });
      session(recording);
      const result = await recordSkillCandidateAction(edit);
      expect(result).toMatchObject({ kind: "error", status: 503, errorOrigin: "backend" });
      expect(recording.writes()).toEqual([]);
    });
  });

  it("recommendation dismissal: one feedback row for the named cluster, stamped with the resolved scope", async () => {
    const recording = recordingClient({ tables: { skill_forge_clusters: [clusterFixture] } });
    session(recording);
    const result = await recordSkillRecommendationDismissal({ ...SCOPE_INPUT, recommendationId: CLUSTER_ID, reason: "not useful", actorId: ACTOR_ID });
    expect(result.kind).toBe("ok");
    expect(recording.writes()).toEqual([
      `skill_forge_feedback: insert{candidate_id,cluster_id,created_at,id,merge_threshold,metadata,new_weight,old_weight,owner_id,project_id,reason_code,scope,signal_kind,verdict,workspace_id}[${scopeCols},cluster_id=${q(CLUSTER_ID)},candidate_id=null]`
    ]);
  });

  it("curation run: one dry-run row, stamped with the resolved scope and the owned actor", async () => {
    const recording = recordingClient();
    session(recording);
    const result = await recordSkillCurationRun({ ...SCOPE_INPUT, actorId: ACTOR_ID });
    expect(result.kind).toBe("ok");
    expect(recording.writes()).toEqual([
      `skill_curation_runs: insert{actions,actor_id,dry_run,owner_id,policy,project_id,scope,summary,workspace_id}[${scopeCols},actor_id=${q(ACTOR_ID)},dry_run=true].select("id").single()`
    ]);
  });
});

describe("skill receipt chain on insert", () => {
  const isLedgerHead = (operation: Operation) =>
    operation.table === "tool_call_receipts" && hasCall(operation, "select", "receipt_hash, sequence");
  const isReceiptInsert = (operation: Operation) => operation.table === "tool_call_receipts" && writeOf(operation)?.method === "insert";

  it("chains the inserted receipt onto the ledger head and signs it over the sequenced fields", async () => {
    const recording = recordingClient({
      respond: (operation, defaults) =>
        isLedgerHead(operation) ? { data: [{ receipt_hash: "prior-hash", sequence: 7 }], error: null } : defaults()
    });
    session(recording);
    const result = await recordSkillForgeReview({ ...SCOPE_INPUT, actorId: ACTOR_ID });
    if (result.kind !== "ok") throw new Error(`expected an ok review, got ${JSON.stringify(result)}`);

    const inserted = writeOf(recording.operations.find(isReceiptInsert)!)!.row;
    const { receiptHash: _stale, ...evaluated } = result.result.evaluation.receipt as ToolCallReceipt;
    const expectedHash = hashReceipt({ ...evaluated, approvalId: undefined, previousReceiptHash: "prior-hash", sequence: 8 });
    expect(inserted.sequence).toBe(8);
    expect(inserted.previous_receipt_hash).toBe("prior-hash");
    expect(inserted.receipt_hash).toBe(expectedHash);
    expect(inserted.receipt_hash).not.toBe(result.result.evaluation.receipt.receiptHash);
    expect(inserted.started_at).toBe(result.result.evaluation.receipt.startedAt);
  });

  it("starts a chain at sequence 1 with no predecessor when the ledger is empty", async () => {
    const recording = recordingClient();
    session(recording);
    const result = await recordSkillForgeReview({ ...SCOPE_INPUT, actorId: ACTOR_ID });
    expect(result.kind).toBe("ok");
    const inserted = writeOf(recording.operations.find(isReceiptInsert)!)!.row;
    expect(inserted.sequence).toBe(1);
    expect(inserted.previous_receipt_hash).toBeNull();
  });

  it.each([
    ["duplicate key value violates unique constraint"],
    ["receipt chain mismatch"],
    ["predecessor is not the ledger head"]
  ])("re-reads the ledger head and retries when the insert reports %s", async (message) => {
    let attempts = 0;
    const recording = recordingClient({
      respond: (operation, defaults) => {
        if (!isReceiptInsert(operation)) return defaults();
        attempts += 1;
        return attempts === 1 ? { data: null, error: { message } } : defaults();
      }
    });
    session(recording);
    const result = await recordSkillForgeReview({ ...SCOPE_INPUT, actorId: ACTOR_ID });
    expect(result.kind).toBe("ok");
    expect(recording.operations.filter(isLedgerHead)).toHaveLength(2);
    expect(recording.operations.filter(isReceiptInsert)).toHaveLength(2);
  });

  it("gives up after three contended attempts and answers as a backend failure", async () => {
    const recording = recordingClient({
      respond: (operation, defaults) =>
        isReceiptInsert(operation) ? { data: null, error: { message: "duplicate key" } } : defaults()
    });
    session(recording);
    const result = await recordSkillForgeReview({ ...SCOPE_INPUT, actorId: ACTOR_ID });
    expect(result).toEqual({ kind: "error", message: "duplicate key", status: 503, errorOrigin: "backend" });
    expect(recording.operations.filter(isReceiptInsert)).toHaveLength(3);
    expect(recording.operations.some((operation) => operation.table === "skill_forge_reviews" && writeOf(operation))).toBe(false);
  });

  it("does not retry a failure that is not chain contention", async () => {
    const recording = recordingClient({
      respond: (operation, defaults) =>
        isReceiptInsert(operation) ? { data: null, error: { message: "permission denied" } } : defaults()
    });
    session(recording);
    const result = await recordSkillForgeReview({ ...SCOPE_INPUT, actorId: ACTOR_ID });
    expect(result).toEqual({ kind: "error", message: "permission denied", status: 503, errorOrigin: "backend" });
    expect(recording.operations.filter(isReceiptInsert)).toHaveLength(1);
  });

  it("refuses to write a receipt for an actor that is not a persisted identity", async () => {
    // No owned identity resolves, so the review falls back to the scope owner, which here is not a
    // persisted identity either: nothing may be written under it.
    const recording = recordingClient({ tables: { agent_identities: [] } });
    session(recording, { projectId: PROJECT_ID, ownerId: "user_owner_without_identity" });
    const result = await recordSkillForgeReview({ ...SCOPE_INPUT, actorId: "agent_not_a_uuid" });
    expect(result).toEqual({
      kind: "error",
      message: "Skill Forge receipt actor is not a persisted agent identity.",
      status: 503,
      errorOrigin: "backend"
    });
    expect(recording.writes()).toEqual([]);
  });
});
