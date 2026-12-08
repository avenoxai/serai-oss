-- Batch 3 / B1: multi-seat sharing model.
-- The 4-axis ResourceAudience layers over the legacy binary resource_scope as an
-- additive overlay. Cross-org access is a TTL ResourceShareGrant, not an audience.
-- Readers fall back to the legacy scope when no binding row exists (dual-read), so
-- this migration is non-breaking; the backfill at the end makes existing rows explicit.

create table if not exists resource_crews (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references workspaces(id) on delete cascade,
  project_id uuid references projects(id) on delete cascade,
  scope resource_scope not null,
  name text not null,
  slug text not null,
  description text,
  created_by uuid,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint resource_crews_scope_check check (
    (scope = 'global' and project_id is null) or
    (scope = 'project' and project_id is not null)
  )
);

create table if not exists resource_crew_members (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references workspaces(id) on delete cascade,
  crew_id uuid not null references resource_crews(id) on delete cascade,
  owner_id uuid not null,
  member_id uuid references workspace_members(id) on delete set null,
  role text check (role in ('owner', 'admin', 'editor', 'operator', 'viewer')),
  added_by uuid,
  created_at timestamptz not null default now(),
  constraint resource_crew_members_unique unique (crew_id, owner_id)
);

create table if not exists resource_scope_bindings (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references workspaces(id) on delete cascade,
  resource_kind text not null check (
    resource_kind in ('memory', 'skill', 'receipt', 'tool', 'context-source', 'fact', 'integration', 'mcp-connection')
  ),
  resource_id text not null,
  audience text not null check (audience in ('seat-private', 'seat-crew', 'project-shared', 'workspace-shared')),
  seat_owner_id uuid,
  crew_id uuid references resource_crews(id) on delete set null,
  project_id uuid references projects(id) on delete cascade,
  created_by uuid,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint resource_scope_bindings_audience_target_check check (
    (audience = 'seat-private' and seat_owner_id is not null) or
    (audience = 'seat-crew' and crew_id is not null) or
    (audience = 'project-shared' and project_id is not null) or
    (audience = 'workspace-shared')
  ),
  constraint resource_scope_bindings_unique unique (workspace_id, resource_kind, resource_id)
);

create table if not exists resource_share_grants (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references workspaces(id) on delete cascade,
  resource_kind text not null check (
    resource_kind in ('memory', 'skill', 'receipt', 'tool', 'context-source', 'fact', 'integration', 'mcp-connection')
  ),
  resource_id text not null,
  grantee_workspace_id uuid not null references workspaces(id) on delete cascade,
  grantee_owner_id uuid,
  permission text not null check (permission in ('read', 'use', 'raw-io')),
  status text not null default 'active' check (status in ('active', 'revoked', 'expired')),
  granted_by uuid,
  granted_at timestamptz not null default now(),
  expires_at timestamptz not null,
  revoked_at timestamptz,
  revoked_by uuid,
  source_receipt_ids text[] not null default '{}'::text[],
  metadata jsonb not null default '{}'::jsonb
);

create table if not exists resource_promotions (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references workspaces(id) on delete cascade,
  project_id uuid references projects(id) on delete cascade,
  resource_kind text not null check (
    resource_kind in ('memory', 'skill', 'receipt', 'tool', 'context-source', 'fact', 'integration', 'mcp-connection')
  ),
  resource_id text not null,
  from_audience text not null check (from_audience in ('seat-private', 'seat-crew', 'project-shared', 'workspace-shared')),
  to_audience text not null check (to_audience in ('seat-private', 'seat-crew', 'project-shared', 'workspace-shared')),
  status text not null check (status in ('pending', 'approved', 'rejected', 'applied')),
  policy_decision text not null check (policy_decision in ('allow', 'block', 'needs_approval')),
  requested_by uuid,
  decided_by uuid,
  approval_id uuid,
  receipt_id uuid,
  crew_id uuid references resource_crews(id) on delete set null,
  reason text,
  created_at timestamptz not null default now(),
  decided_at timestamptz
);

create table if not exists resource_contributors (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references workspaces(id) on delete cascade,
  resource_kind text not null check (
    resource_kind in ('memory', 'skill', 'receipt', 'tool', 'context-source', 'fact', 'integration', 'mcp-connection')
  ),
  resource_id text not null,
  canonical_key text not null,
  contributor_owner_id uuid not null,
  contributor_actor_id uuid,
  content_hash text not null,
  parent_version_id uuid,
  contribution_kind text not null check (contribution_kind in ('author', 'variant', 'merge')),
  source_receipt_ids text[] not null default '{}'::text[],
  created_at timestamptz not null default now()
);

create index if not exists resource_crews_workspace_idx
  on resource_crews(workspace_id, project_id);
create index if not exists resource_crew_members_crew_idx
  on resource_crew_members(crew_id);
create index if not exists resource_crew_members_owner_idx
  on resource_crew_members(workspace_id, owner_id);
create index if not exists resource_scope_bindings_lookup_idx
  on resource_scope_bindings(workspace_id, resource_kind, resource_id);
create index if not exists resource_scope_bindings_owner_idx
  on resource_scope_bindings(workspace_id, seat_owner_id);
create index if not exists resource_share_grants_resource_idx
  on resource_share_grants(resource_kind, resource_id, status);
create index if not exists resource_share_grants_grantee_idx
  on resource_share_grants(grantee_workspace_id, grantee_owner_id, status);
create index if not exists resource_share_grants_expiry_idx
  on resource_share_grants(expires_at);
create index if not exists resource_promotions_resource_idx
  on resource_promotions(workspace_id, resource_kind, resource_id, created_at desc);
create index if not exists resource_contributors_resource_idx
  on resource_contributors(workspace_id, resource_kind, resource_id);
create index if not exists resource_contributors_canonical_idx
  on resource_contributors(workspace_id, canonical_key);

alter table resource_crews enable row level security;
alter table resource_crew_members enable row level security;
alter table resource_scope_bindings enable row level security;
alter table resource_share_grants enable row level security;
alter table resource_promotions enable row level security;
alter table resource_contributors enable row level security;

create policy "read resource crews"
on resource_crews
for select
using (can_read_workspace(workspace_id));

create policy "write resource crews"
on resource_crews
for all
using (can_write_workspace(workspace_id))
with check (can_write_workspace(workspace_id));

create policy "read resource crew members"
on resource_crew_members
for select
using (can_read_workspace(workspace_id));

create policy "write resource crew members"
on resource_crew_members
for all
using (can_write_workspace(workspace_id))
with check (can_write_workspace(workspace_id));

create policy "read resource scope bindings"
on resource_scope_bindings
for select
using (can_read_workspace(workspace_id));

create policy "write resource scope bindings"
on resource_scope_bindings
for all
using (can_write_workspace(workspace_id))
with check (can_write_workspace(workspace_id));

-- Grants are visible to both the origin workspace and the grantee workspace.
create policy "read resource share grants"
on resource_share_grants
for select
using (can_read_workspace(workspace_id) or can_read_workspace(grantee_workspace_id));

create policy "write resource share grants"
on resource_share_grants
for all
using (can_write_workspace(workspace_id))
with check (can_write_workspace(workspace_id));

create policy "read resource promotions"
on resource_promotions
for select
using (can_read_workspace(workspace_id));

create policy "write resource promotions"
on resource_promotions
for all
using (can_write_workspace(workspace_id))
with check (can_write_workspace(workspace_id));

create policy "read resource contributors"
on resource_contributors
for select
using (can_read_workspace(workspace_id));

create policy "write resource contributors"
on resource_contributors
for all
using (can_write_workspace(workspace_id))
with check (can_write_workspace(workspace_id));

-- Backfill: make existing resources' legacy scope explicit as audience bindings so
-- the audience model is the single source of truth going forward. seat-scoped
-- defaults only apply to resources created after this migration via the hub store.
insert into resource_scope_bindings (workspace_id, resource_kind, resource_id, audience, project_id, created_at, updated_at)
select workspace_id, 'memory', id::text,
  case when scope = 'project' then 'project-shared' else 'workspace-shared' end,
  project_id, now(), now()
from memories
on conflict (workspace_id, resource_kind, resource_id) do nothing;

insert into resource_scope_bindings (workspace_id, resource_kind, resource_id, audience, project_id, created_at, updated_at)
select workspace_id, 'skill', id::text,
  case when scope = 'project' then 'project-shared' else 'workspace-shared' end,
  project_id, now(), now()
from skill_packages
on conflict (workspace_id, resource_kind, resource_id) do nothing;

insert into resource_scope_bindings (workspace_id, resource_kind, resource_id, audience, project_id, created_at, updated_at)
select workspace_id, 'context-source', id::text,
  case when scope = 'project' then 'project-shared' else 'workspace-shared' end,
  project_id, now(), now()
from context_sources
on conflict (workspace_id, resource_kind, resource_id) do nothing;
