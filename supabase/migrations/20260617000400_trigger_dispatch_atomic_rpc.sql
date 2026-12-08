-- Atomic trigger dispatch materialization.
--
-- recordInboundEventAndDispatch now routes Supabase through this RPC so an inbound
-- event and its claimable triggered-run task are committed in one transaction. The
-- function converges racing redeliveries on the inbound idempotency key and the
-- trigger-dispatch task idempotency key, then links the event <-> task <-> trigger
-- triad without relying on separate PostgREST upserts from a stale local snapshot.

create or replace function public.record_inbound_event_dispatch_once(
  p_event_id uuid,
  p_task_id uuid,
  p_workspace_id uuid,
  p_project_id uuid,
  p_owner_id uuid,
  p_actor_id uuid,
  p_assigned_actor_id uuid,
  p_surface public.agent_surface,
  p_trigger_id uuid,
  p_source_provider text,
  p_source_event text,
  p_external_event_id text,
  p_idempotency_key text,
  p_payload_hash text,
  p_payload_ref uuid,
  p_safe_payload jsonb,
  p_event_metadata jsonb,
  p_received_at timestamptz,
  p_dispatched_at timestamptz,
  p_task_title text,
  p_task_description text,
  p_target_tool_name text,
  p_target_workflow_id uuid,
  p_safe_input jsonb,
  p_task_metadata jsonb,
  p_receipt_id uuid,
  p_task_idempotency_key text,
  p_source_receipt_ids uuid[]
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  event_row public.inbound_events%rowtype;
  task_row public.workflow_tasks%rowtype;
  trigger_row public.trigger_registrations%rowtype;
  task_actor_id uuid;
  task_scope public.resource_scope;
begin
  if p_idempotency_key is null or p_idempotency_key = '' then
    raise exception 'record_inbound_event_dispatch_once requires p_idempotency_key';
  end if;
  if p_task_idempotency_key is null or p_task_idempotency_key = '' then
    raise exception 'record_inbound_event_dispatch_once requires p_task_idempotency_key';
  end if;

  select *
  into event_row
  from public.inbound_events
  where workspace_id = p_workspace_id
    and (
      project_id = p_project_id
      or (project_id is null and p_project_id is null)
    )
    and source_provider = p_source_provider
    and source_event = p_source_event
    and idempotency_key = p_idempotency_key
  for update;

  if not found then
    begin
      insert into public.inbound_events (
        id,
        workspace_id,
        project_id,
        owner_id,
        scope,
        trigger_id,
        actor_id,
        surface,
        source_provider,
        source_event,
        external_event_id,
        idempotency_key,
        payload_hash,
        payload_ref,
        safe_payload,
        status,
        orphaned,
        received_at,
        metadata
      )
      values (
        p_event_id,
        p_workspace_id,
        p_project_id,
        p_owner_id,
        case when p_project_id is null then 'global'::public.resource_scope else 'project'::public.resource_scope end,
        p_trigger_id,
        p_actor_id,
        p_surface,
        p_source_provider,
        p_source_event,
        p_external_event_id,
        p_idempotency_key,
        p_payload_hash,
        p_payload_ref,
        coalesce(p_safe_payload, '{}'::jsonb),
        'received'::public.inbound_event_status,
        p_trigger_id is null,
        p_received_at,
        coalesce(p_event_metadata, '{}'::jsonb)
      )
      returning * into event_row;
    exception when unique_violation then
      select *
      into event_row
      from public.inbound_events
      where workspace_id = p_workspace_id
        and (
          project_id = p_project_id
          or (project_id is null and p_project_id is null)
        )
        and source_provider = p_source_provider
        and source_event = p_source_event
        and idempotency_key = p_idempotency_key
      for update;
    end;
  end if;

  if event_row.status = 'dispatched'::public.inbound_event_status
    and event_row.workflow_task_id is not null then
    select *
    into task_row
    from public.workflow_tasks
    where id = event_row.workflow_task_id;

    return jsonb_build_object(
      'event', to_jsonb(event_row),
      'task', case when task_row.id is null then null else to_jsonb(task_row) end,
      'dispatched', true,
      'idempotent', true
    );
  end if;

  if p_trigger_id is null then
    return jsonb_build_object('event', to_jsonb(event_row), 'task', null, 'dispatched', false, 'idempotent', true);
  end if;

  select *
  into trigger_row
  from public.trigger_registrations
  where id = p_trigger_id
    and workspace_id = p_workspace_id
    and (
      project_id = p_project_id
      or (project_id is null and p_project_id is null)
    )
    and status = 'active'::public.trigger_status
  for share;

  if not found or (trigger_row.target_tool_name is null and trigger_row.target_workflow_id is null) then
    return jsonb_build_object('event', to_jsonb(event_row), 'task', null, 'dispatched', false, 'idempotent', true);
  end if;

  task_actor_id := coalesce(trigger_row.actor_id, p_assigned_actor_id, p_actor_id);
  task_scope := case when p_project_id is null then 'global'::public.resource_scope else 'project'::public.resource_scope end;

  begin
    insert into public.workflow_tasks (
      id,
      workspace_id,
      project_id,
      owner_id,
      scope,
      kind,
      status,
      title,
      description,
      actor_id,
      assigned_actor_id,
      assigned_surface,
      target_tool_name,
      target_workflow_id,
      receipt_id,
      idempotency_key,
      safe_input,
      source_receipt_ids,
      inbound_event_id,
      trigger_id,
      version,
      created_at,
      updated_at,
      metadata
    )
    values (
      p_task_id,
      p_workspace_id,
      p_project_id,
      p_owner_id,
      task_scope,
      'triggered-run'::public.workflow_task_kind,
      'waiting_agent'::public.workflow_task_status,
      p_task_title,
      p_task_description,
      p_actor_id,
      task_actor_id,
      null,
      coalesce(trigger_row.target_tool_name, p_target_tool_name),
      coalesce(trigger_row.target_workflow_id, p_target_workflow_id),
      p_receipt_id,
      p_task_idempotency_key,
      coalesce(p_safe_input, '{}'::jsonb),
      coalesce(p_source_receipt_ids, '{}'::uuid[]),
      event_row.id,
      trigger_row.id,
      1,
      p_dispatched_at,
      p_dispatched_at,
      coalesce(p_task_metadata, '{}'::jsonb)
    )
    returning * into task_row;
  exception when unique_violation then
    select *
    into task_row
    from public.workflow_tasks
    where workspace_id = p_workspace_id
      and (
        project_id = p_project_id
        or (project_id is null and p_project_id is null)
      )
      and actor_id = p_actor_id
      and idempotency_key = p_task_idempotency_key
    for update;

    if task_row.id is null then
      raise exception 'trigger dispatch task idempotency conflict could not be resolved';
    end if;
  end;

  update public.workflow_tasks
  set inbound_event_id = coalesce(inbound_event_id, event_row.id),
      trigger_id = coalesce(trigger_id, trigger_row.id),
      metadata = coalesce(metadata, '{}'::jsonb) || coalesce(p_task_metadata, '{}'::jsonb),
      updated_at = greatest(updated_at, p_dispatched_at)
  where id = task_row.id
  returning * into task_row;

  update public.inbound_events
  set trigger_id = coalesce(trigger_id, trigger_row.id),
      actor_id = coalesce(actor_id, p_actor_id),
      surface = coalesce(surface, p_surface),
      status = 'dispatched'::public.inbound_event_status,
      orphaned = false,
      dispatched_at = coalesce(dispatched_at, p_dispatched_at),
      workflow_task_id = task_row.id,
      metadata = coalesce(metadata, '{}'::jsonb) || coalesce(p_event_metadata, '{}'::jsonb)
  where id = event_row.id
  returning * into event_row;

  return jsonb_build_object(
    'event', to_jsonb(event_row),
    'task', to_jsonb(task_row),
    'dispatched', true,
    'idempotent', task_row.id <> p_task_id or event_row.id <> p_event_id
  );
end;
$$;

revoke execute on function public.record_inbound_event_dispatch_once(
  uuid, uuid, uuid, uuid, uuid, uuid, uuid, public.agent_surface, uuid, text, text, text, text, text,
  uuid, jsonb, jsonb, timestamptz, timestamptz, text, text, text, uuid, jsonb, jsonb, uuid, text, uuid[]
) from public, anon, authenticated;
grant execute on function public.record_inbound_event_dispatch_once(
  uuid, uuid, uuid, uuid, uuid, uuid, uuid, public.agent_surface, uuid, text, text, text, text, text,
  uuid, jsonb, jsonb, timestamptz, timestamptz, text, text, text, uuid, jsonb, jsonb, uuid, text, uuid[]
) to service_role;
