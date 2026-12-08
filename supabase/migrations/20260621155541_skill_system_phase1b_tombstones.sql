create table if not exists public.skill_tombstones (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references public.workspaces(id) on delete cascade,
  project_id uuid references public.projects(id) on delete cascade,
  owner_id uuid not null,
  scope public.resource_scope not null default 'project',
  slug text not null,
  canonical_key text not null,
  archived_skill_id uuid not null references public.skill_candidates(id) on delete restrict,
  superseded_by_skill_id uuid references public.skill_candidates(id) on delete restrict,
  body_sha text,
  cause text not null check (cause in ('unused', 'low-effectiveness', 'superseded', 'manual')),
  reason text not null default '',
  archived_at timestamptz not null default now(),
  source_receipt_ids uuid[] not null default '{}'::uuid[],
  created_at timestamptz not null default now(),
  constraint skill_tombstones_scope_check check (
    (scope = 'global' and project_id is null)
    or (scope = 'project' and project_id is not null)
  ),
  constraint skill_tombstones_supersession_check check (
    (cause = 'superseded') = (superseded_by_skill_id is not null)
  ),
  constraint skill_tombstones_no_self_supersede check (
    superseded_by_skill_id is null or superseded_by_skill_id <> archived_skill_id
  )
);

create index if not exists skill_tombstones_workspace_slug_idx
  on public.skill_tombstones(workspace_id, project_id, slug, archived_at desc);

create index if not exists skill_tombstones_archived_skill_idx
  on public.skill_tombstones(workspace_id, archived_skill_id, archived_at desc);

create unique index if not exists skill_tombstones_project_body_unique_idx
  on public.skill_tombstones(workspace_id, project_id, slug, body_sha)
  where project_id is not null and body_sha is not null;

create unique index if not exists skill_tombstones_global_body_unique_idx
  on public.skill_tombstones(workspace_id, slug, body_sha)
  where project_id is null and body_sha is not null;

alter table public.skill_tombstones enable row level security;
drop policy if exists "read skill tombstones" on public.skill_tombstones;
drop policy if exists "insert skill tombstones" on public.skill_tombstones;
create policy "read skill tombstones"
on public.skill_tombstones
for select
using (public.can_read_skill_resource(workspace_id, archived_skill_id::text, project_id));

create policy "insert skill tombstones"
on public.skill_tombstones
for insert
with check (public.can_write_workspace(workspace_id));

create or replace function public.assert_skill_tombstone_worm()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  if tg_op = 'UPDATE' then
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

    raise exception 'skill_tombstones rows are append-only (only claim_agent re-home may update)'
      using errcode = '23514';
  end if;

  if tg_op = 'DELETE' then
    raise exception 'skill_tombstones rows are append-only and cannot be deleted'
      using errcode = '23514';
  end if;

  if tg_op = 'TRUNCATE' then
    raise exception 'skill_tombstones rows are append-only and cannot be truncated'
      using errcode = '23514';
  end if;

  return coalesce(new, old);
end;
$$;

revoke execute on function public.assert_skill_tombstone_worm() from public, anon, authenticated;

drop trigger if exists skill_tombstones_worm_update_guard on public.skill_tombstones;
create trigger skill_tombstones_worm_update_guard
before update
on public.skill_tombstones
for each row
execute function public.assert_skill_tombstone_worm();

drop trigger if exists skill_tombstones_worm_delete_guard on public.skill_tombstones;
create trigger skill_tombstones_worm_delete_guard
before delete
on public.skill_tombstones
for each row
execute function public.assert_skill_tombstone_worm();

drop trigger if exists skill_tombstones_worm_truncate_guard on public.skill_tombstones;
create trigger skill_tombstones_worm_truncate_guard
before truncate
on public.skill_tombstones
for each statement
execute function public.assert_skill_tombstone_worm();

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
    'owner_elevation_grants',
    'seat_templates',
    'bench_traces',
    'bench_experiment_events',
    'workspace_tuning_overrides',
    'scratchpad_notes',
    'workspace_setup_progress',
    'bench_latency_spans',
    'tool_invocation_sagas'
  ]::text[];
$$;

revoke execute on function public.agent_enrollment_rehome_tables() from public, anon;
grant execute on function public.agent_enrollment_rehome_tables() to authenticated, service_role;
