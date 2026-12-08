-- Replace append_run_event's run-row FOR UPDATE with a per-run advisory
-- transaction lock so distinct runs do not contend while preserving exact
-- sequence allocation and terminal-state semantics for each run.

-- Keep the durable run status under the same transition rules as core:
-- receipt/tool events may add timeline detail, but only run lifecycle events
-- may terminal a run, and terminal runs are immutable after idempotency replay.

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
set lock_timeout = '5s'
set statement_timeout = '15s'
language plpgsql
as $$
declare
  v_run runs%rowtype;
  v_existing run_events%rowtype;
  v_event run_events%rowtype;
  v_next_sequence bigint;
  v_next_status run_status;
begin
  perform pg_advisory_xact_lock(hashtext('append_run_event'), hashtext(p_run_id::text));

  select *
  into v_run
  from runs
  where id = p_run_id
    and workspace_id = p_workspace_id;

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

  if v_run.status in ('succeeded'::run_status, 'failed'::run_status, 'cancelled'::run_status) then
    raise exception 'run % is already %; cannot append %', p_run_id, v_run.status, p_event_type using errcode = 'P0003';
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

  v_next_status := case
    when p_event_type = 'ApprovalRequired' then 'waiting_approval'::run_status
    when p_event_type = 'RunFinished' then 'succeeded'::run_status
    when p_event_type = 'RunFailed' then 'failed'::run_status
    when p_event_type = 'RunCancelled' then 'cancelled'::run_status
    when p_event_type = 'ToolResult' and p_status = 'blocked'::run_status then 'blocked'::run_status
    else v_run.status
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

revoke execute on function public.append_run_event(
  uuid,
  uuid,
  uuid,
  uuid,
  uuid,
  resource_scope,
  uuid,
  uuid,
  agent_surface,
  run_event_type,
  run_status,
  text,
  jsonb,
  uuid,
  risk_level,
  sensitivity_level,
  text,
  uuid,
  uuid,
  uuid,
  uuid,
  uuid,
  uuid,
  text,
  text,
  text,
  timestamptz,
  jsonb
) from public, anon, authenticated;

grant execute on function public.append_run_event(
  uuid,
  uuid,
  uuid,
  uuid,
  uuid,
  resource_scope,
  uuid,
  uuid,
  agent_surface,
  run_event_type,
  run_status,
  text,
  jsonb,
  uuid,
  risk_level,
  sensitivity_level,
  text,
  uuid,
  uuid,
  uuid,
  uuid,
  uuid,
  uuid,
  text,
  text,
  text,
  timestamptz,
  jsonb
) to service_role;
