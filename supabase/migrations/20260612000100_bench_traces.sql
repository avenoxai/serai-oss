create table if not exists bench_traces (
  id uuid primary key,
  at timestamptz not null,
  workspace_id uuid not null references workspaces(id) on delete cascade,
  project_id uuid references projects(id) on delete cascade,
  actor_id uuid references agent_identities(id) on delete set null,
  surface text,
  session_ref text,
  decision_kind text not null,
  tuning_version text not null,
  code_version text not null,
  inputs_ref jsonb not null default '{}'::jsonb,
  payload jsonb not null,
  timing_ms integer not null default 0,
  created_at timestamptz not null default now()
);

comment on table bench_traces is
  'Observability exhaust for hub-bench replay, intended for 30-day retention. Traces promoted to golden scenarios live in the corpus, not here.';

create index if not exists bench_traces_workspace_at_idx
  on bench_traces(workspace_id, at desc);

create index if not exists bench_traces_workspace_session_ref_idx
  on bench_traces(workspace_id, session_ref);

create index if not exists bench_traces_workspace_decision_kind_at_idx
  on bench_traces(workspace_id, decision_kind, at desc);

alter table bench_traces enable row level security;

drop policy if exists "read bench traces" on bench_traces;
drop policy if exists "write bench traces" on bench_traces;
create policy "read bench traces" on bench_traces for select using (can_read_workspace(workspace_id));
create policy "write bench traces" on bench_traces for all using (can_write_workspace(workspace_id)) with check (can_write_workspace(workspace_id));

create table if not exists bench_experiment_events (
  id uuid primary key,
  at timestamptz not null,
  workspace_id uuid not null references workspaces(id) on delete cascade,
  project_id uuid references projects(id) on delete cascade,
  scenario_id text not null,
  arm text not null,
  scorer_version text not null,
  seed text,
  baseline_ref text,
  trace_refs jsonb,
  metadata jsonb,
  created_at timestamptz default now()
);

create index if not exists bench_experiment_events_workspace_scenario_at_idx
  on bench_experiment_events(workspace_id, scenario_id, at desc);

alter table bench_experiment_events enable row level security;

drop policy if exists "read bench experiment events" on bench_experiment_events;
drop policy if exists "write bench experiment events" on bench_experiment_events;
create policy "read bench experiment events" on bench_experiment_events for select using (can_read_workspace(workspace_id));
create policy "write bench experiment events" on bench_experiment_events for all using (can_write_workspace(workspace_id)) with check (can_write_workspace(workspace_id));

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
    'seat_templates',
    'bench_traces',
    'bench_experiment_events'
  ]::text[];
$$;

revoke execute on function public.agent_enrollment_rehome_tables() from public, anon;
grant execute on function public.agent_enrollment_rehome_tables() to authenticated, service_role;
