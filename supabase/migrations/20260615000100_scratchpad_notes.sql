-- Agent scratchpad. While an agent uses the hub it can jot a durable, internal note
-- about friction it hit or an improvement it would like — the dogfood signal we mine
-- later to fix the hub. Operational/mutable (status flips open→triaged→resolved):
-- upsert-in-place with updated_at, modelled on coach_suppressions, NOT append-only.
--
-- surface + runtime_family record WHERE the note came from (the harness/platform the
-- agent ran on, and the agent-type bucket) so the operator can slice friction by where
-- it actually happened. Scope stays global|project; created_by is the actor that logged
-- it. The whole feature is env-gated in app code (SERAI_SCRATCHPAD_ENABLED) — the table
-- just stores whatever the gated write paths persist.

create table if not exists scratchpad_notes (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references workspaces(id) on delete cascade,
  project_id uuid references projects(id) on delete cascade,
  owner_id uuid not null,
  scope resource_scope not null default 'project',
  created_by uuid not null,
  surface text not null,
  runtime_family text not null,
  agent_label text,
  session_id text,
  kind text not null default 'friction' check (kind in ('friction', 'bug', 'improvement', 'idea', 'praise')),
  area text,
  severity text check (severity in ('low', 'medium', 'high')),
  status text not null default 'open' check (status in ('open', 'triaged', 'resolved', 'wontfix')),
  title text not null,
  body text not null,
  source_receipt_ids uuid[] not null default '{}'::uuid[],
  metadata jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint scratchpad_notes_scope_check check (
    (scope = 'global' and project_id is null)
    or (scope = 'project' and project_id is not null)
  )
);

comment on table scratchpad_notes is
  'Internal agent scratchpad: durable friction/improvement notes logged while using the hub. surface + runtime_family capture the harness/platform + agent-type the note came from.';

-- Triage-window read: newest-first within a workspace, optionally narrowed by status.
create index if not exists scratchpad_notes_workspace_idx
  on scratchpad_notes(workspace_id, status, updated_at desc);
-- Slice friction by where it happened.
create index if not exists scratchpad_notes_workspace_surface_idx
  on scratchpad_notes(workspace_id, surface, updated_at desc);

create or replace function set_scratchpad_notes_updated_at()
returns trigger language plpgsql as $$
begin
  new.updated_at = now();
  return new;
end;
$$;

drop trigger if exists scratchpad_notes_set_updated_at on scratchpad_notes;
create trigger scratchpad_notes_set_updated_at
before update on scratchpad_notes
for each row execute function set_scratchpad_notes_updated_at();

alter table scratchpad_notes enable row level security;

drop policy if exists "read scratchpad notes" on scratchpad_notes;
drop policy if exists "write scratchpad notes" on scratchpad_notes;
create policy "read scratchpad notes" on scratchpad_notes
  for select using (can_read_workspace(workspace_id));
create policy "write scratchpad notes" on scratchpad_notes
  for all using (can_write_workspace(workspace_id)) with check (can_write_workspace(workspace_id));

-- Re-home scratchpad notes on agent claim: a provisional agent's onboarding-friction
-- notes are durable dogfood signal that should follow it into the claimed workspace,
-- not be cascade-deleted with the throwaway pen. Re-publish the registry wholesale
-- (per the 20260613000200 pattern) with 'scratchpad_notes' appended.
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
    'scratchpad_notes'
  ]::text[];
$$;

revoke execute on function public.agent_enrollment_rehome_tables() from public, anon;
grant execute on function public.agent_enrollment_rehome_tables() to authenticated, service_role;
