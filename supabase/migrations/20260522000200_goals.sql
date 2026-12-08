alter type resource_version_kind add value if not exists 'goal-profile';
alter type resource_version_kind add value if not exists 'goal-resource-link';

create type goal_status as enum ('draft', 'active', 'archived');
create type goal_resource_link_status as enum ('active', 'archived');
create type goal_resource_link_source as enum ('human', 'agent', 'imported');

create table goal_profiles (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references workspaces(id) on delete cascade,
  project_id uuid references projects(id) on delete cascade,
  owner_id uuid not null,
  scope resource_scope not null default 'project',
  name text not null,
  description text not null default '',
  anchors text[] not null default '{}'::text[],
  source_weight_overrides jsonb not null default '{}'::jsonb,
  tool_boosts jsonb not null default '{}'::jsonb,
  skill_boosts jsonb not null default '{}'::jsonb,
  status goal_status not null default 'draft',
  source_receipt_ids uuid[] not null default '{}'::uuid[],
  metadata jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint goal_profiles_scope_check check (
    (scope = 'global' and project_id is null)
    or (scope = 'project' and project_id is not null)
  )
);

create table goal_resource_links (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references workspaces(id) on delete cascade,
  project_id uuid references projects(id) on delete cascade,
  owner_id uuid not null,
  scope resource_scope not null default 'project',
  goal_id uuid not null references goal_profiles(id) on delete cascade,
  resource_kind text not null,
  resource_id uuid not null,
  boost numeric not null default 2.0,
  status goal_resource_link_status not null default 'active',
  source goal_resource_link_source not null default 'human',
  created_by uuid not null,
  source_receipt_ids uuid[] not null default '{}'::uuid[],
  metadata jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint goal_resource_links_scope_check check (
    (scope = 'global' and project_id is null)
    or (scope = 'project' and project_id is not null)
  ),
  constraint goal_resource_links_boost_check check (boost >= 0.25 and boost <= 5.0)
);

create unique index goal_profiles_global_name_idx
  on goal_profiles(workspace_id, lower(name))
  where scope = 'global' and status <> 'archived';

create unique index goal_profiles_project_name_idx
  on goal_profiles(project_id, lower(name))
  where scope = 'project' and status <> 'archived';

create index goal_profiles_workspace_status_idx
  on goal_profiles(workspace_id, status, updated_at desc);

create unique index goal_resource_links_active_resource_idx
  on goal_resource_links(goal_id, resource_kind, resource_id)
  where status = 'active';

create index goal_resource_links_goal_status_idx
  on goal_resource_links(goal_id, status, updated_at desc);

alter table goal_profiles enable row level security;
alter table goal_resource_links enable row level security;

create policy "read goal profiles" on goal_profiles for select using (can_read_workspace(workspace_id));
create policy "write goal profiles" on goal_profiles for all using (can_write_workspace(workspace_id)) with check (can_write_workspace(workspace_id));
create policy "read goal resource links" on goal_resource_links for select using (can_read_workspace(workspace_id));
create policy "write goal resource links" on goal_resource_links for all using (can_write_workspace(workspace_id)) with check (can_write_workspace(workspace_id));

alter table tool_enrichment_feedback
  add column if not exists goal_id uuid references goal_profiles(id) on delete set null,
  add column if not exists retrieval_receipt_id uuid references retrieval_receipts(id) on delete set null,
  add column if not exists context_snapshot_id uuid;

create index if not exists tool_enrichment_feedback_goal_idx
  on tool_enrichment_feedback(workspace_id, goal_id, created_at desc)
  where goal_id is not null;
