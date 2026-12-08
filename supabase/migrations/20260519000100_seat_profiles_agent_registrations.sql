-- Crew / Seat Profile layer: per-employee operator context, agent registrations,
-- and evolution events. Mirrors the soul subsystem but for the human side.

alter type resource_version_kind add value if not exists 'seat-profile';
alter type resource_version_kind add value if not exists 'agent-registration';

create type seat_profile_status as enum ('draft', 'active', 'archived');
create type seat_profile_visibility as enum ('private', 'workspace', 'project');
create type seat_profile_injection_mode as enum ('off', 'session-start', 'compaction', 'always');
create type seat_profile_event_type as enum (
  'created',
  'updated',
  'human-note',
  'agent-reflection',
  'imported',
  'binding-changed'
);
create type agent_registration_status as enum ('active', 'revoked', 'expired');

create table seat_profiles (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references workspaces(id) on delete cascade,
  project_id uuid references projects(id) on delete cascade,
  member_id uuid not null references workspace_members(id) on delete cascade,
  owner_id uuid not null,
  scope resource_scope not null default 'global',
  preferred_name text not null,
  legal_name text,
  handle text,
  pronouns text,
  avatar text,
  role_summary text,
  languages text[] not null default '{}'::text[],
  timezone text,
  briefing text not null default '',
  tone_tags text[] not null default '{}'::text[],
  expertise_tags text[] not null default '{}'::text[],
  boundaries text[] not null default '{}'::text[],
  anchors text[] not null default '{}'::text[],
  status seat_profile_status not null default 'draft',
  visibility seat_profile_visibility not null default 'workspace',
  injection_mode seat_profile_injection_mode not null default 'session-start',
  applies_to_surfaces agent_surface[] not null default '{}'::agent_surface[],
  source_receipt_ids uuid[] not null default '{}'::uuid[],
  metadata jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint seat_profiles_scope_check check (
    (scope = 'global' and project_id is null)
    or (scope = 'project' and project_id is not null)
  )
);

create table seat_profile_events (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references workspaces(id) on delete cascade,
  project_id uuid references projects(id) on delete cascade,
  owner_id uuid not null,
  scope resource_scope not null default 'global',
  profile_id uuid not null references seat_profiles(id) on delete cascade,
  actor_id uuid references agent_identities(id) on delete set null,
  event_type seat_profile_event_type not null,
  summary text not null,
  body text,
  source_receipt_ids uuid[] not null default '{}'::uuid[],
  created_at timestamptz not null default now(),
  constraint seat_profile_events_scope_check check (
    (scope = 'global' and project_id is null)
    or (scope = 'project' and project_id is not null)
  )
);

create table agent_registrations (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references workspaces(id) on delete cascade,
  project_id uuid references projects(id) on delete cascade,
  owner_id uuid not null,
  scope resource_scope not null default 'project',
  actor_id uuid not null references agent_identities(id) on delete cascade,
  seat_profile_id uuid not null references seat_profiles(id) on delete cascade,
  session_id uuid references sessions(id) on delete set null,
  bound_by uuid not null,
  bound_at timestamptz not null default now(),
  expires_at timestamptz,
  revoked_at timestamptz,
  revoked_by uuid,
  status agent_registration_status not null default 'active',
  source_receipt_ids uuid[] not null default '{}'::uuid[],
  metadata jsonb not null default '{}'::jsonb,
  constraint agent_registrations_scope_check check (
    (scope = 'global' and project_id is null)
    or (scope = 'project' and project_id is not null)
  )
);

create unique index seat_profiles_member_name_idx on seat_profiles(workspace_id, member_id, scope, coalesce(project_id, '00000000-0000-0000-0000-000000000000'::uuid));
create index seat_profiles_workspace_status_idx on seat_profiles(workspace_id, status, updated_at desc);
create index seat_profile_events_profile_created_idx on seat_profile_events(profile_id, created_at desc);
create unique index agent_registrations_active_actor_idx
  on agent_registrations(workspace_id, actor_id, coalesce(session_id, '00000000-0000-0000-0000-000000000000'::uuid))
  where status = 'active';
create index agent_registrations_workspace_bound_idx
  on agent_registrations(workspace_id, status, bound_at desc);
create index agent_registrations_seat_profile_idx
  on agent_registrations(seat_profile_id, status, bound_at desc);

alter table seat_profiles enable row level security;
alter table seat_profile_events enable row level security;
alter table agent_registrations enable row level security;

create policy "read seat profiles" on seat_profiles for select using (can_read_workspace(workspace_id));
create policy "write seat profiles" on seat_profiles for all using (can_write_workspace(workspace_id)) with check (can_write_workspace(workspace_id));
create policy "read seat profile events" on seat_profile_events for select using (can_read_workspace(workspace_id));
create policy "write seat profile events" on seat_profile_events for all using (can_write_workspace(workspace_id)) with check (can_write_workspace(workspace_id));
create policy "read agent registrations" on agent_registrations for select using (can_read_workspace(workspace_id));
create policy "write agent registrations" on agent_registrations for all using (can_write_workspace(workspace_id)) with check (can_write_workspace(workspace_id));
