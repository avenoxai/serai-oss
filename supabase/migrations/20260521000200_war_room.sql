-- Batch 6 / B4: war room.
-- A Postgres-backed live projection streamed through Supabase Realtime private
-- Broadcast. `war_room_events` is append-only and sequenced; it carries ONLY the
-- safe envelope (ids, labels, risk, status, summary). Raw input/output lives behind
-- `payload_ref` (encrypted_payloads) and is expanded per-viewer through RLS/RPC.

create type war_room_event_type as enum (
  'agent_presence_changed',
  'workflow_state_changed',
  'tool_call_started',
  'tool_call_finished',
  'approval_requested',
  'approval_decided',
  'handoff_offered',
  'receipt_committed'
);

create type workflow_live_kind as enum ('session', 'tool_call', 'approval', 'handoff', 'checkpoint');

create type workflow_live_status as enum (
  'open', 'running', 'waiting_approval', 'blocked',
  'succeeded', 'failed', 'cancelled', 'stale', 'archived'
);

create sequence if not exists war_room_event_sequence;

create table if not exists workflow_live_items (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references workspaces(id) on delete cascade,
  project_id uuid not null references projects(id) on delete cascade,
  session_id uuid references sessions(id) on delete set null,
  actor_id uuid references agent_identities(id) on delete set null,
  seat_owner_id uuid,
  seat_profile_id uuid references seat_profiles(id) on delete set null,
  surface agent_surface not null,
  kind workflow_live_kind not null,
  status workflow_live_status not null default 'open',
  title text not null,
  risk risk_level,
  sensitivity sensitivity_level not null default 'internal',
  safe_summary jsonb not null default '{}'::jsonb,
  tool_invocation_attempt_id uuid references tool_invocation_attempts(id) on delete set null,
  approval_id uuid references approval_requests(id) on delete set null,
  receipt_id uuid references tool_call_receipts(id) on delete set null,
  handoff_id uuid references agent_handoffs(id) on delete set null,
  payload_ref uuid references encrypted_payloads(id) on delete set null,
  started_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  last_progress_at timestamptz,
  expires_live_at timestamptz not null default now() + interval '60 minutes',
  archived_at timestamptz
);

-- Append-only safe event stream. Because the broadcast trigger emits NEW verbatim,
-- this table must never contain raw input/output — only the safe envelope.
create table if not exists war_room_events (
  id uuid primary key default gen_random_uuid(),
  sequence bigint not null default nextval('war_room_event_sequence'),
  workspace_id uuid not null references workspaces(id) on delete cascade,
  project_id uuid not null references projects(id) on delete cascade,
  session_id uuid references sessions(id) on delete set null,
  actor_id uuid references agent_identities(id) on delete set null,
  seat_owner_id uuid,
  seat_profile_id uuid references seat_profiles(id) on delete set null,
  surface agent_surface not null,
  event_type war_room_event_type not null,
  live_item_id uuid references workflow_live_items(id) on delete set null,
  risk risk_level,
  sensitivity sensitivity_level not null default 'internal',
  safe_title text not null,
  safe_payload jsonb not null default '{}'::jsonb,
  payload_ref uuid references encrypted_payloads(id) on delete set null,
  approval_id uuid references approval_requests(id) on delete set null,
  receipt_id uuid references tool_call_receipts(id) on delete set null,
  handoff_id uuid references agent_handoffs(id) on delete set null,
  idempotency_key text,
  occurred_at timestamptz not null default now(),
  archived_at timestamptz,
  constraint war_room_events_idempotency_unique unique (workspace_id, project_id, idempotency_key)
);

create index if not exists workflow_live_project_idx
  on workflow_live_items(workspace_id, project_id, status, updated_at desc);
create index if not exists workflow_live_expiry_idx
  on workflow_live_items(workspace_id, project_id, expires_live_at);
create index if not exists war_room_events_project_seq_idx
  on war_room_events(workspace_id, project_id, sequence desc);
create index if not exists war_room_events_occurred_idx
  on war_room_events(workspace_id, project_id, occurred_at desc);

-- The 60-minute live window used by the reconnect snapshot.
create or replace view war_room_live_events as
select *
from war_room_events
where occurred_at >= now() - interval '60 minutes'
  and archived_at is null;

-- Broadcast trigger: emit the (safe) NEW row to the private per-project channel.
-- Best-effort — a realtime hiccup must never block the append-only ledger.
create or replace function broadcast_war_room_event()
returns trigger
security definer
set search_path = public
language plpgsql
as $$
begin
  begin
    perform realtime.broadcast_changes(
      'warroom:project:' || NEW.project_id::text,
      'war_room_event',
      TG_OP,
      TG_TABLE_NAME,
      TG_TABLE_SCHEMA,
      NEW,
      null
    );
  exception
    when undefined_function or undefined_table or insufficient_privilege then
      null;
    when others then
      null;
  end;
  return NEW;
end;
$$;

drop trigger if exists war_room_events_broadcast on war_room_events;
create trigger war_room_events_broadcast
  after insert on war_room_events
  for each row execute function broadcast_war_room_event();

alter table workflow_live_items enable row level security;
alter table war_room_events enable row level security;

create policy "read workflow live items"
on workflow_live_items
for select
using (can_read_workspace(workspace_id));

create policy "write workflow live items"
on workflow_live_items
for all
using (can_write_workspace(workspace_id))
with check (can_write_workspace(workspace_id));

create policy "read war room events"
on war_room_events
for select
using (can_read_workspace(workspace_id));

create policy "write war room events"
on war_room_events
for all
using (can_write_workspace(workspace_id))
with check (can_write_workspace(workspace_id));
