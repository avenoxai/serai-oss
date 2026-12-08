alter type resource_version_kind add value if not exists 'memory-provider';

create type memory_provider_kind as enum ('native', 'mem0');
create type memory_provider_status as enum ('missing', 'agent-key-ready', 'owner-claim-pending', 'owner-claimed', 'error');
create type memory_offload_status as enum ('candidate', 'offloaded', 'skipped', 'failed');
create type memory_offload_source as enum ('agent-scan', 'human-import', 'document', 'integration', 'compaction');

create table memory_provider_connections (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references workspaces(id) on delete cascade,
  project_id uuid references projects(id) on delete cascade,
  owner_id uuid not null,
  scope resource_scope not null default 'project',
  provider memory_provider_kind not null default 'mem0',
  actor_id uuid not null references agent_identities(id) on delete cascade,
  agent_caller text not null,
  credential_ref text,
  key_preview text,
  status memory_provider_status not null default 'missing',
  claim_command text not null default 'mem0 init --email <owner-email>',
  claim_url text,
  last_synced_at timestamptz,
  metadata jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint memory_provider_connections_scope_check check (
    (scope = 'global' and project_id is null)
    or (scope = 'project' and project_id is not null)
  ),
  constraint memory_provider_connections_no_raw_keys check (
    coalesce(credential_ref, '') not like 'mem0_%'
    and coalesce(credential_ref, '') not like 'sk-%'
    and coalesce(key_preview, '') not like 'mem0_%_%_%_%_%'
  )
);

create table memory_offload_candidates (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references workspaces(id) on delete cascade,
  project_id uuid references projects(id) on delete cascade,
  owner_id uuid not null,
  scope resource_scope not null default 'project',
  provider_connection_id uuid references memory_provider_connections(id) on delete set null,
  actor_id uuid not null references agent_identities(id) on delete cascade,
  namespace text not null,
  subject text not null,
  content text not null,
  source memory_offload_source not null default 'agent-scan',
  confidence numeric(4,3) not null default 0.800,
  status memory_offload_status not null default 'candidate',
  origin_path text,
  source_receipt_ids uuid[] not null default '{}',
  metadata jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now(),
  constraint memory_offload_candidates_scope_check check (
    (scope = 'global' and project_id is null)
    or (scope = 'project' and project_id is not null)
  ),
  constraint memory_offload_candidates_confidence_check check (confidence >= 0 and confidence <= 1),
  constraint memory_offload_candidates_no_secret_content check (
    content !~* '(api[_-]?key|secret|password|bearer\\s+[a-z0-9._-]+|sk-[a-z0-9_-]{16,})'
  )
);

create unique index memory_provider_connections_actor_provider_idx
  on memory_provider_connections(workspace_id, project_id, actor_id, provider)
  where scope = 'project';

create unique index memory_provider_connections_global_actor_provider_idx
  on memory_provider_connections(workspace_id, actor_id, provider)
  where scope = 'global';

create index memory_provider_connections_workspace_status_idx
  on memory_provider_connections(workspace_id, status, updated_at desc);

create index memory_offload_candidates_workspace_status_idx
  on memory_offload_candidates(workspace_id, status, created_at desc);

create index memory_offload_candidates_provider_idx
  on memory_offload_candidates(provider_connection_id, created_at desc);

alter table memory_provider_connections enable row level security;
alter table memory_offload_candidates enable row level security;

create policy "read memory providers" on memory_provider_connections
  for select using (can_read_workspace(workspace_id));

create policy "write memory providers" on memory_provider_connections
  for all using (can_write_workspace(workspace_id))
  with check (can_write_workspace(workspace_id));

create policy "read memory offload candidates" on memory_offload_candidates
  for select using (can_read_workspace(workspace_id));

create policy "write memory offload candidates" on memory_offload_candidates
  for all using (can_write_workspace(workspace_id))
  with check (can_write_workspace(workspace_id));
