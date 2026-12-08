-- F6 (security audit 2026-07-06): narrow the tool_call_receipts append-only re-home exception.
--
-- 20260610000900 broadened the receipt append-only guard to fire on every column, but its UPDATE
-- branch still waves through ANY update whose only changed columns are workspace_id / project_id /
-- owner_id (a pure shape check, no proof the update is the sanctioned claim_agent re-home, no GUC,
-- no holding-pen check). Any service-role UPDATE of that shape can silently re-home or misattribute
-- a WORM receipt — mutating an append-only row a downstream hash-verifier would later find
-- inconsistent.
--
-- Fix: mirror the version-ledger narrowing (20260616000100) that already closed the identical
-- over-broad exception on resource_versions / checkpoints / checkpoint_items. Bind the shape-only
-- allowance to BOTH the transaction-local claim_agent marker
-- (current_setting('serai.allow_version_ledger_rehome')) AND a pending-enrollment holding-pen
-- source workspace. claim_agent sets that same GUC around its re-home loop (20260616000100:262 on
-- / :308 off), and that loop re-homes tool_call_receipts too — the table is in
-- agent_enrollment_rehome_tables() (20260702000100:195) — so the legitimate claim path keeps
-- working while an arbitrary shape-only UPDATE now aborts. At the instant claim_agent updates a
-- receipt row, old.workspace_id is the provisional pen (the loop targets `where workspace_id =
-- v_provisional`) and the enrollment row still has status = 'pending' with
-- provisional_workspace_id = that pen (status flips to 'claimed' AFTER the loop,
-- 20260616000100:312), so the EXISTS predicate is satisfied — exactly as it already is for the
-- version-ledger tables re-homed in the very same loop.
--
-- This change only NARROWS the exception; every other branch of the guard (the no-op short-circuit
-- added here to match the version-ledger fn, sequence presence, first-receipt rule, and the
-- predecessor-hash chain) is preserved byte-for-byte from 20260610000900.
--
-- Forward-only: replaces the function body only. The tool_call_receipts_chain_guard trigger
-- (created `before insert or update` in 20260610000900) references the function by name and is left
-- in place — exactly as 20260616000100 left the version-ledger triggers when it re-tightened their
-- functions.
--
-- NOTE: not exercised by the vitest suite (no Postgres in CI). Apply via `pnpm db:push` and verify
-- on a real database: claim_agent still succeeds for a pen that carries receipts; a direct
-- shape-only UPDATE (workspace_id / project_id / owner_id) WITHOUT the GUC now raises 23514.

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
    -- A true no-op update (no column changed at all) is always safe.
    if to_jsonb(new) = to_jsonb(old) then
      return new;
    end if;

    -- Allow an ownership-only re-home (workspace_id / project_id / owner_id) that preserves every
    -- other column byte-for-byte, but ONLY inside the sanctioned claim_agent transaction: the
    -- transaction-local marker must be set AND the source workspace must be a pending-enrollment
    -- holding pen. Abort any other update as an append-only violation.
    if (to_jsonb(new) - 'workspace_id' - 'project_id' - 'owner_id')
       = (to_jsonb(old) - 'workspace_id' - 'project_id' - 'owner_id')
       and current_setting('serai.allow_version_ledger_rehome', true) = 'on'
       and exists (
         select 1
         from public.agent_enrollments enrollment
         where enrollment.provisional_workspace_id = old.workspace_id
           and enrollment.status = 'pending'
       )
    then
      return new;
    end if;
    raise exception 'tool_call_receipts rows are append-only (only claim_agent re-home may update)'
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
