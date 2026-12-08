create table if not exists worklog_entries (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references workspaces(id) on delete cascade,
  project_id uuid references projects(id) on delete cascade,
  owner_id uuid not null,
  scope resource_scope not null default 'project',
  actor_id uuid not null references agent_identities(id) on delete cascade,
  surface text not null,
  session_id text,
  kind text not null check (kind in ('decision', 'milestone', 'direction')),
  title text not null,
  summary text not null,
  refs jsonb not null default '{}'::jsonb,
  recorded_at timestamptz not null default now(),
  created_at timestamptz not null default now(),
  constraint worklog_entries_scope_check check (
    (scope = 'global' and project_id is null)
    or (scope = 'project' and project_id is not null)
  )
);

create index if not exists worklog_entries_workspace_recorded_idx
  on worklog_entries(workspace_id, recorded_at desc);

alter table worklog_entries enable row level security;
drop policy if exists "read worklog entries" on worklog_entries;
drop policy if exists "write worklog entries" on worklog_entries;
create policy "read worklog entries" on worklog_entries for select using (can_read_workspace(workspace_id));
create policy "write worklog entries" on worklog_entries for insert with check (can_write_workspace(workspace_id));

create or replace function public.forbid_worklog_entry_mutation()
returns trigger
language plpgsql
set search_path = public
as $$
begin
  raise exception 'worklog_entries are append-only and cannot be updated';
end;
$$;

create or replace function public.forbid_worklog_entry_delete()
returns trigger
language plpgsql
set search_path = public
as $$
begin
  raise exception 'worklog_entries are append-only and cannot be deleted';
end;
$$;

drop trigger if exists worklog_entries_update_guard on public.worklog_entries;
create trigger worklog_entries_update_guard
  before update on public.worklog_entries
  for each row execute function public.forbid_worklog_entry_mutation();

drop trigger if exists worklog_entries_delete_guard on public.worklog_entries;
create trigger worklog_entries_delete_guard
  before delete on public.worklog_entries
  for each row execute function public.forbid_worklog_entry_delete();

drop trigger if exists worklog_entries_truncate_guard on public.worklog_entries;
create trigger worklog_entries_truncate_guard
  before truncate on public.worklog_entries
  for each statement execute function public.forbid_worklog_entry_delete();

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
    'skill_outcome_events',
    'worklog_entries',
    'skill_sync_state',
    'skill_tombstones',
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
    'bench_traces',
    'bench_experiment_events',
    'workspace_tuning_overrides',
    'scratchpad_notes',
    'workspace_setup_progress',
    'health_score_snapshots',
    'bench_latency_spans',
    'tool_invocation_sagas'
  ]::text[];
$$;

revoke execute on function public.agent_enrollment_rehome_tables() from public, anon;
grant execute on function public.agent_enrollment_rehome_tables() to authenticated, service_role;
