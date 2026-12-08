-- Resolve member lifecycle receipts only inside a project that belongs to the target workspace.

create or replace function assert_member_lifecycle_project_scope(
  target_workspace_id uuid,
  target_project_id uuid
)
returns void
language plpgsql
security invoker
set search_path = public
as $$
begin
  if target_project_id is null then
    return;
  end if;

  if not exists (
    select 1
    from projects
    where id = target_project_id
      and workspace_id = target_workspace_id
  ) then
    raise exception 'Project does not belong to workspace.';
  end if;
end $$;

create or replace function ensure_web_receipt_actor(
  target_workspace_id uuid,
  target_project_id uuid,
  requesting_user uuid
)
returns uuid
language plpgsql
security invoker
set search_path = public, extensions
as $$
declare
  actor_id uuid;
begin
  perform assert_member_lifecycle_project_scope(target_workspace_id, target_project_id);

  select id into actor_id
  from agent_identities
  where workspace_id = target_workspace_id
    and owner_id = requesting_user
    and surface = 'web'
    and label = 'Web Control Plane'
  order by created_at asc
  limit 1;

  if actor_id is not null then
    return actor_id;
  end if;

  insert into agent_identities (
    workspace_id,
    project_id,
    owner_id,
    scope,
    surface,
    label,
    runtime_family,
    connection_mode,
    capabilities,
    display_name,
    external_subject,
    metadata
  )
  values (
    target_workspace_id,
    target_project_id,
    requesting_user,
    case when target_project_id is null then 'global'::resource_scope else 'project'::resource_scope end,
    'web',
    'Web Control Plane',
    'generic-agent',
    'webhook',
    array['receipt-write', 'member-lifecycle'],
    'Web Control Plane',
    'web:' || requesting_user::text,
    jsonb_build_object('managedBy', 'serai', 'purpose', 'web-member-lifecycle-receipts')
  )
  returning id into actor_id;

  return actor_id;
end $$;

create or replace function insert_member_lifecycle_receipt(
  target_workspace_id uuid,
  target_project_id uuid,
  target_actor_id uuid,
  target_owner_id uuid,
  target_tool_name text,
  target_input jsonb,
  target_output jsonb
)
returns jsonb
language plpgsql
security invoker
set search_path = public, extensions
as $$
declare
  receipt_row tool_call_receipts%rowtype;
  input_hash text := hash_member_lifecycle_payload(target_input);
  output_hash text := hash_member_lifecycle_payload(target_output);
begin
  perform assert_member_lifecycle_project_scope(target_workspace_id, target_project_id);

  insert into tool_call_receipts (
    workspace_id,
    project_id,
    owner_id,
    scope,
    actor_id,
    tool_name,
    risk,
    input_hash,
    output_hash,
    status,
    receipt_hash,
    metadata,
    completed_at
  )
  values (
    target_workspace_id,
    target_project_id,
    target_owner_id,
    case when target_project_id is null then 'global'::resource_scope else 'project'::resource_scope end,
    target_actor_id,
    target_tool_name,
    'write',
    input_hash,
    output_hash,
    'executed',
    hash_member_lifecycle_payload(jsonb_build_object(
      'workspaceId', target_workspace_id,
      'projectId', target_project_id,
      'actorId', target_actor_id,
      'toolName', target_tool_name,
      'risk', 'write',
      'inputHash', input_hash,
      'outputHash', output_hash,
      'status', 'executed'
    )),
    jsonb_build_object('source', 'web-members-api'),
    now()
  )
  returning * into receipt_row;

  return to_jsonb(receipt_row);
end $$;
