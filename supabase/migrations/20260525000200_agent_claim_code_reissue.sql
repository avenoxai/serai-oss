-- Claim-code re-issue. The one-time claim code shown at enrollment is unrecoverable by design
-- (only its hash is stored). If the owner never grabbed it — or it lapsed — the agent would be
-- stranded in its provisional pen until expiry. reissue_claim_code lets the agent mint a FRESH
-- code WITHOUT creating a second identity: it is keyed on the durable agent token (which the
-- agent always holds on disk / in env), so only that agent — or the service-role runtime acting
-- for it — can trigger it.
--
-- This is the server mirror of reissue_claim_code in 20260525000100_agent_first_enrollment.sql's
-- companion module (packages/core/src/agent-enrollment.ts → reissueClaimCodeInDataset). Additive
-- and idempotent (create or replace); it touches no existing rows.
--
-- Semantics: a pending OR expired enrollment is revived to 'pending' with a new code + window.
-- A claimed or revoked enrollment is terminal and raises instead — re-issuing a code for an
-- already-tied or killed agent is meaningless.

set check_function_bodies = off;

create or replace function public.reissue_claim_code(
  p_token_hash text,
  p_claim_code_hash text,
  p_claim_code_preview text,
  p_claim_ttl_minutes integer default 1440
)
returns table (
  enrollment_id uuid,
  agent_id uuid,
  status agent_enrollment_status,
  claim_expires_at timestamptz
)
language plpgsql
security definer
set search_path = public
as $$
declare
  v_enroll agent_enrollments%rowtype;
  v_expires timestamptz := now() + make_interval(mins => greatest(coalesce(p_claim_ttl_minutes, 1440), 1));
begin
  select * into v_enroll
  from agent_enrollments
  where token_hash = p_token_hash
  for update;

  if v_enroll.id is null then
    raise exception 'no enrollment for that agent token' using errcode = 'P0002';
  end if;

  if v_enroll.status = 'claimed' then
    raise exception 'agent already claimed' using errcode = 'P0005';
  end if;

  if v_enroll.status = 'revoked' then
    raise exception 'enrollment revoked' using errcode = 'P0006';
  end if;

  update agent_enrollments
  set status = 'pending',
      claim_code_hash = p_claim_code_hash,
      claim_code_preview = p_claim_code_preview,
      claim_expires_at = v_expires
  where id = v_enroll.id;

  return query select v_enroll.id, v_enroll.agent_id, 'pending'::agent_enrollment_status, v_expires;
end;
$$;

-- Service-role only: the token hash is the credential, so this rides the same trust boundary as
-- enroll_agent / resolve_agent_enrollment. Never granted to anon or authenticated — a human in
-- the hub claims an agent, they never re-issue its code.
grant execute on function public.reissue_claim_code(text, text, text, integer) to service_role;
