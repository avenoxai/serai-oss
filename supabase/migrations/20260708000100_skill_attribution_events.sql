do $$ begin
  create type skill_attribution_event_kind as enum ('offer', 'load', 'application', 'verified_outcome', 'attribution');
exception when duplicate_object then null;
end $$;

do $$ begin
  create type skill_attribution_evidence_class as enum ('self_report', 'hook_observed_load', 'environment_receipt', 'user_acceptance', 'approval_resolution', 'counterfactual_eval', 'delegated_verifier');
exception when duplicate_object then null;
end $$;

do $$ begin
  create type skill_attribution_source_kind as enum ('context_frame', 'hook_event', 'skill_read', 'hub_use_skill', 'tool_receipt', 'approval', 'delegation', 'self_report', 'manual');
exception when duplicate_object then null;
end $$;

do $$ begin
  create type skill_attribution_polarity as enum ('positive', 'neutral', 'negative');
exception when duplicate_object then null;
end $$;

alter table public.skill_candidates
  add column if not exists canonical_key text;

update public.skill_candidates
set canonical_key = concat(
  workspace_id::text,
  ':',
  coalesce(project_id::text, 'global'),
  ':',
  trim(both '-' from regexp_replace(lower(trim(name)), '[^a-z0-9]+', '-', 'g'))
)
where canonical_key is null;

alter table public.skill_candidates
  alter column canonical_key set not null;

create index if not exists skill_candidates_canonical_key_idx
  on public.skill_candidates(workspace_id, canonical_key)
  where status not in ('archived', 'deprecated');

create table if not exists public.skill_attribution_events (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references public.workspaces(id) on delete cascade,
  project_id uuid references public.projects(id) on delete cascade,
  owner_id uuid not null,
  scope resource_scope not null default 'project',
  skill_id uuid not null references public.skill_candidates(id) on delete cascade,
  event_kind skill_attribution_event_kind not null,
  evidence_class skill_attribution_evidence_class not null,
  source_kind skill_attribution_source_kind not null,
  polarity skill_attribution_polarity not null,
  confidence numeric(5,4) not null default 1 check (confidence >= 0 and confidence <= 1),
  receipt_ids uuid[] not null default '{}'::uuid[],
  session_id uuid references public.sessions(id) on delete set null,
  run_id uuid references public.runs(id) on delete set null,
  context_snapshot_id text,
  context_render_id text,
  source_event_id uuid references public.run_events(id) on delete set null,
  source_hash text not null,
  metadata jsonb not null default '{}'::jsonb,
  occurred_at timestamptz not null default now(),
  created_at timestamptz not null default now(),
  constraint skill_attribution_events_scope_check check (
    (scope = 'global' and project_id is null)
    or (scope = 'project' and project_id is not null)
  ),
  constraint skill_attribution_events_metadata_object check (jsonb_typeof(metadata) = 'object')
);

create unique index if not exists skill_attribution_events_source_hash_unique_idx
  on public.skill_attribution_events(workspace_id, source_hash);

create index if not exists skill_attribution_events_skill_occurred_idx
  on public.skill_attribution_events(workspace_id, skill_id, occurred_at desc);

create index if not exists skill_attribution_events_session_idx
  on public.skill_attribution_events(workspace_id, session_id, occurred_at desc)
  where session_id is not null;

create index if not exists skill_attribution_events_kind_idx
  on public.skill_attribution_events(workspace_id, event_kind, evidence_class, polarity, occurred_at desc);

alter table public.skill_attribution_events enable row level security;

drop policy if exists "read skill attribution events" on public.skill_attribution_events;
drop policy if exists "write skill attribution events" on public.skill_attribution_events;
create policy "read skill attribution events" on public.skill_attribution_events for select using (can_read_workspace(workspace_id));
create policy "write skill attribution events" on public.skill_attribution_events for insert with check (can_write_workspace(workspace_id));

create or replace function public.forbid_skill_attribution_event_mutation()
returns trigger
language plpgsql
set search_path = public
as $$
begin
  raise exception 'skill_attribution_events are append-only and cannot be updated';
end;
$$;

create or replace function public.forbid_skill_attribution_event_delete()
returns trigger
language plpgsql
set search_path = public
as $$
begin
  raise exception 'skill_attribution_events are append-only and cannot be deleted';
end;
$$;

drop trigger if exists skill_attribution_events_update_guard on public.skill_attribution_events;
create trigger skill_attribution_events_update_guard
  before update on public.skill_attribution_events
  for each row execute function public.forbid_skill_attribution_event_mutation();

drop trigger if exists skill_attribution_events_delete_guard on public.skill_attribution_events;
create trigger skill_attribution_events_delete_guard
  before delete on public.skill_attribution_events
  for each row execute function public.forbid_skill_attribution_event_delete();

drop trigger if exists skill_attribution_events_truncate_guard on public.skill_attribution_events;
create trigger skill_attribution_events_truncate_guard
  before truncate on public.skill_attribution_events
  for each statement execute function public.forbid_skill_attribution_event_delete();

-- Keep provisional-agent rehome coverage aligned with the new workspace-scoped attribution ledger.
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
