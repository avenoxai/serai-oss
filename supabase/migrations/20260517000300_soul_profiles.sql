alter type resource_version_kind add value if not exists 'soul-profile';

create type soul_status as enum ('draft', 'active', 'disabled', 'archived');
create type soul_visibility as enum ('private', 'workspace', 'project');
create type soul_injection_mode as enum ('off', 'session-start', 'compaction', 'always');
create type soul_event_type as enum ('created', 'updated', 'human-note', 'agent-reflection', 'compaction', 'imported');

create table soul_profiles (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references workspaces(id) on delete cascade,
  project_id uuid references projects(id) on delete cascade,
  owner_id uuid not null,
  scope resource_scope not null default 'project',
  name text not null,
  summary text not null default '',
  body text not null default '',
  status soul_status not null default 'draft',
  visibility soul_visibility not null default 'project',
  injection_mode soul_injection_mode not null default 'session-start',
  applies_to_surfaces agent_surface[] not null default '{}'::agent_surface[],
  tone_tags text[] not null default '{}'::text[],
  boundaries text[] not null default '{}'::text[],
  anchors text[] not null default '{}'::text[],
  evolve_from_memory boolean not null default true,
  source_receipt_ids uuid[] not null default '{}'::uuid[],
  metadata jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint soul_profiles_scope_check check (
    (scope = 'global' and project_id is null)
    or (scope = 'project' and project_id is not null)
  )
);

create table soul_events (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references workspaces(id) on delete cascade,
  project_id uuid references projects(id) on delete cascade,
  owner_id uuid not null,
  scope resource_scope not null default 'project',
  profile_id uuid not null references soul_profiles(id) on delete cascade,
  actor_id uuid references agent_identities(id) on delete set null,
  event_type soul_event_type not null,
  summary text not null,
  body text,
  source_receipt_ids uuid[] not null default '{}'::uuid[],
  created_at timestamptz not null default now(),
  constraint soul_events_scope_check check (
    (scope = 'global' and project_id is null)
    or (scope = 'project' and project_id is not null)
  )
);

create unique index soul_profiles_global_name_idx on soul_profiles(workspace_id, name) where scope = 'global';
create unique index soul_profiles_project_name_idx on soul_profiles(project_id, name) where scope = 'project';
create index soul_profiles_workspace_status_idx on soul_profiles(workspace_id, status, updated_at desc);
create index soul_events_profile_created_idx on soul_events(profile_id, created_at desc);

alter table soul_profiles enable row level security;
alter table soul_events enable row level security;

create policy "read soul profiles" on soul_profiles for select using (can_read_workspace(workspace_id));
create policy "write soul profiles" on soul_profiles for all using (can_write_workspace(workspace_id)) with check (can_write_workspace(workspace_id));
create policy "read soul events" on soul_events for select using (can_read_workspace(workspace_id));
create policy "write soul events" on soul_events for all using (can_write_workspace(workspace_id)) with check (can_write_workspace(workspace_id));
