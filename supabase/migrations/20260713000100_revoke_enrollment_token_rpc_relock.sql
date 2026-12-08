-- 20260712230000 re-created revoke_agent_enrollment_by_token. CREATE OR REPLACE preserves the
-- live ACL, so the service-role-only lock-down from 20260528000800 carried over on the remote —
-- but the schema contract requires an explicit PUBLIC revoke AFTER every latest SECURITY
-- DEFINER definition so a from-scratch chain never depends on inherited ACL state. Re-state
-- the 20260528000800 lock-down verbatim.

revoke execute on function public.revoke_agent_enrollment_by_token(text) from public, anon, authenticated;
grant execute on function public.revoke_agent_enrollment_by_token(text) to service_role;
