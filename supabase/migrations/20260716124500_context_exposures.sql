do $$ begin
  create type context_exposure_outcome as enum ('helped', 'ignored', 'misled', 'unknown');
exception when duplicate_object then null;
end $$;

create table if not exists public.context_exposures (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references public.workspaces(id) on delete cascade,
  project_id uuid references public.projects(id) on delete cascade,
  scope resource_scope not null default 'project',
  session_id uuid,
  -- Soft evidence pointer: retrieval receipts are retention-bounded and may be purged later.
  retrieval_receipt_id uuid,
  source_kind text not null check (length(btrim(source_kind)) > 0),
  source_id text not null check (length(btrim(source_id)) > 0),
  rank integer not null check (rank > 0),
  score double precision not null,
  selected boolean not null,
  rendered boolean not null default false,
  drop_reason text,
  outcome context_exposure_outcome,
  recorded_at timestamptz not null default now(),
  created_at timestamptz not null default now(),
  constraint context_exposures_scope_check check (
    (scope = 'global' and project_id is null)
    or (scope = 'project' and project_id is not null)
  ),
  constraint context_exposures_score_finite check (
    score not in ('NaN'::double precision, 'Infinity'::double precision, '-Infinity'::double precision)
  ),
  constraint context_exposures_rendered_selected_check check (not rendered or selected),
  constraint context_exposures_outcome_rendered_check check (outcome is null or rendered)
);

create unique index if not exists context_exposures_receipt_item_unique_idx
  on public.context_exposures(workspace_id, retrieval_receipt_id, source_kind, source_id)
  where retrieval_receipt_id is not null;

create index if not exists context_exposures_scope_recorded_idx
  on public.context_exposures(workspace_id, project_id, recorded_at desc);

create index if not exists context_exposures_receipt_idx
  on public.context_exposures(workspace_id, retrieval_receipt_id)
  where retrieval_receipt_id is not null;

alter table public.context_exposures enable row level security;

drop policy if exists "read context exposures" on public.context_exposures;
drop policy if exists "insert context exposures" on public.context_exposures;
drop policy if exists "update context exposures" on public.context_exposures;
create policy "read context exposures" on public.context_exposures
  for select using (can_read_workspace(workspace_id));
create policy "insert context exposures" on public.context_exposures
  for insert with check (can_write_workspace(workspace_id));
create policy "update context exposures" on public.context_exposures
  for update using (can_write_workspace(workspace_id)) with check (can_write_workspace(workspace_id));

create or replace function public.guard_context_exposure_mutation()
returns trigger
language plpgsql
set search_path = public
as $$
begin
  if to_jsonb(new) = to_jsonb(old) then
    return new;
  end if;

  if (to_jsonb(new) - 'workspace_id' - 'project_id')
     = (to_jsonb(old) - 'workspace_id' - 'project_id')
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

  if (to_jsonb(new) - 'rendered' - 'outcome') <> (to_jsonb(old) - 'rendered' - 'outcome') then
    raise exception using errcode = '23514', message = 'context exposure decision evidence is immutable';
  end if;

  if old.rendered and not new.rendered then
    raise exception using errcode = '23514', message = 'context exposure rendered state cannot be reverted';
  end if;
  if old.outcome is not null and coalesce(new.outcome::text, '') <> old.outcome::text then
    raise exception using errcode = '23514', message = 'context exposure outcome cannot be rewritten';
  end if;
  if new.rendered and not new.selected then
    raise exception using errcode = '23514', message = 'context exposure cannot be rendered unless selected';
  end if;
  if new.outcome is not null and not new.rendered then
    raise exception using errcode = '23514', message = 'context exposure outcome requires rendered evidence';
  end if;
  return new;
end;
$$;

create or replace function public.forbid_context_exposure_delete()
returns trigger
language plpgsql
set search_path = public
as $$
begin
  raise exception using errcode = '23514', message = 'context exposures cannot be deleted';
end;
$$;

drop trigger if exists context_exposures_update_guard on public.context_exposures;
create trigger context_exposures_update_guard
  before update on public.context_exposures
  for each row execute function public.guard_context_exposure_mutation();

drop trigger if exists context_exposures_delete_guard on public.context_exposures;
create trigger context_exposures_delete_guard
  before delete on public.context_exposures
  for each row execute function public.forbid_context_exposure_delete();

drop trigger if exists context_exposures_truncate_guard on public.context_exposures;
create trigger context_exposures_truncate_guard
  before truncate on public.context_exposures
  for each statement execute function public.forbid_context_exposure_delete();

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
    'workspace_setup_progress',
    'health_score_snapshots',
    'bench_latency_spans',
    'tool_invocation_sagas'
  ]::text[];
$$;

revoke execute on function public.agent_enrollment_rehome_tables() from public, anon, authenticated;
grant execute on function public.agent_enrollment_rehome_tables() to service_role;
