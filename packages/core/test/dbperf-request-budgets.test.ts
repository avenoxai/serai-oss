import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SERAI_SCHEMA_V2_WRITES_ENV } from "../src/schema-v2.js";
import { RETRIEVAL_EMBEDDING_TABLES } from "../src/supabase/retrieval-embeddings.js";
import {
  assertDbReadShapes, assertDbRequestBudget, budgetForMode, createBudgetStore, DB_BUDGET_SCHEMA_MODES, DB_NOW, DB_SCOPE,
  emptyScopedWindowRpcResponder, pinDbBudgetEnv, reportDbBaseline, SCHEMA_V2_GATED_TABLES, SCOPED_WINDOW_RPC_PATHS,
  summarizeDbRequests, vectorRelations, vectorRelationsFromMigrations, vectorStarReads, type DbBudgetSchemaMode,
  type DbRequest, type DbResponder
} from "./helpers/db-request-recorder.js";

// DBPERF physical request budgets for the core store (DB-J).
//
// Measured 2026-09-28 with this fixture under pinDbBudgetEnv(), once per SERAI_SCHEMA_V2_WRITES mode:
// every ceiling below is exactly the measured count. `base` is the flag-off budget; `schemaV2Reads`
// is what SERAI_SCHEMA_V2_WRITES=1 adds on top (refresh.ts:755,975,1079).
// Re-measured 2026-10-09 with the optional scoped read functions installed: the three raw request
// names move from tables to rpc/read_*_window, one for one. Totals remain 108 off / 110 on. The
// separate cold-legacy case records all three missing-function probes in addition to the old reads.
//
// Ceiling policy (full text in helpers/db-request-recorder.ts): ceilings shrink as optimizations
// land, and the optimization lowers them in the same change. A ceiling MAY be raised when a feature
// legitimately adds a read: the commit that raises it states the reason, and a reviewer signs off.
// Re-measure with DBPERF_PRINT_BASELINE=1.
const ceilings = {
  "full": {
    base: {
      "acp_capability_snapshots": 1,
      "acp_sessions": 1,
      "actor_scope_intents": 1,
      "agent_handoffs": 1,
      "agent_harness_profiles": 1,
      "agent_heartbeats": 1,
      "agent_identities": 1,
      "agent_registrations": 1,
      "agent_template_installs": 1,
      "agent_template_versions": 1,
      "agent_templates": 1,
      "approval_requests": 2,
      "bench_latency_spans": 1,
      "capability_recipe_versions": 1,
      "capability_recipes": 1,
      "checkpoint_items": 1,
      "checkpoints": 1,
      "coach_suppressions": 1,
      "compaction_artifacts": 1,
      "context_exposures": 1,
      "context_sources": 1,
      "dataset_ingests": 1,
      "dataset_rows": 1,
      "datasets": 1,
      "delegation_messages": 1,
      "delegation_records": 1,
      "document_chunks": 1,
      "document_index_jobs": 1,
      "document_revisions": 1,
      "documents": 1,
      "encrypted_payloads": 1,
      "encryption_key_records": 1,
      "extension_catalog_entries": 1,
      "facts": 1,
      "forge_action_events": 1,
      "goal_profiles": 1,
      "goal_resource_links": 1,
      "hook_events": 1,
      "inbound_events": 1,
      "integration_connections": 1,
      "mcp_connections": 1,
      "memories": 1,
      "memory_offload_candidates": 1,
      "memory_provider_connections": 1,
      "metric_snapshots": 1,
      "operation_cycles": 1,
      "operation_dataset_links": 1,
      "operations": 1,
      "owner_api_keys": 1,
      "owner_elevation_grants": 1,
      "policy_bundles": 1,
      "policy_decision_events": 1,
      "policy_rules": 1,
      "project_tool_bindings": 1,
      "projects": 2,
      "recipe_run_plans": 1,
      "resource_contributors": 1,
      "resource_crew_members": 1,
      "resource_crews": 1,
      "resource_permissions": 1,
      "resource_promotions": 1,
      "resource_scope_bindings": 1,
      "resource_share_grants": 1,
      "resource_version_heads": 1,
      "retrieval_usage_records": 1,
      "rpc/read_retrieval_receipt_window": 1,
      "rpc/read_skill_attribution_event_window": 1,
      "rpc/read_war_room_event_window": 1,
      "run_events": 1,
      "runs": 2,
      "scratchpad_notes": 1,
      "seat_profile_events": 1,
      "seat_profiles": 1,
      "seat_templates": 1,
      "session_extension_activations": 1,
      "sessions": 1,
      "skill_candidates": 1,
      "skill_forge_clusters": 1,
      "skill_forge_feedback": 1,
      "skill_forge_observation_window_projections": 1,
      "skill_improvements": 1,
      "skill_sync_state": 1,
      "skill_tombstones": 1,
      "skill_usage_records": 1,
      "soul_events": 1,
      "soul_profiles": 1,
      "tool_call_receipts": 1,
      "tool_catalog_entries": 1,
      "tool_enrichment_feedback": 1,
      "tool_invocation_sagas": 1,
      "tool_trust_presets": 1,
      "trigger_registrations": 1,
      "workflow_live_items": 1,
      "workflow_schedules": 1,
      "workflow_tasks": 3,
      "worklog_entries": 1,
      "workspace_extension_installs": 1,
      "workspace_members": 1,
      "workspace_setup_progress": 1,
      "workspace_tuning_overrides": 2,
      "workspaces": 2
    },
    schemaV2Reads: { "health_score_snapshots": 1, "skill_outcome_events": 1 }
  },
  "paged-skills": {
    base: {
      "actor_scope_intents": 1,
      "agent_identities": 1,
      "owner_api_keys": 1,
      "owner_elevation_grants": 1,
      "projects": 1,
      "resource_contributors": 1,
      "resource_crew_members": 1,
      "resource_crews": 1,
      "resource_permissions": 1,
      "resource_promotions": 1,
      "resource_scope_bindings": 1,
      "resource_share_grants": 1,
      "sessions": 1,
      "skill_candidates": 1,
      "skill_forge_clusters": 2,
      "skill_forge_feedback": 1,
      "skill_improvements": 1,
      "skill_sync_state": 1,
      "skill_tombstones": 1,
      "workspace_members": 1,
      "workspaces": 1
    },
    schemaV2Reads: {}
  }
} satisfies Record<string, { base: Record<string, number>; schemaV2Reads: Record<string, number> }>;

const gatedTables: readonly string[] = SCHEMA_V2_GATED_TABLES;
const gatedReads = (requests: readonly DbRequest[]) =>
  [...new Set(requests.map((request) => request.table))].filter((table) => gatedTables.includes(table)).sort();

/** The full-refresh ratchet measures the installed read functions; old-schema probes are separate. */
function createInstalledBudgetStore(respond?: DbResponder) {
  return createBudgetStore((request, url) => respond?.(request, url) ?? emptyScopedWindowRpcResponder(request, url));
}

function useBudgetEnv(mode: DbBudgetSchemaMode) {
  let restoreEnv: (() => void) | undefined;
  beforeEach(() => {
    restoreEnv = pinDbBudgetEnv(mode);
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date(DB_NOW));
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    restoreEnv?.();
  });
}

describe.each(DB_BUDGET_SCHEMA_MODES)("DBPERF physical request budgets (%s)", (mode) => {
  useBudgetEnv(mode);

  it("full store refresh (empty domain tables, valid scope)", async () => {
    const { store, requests } = createInstalledBudgetStore();
    await store.refresh(DB_SCOPE, { degradeOnError: true, quietDegrade: true });
    expect(store.lastHydrationDegrade?.facets ?? []).toEqual([]);
    expect(store.snapshot().workspaces.some((row) => row.id === DB_SCOPE.workspaceId)).toBe(true);
    reportDbBaseline(`full ${mode}`, requests);
    assertDbRequestBudget(requests, budgetForMode(ceilings["full"].base, ceilings["full"].schemaV2Reads, mode), `full refresh (${mode})`);
    // The pin decides the flag: its gated reads appear exactly when the mode turns it on.
    expect(gatedReads(requests)).toEqual(mode === "schema-v2-on" ? Object.keys(ceilings["full"].schemaV2Reads).sort() : []);
    assertDbReadShapes(requests, []);
  });

  it("counts cold old-schema discovery probes separately from the complete legacy reads", async () => {
    const { store, requests } = createBudgetStore();
    await store.refresh(DB_SCOPE, { degradeOnError: true, quietDegrade: true });
    expect(store.lastHydrationDegrade?.facets ?? []).toEqual([]);
    const probes = requests.filter((request) => SCOPED_WINDOW_RPC_PATHS.includes(request.table));
    expect(probes.map(({ table, method, status, rows }) => ({ table, method, status, rows }))
      .sort((a, b) => a.table.localeCompare(b.table))).toEqual(SCOPED_WINDOW_RPC_PATHS.map((table) => ({
      table, method: "GET", status: 404, rows: 0
    })));
    // Discovering a separately applied optional migration costs one request per function on a
    // cold client. These attempts remain visible; they are never relabeled as successful table
    // reads. The installed-path ratchet above keeps its original numerical ceiling.
    const installed = budgetForMode(ceilings["full"].base, ceilings["full"].schemaV2Reads, mode);
    const coldLegacy = { ...installed, retrieval_receipts: 1, skill_attribution_events: 1, war_room_events: 1 };
    reportDbBaseline(`full cold legacy ${mode}`, requests);
    assertDbRequestBudget(requests, coldLegacy, `full cold legacy refresh (${mode})`);
    expect(summarizeDbRequests(requests).total).toBe(Object.values(installed).reduce((sum, count) => sum + count, 0) + 3);
    for (const table of ["retrieval_receipts", "skill_attribution_events", "war_room_events"]) {
      expect(requests.filter((request) => request.table === table)).toHaveLength(1);
      expect(requests.find((request) => request.table === table)).toMatchObject({ method: "GET", rpc: false, status: 200 });
    }
    expect(gatedReads(requests)).toEqual(mode === "schema-v2-on" ? Object.keys(ceilings["full"].schemaV2Reads).sort() : []);
    assertDbReadShapes(requests, []);
  });

  it("keeps a 1,001-row cluster corpus complete with keyset pages instead of whole-corpus OFFSET", async () => {
    const clusters = Array.from({ length: 1001 }, (_, index) => ({
      id: `20000000-0000-4000-8000-${String(index).padStart(12, "0")}`,
      workspace_id: DB_SCOPE.workspaceId, project_id: DB_SCOPE.projectId, scope: "project",
      workflow_fingerprint: `fixture-${index}`, observation_ids: [], observation_count: 0,
      session_count: 0, actor_ids: [], signal_kinds: [], centroid_embedding: [0.1, 0.2],
      recommended_action: "observe", confidence: 0.5, created_at: DB_NOW, updated_at: DB_NOW, metadata: {}
    }));
    const { store, requests } = createBudgetStore((request, url) => {
      if (request.table !== "skill_forge_clusters") return undefined;
      // Serves OFFSET pages and a single-column `id.gt.<uuid>` keyset only. A composite keyset such as
      // (created_at, id) must teach this fixture its cursor first, or every page comes back unfiltered.
      const after = [...url.searchParams.values()].join(" ").match(/id\.gt\.([0-9a-f-]+)/)?.[1]
        ?? url.searchParams.get("id")?.match(/^gt\.([0-9a-f-]+)$/)?.[1];
      const matching = after ? clusters.filter((row) => row.id > after) : clusters;
      return { body: matching.slice(request.offset, request.offset + Number(url.searchParams.get("limit") ?? 1000)) };
    });
    await store.refresh(DB_SCOPE, { sections: ["skills"] });
    expect(store.snapshot().skillForgeClusters.map((row) => row.id)).toEqual(clusters.map((row) => row.id));
    reportDbBaseline(`paged-skills ${mode}`, requests);
    assertDbRequestBudget(requests, budgetForMode(ceilings["paged-skills"].base, ceilings["paged-skills"].schemaV2Reads, mode), `paged skills (${mode})`);
    expect(gatedReads(requests)).toEqual([]);
    // #175 (DB-L-C) seeks cluster pages by keyset and projects out the vector columns, so neither
    // known-offender allowlist has an entry left: any vector SELECT * or whole-corpus OFFSET read fails.
    assertDbReadShapes(requests, []);
  });
});


describe("pinDbBudgetEnv", () => {
  // What a lane shell exported when the first ceilings were measured, plus other read-shape knobs.
  const ambient: Record<string, string> = {
    [SERAI_SCHEMA_V2_WRITES_ENV]: "1",
    SERAI_SCOPE_CACHE_TTL_MS: "0",
    SERAI_SUPABASE_HYDRATE_CONCURRENCY: "2",
    SERAI_REFRESH_ROW_WINDOW_WORKFLOW_TASKS: "5",
    SERAI_REFRESH_EVENT_PAGE_SIZE: "500"
  };
  const touched = [...Object.keys(ambient), "SERAI_SUPABASE_TIMEOUT_MS", "SERAI_REFRESH_EVENT_WINDOW"];
  let saved: Array<[string, string | undefined]>;
  beforeEach(() => {
    saved = touched.map((key) => [key, process.env[key]]);
    for (const key of touched) delete process.env[key];
    Object.assign(process.env, ambient);
  });
  afterEach(() => {
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  it.each(DB_BUDGET_SCHEMA_MODES)("clears a polluted shell's read-shape knobs, then restores the shell (%s)", (mode) => {
    const restore = pinDbBudgetEnv(mode);
    expect(process.env[SERAI_SCHEMA_V2_WRITES_ENV]).toBe(mode === "schema-v2-on" ? "1" : undefined);
    for (const key of Object.keys(ambient).filter((name) => name !== SERAI_SCHEMA_V2_WRITES_ENV)) {
      expect(process.env[key], key).toBeUndefined();
    }
    // Code under test may write a knob (apps/cli runtime-store.ts caps SERAI_SUPABASE_TIMEOUT_MS).
    process.env.SERAI_SUPABASE_TIMEOUT_MS = "4000";
    process.env.SERAI_REFRESH_EVENT_WINDOW = "7";
    restore();
    expect(Object.fromEntries(Object.keys(ambient).map((key) => [key, process.env[key]]))).toEqual(ambient);
    expect(process.env.SERAI_SUPABASE_TIMEOUT_MS).toBeUndefined();
    expect(process.env.SERAI_REFRESH_EVENT_WINDOW).toBeUndefined();
  });

  it("leaves the per-file hydrate slot dir from setup-env alone", () => {
    const slotDir = process.env.SERAI_HYDRATE_SLOT_DIR;
    expect(slotDir).toBeTruthy();
    const restore = pinDbBudgetEnv("schema-v2-off");
    expect(process.env.SERAI_HYDRATE_SLOT_DIR).toBe(slotDir);
    restore();
    expect(process.env.SERAI_HYDRATE_SLOT_DIR).toBe(slotDir);
  });

  it("measures the flag-off full refresh even when the shell exports SERAI_SCHEMA_V2_WRITES=1", async () => {
    const restore = pinDbBudgetEnv("schema-v2-off");
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date(DB_NOW));
    try {
      const { store, requests } = createInstalledBudgetStore();
      await store.refresh(DB_SCOPE, { degradeOnError: true, quietDegrade: true });
      expect(gatedReads(requests)).toEqual([]);
      assertDbRequestBudget(requests, budgetForMode(ceilings["full"].base, ceilings["full"].schemaV2Reads, "schema-v2-off"), "full refresh under a polluted shell");
      expect(summarizeDbRequests(requests).total).toBe(Object.values(ceilings["full"].base).reduce((sum, count) => sum + count, 0));
    } finally {
      vi.useRealTimers();
      restore();
    }
  });
});

describe("budgetForMode", () => {
  it("adds the flag-gated reads only in schema-v2-on", () => {
    const base = { documents: 1 };
    expect(budgetForMode(base, { skill_outcome_events: 1 }, "schema-v2-off")).toEqual({ documents: 1 });
    expect(budgetForMode(base, { skill_outcome_events: 1 }, "schema-v2-on")).toEqual({ documents: 1, skill_outcome_events: 1 });
  });

  it("rejects a flag-gated table in the base map and an ungated table in the delta", () => {
    expect(() => budgetForMode({ health_score_snapshots: 1 }, {}, "schema-v2-off"))
      .toThrow(/must not carry flag-gated table health_score_snapshots/);
    expect(() => budgetForMode({}, { documents: 1 }, "schema-v2-on"))
      .toThrow(/documents is not gated by SERAI_SCHEMA_V2_WRITES/);
  });
});

describe("vector-bearing relations", () => {
  it("derives them from the migration chain: retrieval embedding tables, vector columns, the embedding_all view", () => {
    const relations = vectorRelationsFromMigrations();
    for (const table of [...RETRIEVAL_EMBEDDING_TABLES, "document_chunks", "skill_candidates", "skill_forge_observations"]) {
      expect(relations.get(table), table).toEqual(new Set(["embedding"]));
    }
    expect(relations.get("skill_forge_clusters")).toEqual(new Set(["centroid_embedding"]));
    expect(relations.get("embedding_all")).toEqual(new Set(["embedding"]));
    expect([...vectorRelations()].sort()).toEqual([...relations.keys()].sort());
  });

  it.each([
    ["memories", "its vectors live in embedding_memories"],
    ["facts", "no vector column"],
    ["skill_forge_observation_window_projections", "the window view projects the embedding out"],
    ["skill_forge_observation_projections", "the view carries only the envelope"]
  ])("does not list %s (%s)", (relation) => {
    expect(vectorRelationsFromMigrations().has(relation)).toBe(false);
  });

  it("flags SELECT * on embedding_memories but not on memories", async () => {
    const { client, requests } = createBudgetStore();
    await client.from("memories").select("*").eq("workspace_id", DB_SCOPE.workspaceId);
    expect(vectorStarReads(requests)).toEqual([]);
    await client.from("embedding_memories").select("*").eq("workspace_id", DB_SCOPE.workspaceId);
    expect(vectorStarReads(requests)).toEqual(["embedding_memories"]);
  });

  it.each([
    ["a vector column", "create table public.a (id uuid, embedding vector(1536));", { a: ["embedding"] }],
    ["undimensioned and schema-qualified types", "create table a (e extensions.vector, h halfvec(3));", { a: ["e", "h"] }],
    ["tsvector columns and plpgsql variables as non-vectors", "create table a (tsv tsvector); create function f() returns void language plpgsql as $$ declare v_embedding public.vector(1536); begin end $$;", {}],
    ["a LIKE clone", "create table a (e vector(3)); create table b (like a including all);", { a: ["e"], b: ["e"] }],
    ["ADD COLUMN inside an EXECUTE wrapper", "do $$ begin execute $s$ alter table if exists public.a add column if not exists e vector(3), add constraint c check (true) $s$; end $$;", { a: ["e"] }],
    ["DROP COLUMN", "create table a (e vector(3), f vector(3)); alter table a drop column if exists e;", { a: ["f"] }],
    ["a retype away from vector", "create table a (e vector(3)); alter table a alter column e type jsonb using '{}'::jsonb;", {}],
    ["column and table renames", "create table a (e vector(3)); alter table a rename column e to v; alter table a rename to b;", { b: ["v"] }],
    ["a DROP TABLE list", "create table a (e vector(3)); create table b (e vector(3)); drop table if exists a, public.b cascade;", {}],
    ["a view projecting the vector", "create table a (id uuid, embedding vector(3)); create or replace view v with (security_invoker = true) as select a.id, a.embedding from a;", { a: ["embedding"], v: ["embedding"] }],
    ["a view projecting it out", "create table a (id uuid, embedding vector(3), embedding_provenance jsonb); create view v as select id, embedding_provenance from public.a;", { a: ["embedding"] }],
    ["a star view later replaced without the vector", "create table a (id uuid, embedding vector(3)); create view v as select a.* from a; create or replace view v as select id from a;", { a: ["embedding"] }],
    ["commented-out DDL as absent", "-- create table a (e vector(3));\n/* alter table b add column e vector(3); */", {}]
  ])("replays %s", (_label, sql, expected) => {
    const relations = vectorRelationsFromMigrations([sql]);
    expect(Object.fromEntries([...relations].map(([name, columns]) => [name, [...columns].sort()]))).toEqual(expected);
  });
});

describe("assertDbReadShapes", () => {
  useBudgetEnv("schema-v2-off");

  it("rejects new vector wildcards and unbounded offsets, allowing scoped keyset reads", async () => {
    const { client, requests } = createBudgetStore();
    await client.from("document_chunks").select("*").eq("workspace_id", DB_SCOPE.workspaceId).range(1000, 1999);
    expect(() => assertDbReadShapes(requests, []))
      .toThrow(/vector SELECT \*: \[document_chunks\]; whole-corpus OFFSET: \[document_chunks\]/);
    const start = requests.length;
    await client.from("document_chunks").select("id").eq("workspace_id", DB_SCOPE.workspaceId)
      .gt("created_at", DB_NOW).range(1000, 1999);
    expect(() => assertDbReadShapes(requests.slice(start), [])).not.toThrow();
    // A new table must fail even if another table's request disappeared and total is unchanged.
    expect(() => assertDbRequestBudget(requests.slice(start), { documents: 1 }, "new table"))
      .toThrow(/document_chunks: 1\/0 \(\+1\)/);
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    expect(() => assertDbRequestBudget([], { documents: 1 }, "improved")).not.toThrow();
  });

  it("rejects allowlist entries that are not offenders, so a false or stale entry cannot hide a regression", async () => {
    const { client, requests } = createBudgetStore();
    await client.from("memories").select("*").eq("workspace_id", DB_SCOPE.workspaceId);
    expect(() => assertDbReadShapes(requests, ["memories"]))
      .toThrow(/allowlist is stale: vector SELECT \*: \[memories\]; whole-corpus OFFSET: \[\] are not offenders here/);
    expect(() => assertDbReadShapes(requests, [], ["memories"]))
      .toThrow(/allowlist is stale: vector SELECT \*: \[\]; whole-corpus OFFSET: \[memories\]/);
    expect(() => assertDbReadShapes(requests, [])).not.toThrow();
  });
});

describe("assertDbRequestBudget", () => {
  useBudgetEnv("schema-v2-off");

  it("records retry amplification inside a real full-store refresh", async () => {
    const { store, requests } = createInstalledBudgetStore((request) =>
      request.table === "documents" && request.attempt === 1
        ? { status: 503, body: { message: "temporary pool failure" }, headers: { "retry-after": "0" } }
        : undefined);
    await store.refresh(DB_SCOPE);
    expect(requests.filter((request) => request.table === "documents").map((request) => request.attempt)).toEqual([1, 2]);
    expect(store.lastHydrationDegrade?.facets ?? []).toEqual([]);
    const healthy = budgetForMode(ceilings["full"].base, ceilings["full"].schemaV2Reads, "schema-v2-off");
    assertDbRequestBudget(requests, { ...healthy, documents: 2 }, "full refresh with one physical retry");
    expect(() => assertDbRequestBudget(requests, healthy, "healthy ceiling"))
      .toThrow(/documents: 2\/1 \(\+1\)/);
  });

  it("counts HTTP retries, RPCs, UTF-8 bytes and rows at the transport boundary", async () => {
    const { client, requests } = createBudgetStore((request) => {
      if (request.table === "rpc/budget_probe") return { body: [{ value: "é" }] };
      if (request.table === "documents" && request.attempt === 1) return { status: 503, body: { message: "temporary" } };
      return { body: [{ id: "fixture-document" }] };
    });
    const query = () => client.from("documents").select("id").eq("workspace_id", DB_SCOPE.workspaceId);
    // Supabase's own retry policy remains active; no query-builder doubles.
    const response = await query();
    expect(response.error).toBeNull();
    expect(requests.filter((r) => r.table === "documents").map((r) => r.attempt)).toEqual([1, 2]);
    expect((await client.rpc("budget_probe")).error).toBeNull();
    expect(requests.at(-1)).toMatchObject({ method: "POST", rpc: true, rows: 1, bytes: new TextEncoder().encode('[{"value":"é"}]').length });
    expect(requests[0]).toMatchObject({ select: "id", filters: [["workspace_id", `eq.${DB_SCOPE.workspaceId}`]], rows: 0, status: 503 });
    expect(summarizeDbRequests(requests)).toMatchObject({ total: 3, rows: 2, rpcs: 1 });
    expect(() => assertDbRequestBudget(requests, { documents: 1, "rpc/budget_probe": 1 }, "probe"))
      .toThrow(/documents: 2\/1 \(\+1\)/);
  });

  it("lists over-ceiling tables first and names the remedy, including a reasoned raise", () => {
    const requests = [{ table: "documents" }, { table: "documents" }, { table: "projects" }] as DbRequest[];
    let message = "";
    try {
      assertDbRequestBudget(requests, { projects: 1, workspaces: 2, documents: 1 }, "ordering");
    } catch (error) {
      message = (error as Error).message;
    }
    const lines = message.split("\n");
    expect(lines.slice(0, 3)).toEqual(["ordering: physical requests 3/4", "over ceiling (1):", "documents: 2/1 (+1)"]);
    expect(lines).toContain("under ceiling (1):");
    expect(lines).toContain("workspaces: 0/2 (-2)");
    expect(lines).toContain("at ceiling: 1 tables");
    expect(message).toMatch(/Raise one only when a feature legitimately adds a read: state the reason in the same commit and get reviewer sign-off/);
    expect(message).not.toMatch(/do not increase/i);
  });

  it("passes an improvement but prints the ceilings to lower", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    expect(() => assertDbRequestBudget([{ table: "projects" }] as DbRequest[], { projects: 2, documents: 1 }, "improved")).not.toThrow();
    expect(warn).toHaveBeenCalledWith("improved: 2 ceiling(s) now have slack; lower them in this change: documents 1 -> 0, projects 2 -> 1");
    warn.mockClear();
    assertDbRequestBudget([{ table: "projects" }] as DbRequest[], { projects: 1 }, "exact");
    expect(warn).not.toHaveBeenCalled();
  });

  it("stays silent about baselines unless DBPERF_PRINT_BASELINE=1", () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
    const previous = process.env.DBPERF_PRINT_BASELINE;
    const request = { method: "GET", table: "projects", rows: 0, bytes: 0, rpc: false, select: "id", offset: 0, filters: [] } as unknown as DbRequest;
    try {
      delete process.env.DBPERF_PRINT_BASELINE;
      reportDbBaseline("quiet", [request]);
      expect(log).not.toHaveBeenCalled();
      process.env.DBPERF_PRINT_BASELINE = "1";
      reportDbBaseline("loud", [request]);
      expect(log).toHaveBeenCalledWith("DB_BASELINE loud", JSON.stringify({ total: 1, tables: { projects: 1 }, rows: 0, bytes: 0, rpcs: 0 }));
    } finally {
      if (previous === undefined) delete process.env.DBPERF_PRINT_BASELINE;
      else process.env.DBPERF_PRINT_BASELINE = previous;
    }
  });
});
