-- skill_outcome_events and skill_attribution_events are append-only, but both are also
-- registered in agent_enrollment_rehome_tables(). claim_agent consequently has to change their
-- workspace_id, project_id, and owner_id values before deleting the provisional holding-pen
-- workspace. The original unconditional UPDATE guards made those invariants contradictory and
-- aborted any claim whose pen had emitted either kind of skill event.
--
-- Preserve WORM semantics while admitting only the established claim_agent rehome shape: every
-- non-ownership column must remain byte-identical, the transaction-local rehome marker must be
-- set, and OLD.workspace_id must still be the provisional workspace of a pending enrollment.

create or replace function public.forbid_skill_outcome_event_mutation()
returns trigger
language plpgsql
set search_path = public
as $$
begin
  if to_jsonb(new) = to_jsonb(old) then
    return new;
  end if;

  if (to_jsonb(new) - 'workspace_id' - 'project_id' - 'owner_id')
     = (to_jsonb(old) - 'workspace_id' - 'project_id' - 'owner_id')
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

  raise exception 'skill_outcome_events are append-only (only claim_agent re-home may update)'
    using errcode = '23514';
end;
$$;

create or replace function public.forbid_skill_attribution_event_mutation()
returns trigger
language plpgsql
set search_path = public
as $$
begin
  if to_jsonb(new) = to_jsonb(old) then
    return new;
  end if;

  if (to_jsonb(new) - 'workspace_id' - 'project_id' - 'owner_id')
     = (to_jsonb(old) - 'workspace_id' - 'project_id' - 'owner_id')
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

  raise exception 'skill_attribution_events are append-only (only claim_agent re-home may update)'
    using errcode = '23514';
end;
$$;
