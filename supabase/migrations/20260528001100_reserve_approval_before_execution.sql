alter table approval_requests
  add column if not exists consumption_reservation_id uuid;

create unique index if not exists approval_requests_consumption_reservation_idx
  on approval_requests(consumption_reservation_id)
  where consumption_reservation_id is not null;

create or replace function public.reserve_approval_once(
  p_approval_id uuid,
  p_reservation_id uuid,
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
      consumption_reservation_id = coalesce(consumption_reservation_id, p_reservation_id)
  where id = p_approval_id
    and (
      consumed_at is null
      or consumption_reservation_id = p_reservation_id
      or consumed_receipt_id = p_reservation_id
    )
  returning * into updated;

  if updated.id is null then
    raise exception 'approval has already been consumed'
      using errcode = '23505';
  end if;

  return updated;
end;
$$;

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
      consumption_reservation_id = coalesce(consumption_reservation_id, p_receipt_id),
      consumed_receipt_id = coalesce(consumed_receipt_id, p_receipt_id)
  where id = p_approval_id
    and (
      consumed_at is null
      or consumed_receipt_id = p_receipt_id
      or (consumption_reservation_id = p_receipt_id and consumed_receipt_id is null)
    )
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

create or replace function public.release_approval_reservation(
  p_approval_id uuid,
  p_reservation_id uuid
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
  set consumed_at = null,
      consumption_reservation_id = null
  where id = p_approval_id
    and consumption_reservation_id = p_reservation_id
    and consumed_receipt_id is null
  returning * into updated;

  return updated;
end;
$$;

revoke execute on function public.reserve_approval_once(uuid, uuid, timestamptz) from public, anon, authenticated;
grant execute on function public.reserve_approval_once(uuid, uuid, timestamptz) to service_role;

revoke execute on function public.consume_approval_once(uuid, uuid, timestamptz) from public, anon, authenticated;
grant execute on function public.consume_approval_once(uuid, uuid, timestamptz) to service_role;

revoke execute on function public.release_approval_reservation(uuid, uuid) from public, anon, authenticated;
grant execute on function public.release_approval_reservation(uuid, uuid) to service_role;
