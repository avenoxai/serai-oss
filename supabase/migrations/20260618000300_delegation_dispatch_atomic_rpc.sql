-- Atomic delegation task materialization.
--
-- delegateTask now routes Supabase through this RPC so the workflow task and
-- delegation record are committed in one transaction after their receipts have
-- been committed by the TypeScript flush barrier. Racing delegates converge on
-- the workflow task idempotency key instead of relying on separate PostgREST
-- writes from per-process queues.

create or replace function public.create_delegation_task_once(
  p_task_id uuid,
  p_delegation_id uuid,
  p_workspace_id uuid,
  p_project_id uuid,
  p_owner_id uuid,
  p_actor_id uuid,
  p_assigned_actor_id uuid,
  p_assigned_surface public.agent_surface,
  p_provider_adapter text,
  p_run_id uuid,
  p_fan_out_group_id uuid,
  p_parent_task_id uuid,
  p_context_snapshot_id uuid,
  p_task_status public.workflow_task_status,
  p_delegation_status public.delegation_record_status,
  p_task_title text,
  p_task_description text,
  p_target_tool_name text,
  p_target_recipe_id uuid,
  p_target_recipe_slug text,
  p_target_workflow_id uuid,
  p_approval_id uuid,
  p_receipt_id uuid,
  p_delegation_receipt_id uuid,
  p_task_idempotency_key text,
  p_safe_input jsonb,
  p_source_receipt_ids uuid[],
  p_lane_claims text[],
  p_task_metadata jsonb,
  p_instructions text,
  p_safe_context jsonb,
  p_delegation_metadata jsonb,
  p_created_at timestamptz,
  p_updated_at timestamptz
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  task_row public.workflow_tasks%rowtype;
  delegation_row public.delegation_records%rowtype;
  task_scope public.resource_scope;
begin
  if p_task_idempotency_key is null or p_task_idempotency_key = '' then
    raise exception 'create_delegation_task_once requires p_task_idempotency_key';
  end if;
  if p_receipt_id is null then
    raise exception 'create_delegation_task_once requires p_receipt_id';
  end if;
  if p_delegation_receipt_id is null then
    raise exception 'create_delegation_task_once requires p_delegation_receipt_id';
  end if;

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
      run_id,
      actor_id,
      assigned_actor_id,
      assigned_surface,
      provider_adapter,
      target_tool_name,
      target_recipe_id,
      target_recipe_slug,
      target_workflow_id,
      approval_id,
      receipt_id,
      idempotency_key,
      safe_input,
      source_receipt_ids,
      fan_out_group_id,
      parent_task_id,
      context_snapshot_id,
      lane_claims,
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
      'delegation'::public.workflow_task_kind,
      p_task_status,
      p_task_title,
      p_task_description,
      p_run_id,
      p_actor_id,
      p_assigned_actor_id,
      p_assigned_surface,
      p_provider_adapter,
      p_target_tool_name,
      p_target_recipe_id,
      p_target_recipe_slug,
      p_target_workflow_id,
      p_approval_id,
      p_receipt_id,
      p_task_idempotency_key,
      coalesce(p_safe_input, '{}'::jsonb),
      coalesce(p_source_receipt_ids, '{}'::uuid[]),
      p_fan_out_group_id,
      p_parent_task_id,
      p_context_snapshot_id,
      coalesce(p_lane_claims, '{}'::text[]),
      1,
      p_created_at,
      p_updated_at,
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
      raise exception 'delegation task idempotency conflict could not be resolved';
    end if;
  end;

  select *
  into delegation_row
  from public.delegation_records
  where task_id = task_row.id
  for update;

  if not found then
    begin
      insert into public.delegation_records (
        id,
        workspace_id,
        project_id,
        owner_id,
        scope,
        task_id,
        run_id,
        actor_id,
        assigned_actor_id,
        assigned_surface,
        provider_adapter,
        target_tool_name,
        target_recipe_id,
        target_workflow_id,
        status,
        approval_id,
        receipt_id,
        instructions,
        safe_context,
        fan_out_group_id,
        parent_task_id,
        context_snapshot_id,
        lane_claims,
        created_at,
        updated_at,
        metadata
      )
      values (
        p_delegation_id,
        p_workspace_id,
        p_project_id,
        p_owner_id,
        task_scope,
        task_row.id,
        coalesce(task_row.run_id, p_run_id),
        p_actor_id,
        p_assigned_actor_id,
        p_assigned_surface,
        p_provider_adapter,
        p_target_tool_name,
        p_target_recipe_id,
        p_target_workflow_id,
        p_delegation_status,
        p_approval_id,
        p_delegation_receipt_id,
        p_instructions,
        coalesce(p_safe_context, '{}'::jsonb),
        p_fan_out_group_id,
        p_parent_task_id,
        p_context_snapshot_id,
        coalesce(p_lane_claims, '{}'::text[]),
        p_created_at,
        p_updated_at,
        coalesce(p_delegation_metadata, '{}'::jsonb)
      )
      returning * into delegation_row;
    exception when unique_violation then
      select *
      into delegation_row
      from public.delegation_records
      where id = p_delegation_id
         or task_id = task_row.id
      for update;
    end;
  end if;

  if delegation_row.id is null then
    raise exception 'delegation record could not be resolved';
  end if;

  update public.workflow_tasks
  set delegation_id = coalesce(delegation_id, delegation_row.id),
      source_receipt_ids = coalesce((
        select array_agg(distinct receipt_id)
        from unnest(coalesce(source_receipt_ids, '{}'::uuid[]) || coalesce(p_source_receipt_ids, '{}'::uuid[])) as receipt_ids(receipt_id)
      ), '{}'::uuid[]),
      lane_claims = coalesce(p_lane_claims, lane_claims, '{}'::text[]),
      metadata = coalesce(metadata, '{}'::jsonb) || coalesce(p_task_metadata, '{}'::jsonb),
      updated_at = greatest(updated_at, p_updated_at)
  where id = task_row.id
  returning * into task_row;

  return jsonb_build_object(
    'task', to_jsonb(task_row),
    'delegation', to_jsonb(delegation_row),
    'idempotent', task_row.id <> p_task_id or delegation_row.id <> p_delegation_id
  );
end;
$$;

revoke execute on function public.create_delegation_task_once(
  uuid, uuid, uuid, uuid, uuid, uuid, uuid, public.agent_surface, text, uuid, uuid, uuid, uuid,
  public.workflow_task_status, public.delegation_record_status, text, text, text, uuid, text,
  uuid, uuid, uuid, uuid, text, jsonb, uuid[], text[], jsonb, text, jsonb, jsonb, timestamptz, timestamptz
) from public, anon, authenticated;
grant execute on function public.create_delegation_task_once(
  uuid, uuid, uuid, uuid, uuid, uuid, uuid, public.agent_surface, text, uuid, uuid, uuid, uuid,
  public.workflow_task_status, public.delegation_record_status, text, text, text, uuid, text,
  uuid, uuid, uuid, uuid, text, jsonb, uuid[], text[], jsonb, text, jsonb, jsonb, timestamptz, timestamptz
) to service_role;
