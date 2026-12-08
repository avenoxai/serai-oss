-- A session id is an identifier, never authorization. Project-scoped hydration can omit a
-- durable sibling session, so application preflight checks cannot by themselves prevent an
-- upsert race from rebinding that globally unique id. Make the binding immutable at the row.

create or replace function public.guard_session_binding_immutable()
returns trigger
language plpgsql
set search_path = public
as $$
begin
  if new.workspace_id is distinct from old.workspace_id
     or new.project_id is distinct from old.project_id
     or new.agent_id is distinct from old.agent_id then
    raise exception 'session % workspace/project/agent ownership is immutable', old.id
      using errcode = '23514';
  end if;
  return new;
end;
$$;

drop trigger if exists sessions_binding_immutable_guard on public.sessions;
create trigger sessions_binding_immutable_guard
  before update of workspace_id, project_id, agent_id on public.sessions
  for each row execute function public.guard_session_binding_immutable();
