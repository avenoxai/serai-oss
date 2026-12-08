export const NATURAL_KEY_POLICIES = [
  "conflict-target",
  "durable-lookup-heal",
  "deterministic-id",
  "reject-duplicate",
  "serialized-allocation",
  "accepted-default-id"
] as const;

export type NaturalKeyPolicy = (typeof NATURAL_KEY_POLICIES)[number];

export interface NaturalKeyPolicyEntry {
  table: string;
  persistPath: string;
  naturalKey: string;
  policy: NaturalKeyPolicy;
  rationale: string;
  evidence: readonly [migration: string, repository: string, ...additional: string[]];
}

function policy(entry: NaturalKeyPolicyEntry): NaturalKeyPolicyEntry {
  return entry;
}

const singleWriter = (table: string, persistPath: string, naturalKey: string, migration: string) => policy({
  table,
  persistPath,
  naturalKey,
  policy: "accepted-default-id",
  rationale: `The ${persistPath} repository is the only production writer found for ${table}; callers own the row id and a conflicting natural identity is intentionally surfaced rather than merged across distinct records.`,
  evidence: [migration, `packages/core/src/supabase/repositories/${persistPath}`]
});

export const NATURAL_KEY_POLICY_REGISTRY = [
  singleWriter("workspaces", "workspace.ts", "owner_id + slug", "supabase/migrations/20260516000100_initial_hub_schema.sql:61"),
  singleWriter("workspace_members", "workspace.ts", "workspace_id + user_id; pending workspace_id + lower(invite_email)", "supabase/migrations/20260516000100_initial_hub_schema.sql:73; supabase/migrations/20260520000100_auth_member_lifecycle.sql:9"),
  singleWriter("projects", "workspace.ts", "workspace_id + slug", "supabase/migrations/20260516000100_initial_hub_schema.sql:83"),
  singleWriter("agent_harness_profiles", "harness-profiles.ts", "global/project scope owner + surface", "supabase/migrations/20260516000100_initial_hub_schema.sql:592-593"),
  policy({
    table: "mcp_connections",
    persistPath: "extensions.ts",
    naturalKey: "global/project scope owner + name",
    policy: "deterministic-id",
    rationale: "registerMcpConnection derives the row id from workspace + project/global scope + name, so repeated registration converges on the primary key before the natural unique constraint is considered.",
    evidence: [
      "supabase/migrations/20260516000100_initial_hub_schema.sql:590-591",
      "packages/core/src/supabase/repositories/extensions.ts",
      "packages/core/src/self-service.ts"
    ]
  }),
  singleWriter("integration_connections", "extensions.ts", "scope owner + provider + app_slug + provider_connection_id", "supabase/migrations/20260516000100_initial_hub_schema.sql:594-595"),
  singleWriter("tool_catalog_entries", "extensions.ts", "scope owner + namespace + name", "supabase/migrations/20260516000100_initial_hub_schema.sql:596-597"),
  singleWriter("context_sources", "context-sources.ts", "scope owner + name", "supabase/migrations/20260516000100_initial_hub_schema.sql:598-599"),
  singleWriter("encryption_key_records", "secrets.ts", "scope owner + key_scope + key_ref", "supabase/migrations/20260516000100_initial_hub_schema.sql:600-601"),
  singleWriter("documents", "documents.ts", "active scope + source_uri; historical scope + source_uri + content_hash", "supabase/migrations/20260523000100_document_context_lifecycle.sql:260-269"),
  singleWriter("document_revisions", "documents.ts", "document_id + version", "supabase/migrations/20260523000100_document_context_lifecycle.sql:106"),
  singleWriter("document_chunks", "documents.ts", "document_id + revision_id + chunk_index", "supabase/migrations/20260523000100_document_context_lifecycle.sql:221"),
  singleWriter("context_exposures", "context-exposures.ts", "workspace_id + retrieval_receipt_id + source_kind + source_id (partial: retrieval_receipt_id not null)", "supabase/migrations/20260716124500_context_exposures.sql:35-37"),
  policy({
    table: "resource_versions",
    persistPath: "versioning.ts",
    naturalKey: "workspace_id + resource_kind + resource_id + version",
    policy: "serialized-allocation",
    rationale: "The repository calls append_resource_version_atomic, which takes a lineage-scoped transaction advisory lock and allocates the immediate predecessor/version inside Postgres so stale processes receive consecutive rows instead of a permanent 23505.",
    evidence: [
      "supabase/migrations/20260516000100_initial_hub_schema.sql:535",
      "packages/core/src/supabase/repositories/versioning.ts",
      "supabase/migrations/20260713004000_atomic_resource_version_append.sql"
    ]
  }),
  policy({
    table: "checkpoint_items",
    persistPath: "versioning.ts",
    naturalKey: "checkpoint_id + version_id",
    policy: "deterministic-id",
    rationale: "The repository derives every checkpoint item id from the checkpoint/version pair, so independent retries converge on the primary key before the natural unique constraint is considered.",
    evidence: ["supabase/migrations/20260516000100_initial_hub_schema.sql:570", "packages/core/src/supabase/repositories/versioning.ts:120-128"]
  }),
  singleWriter("resource_crew_members", "sharing.ts", "crew_id + owner_id", "supabase/migrations/20260521000100_multiseat_sharing.sql:33"),
  policy({
    table: "resource_scope_bindings",
    persistPath: "sharing.ts",
    naturalKey: "workspace_id + resource_kind + resource_id",
    policy: "conflict-target",
    rationale: "Resource markings are mutable state shared by callers, and the repository explicitly targets the complete business key so different input ids cannot create a second row.",
    evidence: ["supabase/migrations/20260521000100_multiseat_sharing.sql:56", "packages/core/src/supabase/repositories/sharing.ts:167-184"]
  }),
  policy({
    table: "war_room_events",
    persistPath: "war-room.ts",
    naturalKey: "workspace_id + project_id + idempotency_key",
    policy: "reject-duplicate",
    rationale: "War-room events are append-only facts. Reusing an idempotency key is a duplicate append and is rejected/ignored by the repository rather than overwriting the first event.",
    evidence: ["supabase/migrations/20260521000200_war_room.sql:79", "packages/core/src/supabase/repositories/war-room.ts:82-98"]
  }),
  singleWriter("seat_templates", "crew-souls.ts", "workspace_id + key", "supabase/migrations/20260529000500_seat_templates.sql:38"),
  policy({
    table: "retrieval_usage_records",
    persistPath: "receipts.ts",
    naturalKey: "workspace_id + source_kind + source_id",
    policy: "deterministic-id",
    rationale: "retrievalUsageRecordId hashes the complete aggregate key, so every feedback writer addresses the same primary key for a source aggregate.",
    evidence: ["supabase/migrations/20260610000300_retrieval_usage.sql:26", "packages/core/src/retrieval/usage.ts:46-53", "packages/core/src/supabase/repositories/receipts.ts"]
  }),
  singleWriter("workspace_tuning_overrides", "tuning-overrides.ts", "workspace_id + revision; one active row per workspace", "supabase/migrations/20260612000200_workspace_tuning_overrides.sql:22-30"),
  policy({
    table: "skill_usage_records",
    persistPath: "skills.ts",
    naturalKey: "workspace_id + skill_id",
    policy: "conflict-target",
    rationale: "Core and the web DAO both write this mutable aggregate with different ids; the repository explicitly targets the shared business key and updates the existing row.",
    evidence: ["supabase/migrations/20260517000200_skill_forge_reviews.sql:129", "packages/core/src/supabase/repositories/skills.ts:326-356"]
  }),
  singleWriter("soul_profiles", "crew-souls.ts", "global/project scope owner + name", "supabase/migrations/20260517000300_soul_profiles.sql:54-55"),
  singleWriter("memory_provider_connections", "memory.ts", "scope + actor_id + provider", "supabase/migrations/20260518000100_mem0_mvp_provider.sql:65-71"),
  singleWriter("tool_call_receipts", "receipts.ts", "workspace receipt_hash; scoped actor/session ledger sequence; idempotency key", "supabase/migrations/20260518000200_runtime_store_invocation_handoffs.sql:32-36"),
  policy({
    table: "tool_call_receipts",
    persistPath: "approvals.ts",
    naturalKey: "workspace receipt_hash; scoped actor/session ledger sequence; idempotency key",
    policy: "accepted-default-id",
    rationale: "The approvals repository only updates the receipt already selected by id during approval consumption; it does not originate an independent receipt identity, so natural-key conflicts remain integrity failures.",
    evidence: ["supabase/migrations/20260520000200_supabase_runtime_store_gaps.sql:18", "packages/core/src/supabase/repositories/approvals.ts:172-178"]
  }),
  singleWriter("tool_invocation_attempts", "misc-leaves-2.ts", "workspace_id + actor_id + idempotency_key when present", "supabase/migrations/20260518000200_runtime_store_invocation_handoffs.sql:81-83"),
  policy({
    table: "tool_invocation_sagas",
    persistPath: "misc-leaves-2.ts",
    naturalKey: "workspace_id + project/global + actor_id + session/sessionless + provider_idempotency_key (partial: hub.record_memory and key present)",
    policy: "accepted-default-id",
    rationale: "The repository persists transitions by the already allocated saga id. The memory-only unique index rejects a different saga id for the same scoped invocation key; it must not merge distinct payloads or transfer the winner's result. Atomic reconciliation uses that existing saga id and validates its trusted proposal before mutation. This is not a natural-key conflict-healing upsert.",
    evidence: [
      "supabase/migrations/20260912135234_expand_atomic_memory_reconciliation.sql:76-84",
      "packages/core/src/supabase/repositories/misc-leaves-2.ts",
      "packages/core/src/supabase/repositories/memory.ts"
    ]
  }),
  singleWriter("agent_handoffs", "sharing.ts", "workspace_id + handoff_hash", "supabase/migrations/20260518000200_runtime_store_invocation_handoffs.sql:120-121"),
  singleWriter("seat_profiles", "crew-souls.ts", "workspace_id + member_id + scope + project_id", "supabase/migrations/20260519000100_seat_profiles_agent_registrations.sql:96"),
  singleWriter("agent_registrations", "crew-souls.ts", "active workspace_id + actor_id + session_id", "supabase/migrations/20260519000100_seat_profiles_agent_registrations.sql:99-101"),
  singleWriter("trigger_registrations", "triggers.ts", "scope + managed_by + source_provider + source_event + name", "supabase/migrations/20260522000100_trigger_ingestion.sql:58-65"),
  policy({
    table: "inbound_events",
    persistPath: "triggers.ts",
    naturalKey: "workspace_id + project_id + source_provider + idempotency_key",
    policy: "conflict-target",
    rationale: "Inbound delivery is explicitly idempotent across retries, and the repository writes against the named idempotency conflict target instead of allowing a second event row.",
    evidence: ["supabase/migrations/20260528000900_inbound_event_project_conflict_target.sql:7", "packages/core/src/supabase/repositories/triggers.ts:126-163"]
  }),
  singleWriter("goal_profiles", "goals.ts", "live scope + lower(name)", "supabase/migrations/20260522000200_goals.sql:55-62"),
  singleWriter("goal_resource_links", "goals.ts", "active goal_id + resource_kind + resource_id", "supabase/migrations/20260522000200_goals.sql:66-68"),
  singleWriter("runs", "runs.ts", "scope + session + actor + idempotency_key when present", "supabase/migrations/20260525000300_run_events.sql:95"),
  singleWriter("tool_trust_presets", "policy.ts", "workspace/project trust matrix", "supabase/migrations/20260525000500_tool_trust_presets.sql:55-62"),
  singleWriter("policy_bundles", "policy.ts", "workspace_id + coalesce(project_id) + bundle_key + version", "supabase/migrations/20260520000800_policy_engine.sql:109"),
  singleWriter("policy_rules", "policy.ts", "bundle_id + rule_key", "supabase/migrations/20260520000800_policy_engine.sql:40"),
  singleWriter("project_tool_bindings", "extensions.ts", "workspace_id + project_id + install_id + tool_slug", "supabase/migrations/20260525000600_extensions_catalog.sql:77-78"),
  singleWriter("capability_recipes", "recipes.ts", "scope + slug", "supabase/migrations/20260525000800_capability_recipes.sql:37-42"),
  singleWriter("capability_recipe_versions", "recipes.ts", "recipe_id + version_number", "supabase/migrations/20260525000800_capability_recipes.sql:62-63"),
  singleWriter("workflow_schedules", "workflow-tasks.ts", "scope + metadata.idempotencyKey", "supabase/migrations/20260525000900_workflow_runs_delegation_compaction.sql:65"),
  singleWriter("workflow_tasks", "workflow-tasks.ts", "workspace/project + actor_id + idempotency_key", "supabase/migrations/20260525000900_workflow_runs_delegation_compaction.sql:112"),
  singleWriter("compaction_artifacts", "misc-leaves-2.ts", "scope + metadata.idempotencyKey", "supabase/migrations/20260525000900_workflow_runs_delegation_compaction.sql:193-198"),
  singleWriter("acp_sessions", "extensions.ts", "scope + actor_id + metadata.idempotencyKey", "supabase/migrations/20260525001000_acp_bridge.sql:55-60"),
  policy({
    table: "coach_suppressions",
    persistPath: "coach-suppressions.ts",
    naturalKey: "workspace/project + suggestion_key + seat_id",
    policy: "durable-lookup-heal",
    rationale: "The coach can race across sessions with different ids. Persistence looks up the durable winner, preserves its id/created_at, and retries once after a matching 23505 race.",
    evidence: ["supabase/migrations/20260607001000_coach_suppressions.sql:38", "packages/core/src/supabase/repositories/coach-suppressions.ts:53-96"]
  }),
  policy({
    table: "scratchpad_notes",
    persistPath: "scratchpad.ts",
    naturalKey: "workspace_id + coalesce(project_id, global uuid) + content_key for canonical rows",
    policy: "durable-lookup-heal",
    rationale: "Independent reporters can propose different note ids for the same exact content key. scratchpad_intake_atomic_v2 raises SQLSTATE 40001 when an absent probe loses the uniqueness race or its canonical attestation changes; the repository re-probes the durable winner and retries before v2 applies the occurrence plus aggregate update in one transaction.",
    evidence: [
      "supabase/migrations/20260720100000_scratchpad_unify_v1.sql",
      "supabase/migrations/20260724170457_scratchpad_intake_metadata_cas.sql",
      "packages/core/src/supabase/repositories/scratchpad.ts",
      "packages/core/src/supabase/repositories/scratchpad-cas.ts"
    ]
  }),
  policy({
    table: "scratchpad_note_occurrences",
    persistPath: "scratchpad.ts",
    naturalKey: "workspace_id + occurrence_key",
    policy: "reject-duplicate",
    rationale: "Occurrence rows are append-only evidence. Reusing the workspace-scoped occurrence key is a transport replay, so the atomic RPC returns the existing canonical note without incrementing its exact count.",
    evidence: [
      "supabase/migrations/20260720100000_scratchpad_unify_v1.sql",
      "supabase/migrations/20260724170457_scratchpad_intake_metadata_cas.sql",
      "packages/core/src/supabase/repositories/scratchpad.ts"
    ]
  }),
  singleWriter("agent_templates", "recipes.ts", "scope + slug", "supabase/migrations/20260610000700_agent_templates.sql:38-43"),
  singleWriter("agent_template_versions", "recipes.ts", "template_id + version_number", "supabase/migrations/20260610000700_agent_templates.sql:63-64"),
  policy({
    table: "agent_template_installs",
    persistPath: "recipes.ts",
    naturalKey: "active global workspace + template; active project workspace + project + template",
    policy: "serialized-allocation",
    rationale: "Supabase callers invoke claim_agent_template_install before materializing dependent resources. The RPC locks or uniquely inserts the active natural scope, returns one lease owner, and stale-process retries converge on the deterministic install id.",
    evidence: [
      "supabase/migrations/20260716000200_agent_template_install_atomic_claim.sql",
      "packages/core/src/supabase-store.ts:2358-2397",
      "packages/core/src/supabase/repositories/recipes.ts"
    ]
  }),
  policy({
    table: "actor_scope_intents",
    persistPath: "misc-leaves-2.ts",
    naturalKey: "workspace/project + actor_id",
    policy: "deterministic-id",
    rationale: "The id is derived from the resolved workspace, project-or-global marker, and actor, so all session-intent writers converge before upsert.",
    evidence: ["supabase/migrations/20260611000300_actor_scope_intents.sql:23-28", "packages/core/src/supabase/repositories/misc-leaves-2.ts:243-258"]
  }),
  policy({
    table: "skill_sync_state",
    persistPath: "skills.ts",
    naturalKey: "workspace_id + enrollment_id + surface + root_path + slug (install key); workspace_id + surface + root_path + slug while the retained legacy unique index remains",
    policy: "conflict-target",
    rationale: "Sync state is mutable per on-disk skill identity and explicitly upserts on the complete natural key so reruns converge even if their row ids differ. The key gains the owning install (autoskill-0912 A1): two enrollments that observe the same absolute root path otherwise share one base sha and oscillate. `skill_sync_state_install_root_slug_idx` is NULLS NOT DISTINCT over named columns because PostgREST can only target a unique index over columns, never an expression index, so a NULL install keeps folding onto exactly one row. The writer degrades to the legacy target twice: when the enrollment_id column is absent, and when the retained legacy index rejects a second install for one slug.",
    evidence: [
      "supabase/migrations/20260912000100_skill_sync_state_per_install.sql:29-33",
      "packages/core/src/supabase/repositories/skills.ts",
      "supabase/migrations/20260611010200_skill_sync_state.sql:23",
      "packages/core/src/supabase/schema-capabilities.ts"
    ]
  }),
  singleWriter(
    "skill_improvements",
    "skills.ts",
    "one open/in-progress workspace_id + skill_id for skill rows or workspace_id + cluster_id for Forge rows",
    "supabase/migrations/20260806160000_skill_forge_cluster_improvement_inbox.sql"
  ),
  policy({
    table: "skill_candidates",
    persistPath: "skills.ts",
    naturalKey: "live scope + canonical_key; active workspace + name",
    policy: "durable-lookup-heal",
    rationale: "Independent forge processes can propose different ids for the same live canonical key. Persistence looks up the durable winner before write, retries the lookup after a matching 23505 race, aliases the losing id, and routes dependent skill references to the winner.",
    evidence: [
      "supabase/migrations/20260708000200_skill_candidate_live_canonical_key_uniqueness.sql:62",
      "packages/core/src/supabase/repositories/skills.ts"
    ]
  }),
  policy({
    table: "workspace_setup_progress",
    persistPath: "workspace-setup.ts",
    naturalKey: "workspace_id + step_key",
    policy: "deterministic-id",
    rationale: "The repository always derives the primary id from workspaceId and stepKey, so retries and independent onboarding callers converge on one row.",
    evidence: ["supabase/migrations/20260616000700_workspace_setup_progress.sql:39", "packages/core/src/supabase/repositories/workspace-setup.ts:26-47"]
  }),
  singleWriter("skill_tombstones", "skills.ts", "scope + slug + body_sha when present", "supabase/migrations/20260621155541_skill_system_phase1b_tombstones.sql:35-42"),
  singleWriter("datasets", "datasets.ts", "live workspace_id + lower(slug)", "supabase/migrations/20260706180000_operations_layer_v1.sql:112"),
  singleWriter("dataset_ingests", "datasets.ts", "succeeded dataset_id + idempotency_key", "supabase/migrations/20260706180000_operations_layer_v1.sql:120-122"),
  singleWriter("operations", "operations.ts", "live workspace_id + lower(slug)", "supabase/migrations/20260706180000_operations_layer_v1.sql:220"),
  singleWriter("operation_dataset_links", "operations.ts", "operation_id + dataset_id", "supabase/migrations/20260706180000_operations_layer_v1.sql:227"),
  singleWriter("operation_cycles", "operations.ts", "operation_id + cycle_number; one open cycle per operation", "supabase/migrations/20260706180000_operations_layer_v1.sql:233-239"),
  policy({
    table: "skill_attribution_events",
    persistPath: "skills.ts",
    naturalKey: "workspace_id + source_hash",
    policy: "reject-duplicate",
    rationale: "Attribution events are append-only evidence. A repeated source hash is the same observation and the repository uses ignoreDuplicates rather than mutating the recorded event.",
    evidence: ["supabase/migrations/20260708000100_skill_attribution_events.sql:70", "packages/core/src/supabase/repositories/skills.ts:388-410"]
  }),
  policy({
    table: "forge_action_events",
    persistPath: "skills.ts",
    naturalKey: "workspace_id + decision_key",
    policy: "reject-duplicate",
    rationale: "Forge decisions are append-only evidence. Replaying the same decision identity returns the first immutable event and never updates it.",
    evidence: ["supabase/migrations/20260823210300_forge_action_ledger.sql", "packages/core/src/supabase/repositories/skills.ts"]
  }),
  policy({
    table: "skill_forge_observations",
    persistPath: "skills.ts",
    naturalKey: "workspace_id + actor_id + session_id + event_name + workflow_fingerprint + correction_hash + project_id (session-bearing rows; correction_hash and project_id coalesced, session_id NULLS DISTINCT)",
    policy: "durable-lookup-heal",
    rationale: "Two hook processes can both miss the pre-insert lookup and both insert the same evidence row. The identity index rejects the loser with 23505, and persistSkillForgeObservation re-reads the durable winner and folds its provenance in rather than accepting a second row; a conflict on the unprobed path escalates into the same heal. Rows whose session id is absent or not storable as a uuid stay on the NULLS DISTINCT side of the index because the ingest predicate refuses to merge unknown session provenance.",
    evidence: [
      "supabase/migrations/20260825120100_skill_forge_observation_identity.sql",
      "packages/core/src/supabase/repositories/skills.ts",
      "packages/core/src/skill-forge/observation-ingest.ts"
    ]
  }),
  policy({
    table: "agent_heartbeats",
    persistPath: "agent-heartbeats.ts",
    naturalKey: "workspace_id + actor_id + surface",
    policy: "conflict-target",
    rationale: "Heartbeats are mutable liveness state and explicitly target the actor/surface business identity so each pulse replaces the prior row regardless of id.",
    evidence: ["supabase/migrations/20260711110000_agent_heartbeats_upsert_key.sql:3", "packages/core/src/supabase/repositories/agent-heartbeats.ts"]
  })
] as const satisfies readonly NaturalKeyPolicyEntry[];

export function naturalKeyPolicyForTable(table: string): readonly NaturalKeyPolicyEntry[] {
  return NATURAL_KEY_POLICY_REGISTRY.filter((entry) => entry.table === table);
}
