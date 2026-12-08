-- metric_snapshots is append-only, but it is also registered in
-- agent_enrollment_rehome_tables(). claim_agent consequently has to change the scoped ownership
-- columns before deleting the provisional holding-pen workspace. The original unconditional
-- UPDATE guard made those two invariants contradictory and aborted any claim whose pen had
-- emitted a metric snapshot.
--
-- Preserve WORM semantics while admitting only the same narrow claim_agent rehome shape used by
-- the receipt/version ledgers: all non-scope columns must remain byte-identical, the
-- transaction-local rehome marker must be set, and OLD.workspace_id must still be a pending
-- enrollment holding pen.

create or replace function public.forbid_metric_snapshot_mutation()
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

  raise exception 'metric_snapshots are append-only (only claim_agent re-home may update)'
    using errcode = '23514';
end;
$$;
