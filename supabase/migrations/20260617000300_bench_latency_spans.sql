create table if not exists bench_latency_spans (
  id uuid primary key,
  trace_id uuid not null,
  parent_span_id uuid,
  at timestamptz not null,
  workspace_id uuid not null references workspaces(id) on delete cascade,
  project_id uuid references projects(id) on delete cascade,
  actor_id uuid references agent_identities(id) on delete set null,
  surface text,
  session_ref text,
  request_id text,
  unit_kind text not null,
  unit_name text not null,
  start_offset_ms double precision not null default 0,
  duration_ms double precision not null default 0,
  status text not null default 'ok',
  sample_rate double precision not null default 1,
  code_version text not null,
  metadata jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now()
);

comment on table bench_latency_spans is
  'Sampled per-request latency spans for benchmark and optimization work. Kept separate beside replayable bench_traces so observability volume does not pollute decision replay.';

create index if not exists bench_latency_spans_workspace_at_idx
  on bench_latency_spans(workspace_id, at desc);

create index if not exists bench_latency_spans_workspace_session_ref_idx
  on bench_latency_spans(workspace_id, session_ref);

create index if not exists bench_latency_spans_trace_idx
  on bench_latency_spans(trace_id, start_offset_ms asc);

create index if not exists bench_latency_spans_workspace_unit_at_idx
  on bench_latency_spans(workspace_id, unit_kind, unit_name, at desc);

alter table bench_latency_spans enable row level security;

drop policy if exists "read bench latency spans" on bench_latency_spans;
drop policy if exists "write bench latency spans" on bench_latency_spans;
create policy "read bench latency spans" on bench_latency_spans for select using (can_read_workspace(workspace_id));
create policy "write bench latency spans" on bench_latency_spans for all using (can_write_workspace(workspace_id)) with check (can_write_workspace(workspace_id));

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
    'bench_latency_spans'
  ]::text[];
$$;

revoke execute on function public.agent_enrollment_rehome_tables() from public, anon;
grant execute on function public.agent_enrollment_rehome_tables() to authenticated, service_role;
