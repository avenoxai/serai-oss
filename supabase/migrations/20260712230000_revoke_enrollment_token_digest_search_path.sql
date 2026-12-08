-- Two fixes to revoke_agent_enrollment_by_token, both caught by the production-honest-v2
-- disposable-stack parity gate (2026-07-12):
--
-- 1. The function calls pgcrypto's digest() unqualified but pinned `set search_path =
--    public` (20260602000150). pgcrypto installs into the `extensions` schema on a
--    from-scratch stack, so the RPC fails there with "function digest(text, unknown)
--    does not exist"; the long-lived remote resolved it only by accident of session
--    search_path. Widened to `public, extensions` (the same shape 20260520000100 uses
--    for hash_member_lifecycle_payload, the only other digest() caller).
--
-- 2. For a PRE-CLAIM enrollment the final `return query` re-selected the enrollment row
--    AFTER the provisional-pen delete — but that delete cascades workspaces →
--    agent_identities (workspace_id CASCADE) → agent_enrollments (agent_id CASCADE),
--    so the row the function just marked revoked is already gone and the RPC returns
--    zero rows (callers then fail with "enrollment not found after revoke"). Pen
--    erasure is intentional (see the in-body comment); the empty return is not. The
--    function now returns the captured id + terminal status from variables. Post-claim
--    revokes (no pen) keep their durable row and are unaffected.
--
-- Grant statements are intentionally omitted so CREATE OR REPLACE preserves the
-- service_role-only execute lock-down from 20260528000800.

create or replace function public.revoke_agent_enrollment_by_token(p_token text)
returns table (enrollment_id uuid, status agent_enrollment_status)
language plpgsql
security definer
set search_path = public, extensions
as $$
declare
  v_enroll agent_enrollments%rowtype;
  v_provisional uuid;
  v_token_hash text;
  v_status agent_enrollment_status;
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
  where id = v_enroll.id
  returning agent_enrollments.status into v_status;

  if v_provisional is not null then
    -- Discarding an unclaimed provisional pen intentionally drops any receipts it accrued; opt out
    -- of the append-only guard (20260602000200) for this transaction only. The pen delete cascades
    -- to the agent identity and this enrollment row, so the result is returned from variables.
    perform set_config('serai.allow_receipt_delete', 'on', true);
    delete from workspaces where id = v_provisional;
  end if;

  return query select v_enroll.id, v_status;
end;
$$;
