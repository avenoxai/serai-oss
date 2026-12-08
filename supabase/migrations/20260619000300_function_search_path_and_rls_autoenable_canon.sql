-- P2 (schema review 2026-06-18): two catalog-hygiene fixes.
--
-- (1) function_search_path_mutable x5: pin an explicit search_path on the five
--     invoker-rights functions the advisor flags. These are not privilege-escalation
--     fixes (they run with caller rights), but pinning search_path matches the house
--     convention used by the SECURITY DEFINER spine and silences the advisor. Bodies
--     are untouched (ALTER FUNCTION ... SET only), so behavior is preserved. The
--     retrieval RPC also keeps `extensions` on its path as a safety superset.
--
-- (2) Capture the rls_auto_enable() event-trigger function + the ensure_rls event
--     trigger into canon. Both exist on the live DB but are created by NO migration,
--     so a clean rebuild would silently ship future public tables with RLS OFF. The
--     function body is reproduced verbatim from the live catalog; the trigger is
--     created only if absent so the live trigger is never dropped/recreated (event
--     trigger DDL is owner-privileged).

alter function public.seat_role_rank(seat_role) set search_path = public;
alter function public.set_scratchpad_notes_updated_at() set search_path = public;
alter function public.set_workspace_setup_progress_updated_at() set search_path = public;
alter function public.set_workspace_tuning_overrides_updated_at() set search_path = public;
alter function public.hybrid_retrieve_embeddings(
  text, vector, uuid, uuid, integer, integer, jsonb, uuid, uuid, boolean, uuid[], text, double precision, double precision
) set search_path = public, extensions;

-- rls_auto_enable: auto-enable RLS on any new public table (rebuild safety net).
create or replace function public.rls_auto_enable()
returns event_trigger
language plpgsql
security definer
set search_path to 'pg_catalog'
as $function$
declare
  cmd record;
begin
  for cmd in
    select *
    from pg_event_trigger_ddl_commands()
    where command_tag in ('CREATE TABLE', 'CREATE TABLE AS', 'SELECT INTO')
      and object_type in ('table','partitioned table')
  loop
     if cmd.schema_name is not null and cmd.schema_name in ('public') and cmd.schema_name not in ('pg_catalog','information_schema') and cmd.schema_name not like 'pg_toast%' and cmd.schema_name not like 'pg_temp%' then
      begin
        execute format('alter table if exists %s enable row level security', cmd.object_identity);
        raise log 'rls_auto_enable: enabled RLS on %', cmd.object_identity;
      exception
        when others then
          raise log 'rls_auto_enable: failed to enable RLS on %', cmd.object_identity;
      end;
     else
        raise log 'rls_auto_enable: skip % (either system schema or not in enforced list: %.)', cmd.object_identity, cmd.schema_name;
     end if;
  end loop;
end;
$function$;

revoke execute on function public.rls_auto_enable() from public, anon, authenticated;

do $$
begin
  if not exists (select 1 from pg_event_trigger where evtname = 'ensure_rls') then
    create event trigger ensure_rls
      on ddl_command_end
      when tag in ('CREATE TABLE', 'CREATE TABLE AS', 'SELECT INTO')
      execute function public.rls_auto_enable();
  end if;
end
$$;
