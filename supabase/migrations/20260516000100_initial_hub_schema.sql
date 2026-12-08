create extension if not exists "pgcrypto";
create extension if not exists "vector";

create type agent_surface as enum (
  'mcp',
  'cli',
  'skill',
  'web',
  'codex',
  'claude-code',
  'chatgpt-desktop',
  'claude-desktop',
  'cursor',
  'hermes',
  'openclaw'
);

create type agent_runtime_family as enum ('coding-agent', 'desktop-agent', 'automation-runtime', 'ide-agent', 'generic-agent');
create type agent_connection_mode as enum ('cli', 'mcp', 'skill', 'webhook', 'hybrid');
create type risk_level as enum ('read', 'write', 'external', 'destructive');
create type approval_status as enum ('pending', 'approved', 'rejected', 'expired');
create type receipt_status as enum ('planned', 'blocked', 'executed', 'failed');
create type integration_provider as enum ('composio', 'mcp', 'native', 'manual');
create type skill_status as enum ('candidate', 'draft', 'testing', 'approved', 'active', 'deprecated', 'archived');
create type skill_origin as enum ('human', 'agent', 'background-review', 'imported');
create type context_source_type as enum ('obsidian-vault', 'markdown-folder', 'git-repo', 'mcp-resource', 'manual-upload');
create type resource_scope as enum ('global', 'project');
create type seat_role as enum ('owner', 'admin', 'editor', 'operator', 'viewer');
create type member_status as enum ('invited', 'active', 'disabled');
create type permission_level as enum ('read', 'write', 'admin');
create type hook_event_name as enum ('SessionStart', 'UserPromptSubmit', 'PreToolUse', 'PostToolUse', 'Stop');
create type hook_decision as enum ('allow', 'block', 'needs_approval', 'record');
create type agent_presence_status as enum ('online', 'idle', 'offline');
create type encryption_key_scope as enum ('workspace', 'project', 'context-source', 'credential');
create type encryption_provider as enum ('supabase-vault', 'external-kms', 'local-dev');
create type encryption_status as enum ('active', 'rotating', 'revoked', 'disabled');
create type sensitivity_level as enum ('public', 'internal', 'sensitive', 'secret');
create type resource_version_kind as enum (
  'memory',
  'fact',
  'skill',
  'context-source',
  'mcp-connection',
  'integration',
  'tool',
  'workflow-state',
  'harness-profile',
  'agent-identity',
  'document'
);
create type resource_version_operation as enum ('create', 'update', 'deprecate', 'archive', 'restore', 'delete');
create type resource_version_status as enum ('active', 'superseded', 'checkpointed', 'rolled-back');
create type checkpoint_status as enum ('open', 'sealed', 'rolled-back');

create table workspaces (
  id uuid primary key default gen_random_uuid(),
  owner_id uuid not null,
  slug text not null,
  name text not null,
  created_at timestamptz not null default now(),
  unique (owner_id, slug)
);

create table workspace_members (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references workspaces(id) on delete cascade,
  user_id uuid not null,
  role seat_role not null default 'viewer',
  status member_status not null default 'invited',
  invited_by uuid,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (workspace_id, user_id)
);

create table projects (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references workspaces(id) on delete cascade,
  owner_id uuid not null,
  slug text not null,
  name text not null,
  created_at timestamptz not null default now(),
  unique (workspace_id, slug)
);

create table resource_permissions (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references workspaces(id) on delete cascade,
  project_id uuid references projects(id) on delete cascade,
  resource_type text not null,
  resource_id uuid not null,
  user_id uuid not null,
  permission permission_level not null default 'read',
  granted_by uuid not null,
  created_at timestamptz not null default now(),
  unique (workspace_id, resource_type, resource_id, user_id)
);

create table agent_identities (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references workspaces(id) on delete cascade,
  project_id uuid references projects(id) on delete cascade,
  owner_id uuid not null,
  scope resource_scope not null default 'project',
  surface agent_surface not null,
  label text not null,
  runtime_family agent_runtime_family not null default 'generic-agent',
  connection_mode agent_connection_mode not null default 'cli',
  capabilities text[] not null default array['context-read', 'tool-routing', 'receipt-write', 'approval-request'],
  display_name text not null,
  external_subject text,
  metadata jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now(),
  constraint agent_identities_scope_check check (
    (scope = 'global' and project_id is null)
    or (scope = 'project' and project_id is not null)
  )
);

create table sessions (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references workspaces(id) on delete cascade,
  project_id uuid references projects(id) on delete cascade,
  owner_id uuid not null,
  scope resource_scope not null default 'project',
  agent_id uuid not null references agent_identities(id) on delete cascade,
  title text,
  state jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint sessions_scope_check check (
    (scope = 'global' and project_id is null)
    or (scope = 'project' and project_id is not null)
  )
);

create table agent_harness_profiles (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references workspaces(id) on delete cascade,
  project_id uuid references projects(id) on delete cascade,
  owner_id uuid not null,
  scope resource_scope not null default 'project',
  surface text not null default 'all',
  enabled boolean not null default true,
  events hook_event_name[] not null default array['SessionStart', 'UserPromptSubmit', 'PreToolUse', 'PostToolUse', 'Stop']::hook_event_name[],
  rules jsonb not null default '{
    "requireHubForTools": true,
    "requireReceipts": true,
    "blockRawCredentials": true,
    "skillEveryNToolCalls": 8
  }'::jsonb,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint agent_harness_profiles_scope_check check (
    (scope = 'global' and project_id is null)
    or (scope = 'project' and project_id is not null)
  ),
  constraint agent_harness_profiles_surface_check check (
    surface in ('all', 'mcp', 'cli', 'skill', 'web', 'codex', 'claude-code', 'chatgpt-desktop', 'claude-desktop', 'cursor', 'hermes', 'openclaw')
  )
);

create table mcp_connections (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references workspaces(id) on delete cascade,
  project_id uuid references projects(id) on delete cascade,
  owner_id uuid not null,
  scope resource_scope not null default 'project',
  name text not null,
  transport text not null,
  endpoint text,
  credential_ref text,
  enabled boolean not null default true,
  created_at timestamptz not null default now(),
  constraint mcp_connections_scope_check check (
    (scope = 'global' and project_id is null)
    or (scope = 'project' and project_id is not null)
  )
);

create table integration_connections (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references workspaces(id) on delete cascade,
  project_id uuid references projects(id) on delete cascade,
  owner_id uuid not null,
  scope resource_scope not null default 'project',
  provider integration_provider not null,
  app_slug text not null,
  display_name text not null,
  provider_account_id text,
  provider_connection_id text,
  status text not null default 'connected',
  credential_ref text,
  metadata jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint integration_connections_scope_check check (
    (scope = 'global' and project_id is null)
    or (scope = 'project' and project_id is not null)
  )
);

create table tool_catalog_entries (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references workspaces(id) on delete cascade,
  project_id uuid references projects(id) on delete cascade,
  owner_id uuid not null,
  scope resource_scope not null default 'project',
  connection_id uuid references mcp_connections(id) on delete set null,
  integration_connection_id uuid references integration_connections(id) on delete set null,
  provider integration_provider not null default 'native',
  provider_tool_slug text,
  namespace text not null,
  name text not null,
  description text not null default '',
  risk risk_level not null default 'read',
  requires_approval boolean not null default false,
  input_schema jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now(),
  constraint tool_catalog_entries_scope_check check (
    (scope = 'global' and project_id is null)
    or (scope = 'project' and project_id is not null)
  )
);

create table context_sources (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references workspaces(id) on delete cascade,
  project_id uuid references projects(id) on delete cascade,
  owner_id uuid not null,
  scope resource_scope not null default 'project',
  source_type context_source_type not null,
  name text not null,
  root_uri text not null,
  alias text,
  launch_command text,
  include_globs text[] not null default array['**/*.md'],
  exclude_globs text[] not null default array['**/.git/**', '**/.obsidian/**', '**/node_modules/**'],
  index_strategy text not null default 'watch',
  enabled boolean not null default true,
  metadata jsonb not null default '{}'::jsonb,
  last_indexed_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint context_sources_scope_check check (
    (scope = 'global' and project_id is null)
    or (scope = 'project' and project_id is not null)
  )
);

create table encryption_key_records (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references workspaces(id) on delete cascade,
  project_id uuid references projects(id) on delete cascade,
  owner_id uuid not null,
  scope resource_scope not null default 'project',
  key_scope encryption_key_scope not null,
  provider encryption_provider not null default 'supabase-vault',
  key_ref text not null,
  algorithm text not null default 'aes-256-gcm',
  status encryption_status not null default 'active',
  version integer not null default 1,
  created_at timestamptz not null default now(),
  rotated_at timestamptz,
  constraint encryption_key_records_scope_check check (
    (scope = 'global' and project_id is null)
    or (scope = 'project' and project_id is not null)
  ),
  constraint encryption_key_records_algorithm_check check (algorithm = 'aes-256-gcm')
);

create table encrypted_payloads (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references workspaces(id) on delete cascade,
  project_id uuid references projects(id) on delete cascade,
  owner_id uuid not null,
  scope resource_scope not null default 'project',
  resource_type text not null,
  resource_id uuid,
  sensitivity sensitivity_level not null default 'sensitive',
  key_id uuid not null references encryption_key_records(id) on delete restrict,
  algorithm text not null default 'aes-256-gcm',
  nonce text not null,
  ciphertext text not null,
  auth_tag text not null,
  aad jsonb not null default '{}'::jsonb,
  content_hash text not null,
  created_at timestamptz not null default now(),
  constraint encrypted_payloads_scope_check check (
    (scope = 'global' and project_id is null)
    or (scope = 'project' and project_id is not null)
  ),
  constraint encrypted_payloads_algorithm_check check (algorithm = 'aes-256-gcm')
);

create table approval_requests (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references workspaces(id) on delete cascade,
  project_id uuid references projects(id) on delete cascade,
  owner_id uuid not null,
  scope resource_scope not null default 'project',
  actor_id uuid not null references agent_identities(id) on delete cascade,
  tool_name text not null,
  reason text not null,
  risk risk_level not null,
  status approval_status not null default 'pending',
  requested_at timestamptz not null default now(),
  decided_at timestamptz,
  expires_at timestamptz,
  decision_note text,
  constraint approval_requests_scope_check check (
    (scope = 'global' and project_id is null)
    or (scope = 'project' and project_id is not null)
  )
);

create table tool_call_receipts (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references workspaces(id) on delete cascade,
  project_id uuid references projects(id) on delete cascade,
  owner_id uuid not null,
  scope resource_scope not null default 'project',
  actor_id uuid not null references agent_identities(id) on delete cascade,
  session_id uuid references sessions(id) on delete set null,
  approval_id uuid references approval_requests(id) on delete set null,
  tool_name text not null,
  risk risk_level not null,
  input_hash text not null,
  output_hash text,
  status receipt_status not null,
  previous_receipt_hash text,
  receipt_hash text not null,
  metadata jsonb not null default '{}'::jsonb,
  started_at timestamptz not null default now(),
  completed_at timestamptz,
  constraint tool_call_receipts_scope_check check (
    (scope = 'global' and project_id is null)
    or (scope = 'project' and project_id is not null)
  )
);

create table hook_events (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references workspaces(id) on delete cascade,
  project_id uuid references projects(id) on delete cascade,
  owner_id uuid not null,
  scope resource_scope not null default 'project',
  actor_id uuid not null references agent_identities(id) on delete cascade,
  session_id uuid references sessions(id) on delete set null,
  event_name hook_event_name not null,
  tool_name text,
  decision hook_decision not null,
  reason text not null,
  receipt_id uuid references tool_call_receipts(id) on delete set null,
  approval_id uuid references approval_requests(id) on delete set null,
  payload_hash text,
  metadata jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now(),
  constraint hook_events_scope_check check (
    (scope = 'global' and project_id is null)
    or (scope = 'project' and project_id is not null)
  )
);

create table agent_heartbeats (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references workspaces(id) on delete cascade,
  project_id uuid references projects(id) on delete cascade,
  owner_id uuid not null,
  scope resource_scope not null default 'project',
  actor_id uuid not null references agent_identities(id) on delete cascade,
  session_id uuid references sessions(id) on delete set null,
  surface agent_surface not null,
  status agent_presence_status not null default 'online',
  connection_contract jsonb not null default '{}'::jsonb,
  metadata jsonb not null default '{}'::jsonb,
  observed_at timestamptz not null default now(),
  constraint agent_heartbeats_scope_check check (
    (scope = 'global' and project_id is null)
    or (scope = 'project' and project_id is not null)
  )
);

create table documents (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references workspaces(id) on delete cascade,
  project_id uuid references projects(id) on delete cascade,
  owner_id uuid not null,
  scope resource_scope not null default 'project',
  context_source_id uuid references context_sources(id) on delete set null,
  source_uri text not null,
  title text not null,
  content_hash text not null,
  metadata jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now(),
  constraint documents_scope_check check (
    (scope = 'global' and project_id is null)
    or (scope = 'project' and project_id is not null)
  )
);

create table document_chunks (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references workspaces(id) on delete cascade,
  project_id uuid references projects(id) on delete cascade,
  owner_id uuid not null,
  scope resource_scope not null default 'project',
  document_id uuid not null references documents(id) on delete cascade,
  chunk_index integer not null,
  content text not null,
  embedding vector(1536),
  content_hash text not null,
  created_at timestamptz not null default now(),
  unique (document_id, chunk_index),
  constraint document_chunks_scope_check check (
    (scope = 'global' and project_id is null)
    or (scope = 'project' and project_id is not null)
  )
);

create table memories (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references workspaces(id) on delete cascade,
  project_id uuid references projects(id) on delete cascade,
  owner_id uuid not null,
  scope resource_scope not null default 'project',
  namespace text not null,
  subject text not null,
  content text not null,
  source text not null,
  confidence numeric not null default 0.75,
  valid_at timestamptz,
  invalid_at timestamptz,
  metadata jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now(),
  constraint memories_scope_check check (
    (scope = 'global' and project_id is null)
    or (scope = 'project' and project_id is not null)
  )
);

create table facts (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references workspaces(id) on delete cascade,
  project_id uuid references projects(id) on delete cascade,
  owner_id uuid not null,
  scope resource_scope not null default 'project',
  entity_type text not null,
  entity_id text not null,
  predicate text not null,
  value text not null,
  source text not null default 'agent',
  confidence numeric not null default 0.75,
  source_receipt_id uuid references tool_call_receipts(id) on delete set null,
  valid_at timestamptz,
  invalid_at timestamptz,
  created_at timestamptz not null default now(),
  constraint facts_scope_check check (
    (scope = 'global' and project_id is null)
    or (scope = 'project' and project_id is not null)
  )
);

create table skill_candidates (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references workspaces(id) on delete cascade,
  project_id uuid references projects(id) on delete cascade,
  owner_id uuid not null,
  scope resource_scope not null default 'project',
  session_id uuid references sessions(id) on delete set null,
  actor_id uuid references agent_identities(id) on delete set null,
  name text not null,
  description text not null default '',
  trigger_reason text not null,
  status skill_status not null default 'candidate',
  origin skill_origin not null default 'agent',
  source_receipt_ids uuid[] not null default '{}'::uuid[],
  evidence jsonb not null default '{}'::jsonb,
  draft_manifest jsonb not null default '{}'::jsonb,
  draft_content text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint skill_candidates_scope_check check (
    (scope = 'global' and project_id is null)
    or (scope = 'project' and project_id is not null)
  )
);

create table skill_packages (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references workspaces(id) on delete cascade,
  project_id uuid references projects(id) on delete cascade,
  owner_id uuid not null,
  scope resource_scope not null default 'project',
  candidate_id uuid references skill_candidates(id) on delete set null,
  name text not null,
  version text not null,
  status skill_status not null default 'active',
  origin skill_origin not null default 'human',
  source_uri text not null,
  source_hash text not null,
  source_receipt_ids uuid[] not null default '{}'::uuid[],
  manifest jsonb not null,
  created_at timestamptz not null default now(),
  constraint skill_packages_scope_check check (
    (scope = 'global' and project_id is null)
    or (scope = 'project' and project_id is not null)
  )
);

create table resource_versions (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references workspaces(id) on delete cascade,
  project_id uuid references projects(id) on delete cascade,
  owner_id uuid not null,
  scope resource_scope not null default 'project',
  resource_kind resource_version_kind not null,
  resource_id uuid not null,
  resource_name text not null,
  version integer not null,
  operation resource_version_operation not null default 'update',
  status resource_version_status not null default 'active',
  actor_id uuid references agent_identities(id) on delete set null,
  parent_version_id uuid references resource_versions(id) on delete set null,
  source_receipt_ids uuid[] not null default '{}'::uuid[],
  content_hash text not null,
  snapshot jsonb not null,
  change_summary text not null default '',
  created_at timestamptz not null default now(),
  constraint resource_versions_scope_check check (
    (scope = 'global' and project_id is null)
    or (scope = 'project' and project_id is not null)
  ),
  unique (workspace_id, resource_kind, resource_id, version)
);

create table checkpoints (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references workspaces(id) on delete cascade,
  project_id uuid references projects(id) on delete cascade,
  owner_id uuid not null,
  scope resource_scope not null default 'project',
  name text not null,
  description text,
  actor_id uuid references agent_identities(id) on delete set null,
  status checkpoint_status not null default 'sealed',
  resource_kinds resource_version_kind[] not null default '{}'::resource_version_kind[],
  source_receipt_ids uuid[] not null default '{}'::uuid[],
  checkpoint_hash text not null,
  created_at timestamptz not null default now(),
  constraint checkpoints_scope_check check (
    (scope = 'global' and project_id is null)
    or (scope = 'project' and project_id is not null)
  )
);

create table checkpoint_items (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references workspaces(id) on delete cascade,
  project_id uuid references projects(id) on delete cascade,
  scope resource_scope not null default 'project',
  checkpoint_id uuid not null references checkpoints(id) on delete cascade,
  version_id uuid not null references resource_versions(id) on delete restrict,
  created_at timestamptz not null default now(),
  constraint checkpoint_items_scope_check check (
    (scope = 'global' and project_id is null)
    or (scope = 'project' and project_id is not null)
  ),
  unique (checkpoint_id, version_id)
);

create table audit_events (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references workspaces(id) on delete cascade,
  project_id uuid references projects(id) on delete cascade,
  owner_id uuid not null,
  scope resource_scope not null default 'project',
  event_type text not null,
  payload jsonb not null,
  previous_hash text,
  event_hash text not null,
  created_at timestamptz not null default now(),
  constraint audit_events_scope_check check (
    (scope = 'global' and project_id is null)
    or (scope = 'project' and project_id is not null)
  )
);

create unique index mcp_connections_global_name_idx on mcp_connections(workspace_id, name) where scope = 'global';
create unique index mcp_connections_project_name_idx on mcp_connections(project_id, name) where scope = 'project';
create unique index agent_harness_profiles_global_surface_idx on agent_harness_profiles(workspace_id, surface) where scope = 'global';
create unique index agent_harness_profiles_project_surface_idx on agent_harness_profiles(project_id, surface) where scope = 'project';
create unique index integration_connections_global_idx on integration_connections(workspace_id, provider, app_slug, provider_connection_id) where scope = 'global';
create unique index integration_connections_project_idx on integration_connections(project_id, provider, app_slug, provider_connection_id) where scope = 'project';
create unique index tool_catalog_entries_global_idx on tool_catalog_entries(workspace_id, namespace, name) where scope = 'global';
create unique index tool_catalog_entries_project_idx on tool_catalog_entries(project_id, namespace, name) where scope = 'project';
create unique index context_sources_global_name_idx on context_sources(workspace_id, name) where scope = 'global';
create unique index context_sources_project_name_idx on context_sources(project_id, name) where scope = 'project';
create unique index encryption_key_records_global_ref_idx on encryption_key_records(workspace_id, key_scope, key_ref) where scope = 'global';
create unique index encryption_key_records_project_ref_idx on encryption_key_records(project_id, key_scope, key_ref) where scope = 'project';
create unique index documents_global_source_idx on documents(workspace_id, source_uri, content_hash) where scope = 'global';
create unique index documents_project_source_idx on documents(project_id, source_uri, content_hash) where scope = 'project';
create unique index skill_packages_global_version_idx on skill_packages(workspace_id, name, version) where scope = 'global';
create unique index skill_packages_project_version_idx on skill_packages(project_id, name, version) where scope = 'project';

create index resource_versions_workspace_resource_idx on resource_versions(workspace_id, resource_kind, resource_id, version desc);
create index resource_versions_project_created_idx on resource_versions(project_id, created_at desc) where scope = 'project';
create index checkpoints_workspace_created_idx on checkpoints(workspace_id, created_at desc);
create index checkpoint_items_checkpoint_idx on checkpoint_items(checkpoint_id);

create index approval_requests_workspace_pending_idx on approval_requests(workspace_id, requested_at desc) where status = 'pending';
create index tool_call_receipts_workspace_started_idx on tool_call_receipts(workspace_id, started_at desc);
create index hook_events_workspace_created_idx on hook_events(workspace_id, created_at desc);
create index agent_heartbeats_actor_observed_idx on agent_heartbeats(actor_id, observed_at desc);
create index encrypted_payloads_workspace_resource_idx on encrypted_payloads(workspace_id, resource_type, resource_id);
create index memories_workspace_namespace_idx on memories(workspace_id, namespace, created_at desc);
create index facts_workspace_entity_idx on facts(workspace_id, entity_type, entity_id);
create index document_chunks_embedding_hnsw_idx on document_chunks using hnsw (embedding vector_cosine_ops);

create or replace function seat_role_rank(role seat_role)
returns integer
language sql
immutable
as $$
  select case role
    when 'owner' then 50
    when 'admin' then 40
    when 'editor' then 30
    when 'operator' then 20
    when 'viewer' then 10
    else 0
  end
$$;

create or replace function has_workspace_role(target_workspace_id uuid, minimum_role seat_role)
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select exists (
    select 1
    from workspaces
    where id = target_workspace_id
      and owner_id = auth.uid()
  )
  or exists (
    select 1
    from workspace_members
    where workspace_id = target_workspace_id
      and user_id = auth.uid()
      and status = 'active'
      and seat_role_rank(role) >= seat_role_rank(minimum_role)
  )
$$;

create or replace function can_read_workspace(target_workspace_id uuid)
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select has_workspace_role(target_workspace_id, 'viewer')
$$;

create or replace function can_write_workspace(target_workspace_id uuid)
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select has_workspace_role(target_workspace_id, 'editor')
$$;

create or replace function can_admin_workspace(target_workspace_id uuid)
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select has_workspace_role(target_workspace_id, 'admin')
$$;

alter table workspaces enable row level security;
alter table workspace_members enable row level security;
alter table projects enable row level security;
alter table resource_permissions enable row level security;
alter table agent_identities enable row level security;
alter table sessions enable row level security;
alter table agent_harness_profiles enable row level security;
alter table mcp_connections enable row level security;
alter table integration_connections enable row level security;
alter table tool_catalog_entries enable row level security;
alter table context_sources enable row level security;
alter table encryption_key_records enable row level security;
alter table encrypted_payloads enable row level security;
alter table approval_requests enable row level security;
alter table tool_call_receipts enable row level security;
alter table hook_events enable row level security;
alter table agent_heartbeats enable row level security;
alter table documents enable row level security;
alter table document_chunks enable row level security;
alter table memories enable row level security;
alter table facts enable row level security;
alter table skill_candidates enable row level security;
alter table skill_packages enable row level security;
alter table resource_versions enable row level security;
alter table checkpoints enable row level security;
alter table checkpoint_items enable row level security;
alter table audit_events enable row level security;

create policy "read workspaces" on workspaces for select using (can_read_workspace(id));
create policy "create workspaces" on workspaces for insert with check (auth.uid() = owner_id);
create policy "admin update workspaces" on workspaces for update using (can_admin_workspace(id)) with check (can_admin_workspace(id));
create policy "owner delete workspaces" on workspaces for delete using (auth.uid() = owner_id);

create policy "read workspace members" on workspace_members for select using (can_read_workspace(workspace_id));
create policy "admin create workspace members" on workspace_members for insert with check (can_admin_workspace(workspace_id));
create policy "admin update workspace members" on workspace_members for update using (can_admin_workspace(workspace_id)) with check (can_admin_workspace(workspace_id));
create policy "admin delete workspace members" on workspace_members for delete using (can_admin_workspace(workspace_id));

create policy "read projects" on projects for select using (can_read_workspace(workspace_id));
create policy "write projects" on projects for insert with check (can_write_workspace(workspace_id));
create policy "update projects" on projects for update using (can_write_workspace(workspace_id)) with check (can_write_workspace(workspace_id));
create policy "delete projects" on projects for delete using (can_admin_workspace(workspace_id));

create policy "read resource permissions" on resource_permissions for select using (can_read_workspace(workspace_id));
create policy "admin create resource permissions" on resource_permissions for insert with check (can_admin_workspace(workspace_id));
create policy "admin update resource permissions" on resource_permissions for update using (can_admin_workspace(workspace_id)) with check (can_admin_workspace(workspace_id));
create policy "admin delete resource permissions" on resource_permissions for delete using (can_admin_workspace(workspace_id));

create policy "read agents" on agent_identities for select using (can_read_workspace(workspace_id));
create policy "write agents" on agent_identities for all using (can_write_workspace(workspace_id)) with check (can_write_workspace(workspace_id));
create policy "read sessions" on sessions for select using (can_read_workspace(workspace_id));
create policy "write sessions" on sessions for all using (can_write_workspace(workspace_id)) with check (can_write_workspace(workspace_id));
create policy "read harness profiles" on agent_harness_profiles for select using (can_read_workspace(workspace_id));
create policy "admin harness profiles" on agent_harness_profiles for all using (can_admin_workspace(workspace_id)) with check (can_admin_workspace(workspace_id));
create policy "read mcp connections" on mcp_connections for select using (can_read_workspace(workspace_id));
create policy "admin mcp connections" on mcp_connections for all using (can_admin_workspace(workspace_id)) with check (can_admin_workspace(workspace_id));
create policy "read integration connections" on integration_connections for select using (can_read_workspace(workspace_id));
create policy "admin integration connections" on integration_connections for all using (can_admin_workspace(workspace_id)) with check (can_admin_workspace(workspace_id));
create policy "read tool catalog" on tool_catalog_entries for select using (can_read_workspace(workspace_id));
create policy "admin tool catalog" on tool_catalog_entries for all using (can_admin_workspace(workspace_id)) with check (can_admin_workspace(workspace_id));
create policy "read context sources" on context_sources for select using (can_read_workspace(workspace_id));
create policy "write context sources" on context_sources for all using (can_write_workspace(workspace_id)) with check (can_write_workspace(workspace_id));
create policy "admin read encryption keys" on encryption_key_records for select using (can_admin_workspace(workspace_id));
create policy "admin write encryption keys" on encryption_key_records for all using (can_admin_workspace(workspace_id)) with check (can_admin_workspace(workspace_id));
create policy "read encrypted payload metadata" on encrypted_payloads for select using (can_read_workspace(workspace_id));
create policy "write encrypted payloads" on encrypted_payloads for all using (can_write_workspace(workspace_id)) with check (can_write_workspace(workspace_id));
create policy "read approvals" on approval_requests for select using (can_read_workspace(workspace_id));
create policy "write approvals" on approval_requests for all using (can_write_workspace(workspace_id)) with check (can_write_workspace(workspace_id));
create policy "read receipts" on tool_call_receipts for select using (can_read_workspace(workspace_id));
create policy "write receipts" on tool_call_receipts for all using (can_write_workspace(workspace_id)) with check (can_write_workspace(workspace_id));
create policy "read hook events" on hook_events for select using (can_read_workspace(workspace_id));
create policy "write hook events" on hook_events for all using (can_write_workspace(workspace_id)) with check (can_write_workspace(workspace_id));
create policy "read agent heartbeats" on agent_heartbeats for select using (can_read_workspace(workspace_id));
create policy "write agent heartbeats" on agent_heartbeats for all using (can_write_workspace(workspace_id)) with check (can_write_workspace(workspace_id));
create policy "read documents" on documents for select using (can_read_workspace(workspace_id));
create policy "write documents" on documents for all using (can_write_workspace(workspace_id)) with check (can_write_workspace(workspace_id));
create policy "read chunks" on document_chunks for select using (can_read_workspace(workspace_id));
create policy "write chunks" on document_chunks for all using (can_write_workspace(workspace_id)) with check (can_write_workspace(workspace_id));
create policy "read memories" on memories for select using (can_read_workspace(workspace_id));
create policy "write memories" on memories for all using (can_write_workspace(workspace_id)) with check (can_write_workspace(workspace_id));
create policy "read facts" on facts for select using (can_read_workspace(workspace_id));
create policy "write facts" on facts for all using (can_write_workspace(workspace_id)) with check (can_write_workspace(workspace_id));
create policy "read skill candidates" on skill_candidates for select using (can_read_workspace(workspace_id));
create policy "write skill candidates" on skill_candidates for all using (can_write_workspace(workspace_id)) with check (can_write_workspace(workspace_id));
create policy "read skills" on skill_packages for select using (can_read_workspace(workspace_id));
create policy "write skills" on skill_packages for all using (can_write_workspace(workspace_id)) with check (can_write_workspace(workspace_id));
create policy "read resource versions" on resource_versions for select using (can_read_workspace(workspace_id));
create policy "write resource versions" on resource_versions for all using (can_write_workspace(workspace_id)) with check (can_write_workspace(workspace_id));
create policy "read checkpoints" on checkpoints for select using (can_read_workspace(workspace_id));
create policy "write checkpoints" on checkpoints for all using (can_write_workspace(workspace_id)) with check (can_write_workspace(workspace_id));
create policy "read checkpoint items" on checkpoint_items for select using (can_read_workspace(workspace_id));
create policy "write checkpoint items" on checkpoint_items for all using (can_write_workspace(workspace_id)) with check (can_write_workspace(workspace_id));
create policy "read audit" on audit_events for select using (can_read_workspace(workspace_id));
create policy "write audit" on audit_events for all using (can_write_workspace(workspace_id)) with check (can_write_workspace(workspace_id));
