-- Fix: claim_agent could never claim a holding-pen agent that had accrued any receipts.
--
-- The append-only chain guard (20260528000300) aborts ANY update of tool_call_receipts. But
-- claim_agent (20260528000700) re-homes a provisional pen's rows — tool_call_receipts included —
-- by issuing `update ... set workspace_id = <target>, owner_id = ..., project_id = ...` BEFORE it
-- deletes the provisional workspace. That update trips the guard (workspace_id is one of its
-- trigger columns) and aborts the whole claim transaction, so the delete-guard wiring's premise
-- ("claim_agent rehomes receipts first, so the cascade removes nothing, no opt-out needed") only
-- holds if the rehome itself can run — which it cannot once a pen has emitted even one receipt.
--
-- Distinguish a legitimate ownership re-home from a tamper edit: the re-home repoints ONLY the
-- ownership columns (workspace_id / project_id / owner_id) and leaves every integrity column
-- (sequence, previous_receipt_hash, receipt_hash, actor_id, session_id) byte-for-byte unchanged,
-- so the receipt content and hash chain are untouched — the append-only guarantee (content +
-- ordering are immutable, rows cannot be deleted/truncated) is fully preserved. Permit exactly
-- that shape; any change to a chain/identity column still aborts as tamper, as before.
--
-- This replaces only the guard function; the existing tool_call_receipts_chain_guard trigger keeps
-- calling it by name. No claim_agent rewrite is required (the rehome update now simply succeeds).
--
-- NOTE: not exercised by the vitest suite (no Postgres). Apply via `pnpm db:push` and verify on a
-- real database (claim_agent succeeds for a pen with receipts; a direct UPDATE of receipt_hash /
-- sequence still raises 23514) before relying on it.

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
    -- Allow an ownership-only re-home (workspace_id / project_id / owner_id) that preserves the
    -- entire hash chain; abort any other update as an append-only violation.
    if new.sequence is not distinct from old.sequence
       and new.previous_receipt_hash is not distinct from old.previous_receipt_hash
       and new.receipt_hash is not distinct from old.receipt_hash
       and new.actor_id is not distinct from old.actor_id
       and new.session_id is not distinct from old.session_id
    then
      return new;
    end if;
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
