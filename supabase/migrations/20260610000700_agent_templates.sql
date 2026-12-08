-- Batch 20: Serai agent templates are reusable agent SETUPS — a pure aggregate of
-- references plus inline sub-manifests (soul, goal, policy, recipes, connections,
-- schedules, harness). A template never executes; the installer walks the existing
-- store orchestrators in dependency order at apply time. Manifest type:
-- AgentTemplateManifest (serai.template.v1) in packages/core/src/types/entities.ts.

alter type resource_version_kind add value if not exists 'agent_template';

create type agent_template_status as enum ('draft', 'published', 'archived');
create type agent_template_version_status as enum ('draft', 'published');
create type agent_template_install_status as enum ('installed', 'pending_activation', 'failed', 'uninstalled');

create table agent_templates (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references workspaces(id) on delete cascade,
  project_id uuid references projects(id) on delete cascade,
  owner_id uuid not null,
  scope resource_scope not null default 'project',
  slug text not null,
  display_name text not null,
  description text not null,
  status agent_template_status not null default 'draft',
  current_version_id uuid,
  manifest jsonb not null default '{}'::jsonb,
  created_by uuid references agent_identities(id) on delete set null,
  receipt_id uuid references tool_call_receipts(id) on delete set null,
  metadata jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  published_at timestamptz,
  archived_at timestamptz,
  constraint agent_templates_scope_check check (
    (scope = 'global' and project_id is null)
    or (scope = 'project' and project_id is not null)
  )
);

create unique index agent_templates_slug_scope_idx
  on agent_templates(workspace_id, coalesce(project_id, '00000000-0000-0000-0000-000000000000'::uuid), slug);

create table agent_template_versions (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references workspaces(id) on delete cascade,
  project_id uuid references projects(id) on delete cascade,
  owner_id uuid not null,
  scope resource_scope not null default 'project',
  template_id uuid not null references agent_templates(id) on delete cascade,
  version_number integer not null check (version_number > 0),
  status agent_template_version_status not null default 'draft',
  manifest_hash text not null,
  manifest jsonb not null,
  source_format text not null default 'object' check (source_format in ('json', 'yaml', 'object')),
  source_receipt_id uuid references tool_call_receipts(id) on delete set null,
  created_by uuid references agent_identities(id) on delete set null,
  created_at timestamptz not null default now(),
  published_at timestamptz,
  constraint agent_template_versions_scope_check check (
    (scope = 'global' and project_id is null)
    or (scope = 'project' and project_id is not null)
  )
);

create unique index agent_template_versions_number_idx
  on agent_template_versions(template_id, version_number);

alter table agent_templates
  add constraint agent_templates_current_version_fk
  foreign key (current_version_id) references agent_template_versions(id) on delete set null;

create table agent_template_installs (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references workspaces(id) on delete cascade,
  project_id uuid references projects(id) on delete cascade,
  owner_id uuid not null,
  scope resource_scope not null default 'project',
  template_id uuid not null references agent_templates(id) on delete cascade,
  template_version_id uuid not null references agent_template_versions(id) on delete restrict,
  status agent_template_install_status not null,
  actor_id uuid references agent_identities(id) on delete set null,
  surface agent_surface not null,
  resolved_resources jsonb not null default '{}'::jsonb,
  pending_credentials jsonb not null default '[]'::jsonb,
  receipt_id uuid references tool_call_receipts(id) on delete set null,
  metadata jsonb not null default '{}'::jsonb,
  installed_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint agent_template_installs_scope_check check (
    (scope = 'global' and project_id is null)
    or (scope = 'project' and project_id is not null)
  )
);

create index agent_template_installs_template_idx
  on agent_template_installs(template_id);

alter table agent_templates enable row level security;
alter table agent_template_versions enable row level security;
alter table agent_template_installs enable row level security;

create policy "read agent templates" on agent_templates for select using (can_read_workspace(workspace_id));
create policy "write agent templates" on agent_templates for all using (can_write_workspace(workspace_id)) with check (can_write_workspace(workspace_id));
create policy "read agent template versions" on agent_template_versions for select using (can_read_workspace(workspace_id));
create policy "write agent template versions" on agent_template_versions for all using (can_write_workspace(workspace_id)) with check (can_write_workspace(workspace_id));
create policy "read agent template installs" on agent_template_installs for select using (can_read_workspace(workspace_id));
create policy "write agent template installs" on agent_template_installs for all using (can_write_workspace(workspace_id)) with check (can_write_workspace(workspace_id));

-- ---- enrollment rehome registry ---------------------------------------------
-- claim_agent / preview_agent_enrollment move every workspace-scoped row out of a
-- provisional holding-pen workspace before deleting it; a workspace-scoped table absent
-- from agent_enrollment_rehome_tables() silently loses its rows on claim. Replace the
-- registry with the latest array (20260610000600) plus the three agent_templates tables
-- (beside the recipe tables, their authoring sibling). Mirrors REHOME_COLLECTIONS in
-- agent-enrollment.ts; the agent-enrollment-rehome-contract test pins both sides.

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
    'skills_embeddings',
    'tools_embeddings',
    'encryption_key_records',
    'encrypted_payloads',
    'resource_versions',
    'checkpoints',
    'checkpoint_items',
    'audit_events',
    'agent_handoffs',
    'resource_crews',
    'resource_crew_members',
    'resource_scope_bindings',
    'resource_share_grants',
    'resource_promotions',
    'resource_contributors',
    'workflow_live_items',
    'war_room_events'
  ]::text[];
$$;

revoke execute on function public.agent_enrollment_rehome_tables() from public, anon;
grant execute on function public.agent_enrollment_rehome_tables() to authenticated, service_role;
