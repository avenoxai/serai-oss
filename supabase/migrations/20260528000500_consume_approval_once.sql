create or replace function public.consume_approval_once(
  p_approval_id uuid,
  p_receipt_id uuid,
  p_consumed_at timestamptz default now()
)
returns public.approval_requests
language plpgsql
security definer
set search_path = public
as $$
declare
  updated public.approval_requests%rowtype;
begin
  update public.approval_requests
  set consumed_at = coalesce(consumed_at, p_consumed_at),
      consumed_receipt_id = coalesce(consumed_receipt_id, p_receipt_id)
  where id = p_approval_id
    and (consumed_at is null or consumed_receipt_id = p_receipt_id)
  returning * into updated;

  if updated.id is null then
    raise exception 'approval has already been consumed'
      using errcode = '23505';
  end if;

  insert into public.approval_consumptions (
    id,
    workspace_id,
    project_id,
    approval_id,
    receipt_id,
    actor_id,
    input_hash,
    consumed_at
  )
  values (
    gen_random_uuid(),
    updated.workspace_id,
    updated.project_id,
    updated.id,
    p_receipt_id,
    updated.actor_id,
    updated.input_hash,
    updated.consumed_at
  )
  on conflict (approval_id) do update
    set receipt_id = excluded.receipt_id,
        consumed_at = excluded.consumed_at
    where approval_consumptions.receipt_id = excluded.receipt_id;

  return updated;
end;
$$;

revoke execute on function public.consume_approval_once(uuid, uuid, timestamptz) from public, anon, authenticated;
grant execute on function public.consume_approval_once(uuid, uuid, timestamptz) to service_role;
