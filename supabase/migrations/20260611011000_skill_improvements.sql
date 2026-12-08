create table if not exists skill_improvements (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references workspaces(id) on delete cascade,
  project_id uuid references projects(id) on delete cascade,
  owner_id uuid not null,
  scope resource_scope not null default 'project',
  skill_id uuid not null references skill_candidates(id) on delete cascade,
  skill_name text not null,
  sources jsonb not null default '[]'::jsonb,
  verdict jsonb default null,
  status text not null default 'open' check (status in ('open', 'in-progress', 'resolved', 'dismissed')),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  resolved_by uuid,
  dismiss_reason text,
  constraint skill_improvements_scope_check check (
    (scope = 'global' and project_id is null)
    or (scope = 'project' and project_id is not null)
  ),
  constraint skill_improvements_verdict_null check (verdict is null),
  constraint skill_improvements_sources_array check (jsonb_typeof(sources) = 'array')
);

create unique index if not exists skill_improvements_open_skill_idx
  on skill_improvements(workspace_id, skill_id)
  where status in ('open', 'in-progress');

create index if not exists skill_improvements_workspace_status_idx
  on skill_improvements(workspace_id, status, updated_at desc);

alter table skill_improvements enable row level security;
drop policy if exists "read skill improvements" on skill_improvements;
drop policy if exists "write skill improvements" on skill_improvements;
create policy "read skill improvements" on skill_improvements for select using (can_read_workspace(workspace_id));
create policy "write skill improvements" on skill_improvements for all using (can_write_workspace(workspace_id)) with check (can_write_workspace(workspace_id));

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
    'seat_templates'
  ]::text[];
$$;
