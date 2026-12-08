-- Canonical pending-enrollment revoke for the owner API.
--
-- Context: revoke_agent_enrollment(uuid, uuid) derives authorization from claimed_workspace_id
-- and hard-rejects unclaimed enrollments, so the owner revoke route special-cased pending rows
-- with a route-local `update ... set status = 'revoked'`. That branch had two gaps the canonical
-- revoke paths do not:
--   * it left claim_code_hash / claim_code_preview and the provisional holding pen behind
--     (revoke_agent_enrollment_by_token clears both and tears the pen down — 20260602000150;
--     the in-memory revokeAgentEnrollmentInDataset does the same), and
--   * the route's RLS readback (agent_enrollments_select_claimed, 20260525000100) only exposes
--     claimed rows, so a successful pending revoke returned `enrollment: null` to the caller
--     and into the receipt.
--
-- This RPC is the one pending-revoke path: lock the row, authorize against the enrolling owner
-- (metadata.enrolledBy, stamped by the enroll route — a pending enrollment's only durable human
-- linkage), revoke conditionally on status = 'pending' (a concurrent claim wins the race and the
-- caller maps the empty result to a conflict), clear claim-code material, tear down the pen with
-- the receipt-delete-guard opt-out (20260602000200), and return the safe row so the service-role
-- caller does not depend on the claimed-only RLS readback.

create or replace function public.revoke_pending_agent_enrollment(
  p_enrollment_id uuid,
  p_owner_id uuid
)
returns table (
  id uuid,
  agent_id uuid,
  status agent_enrollment_status,
  token_preview text,
  claimed_workspace_id uuid,
  revoked_at timestamptz
)
language plpgsql
security definer
set search_path = public
as $$
declare
  v_enroll agent_enrollments%rowtype;
begin
  if p_enrollment_id is null or p_owner_id is null then
    raise exception 'enrollment id and owner id are required' using errcode = '22023';
  end if;

  select * into v_enroll
  from agent_enrollments e
  where e.id = p_enrollment_id
  for update;

  if not found then
    raise exception 'enrollment not found' using errcode = 'P0002';
  end if;

  if coalesce(v_enroll.metadata->>'enrolledBy', '') <> p_owner_id::text then
    raise exception 'only the enrolling owner can revoke a pending enrollment' using errcode = '42501';
  end if;

  if v_enroll.status <> 'pending' then
    -- Claimed or already settled since the caller's lookup: empty result, caller maps to 409.
    return;
  end if;

  update agent_enrollments e
  set status = 'revoked',
      revoked_at = now(),
      claim_code_hash = null,
      claim_code_preview = null
  where e.id = p_enrollment_id;

  if v_enroll.provisional_workspace_id is not null then
    -- Same teardown opt-out as revoke_agent_enrollment_by_token (20260602000150): discarding an
    -- unclaimed pen intentionally drops any receipts it accrued; opt out of the append-only
    -- guard (20260602000200) for this transaction only.
    perform set_config('serai.allow_receipt_delete', 'on', true);
    delete from workspaces w where w.id = v_enroll.provisional_workspace_id;
  end if;

  return query
  select e.id, e.agent_id, e.status, e.token_preview, e.claimed_workspace_id, e.revoked_at
  from agent_enrollments e
  where e.id = p_enrollment_id;
end;
$$;

-- Service-only: the owner route authenticates the API key itself and calls through the
-- service-role client (the owner JWT bridge cannot see pending rows under RLS anyway).
revoke execute on function public.revoke_pending_agent_enrollment(uuid, uuid) from public, anon, authenticated;
grant execute on function public.revoke_pending_agent_enrollment(uuid, uuid) to service_role;
