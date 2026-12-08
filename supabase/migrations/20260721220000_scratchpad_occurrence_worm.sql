-- Keep the exact-dedupe evidence ledger append-only at the database boundary.
--
-- The substrate migration described scratchpad_note_occurrences as append-only,
-- but its FOR ALL workspace-writer policy admitted direct INSERT/UPDATE/DELETE
-- through the Data API and no trigger stopped service-role mutation. Intake must
-- go through scratchpad_intake_atomic; claim_agent retains its narrow, existing
-- provisional-workspace rehome exception.

drop policy if exists "write scratchpad note occurrences"
  on public.scratchpad_note_occurrences;

revoke insert, update, delete, truncate
  on table public.scratchpad_note_occurrences
  from public, anon, authenticated;

create or replace function public.forbid_scratchpad_note_occurrence_mutation()
returns trigger
language plpgsql
set search_path = public
as $$
begin
  if to_jsonb(new) = to_jsonb(old) then
    return new;
  end if;

  if (to_jsonb(new) - 'workspace_id' - 'project_id')
     = (to_jsonb(old) - 'workspace_id' - 'project_id')
     and current_setting('serai.allow_version_ledger_rehome', true) = 'on'
     and exists (
       select 1
       from public.agent_enrollments enrollment
       where enrollment.provisional_workspace_id = old.workspace_id
         and enrollment.status = 'pending'
     )
  then
    return new;
  end if;

  raise exception
    'scratchpad_note_occurrences are append-only (only claim_agent re-home may update)'
    using errcode = '23514';
end;
$$;

create or replace function public.forbid_scratchpad_note_occurrence_delete()
returns trigger
language plpgsql
set search_path = public
as $$
begin
  raise exception 'scratchpad_note_occurrences are append-only'
    using errcode = '23514';
end;
$$;

drop trigger if exists scratchpad_note_occurrences_update_guard
  on public.scratchpad_note_occurrences;
create trigger scratchpad_note_occurrences_update_guard
  before update on public.scratchpad_note_occurrences
  for each row execute function public.forbid_scratchpad_note_occurrence_mutation();

drop trigger if exists scratchpad_note_occurrences_delete_guard
  on public.scratchpad_note_occurrences;
create trigger scratchpad_note_occurrences_delete_guard
  before delete on public.scratchpad_note_occurrences
  for each row execute function public.forbid_scratchpad_note_occurrence_delete();

drop trigger if exists scratchpad_note_occurrences_truncate_guard
  on public.scratchpad_note_occurrences;
create trigger scratchpad_note_occurrences_truncate_guard
  before truncate on public.scratchpad_note_occurrences
  for each statement execute function public.forbid_scratchpad_note_occurrence_delete();
