-- Forward-only SEC-01 repair for owner-key receipt authorization.
--
-- Keep this migration as one top-level statement. The linked project's migration transport can
-- reject multi-command prepared statements, so the DO block executes the definition and ACL
-- statements separately while preserving one transaction and no execute-grant gap.

do $migration$
begin
  execute $owner_api_key_receipt_definition$
create or replace function public.insert_owner_api_key_receipt(
  target_workspace_id uuid,
  target_project_id uuid,
  target_owner_id uuid,
  target_key_id uuid,
  target_tool_name text,
  target_input jsonb,
  target_output jsonb
)
returns jsonb
language plpgsql
security definer
set search_path = public, extensions
as $$
declare
  receipt_actor_id uuid;
  receipt_row tool_call_receipts%rowtype;
  input_hash text := hash_member_lifecycle_payload(coalesce(target_input, '{}'::jsonb));
  output_hash text := hash_member_lifecycle_payload(coalesce(target_output, '{}'::jsonb));
  previous_hash text;
  previous_sequence integer;
  next_sequence integer;
begin
  if auth.uid() is null then
    raise exception 'authentication required' using errcode = '28000';
  end if;

  if auth.uid() <> target_owner_id then
    raise exception 'owner scope mismatch' using errcode = '42501';
  end if;

  if not public.can_write_workspace(target_workspace_id) then
    raise exception 'write authority required for target workspace' using errcode = '42501';
  end if;

  if not exists (
    select 1
    from public.owner_api_keys owner_key
    where owner_key.id = target_key_id
      and owner_key.owner_id = target_owner_id
      and owner_key.revoked_at is null
      and (owner_key.expires_at is null or owner_key.expires_at > now())
  ) then
    raise exception 'owner API key is not active for target owner' using errcode = '42501';
  end if;

  if target_tool_name = any (array[
    'owner_api_create_project',
    'owner_api_rename_project',
    'owner_api_install_agent_template'
  ]::text[]) and target_project_id is null then
    raise exception 'project scope required for target tool' using errcode = '42501';
  end if;

  if target_project_id is not null and not exists (
    select 1
    from public.projects project_row
    where project_row.id = target_project_id
      and project_row.workspace_id = target_workspace_id
  ) then
    raise exception 'project does not belong to workspace' using errcode = '42501';
  end if;

  receipt_actor_id := ensure_web_receipt_actor(target_workspace_id, target_project_id, target_owner_id);

  perform pg_advisory_xact_lock(
    hashtext(target_workspace_id::text || ':' || coalesce(target_project_id::text, 'global')),
    hashtext(receipt_actor_id::text || ':sessionless')
  );

  select prior.receipt_hash, prior.sequence
    into previous_hash, previous_sequence
  from tool_call_receipts prior
  where prior.workspace_id = target_workspace_id
    and coalesce(prior.project_id, '00000000-0000-0000-0000-000000000000'::uuid)
      = coalesce(target_project_id, '00000000-0000-0000-0000-000000000000'::uuid)
    and prior.actor_id = receipt_actor_id
    and prior.session_id is null
    and prior.sequence is not null
  order by prior.sequence desc
  limit 1
  for update;

  next_sequence := coalesce(previous_sequence, 0) + 1;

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
    previous_receipt_hash,
    receipt_hash,
    sequence,
    metadata,
    completed_at
  )
  values (
    target_workspace_id,
    target_project_id,
    target_owner_id,
    case when target_project_id is null then 'global'::resource_scope else 'project'::resource_scope end,
    receipt_actor_id,
    target_tool_name,
    'write',
    input_hash,
    output_hash,
    'executed',
    previous_hash,
    hash_member_lifecycle_payload(jsonb_build_object(
      'workspaceId', target_workspace_id,
      'projectId', target_project_id,
      'actorId', receipt_actor_id,
      'toolName', target_tool_name,
      'risk', 'write',
      'inputHash', input_hash,
      'outputHash', output_hash,
      'status', 'executed',
      'previousReceiptHash', previous_hash,
      'sequence', next_sequence,
      'ownerApiKeyId', target_key_id
    )),
    next_sequence,
    jsonb_build_object(
      'source', 'owner-api-key',
      'ownerApiKeyId', target_key_id,
      'ownerId', target_owner_id
    ),
    now()
  )
  returning * into receipt_row;

  return to_jsonb(receipt_row);
end $$;
$owner_api_key_receipt_definition$;

  execute $owner_api_key_receipt_revoke$
revoke execute on function public.insert_owner_api_key_receipt(uuid, uuid, uuid, uuid, text, jsonb, jsonb)
  from public, anon, authenticated;
$owner_api_key_receipt_revoke$;

  execute $owner_api_key_receipt_grant$
grant execute on function public.insert_owner_api_key_receipt(uuid, uuid, uuid, uuid, text, jsonb, jsonb)
  to authenticated, service_role;
$owner_api_key_receipt_grant$;
end
$migration$;
