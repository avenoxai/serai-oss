-- Trigger registrations and inbound event ledger.
-- Inspired by AgentField's separation between trigger definitions and persisted
-- inbound events: Serai records the safe event envelope before any dispatch path.

do $$ begin
  create type trigger_kind as enum ('manual', 'webhook', 'schedule', 'app-event');
exception when duplicate_object then null;
end $$;

do $$ begin
  create type trigger_managed_by as enum ('code', 'ui');
exception when duplicate_object then null;
end $$;

do $$ begin
  create type trigger_status as enum ('active', 'paused', 'orphaned', 'archived');
exception when duplicate_object then null;
end $$;

do $$ begin
  create type inbound_event_status as enum ('received', 'queued', 'dispatched', 'failed', 'discarded');
exception when duplicate_object then null;
end $$;

create table if not exists trigger_registrations (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references workspaces(id) on delete cascade,
  project_id uuid references projects(id) on delete cascade,
  owner_id uuid not null,
  scope resource_scope not null default 'project',
  actor_id uuid references agent_identities(id) on delete set null,
  surface agent_surface not null default 'web',
  kind trigger_kind not null,
  managed_by trigger_managed_by not null,
  status trigger_status not null default 'active',
  name text not null,
  display_name text not null,
  description text,
  source_provider text not null,
  source_event text not null,
  code_path text,
  code_symbol text,
  code_version text,
  manual_override_enabled boolean not null default false,
  target_tool_name text,
  target_workflow_id uuid,
  safe_config jsonb not null default '{}'::jsonb,
  metadata jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  orphaned_at timestamptz,
  constraint trigger_registrations_scope_check check (
    (scope = 'global' and project_id is null)
    or (scope = 'project' and project_id is not null)
  )
);

create unique index if not exists trigger_registrations_identity_idx
  on trigger_registrations (
    workspace_id,
    coalesce(project_id, '00000000-0000-0000-0000-000000000000'::uuid),
    managed_by,
    source_provider,
    source_event,
    name,
    coalesce(code_path, ''),
    coalesce(code_symbol, '')
  );

create index if not exists trigger_registrations_lookup_idx
  on trigger_registrations(workspace_id, project_id, status, source_provider, source_event);

create table if not exists inbound_events (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references workspaces(id) on delete cascade,
  project_id uuid references projects(id) on delete cascade,
  trigger_id uuid references trigger_registrations(id) on delete set null,
  actor_id uuid references agent_identities(id) on delete set null,
  surface agent_surface not null default 'web',
  source_provider text not null,
  source_event text not null,
  external_event_id text,
  idempotency_key text not null,
  payload_hash text not null,
  payload_ref uuid,
  safe_payload jsonb not null default '{}'::jsonb,
  status inbound_event_status not null default 'received',
  orphaned boolean not null default false,
  received_at timestamptz not null default now(),
  queued_at timestamptz,
  dispatched_at timestamptz,
  failed_at timestamptz,
  replay_of_event_id uuid references inbound_events(id) on delete set null,
  error text,
  metadata jsonb not null default '{}'::jsonb
);

create unique index if not exists inbound_events_idempotency_idx
  on inbound_events(workspace_id, source_provider, source_event, idempotency_key);

create index if not exists inbound_events_project_received_idx
  on inbound_events(workspace_id, project_id, received_at desc);

create index if not exists inbound_events_trigger_idx
  on inbound_events(trigger_id, received_at desc);

alter table trigger_registrations enable row level security;
alter table inbound_events enable row level security;

create policy "read trigger registrations"
on trigger_registrations
for select
using (can_read_workspace(workspace_id));

create policy "write trigger registrations"
on trigger_registrations
for all
using (can_write_workspace(workspace_id))
with check (can_write_workspace(workspace_id));

create policy "read inbound events"
on inbound_events
for select
using (can_read_workspace(workspace_id));

create policy "write inbound events"
on inbound_events
for all
using (can_write_workspace(workspace_id))
with check (can_write_workspace(workspace_id));
