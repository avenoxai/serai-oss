-- Operator first-run activation progress (E3): one durable, resumable row per
-- workspace + setup-step key. The web wizard drives existing hub routes; this
-- table is only the progress ledger so a reload never loses first-run state.

alter type resource_version_kind add value if not exists 'workspace-setup-step';

create table if not exists workspace_setup_progress (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references workspaces(id) on delete cascade,
  project_id uuid references projects(id) on delete cascade,
  owner_id uuid not null,
  scope resource_scope not null default 'global',
  step_key text not null check (
    step_key in (
      'create_project',
      'connect_agent',
      'claim_seat',
      'install_tool',
      'first_invoke',
      'first_approval',
      'view_receipt'
    )
  ),
  position integer not null check (position between 1 and 7),
  status text not null default 'pending' check (status in ('pending', 'complete', 'skipped')),
  completed_at timestamptz,
  receipt_id uuid references tool_call_receipts(id) on delete set null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint workspace_setup_progress_scope_check check (
    (scope = 'global' and project_id is null)
    or (scope = 'project' and project_id is not null)
  )
);

comment on table workspace_setup_progress is
  'Operator first-run activation wizard progress: one row per workspace and setup step, persisted for reload/resume.';

create unique index if not exists workspace_setup_progress_step_unique
  on workspace_setup_progress(workspace_id, step_key);

create index if not exists workspace_setup_progress_workspace_idx
  on workspace_setup_progress(workspace_id, position, updated_at desc);

create or replace function set_workspace_setup_progress_updated_at()
returns trigger language plpgsql as $$
begin
  new.updated_at = now();
  return new;
end;
$$;

drop trigger if exists workspace_setup_progress_set_updated_at on workspace_setup_progress;
create trigger workspace_setup_progress_set_updated_at
before update on workspace_setup_progress
for each row execute function set_workspace_setup_progress_updated_at();

alter table workspace_setup_progress enable row level security;

drop policy if exists "read workspace setup progress" on workspace_setup_progress;
drop policy if exists "write workspace setup progress" on workspace_setup_progress;
create policy "read workspace setup progress" on workspace_setup_progress
  for select using (can_read_workspace(workspace_id));
create policy "write workspace setup progress" on workspace_setup_progress
  for all using (can_write_workspace(workspace_id)) with check (can_write_workspace(workspace_id));

-- Re-home setup progress on agent claim: first-run progress created in a provisional
-- holding pen should follow the claimed agent/workspace instead of being dropped.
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
    'workspace_tuning_overrides',
    'scratchpad_notes',
    'workspace_setup_progress'
  ]::text[];
$$;

revoke execute on function public.agent_enrollment_rehome_tables() from public, anon;
grant execute on function public.agent_enrollment_rehome_tables() to authenticated, service_role;
