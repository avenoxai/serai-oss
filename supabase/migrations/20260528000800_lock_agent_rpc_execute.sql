-- SECURITY DEFINER RPCs must not inherit Postgres' default PUBLIC execute grant.
-- Keep the callable surface explicit: service-only bootstrap/runtime functions stay
-- service_role-only, while human-authenticated flows are limited to authenticated
-- users plus the service role used by server-side adapters.

revoke execute on function public.enroll_agent(
  agent_surface,
  text,
  text,
  agent_runtime_family,
  agent_connection_mode,
  text,
  text,
  text,
  text,
  integer,
  jsonb
) from public, anon, authenticated;
grant execute on function public.enroll_agent(
  agent_surface,
  text,
  text,
  agent_runtime_family,
  agent_connection_mode,
  text,
  text,
  text,
  text,
  integer,
  jsonb
) to service_role;

revoke execute on function public.resolve_agent_enrollment(text) from public, anon, authenticated;
grant execute on function public.resolve_agent_enrollment(text) to service_role;

revoke execute on function public.reissue_claim_code(text, text, text, integer) from public, anon, authenticated;
grant execute on function public.reissue_claim_code(text, text, text, integer) to service_role;

revoke execute on function public.expire_stale_agent_enrollments(integer) from public, anon, authenticated;
grant execute on function public.expire_stale_agent_enrollments(integer) to service_role;

revoke execute on function public.revoke_agent_enrollment_by_token(text) from public, anon, authenticated;
grant execute on function public.revoke_agent_enrollment_by_token(text) to service_role;

revoke execute on function public.claim_agent(text, uuid, uuid) from public, anon, authenticated;
grant execute on function public.claim_agent(text, uuid, uuid) to authenticated, service_role;

revoke execute on function public.revoke_agent_enrollment(uuid, uuid) from public, anon, authenticated;
grant execute on function public.revoke_agent_enrollment(uuid, uuid) to authenticated, service_role;

revoke execute on function public.preview_agent_enrollment(text) from public, anon, authenticated;
grant execute on function public.preview_agent_enrollment(text) to authenticated, service_role;

revoke execute on function public.create_workspace_with_default_project(text, text) from public, anon, authenticated;
grant execute on function public.create_workspace_with_default_project(text, text) to authenticated, service_role;
