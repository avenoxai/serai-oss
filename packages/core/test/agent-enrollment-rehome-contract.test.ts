import { readdirSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { combinedStoreSource } from "./helpers/supabase-source-tree.js";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
const migrationsDir = resolve(repoRoot, "supabase/migrations");

const DATASET_TO_TABLE: Record<string, string> = {
  resourcePermissions: "resource_permissions",
  sessions: "sessions",
  actorScopeIntentStates: "actor_scope_intents",
  runs: "runs",
  runEvents: "run_events",
  triggerRegistrations: "trigger_registrations",
  inboundEvents: "inbound_events",
  extensionCatalog: "extension_catalog_entries",
  extensionInstalls: "workspace_extension_installs",
  projectToolBindings: "project_tool_bindings",
  sessionExtensionActivations: "session_extension_activations",
  memories: "memories",
  memoryOffloadCandidates: "memory_offload_candidates",
  facts: "facts",
  receipts: "tool_call_receipts",
  approvals: "approval_requests",
  toolInvocationOutbox: "tool_invocation_sagas",
  toolTrustPresets: "tool_trust_presets",
  skills: "skill_candidates",
  skillUsage: "skill_usage_records",
  skillOutcomeEvents: "skill_outcome_events",
  skillAttributionEvents: "skill_attribution_events",
  forgeActionEvents: "forge_action_events",
  worklogEntries: "worklog_entries",
  metricSnapshots: "metric_snapshots",
  contextExposures: "context_exposures",
  skillSyncStates: "skill_sync_state",
  skillTombstones: "skill_tombstones",
  skillImprovements: "skill_improvements",
  retrievalUsage: "retrieval_usage_records",
  skillForgeObservations: "skill_forge_observations",
  skillForgeClusters: "skill_forge_clusters",
  skillForgeFeedback: "skill_forge_feedback",
  toolEnrichmentFeedback: "tool_enrichment_feedback",
  soulProfiles: "soul_profiles",
  soulEvents: "soul_events",
  seatProfiles: "seat_profiles",
  seatProfileEvents: "seat_profile_events",
  agentRegistrations: "agent_registrations",
  resourceVersions: "resource_versions",
  checkpoints: "checkpoints",
  handoffs: "agent_handoffs",
  resourceCrews: "resource_crews",
  resourceCrewMembers: "resource_crew_members",
  resourceMarkings: "resource_scope_bindings",
  resourceShareGrants: "resource_share_grants",
  resourcePromotions: "resource_promotions",
  resourceContributors: "resource_contributors",
  documents: "documents",
  documentRevisions: "document_revisions",
  documentChunks: "document_chunks",
  documentIndexJobs: "document_index_jobs",
  contextSources: "context_sources",
  goalProfiles: "goal_profiles",
  goalResourceLinks: "goal_resource_links",
  workflowSchedules: "workflow_schedules",
  workflowTasks: "workflow_tasks",
  delegationRecords: "delegation_records",
  delegationMessages: "delegation_messages",
  compactionArtifacts: "compaction_artifacts",
  workflowLiveItems: "workflow_live_items",
  warRoomEvents: "war_room_events",
  scratchpadNotes: "scratchpad_notes",
  scratchpadNoteOccurrences: "scratchpad_note_occurrences",
  healthScoreSnapshots: "health_score_snapshots",
  acpSessions: "acp_sessions",
  acpCapabilitySnapshots: "acp_capability_snapshots",
  mcpConnections: "mcp_connections",
  integrations: "integration_connections",
  joinInvitations: "join_invitations",
  memoryProviderConnections: "memory_provider_connections",
  tools: "tool_catalog_entries",
  recipes: "capability_recipes",
  recipeVersions: "capability_recipe_versions",
  recipeRunPlans: "recipe_run_plans",
  agentTemplates: "agent_templates",
  agentTemplateVersions: "agent_template_versions",
  agentTemplateInstalls: "agent_template_installs",
  harnessProfiles: "agent_harness_profiles",
  hookEvents: "hook_events",
  policyBundles: "policy_bundles",
  policyRules: "policy_rules",
  policyDecisionEvents: "policy_decision_events",
  retrievalReceipts: "retrieval_receipts",
  keyRecords: "encryption_key_records",
  encryptedPayloads: "encrypted_payloads"
};

const NON_REHOME_WORKSPACE_TABLES = new Set([
  "workspace_members",
  "projects",
  "agent_identities",
  "agent_enrollments",
  // Owner-authorized "sudo" grants. Minted only by the human workspace owner at the auth.uid()
  // boundary; a provisional agent's holding pen never carries them, and re-homing one into the
  // target workspace would silently transplant an owner authorization. Deliberately NOT re-homed.
  "owner_elevation_grants",
  // Owner-defined workspace governance config (positions), not provisional agent data:
  // a claimed agent's pen never carries positions, and re-homing them would inject the
  // throwaway pen's positions into the target workspace (and risk a (workspace_id,key)
  // collision). Deliberately NOT re-homed.
  "seat_templates",
  // Serai Coach suggestion suppressions are advisory, self-regenerating UI training state
  // (a dismissed suggestion re-suppresses the moment the signal recurs). A provisional
  // agent's throwaway-pen dismissals carry no durable value into the target workspace and
  // rebuild naturally as the claimed agent works. Deliberately NOT re-homed.
  "coach_suppressions",
  // A provisional actor is owner-equivalent inside its holding pen and can mint invitations.
  // Carrying those still-live bearer grants into the human owner's workspace would bypass an
  // explicit target-admin mint. Claim retires them with the provisional workspace cascade.
  "join_invitations",
  // Retrieval-index maintenance stamp (W-36-17): self-regenerating runtime bookkeeping. A missing
  // stamp reads as "due", so the target workspace simply re-runs maintenance; re-homing a pen's
  // stamp could only collide with the target's own (workspace_id, job) row. Deliberately NOT
  // re-homed; it retires with the provisional workspace cascade.
  "retrieval_maintenance_state"
]);

// Workspace-scoped tables created via `create table X (like embedding_docs including all)`.
// LIKE-cloned tables have no literal `workspace_id uuid` line for extractWorkspaceScopedTables
// to find, so they must be listed here or the rehome-coverage contract silently misses them
// (exactly how embedding_memories was forgotten from BOTH the registry and this set).
const LIKE_WORKSPACE_TABLES = new Set([
  "embedding_chats",
  "embedding_receipts",
  "embedding_repo_chunks",
  "embedding_memories",
  "skills_embeddings",
  "tools_embeddings"
]);

// Lanes must append new tables here, never remove existing entries: this floor catches persist
// bodies that silently fall out of the combined source scan during the Supabase store carve.
const EXPECTED_PERSISTED_TABLES = new Set([
  "acp_capability_snapshots",
  "acp_sessions",
  "actor_scope_intents",
  "agent_handoffs",
  "agent_harness_profiles",
  "agent_identities",
  "agent_registrations",
  "agent_template_installs",
  "agent_template_versions",
  "agent_templates",
  "approval_consumptions",
  "bench_experiment_events",
  "bench_latency_spans",
  "bench_traces",
  "capability_recipe_versions",
  "capability_recipes",
  "checkpoint_items",
  "checkpoints",
  "coach_suppressions",
  "compaction_artifacts",
  "context_sources",
  "context_exposures",
  "delegation_messages",
  "delegation_records",
  "document_chunks",
  "document_index_jobs",
  "document_revisions",
  "documents",
  "embedding_chats",
  "embedding_docs",
  "embedding_memories",
  "embedding_receipts",
  "embedding_repo_chunks",
  "encrypted_payloads",
  "encryption_key_records",
  "facts",
  "forge_action_events",
  "goal_profiles",
  "goal_resource_links",
  "health_score_snapshots",
  "hook_events",
  "inbound_events",
  "integration_connections",
  "mcp_connections",
  "memories",
  "memory_offload_candidates",
  "memory_provider_connections",
  "owner_api_keys",
  "owner_elevation_grants",
  "policy_decision_events",
  "project_tool_bindings",
  "projects",
  "recipe_run_plans",
  "resource_contributors",
  "resource_crews",
  "resource_promotions",
  "resource_share_grants",
  "resource_versions",
  "retrieval_receipts",
  "retrieval_usage_records",
  "run_events",
  "runs",
  "scratchpad_notes",
  "scratchpad_note_occurrences",
  "seat_profile_events",
  "seat_profiles",
  "seat_templates",
  "session_extension_activations",
  "sessions",
  "skill_attribution_events",
  "skill_candidates",
  "skill_forge_clusters",
  "skill_forge_feedback",
  "skill_forge_observations",
  "skill_improvements",
  "skill_outcome_events",
  "skill_sync_state",
  "skill_tombstones",
  "skill_usage_records",
  "skills_embeddings",
  "soul_events",
  "soul_profiles",
  "tool_call_receipts",
  "tool_catalog_entries",
  "tool_enrichment_feedback",
  "tool_invocation_attempts",
  "tool_invocation_sagas",
  "tool_trust_presets",
  "tools_embeddings",
  "trigger_registrations",
  "war_room_events",
  "workflow_live_items",
  "workflow_schedules",
  "workflow_tasks",
  "workspace_extension_installs",
  "workspace_members",
  "workspace_setup_progress",
  "workspace_tuning_overrides",
  "workspaces"
]);

function migrationSource(): string {
  return readdirSync(migrationsDir)
    .filter((file) => file.endsWith(".sql"))
    .sort()
    .map((file) => readFileSync(resolve(migrationsDir, file), "utf8"))
    .join("\n");
}

function extractSqlRehomeTableEntries(): string[] {
  // The live registry is the LAST create-or-replace of agent_enrollment_rehome_tables()
  // across the ordered migration chain — later migrations extend the array when a new
  // workspace-scoped table lands (e.g. retrieval_usage_records, P2.A5).
  const matches = [...migrationSource().matchAll(
    /create or replace function public\.agent_enrollment_rehome_tables\(\)[\s\S]*?select array\[([\s\S]*?)\]::text\[\]/g
  )];
  const latest = matches[matches.length - 1]?.[1];
  if (!latest) throw new Error("Could not find agent_enrollment_rehome_tables registry.");
  return [...latest.matchAll(/'([a-z_]+)'/g)].map((item) => item[1]!);
}

function extractSqlRehomeTables(): Set<string> {
  return new Set(extractSqlRehomeTableEntries());
}

function extractTsRehomeCollections(): Set<string> {
  const src = readFileSync(resolve(repoRoot, "packages/core/src/agent-enrollment.ts"), "utf8");
  const match = src.match(/const REHOME_COLLECTIONS[\s\S]*?= \[([\s\S]*?)\];/);
  if (!match?.[1]) throw new Error("Could not find REHOME_COLLECTIONS.");
  return new Set([...match[1].matchAll(/"([^"]+)"/g)].map((item) => item[1]!));
}

function extractWorkspaceScopedTables(src: string): Set<string> {
  const tables = new Set<string>(LIKE_WORKSPACE_TABLES);
  const matches = [...src.matchAll(/create table\s+(?:if not exists\s+)?(?:public\.)?([a-z_]+)\s*\(/g)];
  for (let i = 0; i < matches.length; i += 1) {
    const match = matches[i]!;
    const name = match[1]!;
    const start = match.index ?? 0;
    const next = matches[i + 1]?.index ?? src.length;
    const body = src.slice(start, next);
    if (/\bworkspace_id\s+uuid\b/.test(body)) tables.add(name);
  }
  return tables;
}

function extractPersistedTables(src: string): Set<string> {
  const tables = new Set<string>();
  for (const match of src.matchAll(/(?:this|ctx)\.upsert\("([a-z_]+)"/g)) tables.add(match[1]!);
  for (const match of src.matchAll(/\.from\("([a-z_]+)"\)[\s\S]{0,700}?\.upsert/g)) {
    tables.add(match[1]!);
  }
  for (const match of src.matchAll(/\.from\("([a-z_]+)"\)[\s\S]{0,700}?\.insert\(/g)) {
    tables.add(match[1]!);
  }
  if (src.includes('rpc("append_run_event"')) tables.add("run_events");
  if (src.includes('rpc("consume_approval_once"')) tables.add("approval_consumptions");
  if (src.includes('rpc("append_resource_version_atomic"')) tables.add("resource_versions");
  if (src.includes('rpc(SKILL_FORGE_OBSERVATION_ATOMIC_RPC')) tables.add("skill_forge_observations");
  if (
    src.includes('rpc("scratchpad_intake_atomic"') ||
    src.includes('"scratchpad_intake_atomic_v2"')
  ) {
    tables.add("scratchpad_note_occurrences");
  }
  for (const table of LIKE_WORKSPACE_TABLES) tables.add(table);
  tables.add("embedding_docs");
  return tables;
}

describe("agent enrollment rehome registry contract", () => {
  it("covers every workspace-scoped migration table except tenant anchors", () => {
    const rehomeTables = extractSqlRehomeTables();
    const missing = [...extractWorkspaceScopedTables(migrationSource())]
      .filter((table) => !NON_REHOME_WORKSPACE_TABLES.has(table))
      .filter((table) => !rehomeTables.has(table))
      .sort();

    expect(missing).toEqual([]);
  });

  it("keeps tenant-anchor tables out of the live SQL rehome registry", () => {
    const rehomeTables = extractSqlRehomeTables();

    expect(rehomeTables.has("owner_elevation_grants")).toBe(false);
    expect(rehomeTables.has("seat_templates")).toBe(false);
    expect(rehomeTables.has("join_invitations")).toBe(false);
  });

  it("contains each live SQL rehome table exactly once", () => {
    const entries = extractSqlRehomeTableEntries();
    expect(entries).toEqual([...new Set(entries)]);
  });

  it("covers every SupabaseHubStore persisted workspace table", () => {
    const rehomeTables = extractSqlRehomeTables();
    const workspaceTables = extractWorkspaceScopedTables(migrationSource());
    const missing = [...extractPersistedTables(combinedStoreSource)]
      .filter((table) => workspaceTables.has(table))
      .filter((table) => !NON_REHOME_WORKSPACE_TABLES.has(table))
      .filter((table) => !rehomeTables.has(table))
      .sort();

    expect(missing).toEqual([]);
  });

  it("keeps the persisted table source-scan floor from shrinking", () => {
    const liveTables = extractPersistedTables(combinedStoreSource);
    const missing = [...EXPECTED_PERSISTED_TABLES].filter((table) => !liveTables.has(table)).sort();
    expect(missing).toEqual([]);
  });

  it("keeps the in-memory dataset mirror aligned with the SQL registry", () => {
    const rehomeTables = extractSqlRehomeTables();
    const rehomeCollections = extractTsRehomeCollections();

    const unmappedCollections = [...rehomeCollections]
      .filter((collection) => !(collection in DATASET_TO_TABLE))
      .sort();
    expect(unmappedCollections).toEqual([]);

    const missingSqlTables = Object.entries(DATASET_TO_TABLE)
      .filter(([collection]) => rehomeCollections.has(collection))
      .map(([, table]) => table)
      .filter((table) => !rehomeTables.has(table))
      .sort();
    expect(missingSqlTables).toEqual([]);

    const missingCollections = Object.entries(DATASET_TO_TABLE)
      .filter(([, table]) => rehomeTables.has(table))
      .map(([collection]) => collection)
      .filter((collection) => !rehomeCollections.has(collection))
      .sort();
    expect(missingCollections).toEqual([]);
  });

  it("has both claim and preview consume the same registry function", () => {
    const src = readFileSync(
      resolve(migrationsDir, "20260528000700_agent_enrollment_rehome_registry.sql"),
      "utf8"
    );
    expect(src.match(/public\.agent_enrollment_rehome_tables\(\)/g)?.length).toBeGreaterThanOrEqual(3);
    expect(src).toContain("create or replace function public.claim_agent");
    expect(src).toContain("create or replace function public.preview_agent_enrollment");
  });
});
