-- R01-wire — durable transactional-outbox / saga for one governed tool invocation.
--
-- One row backs the side-effect → final-receipt → approval-consume unit. The orchestrator writes
-- the row BEFORE the external side effect runs (state pending_effect), marks it effect_observed
-- after the executor returns, and finalizes it (final receipt appended + approval consumed exactly
-- once) around the existing final-receipt path. A crash at any seam leaves a recoverable row that
-- recoverOutbox() reconciles to a terminal state idempotently.
--
-- Operational/mutable (the state walks pending_effect → effect_observed → finalized/compensated/
-- needs_manual): upsert-in-place on the id with updated_at, modelled on tool_invocation_attempts +
-- scratchpad_notes (which also flips status in place), NOT append-only. Workspace-scoped, RLS, with
-- a narrow UPDATE policy because the state legitimately advances after insert. FKs to the final
-- receipt and the consumed approval are `on delete set null` so saga bookkeeping never blocks the
-- governed write on FK timing.

create table if not exists tool_invocation_sagas (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references workspaces(id) on delete cascade,
  project_id uuid references projects(id) on delete cascade,
  owner_id uuid not null,
  scope resource_scope not null default 'project',
  actor_id uuid not null references agent_identities(id) on delete cascade,
  session_id uuid references sessions(id) on delete set null,
  tool_name text not null,
  provider text not null,
  input_hash text not null,
  idempotent boolean not null default false,
  final_receipt_id uuid references tool_call_receipts(id) on delete set null,
  approval_id uuid references approval_requests(id) on delete set null,
  provider_idempotency_key text,
  provider_trace_id text,
  output_hash text,
  state text not null default 'pending_effect'
    check (state in ('pending_effect', 'effect_observed', 'finalized', 'compensated', 'needs_manual')),
  attempt_count integer not null default 1,
  last_error text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint tool_invocation_sagas_scope_check check (
    (scope = 'global' and project_id is null)
    or (scope = 'project' and project_id is not null)
  )
);

comment on table tool_invocation_sagas is
  'Durable transactional-outbox / saga for one governed tool invocation: the side-effect → final-receipt → approval-consume unit. Recoverable after a crash at any seam; reconciled to a terminal state idempotently.';

-- Recovery worker walks non-terminal rows for a workspace, newest first.
create index if not exists tool_invocation_sagas_workspace_state_idx
  on tool_invocation_sagas(workspace_id, state, updated_at desc);
-- The orchestrator confirms an effect by its pre-allocated final receipt id.
create index if not exists tool_invocation_sagas_final_receipt_idx
  on tool_invocation_sagas(final_receipt_id)
  where final_receipt_id is not null;

create or replace function set_tool_invocation_sagas_updated_at()
returns trigger language plpgsql as $$
begin
  new.updated_at = now();
  return new;
end;
$$;

drop trigger if exists tool_invocation_sagas_set_updated_at on tool_invocation_sagas;
create trigger tool_invocation_sagas_set_updated_at
before update on tool_invocation_sagas
for each row execute function set_tool_invocation_sagas_updated_at();

alter table tool_invocation_sagas enable row level security;

drop policy if exists "read tool invocation sagas" on tool_invocation_sagas;
drop policy if exists "insert tool invocation sagas" on tool_invocation_sagas;
drop policy if exists "update tool invocation sagas" on tool_invocation_sagas;
create policy "read tool invocation sagas" on tool_invocation_sagas
  for select using (can_read_workspace(workspace_id));
create policy "insert tool invocation sagas" on tool_invocation_sagas
  for insert with check (can_write_workspace(workspace_id));
-- The saga state legitimately advances after insert (pending_effect → effect_observed →
-- terminal); a narrow UPDATE policy lets the owning workspace drive those transitions. No DELETE
-- policy: rows are durable bookkeeping, pruned only by service-role teardown.
create policy "update tool invocation sagas" on tool_invocation_sagas
  for update using (can_write_workspace(workspace_id)) with check (can_write_workspace(workspace_id));

-- Re-home tool-invocation sagas on agent claim: a provisional agent's in-flight saga rows are
-- durable recovery state that must follow it into the claimed workspace, not be cascade-deleted
-- with the throwaway pen. Re-publish the registry wholesale (per the 20260613000200 pattern) with
-- 'tool_invocation_sagas' appended.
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
    'workspace_setup_progress',
    'bench_latency_spans',
    'tool_invocation_sagas'
  ]::text[];
$$;

revoke execute on function public.agent_enrollment_rehome_tables() from public, anon;
grant execute on function public.agent_enrollment_rehome_tables() to authenticated, service_role;
