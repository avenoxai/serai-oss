-- Owner API keys: show-once personal keys for full-account REST access.
--
-- Raw key material is never persisted. The web profile route stores sha256 hashes only; the
-- owner REST bridge resolves a presented `serai_pat_...` through this table, mints a short-lived
-- hub JWT, and then uses the existing auth.uid()/RLS/RPC paths as the key owner.

create table if not exists public.owner_api_keys (
  id uuid primary key default gen_random_uuid(),
  owner_id uuid not null references auth.users(id) on delete cascade,
  label text not null,
  key_hash text not null unique,
  key_preview text not null,
  created_at timestamptz not null default now(),
  last_used_at timestamptz,
  expires_at timestamptz,
  revoked_at timestamptz,
  constraint owner_api_keys_label_not_blank check (btrim(label) <> ''),
  constraint owner_api_keys_hash_shape check (key_hash ~ '^[0-9a-f]{64}$'),
  constraint owner_api_keys_preview_shape check (
    key_preview ~ '^serai_pat_\\.\\.\\.[A-Za-z0-9_-]{6}$'
  )
);

create index if not exists owner_api_keys_owner_created_idx
  on public.owner_api_keys(owner_id, created_at desc);

create index if not exists owner_api_keys_active_hash_idx
  on public.owner_api_keys(key_hash)
  where revoked_at is null;

alter table public.owner_api_keys enable row level security;

drop policy if exists owner_api_keys_select_own on public.owner_api_keys;
create policy owner_api_keys_select_own on public.owner_api_keys
  for select to authenticated
  using (owner_id = auth.uid());

drop policy if exists owner_api_keys_insert_own on public.owner_api_keys;
create policy owner_api_keys_insert_own on public.owner_api_keys
  for insert to authenticated
  with check (owner_id = auth.uid());

drop policy if exists owner_api_keys_update_own on public.owner_api_keys;
create policy owner_api_keys_update_own on public.owner_api_keys
  for update to authenticated
  using (owner_id = auth.uid())
  with check (owner_id = auth.uid());

revoke all on public.owner_api_keys from public, anon;
grant select, insert, update on public.owner_api_keys to authenticated, service_role;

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
  if auth.uid() is null or auth.uid() <> target_owner_id then
    raise exception 'authentication required' using errcode = '28000';
  end if;

  perform assert_member_lifecycle_project_scope(target_workspace_id, target_project_id);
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

revoke execute on function public.insert_owner_api_key_receipt(uuid, uuid, uuid, uuid, text, jsonb, jsonb)
  from public, anon;
grant execute on function public.insert_owner_api_key_receipt(uuid, uuid, uuid, uuid, text, jsonb, jsonb)
  to authenticated, service_role;
