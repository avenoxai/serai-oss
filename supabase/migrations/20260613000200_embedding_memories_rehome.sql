-- Rehome embedding_memories on agent claim, and give it a workspace FK cascade.
--
-- embedding_memories (20260610000100) holds memory/fact text in .content and is
-- workspace-scoped, but it was absent from agent_enrollment_rehome_tables() even though its
-- four sibling embedding_* tables are present. claim_agent iterates that registry to move
-- provisional-workspace rows into the claimed workspace, then deletes the provisional
-- workspace. Because the table was created via `create table embedding_memories (like
-- embedding_docs including all)` and Postgres LIKE does NOT copy foreign keys, the table has
-- no workspace_id FK / on-delete cascade — so its rows were neither rehomed (absent from the
-- registry) nor cascade-deleted: they orphaned against a deleted workspace_id, invisible
-- under RLS and lost to the claimed agent's semantic recall, while dead rows accumulated.
--
-- 1) Re-publish the registry (replaced wholesale, per the 20260610000400 pattern) with
--    'embedding_memories' added beside the other embedding_* tables.
-- 2) Add the missing workspace FK with on delete cascade (defense-in-depth: a workspace
--    delete cleans the rows even if the registry ever drifts again), after sweeping any
--    pre-existing orphans so the constraint can validate.

delete from embedding_memories em
where not exists (select 1 from workspaces w where w.id = em.workspace_id);

alter table embedding_memories
  drop constraint if exists embedding_memories_workspace_id_fkey;
alter table embedding_memories
  add constraint embedding_memories_workspace_id_fkey
  foreign key (workspace_id) references workspaces(id) on delete cascade;

create or replace function public.agent_enrollment_rehome_tables()
returns text[]
language sql
stable
security definer
set search_path = public
as $$
  select array[
    'resource_permissions',
    'sessions',
    'actor_scope_intents',
    'runs',
    'run_events',
    'trigger_registrations',
    'inbound_events',
    'mcp_connections',
    'integration_connections',
    'extension_catalog_entries',
    'workspace_extension_installs',
    'project_tool_bindings',
    'session_extension_activations',
    'context_sources',
    'documents',
    'document_revisions',
    'document_chunks',
    'document_index_jobs',
    'tool_catalog_entries',
    'capability_recipes',
    'capability_recipe_versions',
    'recipe_run_plans',
    'agent_templates',
    'agent_template_versions',
    'agent_template_installs',
    'workflow_schedules',
    'workflow_tasks',
    'delegation_records',
    'delegation_messages',
    'compaction_artifacts',
    'acp_sessions',
    'acp_capability_snapshots',
    'approval_requests',
    'approval_consumptions',
    'tool_invocation_attempts',
    'tool_trust_presets',
    'tool_call_receipts',
    'memories',
    'memory_provider_connections',
    'memory_offload_candidates',
    'goal_profiles',
    'goal_resource_links',
    'facts',
    'skill_candidates',
    'skill_packages',
    'skill_usage_records',
    'skill_sync_state',
    'skill_improvements',
    'retrieval_usage_records',
    'skill_forge_reviews',
    'skill_support_files',
    'skill_curation_runs',
    'skill_forge_observations',
    'skill_forge_clusters',
    'skill_forge_feedback',
    'tool_enrichment_feedback',
    'soul_profiles',
    'soul_events',
    'seat_profiles',
    'seat_profile_events',
    'agent_registrations',
    'agent_harness_profiles',
    'hook_events',
    'agent_heartbeats',
    'policy_bundles',
    'policy_rules',
    'policy_decision_events',
    'policy_test_cases',
    'policy_simulation_runs',
    'retrieval_receipts',
    'embedding_docs',
    'embedding_chats',
    'embedding_receipts',
    'embedding_repo_chunks',
    'embedding_memories',
    'skills_embeddings',
    'tools_embeddings',
    'encryption_key_records',
    'encrypted_payloads',
    'resource_versions',
    'checkpoints',
    'checkpoint_items',
    'audit_events',
    'agent_handoffs',
    'handoff_loads',
    'resource_crews',
    'resource_crew_members',
    'resource_scope_bindings',
    'resource_share_grants',
    'resource_promotions',
    'resource_contributors',
    'workflow_live_items',
    'war_room_events',
    'agent_enrollments',
    'owner_elevation_grants',
    'seat_templates',
    'bench_traces',
    'bench_experiment_events',
    'workspace_tuning_overrides'
  ]::text[];
$$;

revoke execute on function public.agent_enrollment_rehome_tables() from public, anon;
grant execute on function public.agent_enrollment_rehome_tables() to authenticated, service_role;
