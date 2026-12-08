do $$ begin
  create type forge_action_kind as enum ('create', 'update', 'merge', 'abandon', 'no-skill');
exception when duplicate_object then null;
end $$;

create table if not exists public.forge_action_events (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references public.workspaces(id) on delete cascade,
  project_id uuid references public.projects(id) on delete cascade,
  owner_id uuid not null,
  scope resource_scope not null default 'project',
  decision_key text not null,
  action_kind forge_action_kind not null,
  recommendation_id uuid,
  recommendation_revision integer check (recommendation_revision is null or recommendation_revision >= 0),
  target_skill_id uuid,
  target_skill_revision integer check (target_skill_revision is null or target_skill_revision >= 0),
  candidate_id uuid,
  candidate_revision integer check (candidate_revision is null or candidate_revision >= 0),
  source_skill_ids uuid[] not null default '{}'::uuid[],
  actor_id uuid,
  session_id uuid,
  receipt_id uuid references public.tool_call_receipts(id) on delete restrict,
  reason text not null check (length(trim(reason)) > 0),
  created_at timestamptz not null default now(),
  constraint forge_action_events_scope_check check (
    (scope = 'global' and project_id is null)
    or (scope = 'project' and project_id is not null)
  )
);

create unique index if not exists forge_action_events_decision_key_unique_idx
  on public.forge_action_events(workspace_id, decision_key);

create index if not exists forge_action_events_scope_created_idx
  on public.forge_action_events(workspace_id, project_id, created_at desc);

create index if not exists forge_action_events_recommendation_idx
  on public.forge_action_events(workspace_id, recommendation_id, recommendation_revision)
  where recommendation_id is not null;

create index if not exists forge_action_events_target_idx
  on public.forge_action_events(workspace_id, target_skill_id, target_skill_revision, created_at desc)
  where target_skill_id is not null;

alter table public.forge_action_events enable row level security;

drop policy if exists "read forge action events" on public.forge_action_events;
drop policy if exists "write forge action events" on public.forge_action_events;
create policy "read forge action events" on public.forge_action_events
  for select using (can_read_workspace(workspace_id));
create policy "write forge action events" on public.forge_action_events
  for insert with check (can_write_workspace(workspace_id));

do $migration$
begin
  execute $definition$
create or replace function public.forbid_forge_action_event_mutation()
returns trigger
language plpgsql
set search_path = public
as $$
begin
  if to_jsonb(new) = to_jsonb(old) then
    return new;
  end if;

  if (to_jsonb(new) - 'workspace_id' - 'project_id' - 'owner_id')
     = (to_jsonb(old) - 'workspace_id' - 'project_id' - 'owner_id')
     and current_setting('serai.allow_version_ledger_rehome', true) = 'on'
     and exists (
       select 1
       from public.agent_enrollments enrollment
       where enrollment.provisional_workspace_id = old.workspace_id
         and enrollment.status = 'pending'
     )
  then
    return new;
  end if;

  raise exception 'forge_action_events are append-only (only claim_agent re-home may update)'
    using errcode = '23514';
end;
$$;
  $definition$;
end;
$migration$;

drop trigger if exists forge_action_events_update_guard on public.forge_action_events;
create trigger forge_action_events_update_guard
  before update on public.forge_action_events
  for each row execute function public.forbid_forge_action_event_mutation();

drop trigger if exists forge_action_events_delete_guard on public.forge_action_events;
create trigger forge_action_events_delete_guard
  before delete on public.forge_action_events
  for each row execute function public.forbid_forge_action_event_mutation();

drop trigger if exists forge_action_events_truncate_guard on public.forge_action_events;
create trigger forge_action_events_truncate_guard
  before truncate on public.forge_action_events
  for each statement execute function public.forbid_forge_action_event_mutation();

-- Keep provisional-agent claim/rehome coverage aligned with the new scoped evidence ledger.
do $migration$
begin
  execute $definition$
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
    'forge_action_events',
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
    'hook_closeout_checkpoints',
    'hook_events',
    'agent_heartbeats',
    'policy_bundles',
    'policy_rules',
    'policy_decision_events',
    'policy_test_cases',
    'policy_simulation_runs',
    'retrieval_receipts',
    'context_exposures',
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
    'scratchpad_note_occurrences',
    'workspace_setup_progress',
    'health_score_snapshots',
    'bench_latency_spans',
    'tool_invocation_sagas'
  ]::text[];
$$;
  $definition$;
  execute $stmt0$
revoke execute on function public.agent_enrollment_rehome_tables() from public, anon, authenticated;
  $stmt0$;
  execute $stmt1$
grant execute on function public.agent_enrollment_rehome_tables() to service_role;
  $stmt1$;
end;
$migration$;
