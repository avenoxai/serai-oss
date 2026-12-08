-- Batch 21: ACP adapter sessions and capability snapshots.

alter type resource_version_kind add value if not exists 'acp-session';
alter type resource_version_kind add value if not exists 'acp-capability-snapshot';

create type acp_session_status as enum ('active', 'closed');

create table acp_capability_snapshots (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references workspaces(id) on delete cascade,
  project_id uuid references projects(id) on delete cascade,
  owner_id uuid not null,
  scope resource_scope not null default 'project',
  actor_id uuid not null references agent_identities(id) on delete cascade,
  surface agent_surface not null,
  session_id uuid references sessions(id) on delete set null,
  run_id uuid references runs(id) on delete set null,
  descriptor_hash text not null,
  descriptor jsonb not null,
  provider_claims jsonb not null default '[]'::jsonb,
  diagnostics jsonb not null default '[]'::jsonb,
  created_at timestamptz not null default now(),
  metadata jsonb not null default '{}'::jsonb,
  constraint acp_capability_snapshots_scope_check check (
    (scope = 'global' and project_id is null)
    or (scope = 'project' and project_id is not null)
  )
);

create table acp_sessions (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references workspaces(id) on delete cascade,
  project_id uuid references projects(id) on delete cascade,
  owner_id uuid not null,
  scope resource_scope not null default 'project',
  actor_id uuid not null references agent_identities(id) on delete cascade,
  surface agent_surface not null,
  agent_session_id uuid references sessions(id) on delete set null,
  run_id uuid references runs(id) on delete set null,
  provider_adapter text,
  status acp_session_status not null default 'active',
  capability_snapshot_id uuid not null references acp_capability_snapshots(id) on delete restrict,
  started_at timestamptz not null default now(),
  closed_at timestamptz,
  metadata jsonb not null default '{}'::jsonb,
  constraint acp_sessions_scope_check check (
    (scope = 'global' and project_id is null)
    or (scope = 'project' and project_id is not null)
  )
);

create index acp_capability_snapshots_scope_idx
  on acp_capability_snapshots(workspace_id, project_id, actor_id, session_id, created_at desc);

create index acp_sessions_active_idx
  on acp_sessions(workspace_id, project_id, actor_id, surface, status, started_at desc);

create unique index acp_sessions_idempotency_idx
  on acp_sessions(workspace_id, coalesce(project_id, '00000000-0000-0000-0000-000000000000'::uuid), actor_id, (metadata->>'idempotencyKey'))
  where metadata ? 'idempotencyKey';

alter table acp_capability_snapshots enable row level security;
alter table acp_sessions enable row level security;

create policy "read acp capability snapshots"
on acp_capability_snapshots for select
using (can_read_workspace(workspace_id));

create policy "write acp capability snapshots"
on acp_capability_snapshots for all
using (can_write_workspace(workspace_id))
with check (can_write_workspace(workspace_id));

create policy "read acp sessions"
on acp_sessions for select
using (can_read_workspace(workspace_id));

create policy "write acp sessions"
on acp_sessions for all
using (can_write_workspace(workspace_id))
with check (can_write_workspace(workspace_id));
