import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cliDispatchHydrationOptions, hydrateGovernedInvocationPhaseTwo } from "@serai/core";
import {
  assertDbRequestBudget, assertDbReadShapes, budgetForMode, createBudgetStore, createDbRequestRecorder, DB_BUDGET_SCHEMA_MODES,
  DB_FIXTURE_KEY, DB_FIXTURE_URL, DB_NOW, DB_SCOPE, emptyScopedWindowRpcResponder, pinDbBudgetEnv, reportDbBaseline,
  SCHEMA_V2_GATED_TABLES, type DbRequest
} from "../../../packages/core/test/helpers/db-request-recorder.js";
import { harnessRefreshSections } from "../src/harness-sections.js";

// DBPERF physical request budgets for the CLI runtime (DB-J).
//
// Measured 2026-09-28 with this fixture under pinDbBudgetEnv(), once per SERAI_SCHEMA_V2_WRITES mode:
// every ceiling below is exactly the measured count. `base` is the flag-off budget; `schemaV2Reads`
// is what SERAI_SCHEMA_V2_WRITES=1 adds on top (the laptop runtime, and so the sync daemon, runs
// with it on).
// Re-measured 2026-10-09 with the optional scoped read functions installed: table request names
// move one for one to their raw rpc/read_*_window paths. Numeric totals remain daemon 107/109,
// session-start 84/86, hook-prompt 77/79, and hook-stop 54/56 (schema-v2 off/on). Core's budget suite
// separately counts cold old-schema discovery probes; the installed-path ratchets are unchanged.
//
// Ceiling policy (full text in packages/core/test/helpers/db-request-recorder.ts): ceilings shrink
// as optimizations land, and the optimization lowers them in the same change. A ceiling MAY be
// raised when a feature legitimately adds a read: the commit that raises it states the reason, and a
// reviewer signs off. Re-measure with DBPERF_PRINT_BASELINE=1.
const ceilings = {
  // Refresh plus outbox drain only. The real daemon loop also passes embeddingSync and
  // retrievalMaintenance (sync-daemon.ts runSyncCycleForScopes call site); their requests are not
  // in this budget.
  "daemon": {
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
      "projects": 1,
      "recipe_run_plans": 1,
      "resource_contributors": 1,
      "resource_crew_members": 1,
      "resource_crews": 1,
      "resource_permissions": 1,
      "resource_promotions": 1,
      "resource_scope_bindings": 1,
      "resource_share_grants": 1,
      "resource_version_heads": 1,
      "rpc/read_retrieval_receipt_window": 1,
      "retrieval_usage_records": 1,
      "run_events": 1,
      "runs": 2,
      "scratchpad_notes": 1,
      "seat_profile_events": 1,
      "seat_profiles": 1,
      "seat_templates": 1,
      "session_extension_activations": 1,
      "sessions": 1,
      "rpc/read_skill_attribution_event_window": 1,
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
      "rpc/read_war_room_event_window": 1,
      "workflow_live_items": 1,
      "workflow_schedules": 1,
      "workflow_tasks": 3,
      "worklog_entries": 1,
      "workspace_extension_installs": 1,
      "workspace_members": 1,
      "workspace_setup_progress": 1,
      "workspace_tuning_overrides": 3,
      "workspaces": 1
    },
    schemaV2Reads: { "health_score_snapshots": 1, "skill_outcome_events": 1 }
  },
  "session-start-phase1": {
    // PR #987 makes tuning part of the declared bootstrap authority floor. Its bounded
    // history and active-point reads add exactly two requests: schema-v2-off 84 -> 86,
    // schema-v2-on 86 -> 88; every other table ceiling and read-shape assertion stays.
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
      "capability_recipe_versions": 1,
      "capability_recipes": 1,
      "coach_suppressions": 1,
      "compaction_artifacts": 1,
      "context_sources": 1,
      "delegation_messages": 1,
      "delegation_records": 1,
      "document_chunks": 1,
      "document_index_jobs": 1,
      "document_revisions": 1,
      "documents": 1,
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
      "owner_api_keys": 1,
      "owner_elevation_grants": 1,
      "project_tool_bindings": 1,
      "projects": 1,
      "recipe_run_plans": 1,
      "resource_contributors": 1,
      "resource_crew_members": 1,
      "resource_crews": 1,
      "resource_permissions": 1,
      "resource_promotions": 1,
      "resource_scope_bindings": 1,
      "resource_share_grants": 1,
      "retrieval_usage_records": 1,
      "run_events": 1,
      "runs": 2,
      "scratchpad_notes": 1,
      "seat_profile_events": 1,
      "seat_profiles": 1,
      "seat_templates": 1,
      "session_extension_activations": 1,
      "sessions": 1,
      "rpc/read_skill_attribution_event_window": 1,
      "skill_candidates": 1,
      "skill_forge_clusters": 1,
      "skill_forge_feedback": 1,
      "skill_improvements": 1,
      "skill_sync_state": 1,
      "skill_tombstones": 1,
      "skill_usage_records": 1,
      "soul_events": 1,
      "soul_profiles": 1,
      "tool_call_receipts": 1,
      "tool_catalog_entries": 1,
      "tool_invocation_sagas": 1,
      "tool_trust_presets": 1,
      "trigger_registrations": 1,
      "rpc/read_war_room_event_window": 1,
      "workflow_live_items": 1,
      "workflow_schedules": 1,
      "workflow_tasks": 3,
      "worklog_entries": 1,
      "workspace_extension_installs": 1,
      "workspace_members": 1,
      "workspace_setup_progress": 1,
      "workspace_tuning_overrides": 2,
      "workspaces": 1
    },
    schemaV2Reads: { "health_score_snapshots": 1, "skill_outcome_events": 1 }
  },
  "invoke-tool-phase1": {
    base: {
      "acp_capability_snapshots": 1,
      "acp_sessions": 1,
      "actor_scope_intents": 1,
      "agent_identities": 1,
      "agent_registrations": 1,
      "agent_template_installs": 1,
      "agent_template_versions": 1,
      "agent_templates": 1,
      "capability_recipe_versions": 1,
      "capability_recipes": 1,
      "extension_catalog_entries": 1,
      "integration_connections": 1,
      "mcp_connections": 1,
      "owner_api_keys": 1,
      "owner_elevation_grants": 1,
      "policy_bundles": 1,
      "policy_decision_events": 1,
      "policy_rules": 1,
      "project_tool_bindings": 1,
      "projects": 1,
      "recipe_run_plans": 1,
      "resource_contributors": 1,
      "resource_crew_members": 1,
      "resource_crews": 1,
      "resource_permissions": 1,
      "resource_promotions": 1,
      "resource_scope_bindings": 1,
      "resource_share_grants": 1,
      "seat_profile_events": 1,
      "seat_profiles": 1,
      "seat_templates": 1,
      "session_extension_activations": 1,
      "sessions": 1,
      "soul_events": 1,
      "soul_profiles": 1,
      "tool_call_receipts": 1,
      "tool_catalog_entries": 1,
      "tool_enrichment_feedback": 1,
      "tool_trust_presets": 1,
      "workspace_extension_installs": 1,
      "workspace_members": 1,
      "workspaces": 1
    },
    schemaV2Reads: {}
  },
  "invoke-tool-phase2": {
    base: {
      "acp_capability_snapshots": 1,
      "acp_sessions": 1,
      "actor_scope_intents": 1,
      "agent_harness_profiles": 1,
      "agent_identities": 1,
      "agent_template_installs": 1,
      "agent_template_versions": 1,
      "agent_templates": 1,
      "capability_recipe_versions": 1,
      "capability_recipes": 1,
      "encrypted_payloads": 1,
      "encryption_key_records": 1,
      "extension_catalog_entries": 1,
      "hook_events": 1,
      "integration_connections": 1,
      "mcp_connections": 1,
      "owner_api_keys": 1,
      "owner_elevation_grants": 1,
      "policy_bundles": 1,
      "policy_decision_events": 1,
      "policy_rules": 1,
      "project_tool_bindings": 1,
      "projects": 1,
      "recipe_run_plans": 1,
      "resource_contributors": 1,
      "resource_crew_members": 1,
      "resource_crews": 1,
      "resource_permissions": 1,
      "resource_promotions": 1,
      "resource_scope_bindings": 1,
      "resource_share_grants": 1,
      "session_extension_activations": 1,
      "sessions": 1,
      "tool_call_receipts": 1,
      "tool_catalog_entries": 1,
      "tool_enrichment_feedback": 1,
      "tool_trust_presets": 1,
      "workspace_extension_installs": 1,
      "workspace_members": 1,
      "workspaces": 1
    },
    schemaV2Reads: {}
  },
  "hook-kernel": {
    base: {
      "actor_scope_intents": 1,
      "agent_identities": 1,
      "owner_api_keys": 1,
      "projects": 1,
      "resource_permissions": 1,
      "sessions": 1,
      "workspace_members": 1,
      "workspaces": 1
    },
    schemaV2Reads: {}
  },
  "hook-prompt-refresh": {
    base: {
      "actor_scope_intents": 1, "agent_handoffs": 1, "agent_harness_profiles": 1, "agent_heartbeats": 1,
      "agent_identities": 1, "approval_requests": 2, "coach_suppressions": 1, "compaction_artifacts": 1,
      "context_exposures": 1, "context_sources": 1, "dataset_ingests": 1, "dataset_rows": 1, "datasets": 1,
      "delegation_messages": 1, "delegation_records": 1, "document_chunks": 1, "document_index_jobs": 1,
      "document_revisions": 1, "documents": 1, "encrypted_payloads": 1, "encryption_key_records": 1, "facts": 1,
      "forge_action_events": 1, "goal_profiles": 1, "goal_resource_links": 1, "hook_events": 1, "inbound_events": 1,
      "memories": 1, "memory_offload_candidates": 1, "memory_provider_connections": 1, "operation_cycles": 1,
      "operation_dataset_links": 1, "operations": 1, "owner_api_keys": 1, "owner_elevation_grants": 1,
      "policy_bundles": 1, "policy_decision_events": 1, "policy_rules": 1, "projects": 1,
      "resource_contributors": 1, "resource_crew_members": 1, "resource_crews": 1, "resource_permissions": 1,
      "resource_promotions": 1, "resource_scope_bindings": 1, "resource_share_grants": 1, "rpc/read_retrieval_receipt_window": 1,
      "retrieval_usage_records": 1, "run_events": 1, "runs": 2, "scratchpad_notes": 1, "sessions": 1,
      "rpc/read_skill_attribution_event_window": 1, "skill_candidates": 1, "skill_forge_clusters": 1, "skill_forge_feedback": 1,
      "skill_improvements": 1, "skill_sync_state": 1, "skill_tombstones": 1, "skill_usage_records": 1,
      "tool_call_receipts": 1, "tool_enrichment_feedback": 1, "tool_invocation_sagas": 1, "trigger_registrations": 1,
      "rpc/read_war_room_event_window": 1, "workflow_live_items": 1, "workflow_schedules": 1, "workflow_tasks": 3,
      "workspace_members": 1, "workspace_setup_progress": 1, "workspace_tuning_overrides": 2, "workspaces": 1
    },
    schemaV2Reads: { "health_score_snapshots": 1, "skill_outcome_events": 1 }
  },
  // Lowered by the narrower PostToolUse diet (#452): 44 -> 38 requests. The governance alias's
  // tuning, approvals and encryption reads are gone; receipts, policy and resource-audience stay.
  "hook-posttool-refresh": {
    base: {
      "acp_capability_snapshots": 1, "acp_sessions": 1, "actor_scope_intents": 1, "agent_harness_profiles": 1,
      "agent_identities": 1, "agent_template_installs": 1, "agent_template_versions": 1, "agent_templates": 1,
      "capability_recipe_versions": 1, "capability_recipes": 1, "extension_catalog_entries": 1, "hook_events": 1,
      "integration_connections": 1, "mcp_connections": 1, "owner_api_keys": 1, "owner_elevation_grants": 1,
      "policy_bundles": 1, "policy_decision_events": 1, "policy_rules": 1, "project_tool_bindings": 1, "projects": 1,
      "recipe_run_plans": 1, "resource_contributors": 1, "resource_crew_members": 1, "resource_crews": 1,
      "resource_permissions": 1, "resource_promotions": 1, "resource_scope_bindings": 1, "resource_share_grants": 1,
      "session_extension_activations": 1, "sessions": 1, "tool_call_receipts": 1, "tool_catalog_entries": 1,
      "tool_enrichment_feedback": 1, "tool_trust_presets": 1, "workspace_extension_installs": 1,
      "workspace_members": 1, "workspaces": 1
    },
    schemaV2Reads: {}
  },
  "hook-stop-refresh": {
    base: {
      "actor_scope_intents": 1, "agent_harness_profiles": 1, "agent_heartbeats": 1, "agent_identities": 1,
      "coach_suppressions": 1, "compaction_artifacts": 1, "delegation_messages": 1, "delegation_records": 1,
      "facts": 1, "forge_action_events": 1, "goal_profiles": 1, "goal_resource_links": 1, "hook_events": 1,
      "inbound_events": 1, "memories": 1, "memory_offload_candidates": 1, "memory_provider_connections": 1,
      "owner_api_keys": 1, "owner_elevation_grants": 1, "projects": 1, "resource_contributors": 1,
      "resource_crew_members": 1, "resource_crews": 1, "resource_permissions": 1, "resource_promotions": 1,
      "resource_scope_bindings": 1, "resource_share_grants": 1, "retrieval_usage_records": 1, "run_events": 1,
      "runs": 2, "scratchpad_notes": 1, "sessions": 1, "rpc/read_skill_attribution_event_window": 1, "skill_candidates": 1,
      "skill_forge_clusters": 1, "skill_forge_feedback": 1, "skill_improvements": 1, "skill_sync_state": 1,
      "skill_tombstones": 1, "skill_usage_records": 1, "tool_call_receipts": 1, "tool_invocation_sagas": 1,
      "trigger_registrations": 1, "rpc/read_war_room_event_window": 1, "workflow_live_items": 1, "workflow_schedules": 1,
      "workflow_tasks": 3, "worklog_entries": 1, "workspace_members": 1, "workspace_setup_progress": 1, "workspaces": 1
    },
    schemaV2Reads: { "health_score_snapshots": 1, "skill_outcome_events": 1 }
  }
} satisfies Record<string, { base: Record<string, number>; schemaV2Reads: Record<string, number> }>;

type BudgetName = keyof typeof ceilings;
const gatedTables: readonly string[] = SCHEMA_V2_GATED_TABLES;
const gatedReads = (requests: readonly DbRequest[]) =>
  [...new Set(requests.map((request) => request.table))].filter((table) => gatedTables.includes(table)).sort();

const recorder = createDbRequestRecorder(emptyScopedWindowRpcResponder);

describe.each(DB_BUDGET_SCHEMA_MODES)("CLI DBPERF physical hydration budgets (%s)", (mode) => {
  const budget = (name: BudgetName) => budgetForMode(ceilings[name].base, ceilings[name].schemaV2Reads, mode);
  // The pin decides the flag: its gated reads appear exactly when the mode turns it on.
  const expectedGated = (name: BudgetName) => mode === "schema-v2-on" ? Object.keys(ceilings[name].schemaV2Reads).sort() : [];
  let restoreEnv: (() => void) | undefined;

  beforeEach(() => {
    // Pin first, stub second; afterEach unwinds in the reverse order.
    restoreEnv = pinDbBudgetEnv(mode);
    recorder.reset();
    vi.resetModules();
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date(DB_NOW));
    vi.stubEnv("SUPABASE_URL", DB_FIXTURE_URL);
    vi.stubEnv("NEXT_PUBLIC_SUPABASE_URL", DB_FIXTURE_URL);
    vi.stubEnv("SUPABASE_SERVICE_ROLE_KEY", DB_FIXTURE_KEY);
    vi.stubEnv("SERAI_RUNTIME_MODE", "");
    vi.stubEnv("SERAI_STORE_MODE", "");
    vi.stubEnv("SERAI_CONTEXT_CACHE_PATH", "off");
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    vi.useRealTimers();
    restoreEnv?.();
  });

  it("daemon cycle with an empty outbox (refresh and drain only)", async () => {
    const { store, requests } = createBudgetStore(emptyScopedWindowRpcResponder);
    const { runSyncCycleForScopes } = await import("../src/sync-daemon.js");
    const cacheDir = mkdtempSync(join(tmpdir(), "db-budget-cycle-"));
    try {
      const result = await runSyncCycleForScopes(store, [{ ...DB_SCOPE, cacheDir }]);
      expect(result.errors).toEqual([]);
      reportDbBaseline(`daemon ${mode}`, requests);
      assertDbRequestBudget(requests, budget("daemon"), `daemon (${mode})`);
      expect(gatedReads(requests)).toEqual(expectedGated("daemon"));
      assertDbReadShapes(requests, []);
    } finally { rmSync(cacheDir, { recursive: true, force: true }); }
  });

  it.each(["session-start", "invoke-tool"] as const)("%s real runtime preparation", async (command) => {
    const { fetch, requests } = recorder;
    vi.stubGlobal("fetch", fetch);
    const runtime = await import("../src/runtime-store.js");
    await runtime.hydrateRuntimeStore(DB_SCOPE, cliDispatchHydrationOptions(command));
    expect(runtime.runtimeStoreExtras.lastHydrationDegrade?.facets ?? []).toEqual([]);
    expect(requests.length).toBeGreaterThan(0);
    reportDbBaseline(`${command}-phase1 ${mode}`, requests);
    assertDbRequestBudget(requests, budget(`${command}-phase1`), `${command} phase one (${mode})`);
    expect(gatedReads(requests)).toEqual(expectedGated(`${command}-phase1`));
    if (command === "invoke-tool") {
      const start = requests.length;
      await hydrateGovernedInvocationPhaseTwo(runtime.runtimeStoreExtras, DB_SCOPE, {
        tool: { name: "fixture.echo", provider: "mcp", riskLevel: "read", requiresApproval: false },
        policyDecision: "allow", enrichment: false
      });
      reportDbBaseline(`invoke-tool-phase2 ${mode}`, requests.slice(start));
      assertDbRequestBudget(requests.slice(start), budget("invoke-tool-phase2"), `invoke-tool phase two (${mode})`);
      expect(gatedReads(requests.slice(start))).toEqual(expectedGated("invoke-tool-phase2"));
    }
    assertDbReadShapes(requests, []);
  });

  it.each([
    ["hook-prompt", "UserPromptSubmit", "hook-prompt-refresh"],
    ["hook-posttool", "PostToolUse", "hook-posttool-refresh"],
    ["hook-stop", "Stop", "hook-stop-refresh"]
  ] as const)("%s cold-mirror kernel and event-diet refreshes", async (command, eventName, refreshBudgetName) => {
    const { store, requests } = createBudgetStore(emptyScopedWindowRpcResponder);
    await store.refresh(DB_SCOPE, { sections: ["kernel"] });
    const kernelRequests = requests.slice();
    const kernelBudget = budget("hook-kernel");
    expect(kernelRequests).toHaveLength(Object.values(kernelBudget).reduce((sum, count) => sum + count, 0));
    reportDbBaseline(`${command}-kernel ${mode}`, kernelRequests);
    assertDbRequestBudget(kernelRequests, kernelBudget, `${command} kernel (${mode})`);
    expect(gatedReads(kernelRequests)).toEqual(expectedGated("hook-kernel"));

    const refreshStart = requests.length;
    await store.refresh(DB_SCOPE, { sections: harnessRefreshSections(eventName) });
    const refreshRequests = requests.slice(refreshStart);
    const refreshBudget = budget(refreshBudgetName);
    expect(refreshRequests).toHaveLength(Object.values(refreshBudget).reduce((sum, count) => sum + count, 0));
    reportDbBaseline(`${command}-refresh ${mode}`, refreshRequests);
    assertDbRequestBudget(refreshRequests, refreshBudget, `${command} event-diet refresh (${mode})`);
    expect(gatedReads(refreshRequests)).toEqual(expectedGated(refreshBudgetName));
    assertDbReadShapes(requests, []);
  });

  it("PostToolUse refresh reads only kernel, capabilities, receipts, policy, resource-audience and host tables", async () => {
    const { store, requests } = createBudgetStore(emptyScopedWindowRpcResponder);
    await store.refresh(DB_SCOPE, { sections: harnessRefreshSections("PostToolUse") });

    const tableCounts = requests.reduce<Record<string, number>>((counts, request) => {
      counts[request.table] = (counts[request.table] ?? 0) + 1;
      return counts;
    }, {});
    expect(tableCounts).toEqual({
      acp_capability_snapshots: 1,
      acp_sessions: 1,
      actor_scope_intents: 1,
      agent_harness_profiles: 1,
      agent_identities: 1,
      agent_template_installs: 1,
      agent_template_versions: 1,
      agent_templates: 1,
      capability_recipe_versions: 1,
      capability_recipes: 1,
      extension_catalog_entries: 1,
      hook_events: 1,
      integration_connections: 1,
      mcp_connections: 1,
      owner_api_keys: 1,
      owner_elevation_grants: 1,
      policy_bundles: 1,
      policy_decision_events: 1,
      policy_rules: 1,
      project_tool_bindings: 1,
      projects: 1,
      recipe_run_plans: 1,
      resource_contributors: 1,
      resource_crew_members: 1,
      resource_crews: 1,
      resource_permissions: 1,
      resource_promotions: 1,
      resource_scope_bindings: 1,
      resource_share_grants: 1,
      session_extension_activations: 1,
      sessions: 1,
      tool_call_receipts: 1,
      tool_catalog_entries: 1,
      tool_enrichment_feedback: 1,
      tool_trust_presets: 1,
      workspace_extension_installs: 1,
      workspace_members: 1,
      workspaces: 1
    });
    expect(gatedReads(requests)).toEqual([]);
    assertDbReadShapes(requests, []);
  });
});
