create or replace function public.assert_tool_call_receipt_chain()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  expected_previous_hash text;
begin
  if tg_op = 'UPDATE' then
    raise exception 'tool_call_receipts chain columns are append-only'
      using errcode = '23514';
  end if;

  if new.sequence is null then
    raise exception 'tool_call_receipts.sequence is required for receipt chain integrity'
      using errcode = '23514';
  end if;

  if new.sequence = 1 then
    if new.previous_receipt_hash is not null then
      raise exception 'first receipt in a ledger must not declare a previous hash'
        using errcode = '23514';
    end if;
    return new;
  end if;

  select prior.receipt_hash
    into expected_previous_hash
  from public.tool_call_receipts prior
  where prior.workspace_id = new.workspace_id
    and coalesce(prior.project_id, '00000000-0000-0000-0000-000000000000'::uuid)
      = coalesce(new.project_id, '00000000-0000-0000-0000-000000000000'::uuid)
    and prior.actor_id = new.actor_id
    and coalesce(prior.session_id, '00000000-0000-0000-0000-000000000000'::uuid)
      = coalesce(new.session_id, '00000000-0000-0000-0000-000000000000'::uuid)
    and prior.sequence = new.sequence - 1
  for share;

  if expected_previous_hash is null then
    raise exception 'receipt chain predecessor is missing for sequence %', new.sequence
      using errcode = '23514';
  end if;

  if new.previous_receipt_hash <> expected_previous_hash or new.previous_receipt_hash is null then
    raise exception 'receipt chain predecessor hash mismatch for sequence %', new.sequence
      using errcode = '23514';
  end if;

  return new;
end;
$$;

drop trigger if exists tool_call_receipts_chain_guard on public.tool_call_receipts;

create trigger tool_call_receipts_chain_guard
before insert or update of workspace_id, project_id, actor_id, session_id, sequence, previous_receipt_hash, receipt_hash
on public.tool_call_receipts
for each row
execute function public.assert_tool_call_receipt_chain();
