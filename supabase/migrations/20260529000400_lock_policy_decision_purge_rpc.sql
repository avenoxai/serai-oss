-- `purge_expired_policy_decision_events()` is a SECURITY DEFINER maintenance
-- RPC that deletes across workspaces. Keep it service-role only so browser
-- callers cannot bypass policy_decision_events RLS through PostgREST.

revoke execute on function public.purge_expired_policy_decision_events()
  from public, anon, authenticated;

grant execute on function public.purge_expired_policy_decision_events()
  to service_role;
