-- Harden service-role agent self-revocation: possession of the stored token_hash
-- is no longer sufficient. The caller must provide the durable plaintext token;
-- the function hashes it inside Postgres and then revokes the matching enrollment.

-- The prior definition took p_token_hash; this revision renames the input parameter to
-- p_token (now plaintext, hashed inside). Renaming an input parameter changes the function
-- identity that CREATE OR REPLACE preserves, so drop the prior definition first. Verified
-- to have no DB-level dependents before dropping.
drop function if exists public.revoke_agent_enrollment_by_token(text);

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
    delete from workspaces where id = v_provisional;
  end if;

  return query select e.id, e.status
  from agent_enrollments e
  where e.id = v_enroll.id;
end;
$$;

grant execute on function public.revoke_agent_enrollment_by_token(text) to service_role;
