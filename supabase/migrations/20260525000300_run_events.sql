-- Batch 13: canonical run/session event spine.
-- War Room is a live projection; runs/run_events are the durable per-run timeline
-- that receipts, approvals, hooks, policies, and context snapshots can point back to.

do $$
begin
  create type run_status as enum ('running', 'waiting_approval', 'blocked', 'succeeded', 'failed', 'cancelled');
exception
  when duplicate_object then null;
end $$;

do $$
begin
  create type run_event_type as enum (
    'RunStarted',
    'ContextCompiled',
    'ToolRequested',
    'ApprovalRequired',
    'ReceiptWritten',
    'ToolResult',
    'RunFinished',
    'RunFailed',
    'RunCancelled'
  );
exception
  when duplicate_object then null;
end $$;

create table if not exists runs (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references workspaces(id) on delete cascade,
  project_id uuid references projects(id) on delete cascade,
  owner_id uuid not null,
  scope resource_scope not null default 'project',
  session_id uuid references sessions(id) on delete set null,
  actor_id uuid not null references agent_identities(id) on delete cascade,
  surface agent_surface not null,
  status run_status not null default 'running',
  title text,
  task text,
  idempotency_key text,
  safe_summary jsonb not null default '{}'::jsonb,
  context_snapshot_id uuid,
  contract_hash text,
  state_hash text,
  last_sequence bigint not null default 0,
  metadata jsonb not null default '{}'::jsonb,
  started_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  finished_at timestamptz,
  cancelled_at timestamptz,
  constraint runs_scope_check check (
    (scope = 'global' and project_id is null)
    or (scope = 'project' and project_id is not null)
  )
);

create table if not exists run_events (
  id uuid primary key default gen_random_uuid(),
  run_id uuid not null references runs(id) on delete cascade,
  sequence bigint not null,
  workspace_id uuid not null references workspaces(id) on delete cascade,
  project_id uuid references projects(id) on delete cascade,
  owner_id uuid not null,
  scope resource_scope not null default 'project',
  session_id uuid references sessions(id) on delete set null,
  actor_id uuid references agent_identities(id) on delete set null,
  surface agent_surface,
  event_type run_event_type not null,
  status run_status,
  title text,
  safe_payload jsonb not null default '{}'::jsonb,
  payload_ref uuid references encrypted_payloads(id) on delete set null,
  risk risk_level,
  sensitivity sensitivity_level not null default 'internal',
  tool_name text,
  receipt_id uuid references tool_call_receipts(id) on delete set null,
  approval_id uuid references approval_requests(id) on delete set null,
  policy_decision_event_id uuid references policy_decision_events(id) on delete set null,
  hook_event_id uuid references hook_events(id) on delete set null,
  war_room_event_id uuid references war_room_events(id) on delete set null,
  context_snapshot_id uuid,
  contract_hash text,
  state_hash text,
  idempotency_key text,
  occurred_at timestamptz not null default now(),
  metadata jsonb not null default '{}'::jsonb,
  constraint run_events_scope_check check (
    (scope = 'global' and project_id is null)
    or (scope = 'project' and project_id is not null)
  ),
  constraint run_events_sequence_unique unique (run_id, sequence)
);

create unique index if not exists runs_idempotency_idx
  on runs (
    workspace_id,
    coalesce(project_id, '00000000-0000-0000-0000-000000000000'::uuid),
    coalesce(session_id, '00000000-0000-0000-0000-000000000000'::uuid),
    actor_id,
    idempotency_key
  )
  where idempotency_key is not null;

create unique index if not exists run_events_idempotency_idx
  on run_events(run_id, idempotency_key)
  where idempotency_key is not null;

create index if not exists runs_scope_updated_idx
  on runs(workspace_id, project_id, session_id, actor_id, updated_at desc);

create index if not exists run_events_scope_sequence_idx
  on run_events(workspace_id, project_id, session_id, actor_id, sequence);

create index if not exists run_events_run_sequence_idx
  on run_events(run_id, sequence);

create or replace function append_run_event(
  p_id uuid,
  p_run_id uuid,
  p_workspace_id uuid,
  p_project_id uuid,
  p_owner_id uuid,
  p_scope resource_scope,
  p_session_id uuid,
  p_actor_id uuid,
  p_surface agent_surface,
  p_event_type run_event_type,
  p_status run_status,
  p_title text,
  p_safe_payload jsonb,
  p_payload_ref uuid,
  p_risk risk_level,
  p_sensitivity sensitivity_level,
  p_tool_name text,
  p_receipt_id uuid,
  p_approval_id uuid,
  p_policy_decision_event_id uuid,
  p_hook_event_id uuid,
  p_war_room_event_id uuid,
  p_context_snapshot_id uuid,
  p_contract_hash text,
  p_state_hash text,
  p_idempotency_key text,
  p_occurred_at timestamptz,
  p_metadata jsonb
)
returns run_events
security definer
set search_path = public
language plpgsql
as $$
declare
  v_run runs%rowtype;
  v_existing run_events%rowtype;
  v_event run_events%rowtype;
  v_next_sequence bigint;
  v_next_status run_status;
begin
  select *
  into v_run
  from runs
  where id = p_run_id
    and workspace_id = p_workspace_id
  for update;

  if not found then
    raise exception 'run % not found in workspace %', p_run_id, p_workspace_id using errcode = 'P0002';
  end if;

  if not (
    v_run.project_id = p_project_id
    or (v_run.project_id is null and p_project_id is null)
  ) then
    raise exception 'run % project scope mismatch', p_run_id using errcode = '42501';
  end if;

  if p_idempotency_key is not null then
    select *
    into v_existing
    from run_events
    where run_id = p_run_id
      and idempotency_key = p_idempotency_key;

    if found then
      return v_existing;
    end if;
  end if;

  v_next_sequence := coalesce(v_run.last_sequence, 0) + 1;

  insert into run_events (
    id,
    run_id,
    sequence,
    workspace_id,
    project_id,
    owner_id,
    scope,
    session_id,
    actor_id,
    surface,
    event_type,
    status,
    title,
    safe_payload,
    payload_ref,
    risk,
    sensitivity,
    tool_name,
    receipt_id,
    approval_id,
    policy_decision_event_id,
    hook_event_id,
    war_room_event_id,
    context_snapshot_id,
    contract_hash,
    state_hash,
    idempotency_key,
    occurred_at,
    metadata
  )
  values (
    coalesce(p_id, gen_random_uuid()),
    p_run_id,
    v_next_sequence,
    p_workspace_id,
    p_project_id,
    p_owner_id,
    p_scope,
    p_session_id,
    p_actor_id,
    p_surface,
    p_event_type,
    p_status,
    p_title,
    coalesce(p_safe_payload, '{}'::jsonb),
    p_payload_ref,
    p_risk,
    coalesce(p_sensitivity, 'internal'::sensitivity_level),
    p_tool_name,
    p_receipt_id,
    p_approval_id,
    p_policy_decision_event_id,
    p_hook_event_id,
    p_war_room_event_id,
    p_context_snapshot_id,
    p_contract_hash,
    p_state_hash,
    p_idempotency_key,
    coalesce(p_occurred_at, now()),
    coalesce(p_metadata, '{}'::jsonb)
  )
  returning * into v_event;

  v_next_status := case p_event_type
    when 'ApprovalRequired' then 'waiting_approval'::run_status
    when 'RunFinished' then 'succeeded'::run_status
    when 'RunFailed' then 'failed'::run_status
    when 'RunCancelled' then 'cancelled'::run_status
    else coalesce(p_status, v_run.status)
  end;

  update runs
  set
    last_sequence = v_next_sequence,
    status = v_next_status,
    updated_at = v_event.occurred_at,
    finished_at = case
      when p_event_type in ('RunFinished', 'RunFailed') then v_event.occurred_at
      else finished_at
    end,
    cancelled_at = case
      when p_event_type = 'RunCancelled' then v_event.occurred_at
      else cancelled_at
    end
  where id = p_run_id;

  return v_event;
end;
$$;

alter table runs enable row level security;
alter table run_events enable row level security;

create policy "read runs"
on runs
for select
using (can_read_workspace(workspace_id));

create policy "write runs"
on runs
for all
using (can_write_workspace(workspace_id))
with check (can_write_workspace(workspace_id));

create policy "read run events"
on run_events
for select
using (can_read_workspace(workspace_id));

create policy "write run events"
on run_events
for all
using (can_write_workspace(workspace_id))
with check (can_write_workspace(workspace_id));
