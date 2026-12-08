-- Wire the receipt-delete guard's teardown opt-out into the two RPCs that DISCARD an unclaimed
-- provisional workspace (and therefore cascade-delete its tool_call_receipts). Runs BEFORE the
-- guard itself (20260602000200) so the ledger is never made append-only without its opt-out
-- already in place.
--
-- Context: 20260602000200 makes tool_call_receipts append-only by aborting any DELETE/TRUNCATE
-- unless the transaction-local GUC `serai.allow_receipt_delete = 'on'` is set. tool_call_receipts
-- cascades from workspace_id / project_id / actor_id (all ON DELETE CASCADE). Auditing every RPC
-- that can reach a receipt via cascade:
--
--   * claim_agent (latest def 20260528000700): REHOMES every provisional-workspace row —
--     tool_call_receipts included (it is in agent_enrollment_rehome_tables()) — to the target
--     workspace BEFORE it deletes the provisional workspace. By delete time the provisional
--     workspace holds zero receipts, so the cascade removes nothing and the guard never fires.
--     No opt-out needed. (This is exactly why the guard's own note lists only the two discard
--     paths below and deliberately omits claim_agent.)
--   * revoke_agent_enrollment_by_token (body from 20260528000750) and
--     expire_stale_agent_enrollments (body from 20260525000100): DISCARD an unclaimed pen with NO
--     rehome, so `delete from workspaces where id = <provisional>` cascades into any receipts that
--     pen accrued and would trip the guard. These two — and only these two — must opt out.
--
-- Verified there is no other teardown path into receipts: no RPC deletes from projects or
-- agent_identities, no code path deletes tool_call_receipts directly, and nothing TRUNCATEs a
-- receipt-cascading table.
--
-- Mechanism: the transaction-local set_config the guard's note prescribes, called immediately
-- before each `delete from workspaces`. (A per-function `ALTER FUNCTION ... SET` would be tidier,
-- but Supabase's non-superuser `postgres` role cannot persist a custom placeholder GUC in pg_proc
-- — "permission denied to set parameter", SQLSTATE 42501 — whereas a runtime set_config of a
-- placeholder is allowed to any role.) Each function is reproduced verbatim from its latest
-- definition with only the set_config line added; grant statements are intentionally omitted so
-- CREATE OR REPLACE preserves the service_role-only execute lock-down from 20260528000800.

create or replace function public.revoke_agent_enrollment_by_token(p_token text)
returns table (enrollment_id uuid, status agent_enrollment_status)
language plpgsql
security definer
set search_path = public
as $$
declare
  v_enroll agent_enrollments%rowtype;
  v_provisional uuid;
  v_token_hash text;
begin
  if p_token is null or btrim(p_token) !~ '^sat_[A-Za-z0-9_-]{32,}$' then
    raise exception 'invalid agent token' using errcode = '22023';
  end if;

  v_token_hash := encode(digest(btrim(p_token), 'sha256'), 'hex');

  select * into v_enroll
  from agent_enrollments
  where token_hash = v_token_hash
  for update;

  if not found then
    raise exception 'enrollment not found' using errcode = 'P0002';
  end if;

  v_provisional := v_enroll.provisional_workspace_id;

  update agent_enrollments
  set status = 'revoked',
      revoked_at = now(),
      claim_code_hash = null,
      claim_code_preview = null
  where id = v_enroll.id;

  if v_provisional is not null then
    -- Discarding an unclaimed provisional pen intentionally drops any receipts it accrued; opt out
    -- of the append-only guard (20260602000200) for this transaction only.
    perform set_config('serai.allow_receipt_delete', 'on', true);
    delete from workspaces where id = v_provisional;
  end if;

  return query select e.id, e.status
  from agent_enrollments e
  where e.id = v_enroll.id;
end;
$$;

create or replace function public.expire_stale_agent_enrollments(p_grace_minutes integer default 1440)
returns integer
language plpgsql
security definer
set search_path = public
as $$
declare
  v_pen uuid;
  v_count integer := 0;
begin
  for v_pen in
    select provisional_workspace_id
    from agent_enrollments
    where status = 'pending'
      and last_used_at is null
      and claim_expires_at < now() - make_interval(mins => greatest(coalesce(p_grace_minutes, 0), 0))
  loop
    update agent_enrollments set status = 'expired'
    where provisional_workspace_id = v_pen and status = 'pending';
    if v_pen is not null then
      -- Same teardown opt-out as above: this transaction may cascade-delete the pen's receipts.
      perform set_config('serai.allow_receipt_delete', 'on', true);
      delete from workspaces where id = v_pen;
    end if;
    v_count := v_count + 1;
  end loop;
  return v_count;
end;
$$;
