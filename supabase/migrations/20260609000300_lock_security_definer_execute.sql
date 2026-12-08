-- SECURITY DEFINER functions must never inherit default PUBLIC execute.
-- Some older live databases never received every historical function signature
-- that exists in the append-only migration log, so guard each lock by
-- to_regprocedure() while keeping the exact revoke/grant text visible to the
-- offline schema-contract parser.

create or replace function pg_temp.lock_definer_execute(
  signature text,
  revoke_sql text,
  grant_sql text default null
) returns void
language plpgsql
as $$
begin
  if to_regprocedure(signature) is null then
    return;
  end if;

  execute revoke_sql;
  if grant_sql is not null then
    execute grant_sql;
  end if;
end;
$$;

select pg_temp.lock_definer_execute(
  'public.has_workspace_role(uuid, seat_role)',
  'revoke execute on function public.has_workspace_role(uuid, seat_role) from public',
  'grant execute on function public.has_workspace_role(uuid, seat_role) to authenticated, service_role'
);

select pg_temp.lock_definer_execute(
  'public.can_read_workspace(uuid)',
  'revoke execute on function public.can_read_workspace(uuid) from public',
  'grant execute on function public.can_read_workspace(uuid) to authenticated, service_role'
);

select pg_temp.lock_definer_execute(
  'public.can_write_workspace(uuid)',
  'revoke execute on function public.can_write_workspace(uuid) from public',
  'grant execute on function public.can_write_workspace(uuid) to authenticated, service_role'
);

select pg_temp.lock_definer_execute(
  'public.can_admin_workspace(uuid)',
  'revoke execute on function public.can_admin_workspace(uuid) from public',
  'grant execute on function public.can_admin_workspace(uuid) to authenticated, service_role'
);

select pg_temp.lock_definer_execute(
  'public.handle_new_user()',
  'revoke execute on function public.handle_new_user() from public, anon, authenticated'
);

select pg_temp.lock_definer_execute(
  'public.broadcast_war_room_event()',
  'revoke execute on function public.broadcast_war_room_event() from public, anon, authenticated'
);

select pg_temp.lock_definer_execute(
  'public.assert_resource_version_chain()',
  'revoke execute on function public.assert_resource_version_chain() from public, anon, authenticated'
);

select pg_temp.lock_definer_execute(
  'public.assert_checkpoint_chain()',
  'revoke execute on function public.assert_checkpoint_chain() from public, anon, authenticated'
);

select pg_temp.lock_definer_execute(
  'public.assert_tool_call_receipt_chain()',
  'revoke execute on function public.assert_tool_call_receipt_chain() from public, anon, authenticated'
);

select pg_temp.lock_definer_execute(
  'public.forbid_tool_call_receipt_delete()',
  'revoke execute on function public.forbid_tool_call_receipt_delete() from public, anon, authenticated'
);

select pg_temp.lock_definer_execute(
  'public.can_read_resource(uuid, uuid, text, uuid, uuid)',
  'revoke execute on function public.can_read_resource(uuid, uuid, text, uuid, uuid) from public',
  'grant execute on function public.can_read_resource(uuid, uuid, text, uuid, uuid) to authenticated, service_role'
);

select pg_temp.lock_definer_execute(
  'public.can_read_resource_version(uuid, uuid, text, uuid)',
  'revoke execute on function public.can_read_resource_version(uuid, uuid, text, uuid) from public',
  'grant execute on function public.can_read_resource_version(uuid, uuid, text, uuid) to authenticated, service_role'
);

select pg_temp.lock_definer_execute(
  'public.can_read_skill_resource(uuid, uuid, uuid)',
  'revoke execute on function public.can_read_skill_resource(uuid, uuid, uuid) from public',
  'grant execute on function public.can_read_skill_resource(uuid, uuid, uuid) to authenticated, service_role'
);

select pg_temp.lock_definer_execute(
  'public.ensure_skill_candidate_resource_binding()',
  'revoke execute on function public.ensure_skill_candidate_resource_binding() from public, anon, authenticated'
);

select pg_temp.lock_definer_execute(
  'public.revoke_agent_enrollment_by_token(text)',
  'revoke execute on function public.revoke_agent_enrollment_by_token(text) from public, anon, authenticated',
  'grant execute on function public.revoke_agent_enrollment_by_token(text) to service_role'
);

select pg_temp.lock_definer_execute(
  'public.expire_stale_agent_enrollments(integer)',
  'revoke execute on function public.expire_stale_agent_enrollments(integer) from public, anon, authenticated',
  'grant execute on function public.expire_stale_agent_enrollments(integer) to service_role'
);
