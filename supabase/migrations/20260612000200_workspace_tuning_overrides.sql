create table if not exists workspace_tuning_overrides (
  id uuid primary key,
  workspace_id uuid not null references workspaces(id) on delete cascade,
  project_id uuid references projects(id) on delete cascade,
  revision integer not null check (revision > 0),
  values jsonb not null default '{}'::jsonb,
  status text not null check (status in ('proposed', 'active', 'superseded', 'rejected')),
  proposed_by uuid not null references agent_identities(id) on delete restrict,
  approval_id uuid references approval_requests(id) on delete set null,
  proposal_receipt_id uuid references tool_call_receipts(id) on delete set null,
  activation_receipt_id uuid references tool_call_receipts(id) on delete set null,
  resource_version_id uuid references resource_versions(id) on delete set null,
  proposed_at timestamptz not null default now(),
  activated_at timestamptz,
  superseded_at timestamptz,
  superseded_by_id uuid references workspace_tuning_overrides(id) on delete set null,
  rejected_at timestamptz,
  reason text,
  governance_knobs text[] not null default '{}',
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (workspace_id, revision)
);

comment on table workspace_tuning_overrides is
  'Governed HubTuning workspace override ledger. Writes are proposed, approved, activated, and versioned; values are validated by the application write gate.';

create unique index if not exists workspace_tuning_overrides_one_active_idx
  on workspace_tuning_overrides(workspace_id)
  where status = 'active';

create index if not exists workspace_tuning_overrides_workspace_status_revision_idx
  on workspace_tuning_overrides(workspace_id, status, revision desc);

create index if not exists workspace_tuning_overrides_workspace_project_revision_idx
  on workspace_tuning_overrides(workspace_id, project_id, revision desc);

create or replace function set_workspace_tuning_overrides_updated_at()
returns trigger
language plpgsql
as $$
begin
  new.updated_at = now();
  return new;
end;
$$;

drop trigger if exists workspace_tuning_overrides_set_updated_at on workspace_tuning_overrides;

create trigger workspace_tuning_overrides_set_updated_at
before update on workspace_tuning_overrides
for each row execute function set_workspace_tuning_overrides_updated_at();

alter table workspace_tuning_overrides enable row level security;

drop policy if exists "read workspace tuning overrides" on workspace_tuning_overrides;

drop policy if exists "write workspace tuning overrides" on workspace_tuning_overrides;

create policy "read workspace tuning overrides" on workspace_tuning_overrides for select using (can_read_workspace(workspace_id));

create policy "write workspace tuning overrides" on workspace_tuning_overrides for all using (can_write_workspace(workspace_id)) with check (can_write_workspace(workspace_id));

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
    'tool_call_receipts',
    'memories',
    'memory_provider_connections',
    'memory_offload_candidates',
    'facts',
    'skill_candidates',
    'skill_usage_records',
    'skill_sync_state',
    'skill_improvements',
    'skill_forge_observations',
    'skill_forge_clusters',
    'skill_forge_feedback',
    'coach_suppressions',
    'tool_enrichment_feedback',
    'tool_trust_presets',
    'soul_profiles',
    'soul_events',
    'seat_profiles',
    'seat_profile_events',
    'agent_registrations',
    'harness_profiles',
    'hook_events',
    'policy_decision_events',
    'retrieval_receipts',
    'retrieval_usage_records',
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
    'workspace_tuning_overrides'
  ]::text[];
$$;

revoke execute on function public.agent_enrollment_rehome_tables() from public, anon;

grant execute on function public.agent_enrollment_rehome_tables() to authenticated, service_role;
