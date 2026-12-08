-- Member lifecycle receipts participate in the same append-only receipt chain
-- as routed tool calls. Allocate their ledger position inside Postgres before
-- the chain trigger validates the insert.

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
  previous_hash text;
  previous_sequence integer;
  next_sequence integer;
begin
  perform assert_member_lifecycle_project_scope(target_workspace_id, target_project_id);

  perform pg_advisory_xact_lock(
    hashtext(target_workspace_id::text || ':' || coalesce(target_project_id::text, 'global')),
    hashtext(target_actor_id::text || ':sessionless')
  );

  select prior.receipt_hash, prior.sequence
    into previous_hash, previous_sequence
  from tool_call_receipts prior
  where prior.workspace_id = target_workspace_id
    and coalesce(prior.project_id, '00000000-0000-0000-0000-000000000000'::uuid)
      = coalesce(target_project_id, '00000000-0000-0000-0000-000000000000'::uuid)
    and prior.actor_id = target_actor_id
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
    target_actor_id,
    target_tool_name,
    'write',
    input_hash,
    output_hash,
    'executed',
    previous_hash,
    hash_member_lifecycle_payload(jsonb_build_object(
      'workspaceId', target_workspace_id,
      'projectId', target_project_id,
      'actorId', target_actor_id,
      'toolName', target_tool_name,
      'risk', 'write',
      'inputHash', input_hash,
      'outputHash', output_hash,
      'status', 'executed',
      'previousReceiptHash', previous_hash,
      'sequence', next_sequence
    )),
    next_sequence,
    jsonb_build_object('source', 'web-members-api'),
    now()
  )
  returning * into receipt_row;

  return to_jsonb(receipt_row);
end $$;
