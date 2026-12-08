-- T1-3: broaden the receipt append-only guard to every column.
--
-- The chain guard trigger (20260528000300, function last revised in 20260606000200) fires only
-- `before insert or update OF <seven chain/identity columns>`. Any UPDATE that touches none of
-- those columns — status, input_hash, output_hash, metadata, safe_summary, tool_name, risk,
-- approval_id, started_at, completed_at — never invokes the guard at all, so a service-role path
-- can rewrite the substance of a receipt while the hash chain stays "intact". The ledger was
-- tamper-evident only for the chain columns.
--
-- Fix in two parts:
--   1. Recreate the trigger without the column list so EVERY update fires the guard.
--   2. Tighten the function's UPDATE branch: instead of "chain columns unchanged → allow"
--      (which would now wave through status/metadata rewrites), permit exactly the sanctioned
--      claim_agent re-home shape — only workspace_id / project_id / owner_id may differ — by
--      comparing the full row as jsonb minus those three keys. Every other update aborts.
--      The jsonb comparison also future-proofs the guard: new columns are protected by default.
--
-- NOTE: not exercised by the vitest suite (no Postgres). Apply via `pnpm db:push` and verify on a
-- real database: claim_agent still succeeds for a pen with receipts; a direct UPDATE of status,
-- metadata, output_hash, or receipt_hash raises 23514.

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
    -- Allow an ownership-only re-home (workspace_id / project_id / owner_id) that preserves
    -- every other column byte-for-byte; abort any other update as an append-only violation.
    if (to_jsonb(new) - 'workspace_id' - 'project_id' - 'owner_id')
       = (to_jsonb(old) - 'workspace_id' - 'project_id' - 'owner_id')
    then
      return new;
    end if;
    raise exception 'tool_call_receipts rows are append-only (only ownership re-home may update)'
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

revoke execute on function public.assert_tool_call_receipt_chain() from public, anon, authenticated;

drop trigger if exists tool_call_receipts_chain_guard on public.tool_call_receipts;

create trigger tool_call_receipts_chain_guard
before insert or update
on public.tool_call_receipts
for each row
execute function public.assert_tool_call_receipt_chain();
