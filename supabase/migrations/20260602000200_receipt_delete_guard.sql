-- Audit ledger: make tool_call_receipts tamper-PROOF, not just tamper-evident.
-- The chain trigger (20260528000300) already blocks UPDATE of chain columns, but DELETE/TRUNCATE
-- were still reachable: the "write receipts" FOR ALL policy granted delete to writers, and nothing
-- stopped a service_role delete/truncate (service_role bypasses RLS entirely). A delete left only a
-- sequence gap. This closes those holes for any non-superuser path.

-- 1. Guard function — the load-bearing backstop. Triggers fire for every role, including
--    service_role, so this is what actually makes the ledger append-only against a privileged
--    actor (RLS alone cannot — service_role ignores it). A deliberate, in-transaction teardown can
--    opt out by setting `serai.allow_receipt_delete = 'on'` (a SECURITY DEFINER teardown RPC that
--    is intentionally discarding an unclaimed provisional pen, after rehoming any durable history).
--    Default-deny: any DELETE/TRUNCATE without that flag is refused.
create or replace function public.forbid_tool_call_receipt_delete()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  if current_setting('serai.allow_receipt_delete', true) = 'on' then
    -- BEFORE DELETE (row) must return OLD to allow the row; BEFORE TRUNCATE (statement) ignores it.
    return case when tg_op = 'DELETE' then old else null end;
  end if;
  raise exception 'tool_call_receipts are append-only and cannot be deleted'
    using errcode = '23514';
end;
$$;

-- Row-level DELETE guard.
drop trigger if exists tool_call_receipts_delete_guard on public.tool_call_receipts;
create trigger tool_call_receipts_delete_guard
before delete on public.tool_call_receipts
for each row
execute function public.forbid_tool_call_receipt_delete();

-- Statement-level TRUNCATE guard. Row-level DELETE triggers never fire on TRUNCATE, so without this
-- a single `TRUNCATE tool_call_receipts` (a privilege every service_role connection holds) would
-- wipe the whole ledger with no trace. (Note: `session_replication_role = replica` and superuser
-- remain outside DB-trigger enforcement — that is inherent to Postgres, not closable here.)
drop trigger if exists tool_call_receipts_truncate_guard on public.tool_call_receipts;
create trigger tool_call_receipts_truncate_guard
before truncate on public.tool_call_receipts
for each statement
execute function public.forbid_tool_call_receipt_delete();

-- 2. Split the broad write policy. The old "write receipts" FOR ALL policy implicitly granted
--    UPDATE and DELETE to any workspace writer. Replace it with an INSERT-only policy; the chain
--    trigger already forbids UPDATE, the delete guard forbids DELETE, and dropping the grant means
--    non-service roles cannot even attempt them (defense in depth). SELECT stays on "read receipts".
drop policy if exists "write receipts" on tool_call_receipts;
drop policy if exists "insert receipts" on tool_call_receipts;
create policy "insert receipts" on tool_call_receipts
  for insert with check (can_write_workspace(workspace_id));

-- Teardown note: tool_call_receipts.workspace_id / project_id / actor_id are ON DELETE CASCADE, so
-- deleting a workspace/project/actor cascades into receipts and now aborts on this guard — by
-- design, audit history is not erased by nuking its owner. The teardown RPCs that drop an unclaimed
-- provisional pen (revoke_agent_enrollment_by_token, expire_stale_agent_enrollments) opt out via the
-- function-scoped `serai.allow_receipt_delete = 'on'` GUC; that wiring ships in
-- 20260602000150_receipt_delete_guard_teardown_wiring.sql, which is ordered to run immediately
-- before this migration so the opt-out is already in place the moment the guard exists. claim_agent
-- does NOT need the opt-out: it rehomes the provisional workspace's receipts to the target workspace
-- before deleting it, so the cascade removes nothing.
