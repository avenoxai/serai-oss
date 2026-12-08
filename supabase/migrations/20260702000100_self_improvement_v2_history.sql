create table if not exists skill_outcome_events (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references workspaces(id) on delete cascade,
  project_id uuid references projects(id) on delete cascade,
  owner_id uuid not null,
  scope resource_scope not null default 'project',
  skill_id uuid not null references skill_candidates(id) on delete cascade,
  outcome text not null check (outcome in ('helped', 'neutral', 'misled', 'stale')),
  recorded_at timestamptz not null default now(),
  session_id uuid references sessions(id) on delete set null,
  run_id uuid references runs(id) on delete set null,
  receipt_id uuid references tool_call_receipts(id) on delete set null,
  inferred boolean not null default false,
  note text,
  created_at timestamptz not null default now(),
  constraint skill_outcome_events_scope_check check (
    (scope = 'global' and project_id is null)
    or (scope = 'project' and project_id is not null)
  )
);

create index if not exists skill_outcome_events_workspace_recorded_idx
  on skill_outcome_events(workspace_id, recorded_at desc);

create index if not exists skill_outcome_events_skill_recorded_idx
  on skill_outcome_events(workspace_id, skill_id, recorded_at desc);

alter table skill_outcome_events enable row level security;
drop policy if exists "read skill outcome events" on skill_outcome_events;
drop policy if exists "write skill outcome events" on skill_outcome_events;
create policy "read skill outcome events" on skill_outcome_events for select using (can_read_workspace(workspace_id));
create policy "write skill outcome events" on skill_outcome_events for insert with check (can_write_workspace(workspace_id));

create or replace function public.forbid_skill_outcome_event_mutation()
returns trigger
language plpgsql
set search_path = public
as $$
begin
  raise exception 'skill_outcome_events are append-only and cannot be updated';
end;
$$;

create or replace function public.forbid_skill_outcome_event_delete()
returns trigger
language plpgsql
set search_path = public
as $$
begin
  raise exception 'skill_outcome_events are append-only and cannot be deleted';
end;
$$;

drop trigger if exists skill_outcome_events_update_guard on public.skill_outcome_events;
create trigger skill_outcome_events_update_guard
  before update on public.skill_outcome_events
  for each row execute function public.forbid_skill_outcome_event_mutation();

drop trigger if exists skill_outcome_events_delete_guard on public.skill_outcome_events;
create trigger skill_outcome_events_delete_guard
  before delete on public.skill_outcome_events
  for each row execute function public.forbid_skill_outcome_event_delete();

drop trigger if exists skill_outcome_events_truncate_guard on public.skill_outcome_events;
create trigger skill_outcome_events_truncate_guard
  before truncate on public.skill_outcome_events
  for each statement execute function public.forbid_skill_outcome_event_delete();

alter table public.skill_improvements
  add column if not exists in_progress_at timestamptz;

alter table public.skill_improvements
  add column if not exists resolved_at timestamptz;

alter table public.skill_improvements
  add column if not exists dismissed_at timestamptz;

alter table public.skill_improvements
  add column if not exists decision_receipt_id uuid references tool_call_receipts(id) on delete set null;

create index if not exists skill_improvements_transition_idx
  on skill_improvements(workspace_id, status, coalesce(in_progress_at, resolved_at, dismissed_at, updated_at) desc);

create table if not exists health_score_snapshots (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references workspaces(id) on delete cascade,
  project_id uuid references projects(id) on delete cascade,
  owner_id uuid not null,
  scope resource_scope not null default 'global',
  axes jsonb not null,
  missing_signals jsonb not null default '[]'::jsonb,
  score_version text not null,
  computed_at timestamptz not null default now(),
  created_at timestamptz not null default now(),
  constraint health_score_snapshots_scope_check check (
    (scope = 'global' and project_id is null)
    or (scope = 'project' and project_id is not null)
  ),
  constraint health_score_snapshots_axes_object check (jsonb_typeof(axes) = 'object'),
  constraint health_score_snapshots_missing_signals_array check (jsonb_typeof(missing_signals) = 'array')
);

create index if not exists health_score_snapshots_workspace_computed_idx
  on health_score_snapshots(workspace_id, computed_at desc);

create index if not exists health_score_snapshots_project_computed_idx
  on health_score_snapshots(workspace_id, project_id, computed_at desc)
  where project_id is not null;

alter table health_score_snapshots enable row level security;
drop policy if exists "read health score snapshots" on health_score_snapshots;
drop policy if exists "write health score snapshots" on health_score_snapshots;
create policy "read health score snapshots" on health_score_snapshots for select using (can_read_workspace(workspace_id));
create policy "write health score snapshots" on health_score_snapshots for insert with check (can_write_workspace(workspace_id));

create or replace function public.forbid_health_score_snapshot_mutation()
returns trigger
language plpgsql
set search_path = public
as $$
begin
  raise exception 'health_score_snapshots are append-only and cannot be updated';
end;
$$;

create or replace function public.forbid_health_score_snapshot_delete()
returns trigger
language plpgsql
set search_path = public
as $$
begin
  raise exception 'health_score_snapshots are append-only and cannot be deleted';
end;
$$;

drop trigger if exists health_score_snapshots_update_guard on public.health_score_snapshots;
create trigger health_score_snapshots_update_guard
  before update on public.health_score_snapshots
  for each row execute function public.forbid_health_score_snapshot_mutation();

drop trigger if exists health_score_snapshots_delete_guard on public.health_score_snapshots;
create trigger health_score_snapshots_delete_guard
  before delete on public.health_score_snapshots
  for each row execute function public.forbid_health_score_snapshot_delete();

drop trigger if exists health_score_snapshots_truncate_guard on public.health_score_snapshots;
create trigger health_score_snapshots_truncate_guard
  before truncate on public.health_score_snapshots
  for each statement execute function public.forbid_health_score_snapshot_delete();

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
