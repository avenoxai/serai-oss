create table if not exists public.metric_snapshots (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references public.workspaces(id) on delete cascade,
  project_id uuid references public.projects(id) on delete cascade,
  metric_key text not null check (metric_key ~ '^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)+$'),
  dims jsonb not null default '{}'::jsonb,
  value double precision not null,
  "window" text not null check (length(btrim("window")) > 0),
  code_version text,
  tuning_version text,
  run_ref text,
  source text not null check (source in ('projection', 'bench', 'manual')),
  recorded_at timestamptz not null default now(),
  constraint metric_snapshots_dims_object check (jsonb_typeof(dims) = 'object'),
  constraint metric_snapshots_value_finite check (value not in ('NaN'::double precision, 'Infinity'::double precision, '-Infinity'::double precision))
);

create index if not exists metric_snapshots_workspace_key_recorded_idx
  on public.metric_snapshots(workspace_id, metric_key, recorded_at desc);

create index if not exists metric_snapshots_dims_idx
  on public.metric_snapshots using gin(dims);

alter type workflow_schedule_target_kind add value if not exists 'metric-snapshot';

alter table public.workflow_schedules
  drop constraint if exists workflow_schedules_target_check;

alter table public.workflow_schedules
  add constraint workflow_schedules_target_check check (
    (target_kind::text = 'recipe' and (target_recipe_id is not null or target_recipe_slug is not null))
    or (target_kind::text = 'tool' and target_tool_name is not null)
    or (target_kind::text = 'workflow' and target_workflow_id is not null)
    or (target_kind::text = 'operation' and target_operation_id is not null)
    or target_kind::text = 'gardener'
    or target_kind::text = 'metric-snapshot'
  );

alter table public.metric_snapshots enable row level security;

drop policy if exists "read metric snapshots" on public.metric_snapshots;
drop policy if exists "write metric snapshots" on public.metric_snapshots;
create policy "read metric snapshots" on public.metric_snapshots for select using (can_read_workspace(workspace_id));
create policy "write metric snapshots" on public.metric_snapshots for insert with check (can_write_workspace(workspace_id));

create or replace function public.forbid_metric_snapshot_mutation()
returns trigger
language plpgsql
set search_path = public
as $$
begin
  raise exception 'metric_snapshots are append-only and cannot be updated';
end;
$$;

create or replace function public.forbid_metric_snapshot_delete()
returns trigger
language plpgsql
set search_path = public
as $$
begin
  raise exception 'metric_snapshots are append-only and cannot be deleted';
end;
$$;

drop trigger if exists metric_snapshots_update_guard on public.metric_snapshots;
create trigger metric_snapshots_update_guard
  before update on public.metric_snapshots
  for each row execute function public.forbid_metric_snapshot_mutation();

drop trigger if exists metric_snapshots_delete_guard on public.metric_snapshots;
create trigger metric_snapshots_delete_guard
  before delete on public.metric_snapshots
  for each row execute function public.forbid_metric_snapshot_delete();

drop trigger if exists metric_snapshots_truncate_guard on public.metric_snapshots;
create trigger metric_snapshots_truncate_guard
  before truncate on public.metric_snapshots
  for each statement execute function public.forbid_metric_snapshot_delete();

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
    'skill_attribution_events',
    'worklog_entries',
    'metric_snapshots',
    'datasets',
    'dataset_ingests',
    'dataset_rows',
    'operations',
    'operation_dataset_links',
    'operation_cycles',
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
