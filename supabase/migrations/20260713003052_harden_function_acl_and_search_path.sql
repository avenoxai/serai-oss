-- Supabase's live security advisor found one mutable trigger search_path and seven
-- RLS helpers exposed directly to anon. The helpers still need authenticated/service
-- execution for the current policy model, but unauthenticated RPC invocation serves no
-- purpose: auth.uid() is null and every helper returns false. The enrollment registry is
-- an internal implementation detail used by SECURITY DEFINER claim/rehome functions; it
-- likewise does not need a signed-in caller grant.

alter function public.set_tool_invocation_sagas_updated_at()
  set search_path = '';

revoke execute on function public.has_workspace_role(uuid, public.seat_role)
  from public, anon;
revoke execute on function public.can_read_workspace(uuid)
  from public, anon;
revoke execute on function public.can_write_workspace(uuid)
  from public, anon;
revoke execute on function public.can_admin_workspace(uuid)
  from public, anon;
revoke execute on function public.can_read_resource(uuid, text, text, uuid, text)
  from public, anon;
revoke execute on function public.can_read_resource_version(uuid, text, uuid, uuid)
  from public, anon;
revoke execute on function public.can_read_skill_resource(uuid, text, uuid)
  from public, anon;

grant execute on function public.has_workspace_role(uuid, public.seat_role)
  to authenticated, service_role;
grant execute on function public.can_read_workspace(uuid)
  to authenticated, service_role;
grant execute on function public.can_write_workspace(uuid)
  to authenticated, service_role;
grant execute on function public.can_admin_workspace(uuid)
  to authenticated, service_role;
grant execute on function public.can_read_resource(uuid, text, text, uuid, text)
  to authenticated, service_role;
grant execute on function public.can_read_resource_version(uuid, text, uuid, uuid)
  to authenticated, service_role;
grant execute on function public.can_read_skill_resource(uuid, text, uuid)
  to authenticated, service_role;

revoke execute on function public.agent_enrollment_rehome_tables()
  from public, anon, authenticated;
grant execute on function public.agent_enrollment_rehome_tables()
  to service_role;
