-- Keep occurrence evidence in the exact workspace/project scope of its canonical
-- note. Independent foreign keys prove only that each referenced row exists; they
-- do not prove co-tenancy.

create or replace function public.enforce_scratchpad_note_occurrence_scope()
returns trigger
language plpgsql
set search_path = public
as $$
declare
  v_note_workspace_id uuid;
  v_note_project_id uuid;
begin
  select note.workspace_id, note.project_id
  into v_note_workspace_id, v_note_project_id
  from public.scratchpad_notes note
  where note.id = new.note_id;

  if not found then
    raise exception 'scratchpad occurrence note % does not exist', new.note_id
      using errcode = '23503';
  end if;

  if new.workspace_id <> v_note_workspace_id
     or coalesce(new.project_id, '00000000-0000-0000-0000-000000000000'::uuid)
        <> coalesce(v_note_project_id, '00000000-0000-0000-0000-000000000000'::uuid) then
    raise exception 'scratchpad occurrence scope must match note scope'
      using errcode = '23514';
  end if;

  if new.project_id is not null and not exists (
    select 1
    from public.projects project
    where project.id = new.project_id
      and project.workspace_id = new.workspace_id
  ) then
    raise exception 'scratchpad occurrence project must belong to its workspace'
      using errcode = '23514';
  end if;

  return new;
end;
$$;

revoke execute on function public.enforce_scratchpad_note_occurrence_scope()
  from public, anon, authenticated;

drop trigger if exists scratchpad_note_occurrences_scope_guard
  on public.scratchpad_note_occurrences;
create trigger scratchpad_note_occurrences_scope_guard
  before insert or update of workspace_id, project_id, note_id
  on public.scratchpad_note_occurrences
  for each row execute function public.enforce_scratchpad_note_occurrence_scope();
