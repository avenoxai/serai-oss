-- prland-0923 L7 (backlog PRLAND-0923-F1). Five tables sit in agent_enrollment_rehome_tables()
-- AND carry a BEFORE UPDATE guard that refuses the scope rewrite the claim re-home performs:
--
--   sessions              guard_session_binding_immutable          (20260710000400)
--   worklog_entries       forbid_worklog_entry_mutation            (20260707000100)
--   health_score_snapshots forbid_health_score_snapshot_mutation   (20260702000100)
--   war_room_events       reject_war_room_event_mutation           (20260912060847)
--   tool_invocation_sagas guard_memory_reconciliation_saga_transition, hub.record_memory rows
--                                                                  (20260912135234)
--
-- claim_agent, claim_agent_with_invitation (which delegates to claim_agent) and
-- claim_agent_with_invitation_as_invitee all run
--   update public.<table> set workspace_id = <target>, owner_id = <claimant>,
--     project_id = <target project or null> where workspace_id = <provisional pen>
-- over every registered table, so ONE such row anywhere in a provisional pen aborts the whole
-- claim transaction: the enrollment stays pending and the agent can never be claimed. Reproduced
-- on a disposable PostgreSQL built from the full chain, for every table on every claim path
-- (packages/core/test/agent-claim-rehome-guards-sql.test.ts). This is the defect that
-- 20260711195223 (metric_snapshots) and 20260711205000 (skill event ledgers) fixed for their
-- tables; these five were registered or guarded without the same admission.
--
-- TRUST ROOT. Every claim re-home admission, these five and the nine earlier ones, decides "this
-- workspace is a provisional pen" from one fact: a pending agent_enrollments row names it in
-- provisional_workspace_id. Until this file, anon, authenticated and service_role held Supabase's
-- default ALL on that table, so the service key could INSERT a pending enrollment naming a REAL
-- workspace and call claim_agent to move that tenant's WORM rows into another tenant (independent
-- review, reports/prland-0923/L7-INDEPENDENT-REVIEW.md M1). Part 1 closes that at the root: only
-- the SECURITY DEFINER enrollment functions (owner postgres) may write the table. Every writer was
-- audited before the revoke; application code only SELECTs it and reaches every write through
-- enroll_agent, resolve_agent_enrollment, reissue_claim_code, claim_agent,
-- claim_agent_with_invitation(_as_invitee), revoke_agent_enrollment(_by_token),
-- revoke_pending_agent_enrollment, expire_stale_agent_enrollments and
-- apply_frozen_agent_enrollment_retention. SELECT is kept (the web reads it; RLS still scopes
-- authenticated reads). FK actions (agent_id CASCADE, the workspace SET NULLs) run as the table
-- owner, so deleting an identity or workspace keeps working. A table-level REVOKE also removes any
-- column-level grant of the same privilege, so no column loop is needed.
--
-- Part 2 replaces the five guard bodies. Each keeps its function name, signature, language,
-- SECURITY mode, search_path and ACL, keeps its original error text and SQLSTATE, and admits
-- exactly ONE extra shape. Every clause must hold:
--   * the transaction-local re-home marker `serai.allow_version_ledger_rehome` is 'on' (only the
--     two claim loops set it);
--   * the row moves to a different workspace, project presence is preserved, and every column
--     other than workspace_id / project_id / owner_id is text-identical (compared as jsonb::text,
--     so a numeric rescale such as 0.5 -> 0.50000 inside a jsonb column is a change);
--   * some pending agent_enrollments row names OLD.workspace_id as its pen (the trust root above),
--     AND that workspace is still owned by enroll_agent's system owner
--     00000000-0000-4000-8000-000000000001 (defence in depth: a real tenant's workspace never is);
--   * that enrollment's agent identity already lives in NEW.workspace_id (each claim path moves the
--     identity before its loop) and, where the row has an owner, NEW.owner_id is that identity's
--     owner;
--   * NEW.project_id, when present, belongs to NEW.workspace_id.
-- to_jsonb, current_setting and format are schema-qualified: an exact-type public.to_jsonb(<row>)
-- would otherwise outrank pg_catalog.to_jsonb(anyelement) whatever the search_path order. The
-- marker check guards the enrollment lookup in a nested IF, so an ordinary UPDATE never reads
-- agent_enrollments. Every other UPDATE is refused exactly as before; DELETE and TRUNCATE are
-- untouched (war_room_events shares one function for UPDATE/DELETE/TRUNCATE, and only its UPDATE
-- branch gains the admission). No trigger is dropped or re-created.
--
-- No identifier in this file ends in the splitter's BEGIN-ATOMIC keyword, so it needs no DO wrap;
-- scripts/supabase-cli-splitter.test.mjs proves it splits one command per statement.

-- Part 1: only SECURITY DEFINER functions write agent_enrollments.
revoke insert, update, delete, truncate, references, trigger
  on table public.agent_enrollments
  from public, anon, authenticated, service_role;

-- Part 2: the five guards.
create or replace function public.guard_session_binding_immutable()
returns trigger
language plpgsql
set search_path = public
as $$
begin
  if new.workspace_id is not distinct from old.workspace_id
     and new.project_id is not distinct from old.project_id
     and new.agent_id is not distinct from old.agent_id then
    return new;
  end if;

  if pg_catalog.current_setting('serai.allow_version_ledger_rehome', true) = 'on'
     and new.workspace_id is distinct from old.workspace_id
     and (new.project_id is null) = (old.project_id is null)
     and (pg_catalog.to_jsonb(new) - 'workspace_id' - 'project_id' - 'owner_id')::text
         = (pg_catalog.to_jsonb(old) - 'workspace_id' - 'project_id' - 'owner_id')::text
  then
    if exists (
      select 1
      from public.agent_enrollments enrollment
      join public.workspaces pen
        on pen.id = enrollment.provisional_workspace_id
       and pen.owner_id = '00000000-0000-4000-8000-000000000001'::uuid
      join public.agent_identities claimed_agent on claimed_agent.id = enrollment.agent_id
      where enrollment.provisional_workspace_id = old.workspace_id
        and enrollment.status = 'pending'
        and claimed_agent.workspace_id = new.workspace_id
        and claimed_agent.owner_id = new.owner_id
        and (
          new.project_id is null
          or exists (
            select 1 from public.projects destination
            where destination.id = new.project_id and destination.workspace_id = new.workspace_id
          )
        )
    ) then
      return new;
    end if;
  end if;

  raise exception 'session % workspace/project/agent ownership is immutable', old.id
    using errcode = '23514';
end;
$$;

create or replace function public.forbid_worklog_entry_mutation()
returns trigger
language plpgsql
set search_path = public
as $$
begin
  if pg_catalog.current_setting('serai.allow_version_ledger_rehome', true) = 'on'
     and new.workspace_id is distinct from old.workspace_id
     and (new.project_id is null) = (old.project_id is null)
     and (pg_catalog.to_jsonb(new) - 'workspace_id' - 'project_id' - 'owner_id')::text
         = (pg_catalog.to_jsonb(old) - 'workspace_id' - 'project_id' - 'owner_id')::text
  then
    if exists (
      select 1
      from public.agent_enrollments enrollment
      join public.workspaces pen
        on pen.id = enrollment.provisional_workspace_id
       and pen.owner_id = '00000000-0000-4000-8000-000000000001'::uuid
      join public.agent_identities claimed_agent on claimed_agent.id = enrollment.agent_id
      where enrollment.provisional_workspace_id = old.workspace_id
        and enrollment.status = 'pending'
        and claimed_agent.workspace_id = new.workspace_id
        and claimed_agent.owner_id = new.owner_id
        and (
          new.project_id is null
          or exists (
            select 1 from public.projects destination
            where destination.id = new.project_id and destination.workspace_id = new.workspace_id
          )
        )
    ) then
      return new;
    end if;
  end if;

  raise exception 'worklog_entries are append-only and cannot be updated';
end;
$$;

create or replace function public.forbid_health_score_snapshot_mutation()
returns trigger
language plpgsql
set search_path = public
as $$
begin
  if pg_catalog.current_setting('serai.allow_version_ledger_rehome', true) = 'on'
     and new.workspace_id is distinct from old.workspace_id
     and (new.project_id is null) = (old.project_id is null)
     and (pg_catalog.to_jsonb(new) - 'workspace_id' - 'project_id' - 'owner_id')::text
         = (pg_catalog.to_jsonb(old) - 'workspace_id' - 'project_id' - 'owner_id')::text
  then
    if exists (
      select 1
      from public.agent_enrollments enrollment
      join public.workspaces pen
        on pen.id = enrollment.provisional_workspace_id
       and pen.owner_id = '00000000-0000-4000-8000-000000000001'::uuid
      join public.agent_identities claimed_agent on claimed_agent.id = enrollment.agent_id
      where enrollment.provisional_workspace_id = old.workspace_id
        and enrollment.status = 'pending'
        and claimed_agent.workspace_id = new.workspace_id
        and claimed_agent.owner_id = new.owner_id
        and (
          new.project_id is null
          or exists (
            select 1 from public.projects destination
            where destination.id = new.project_id and destination.workspace_id = new.workspace_id
          )
        )
    ) then
      return new;
    end if;
  end if;

  raise exception 'health_score_snapshots are append-only and cannot be updated';
end;
$$;

-- war_room_events has no owner_id column (seat_owner_id is evidence, not ownership, and the claim
-- loop never touches it), so this admission binds the destination workspace and project only.
create or replace function public.reject_war_room_event_mutation()
returns trigger
language plpgsql
set search_path = pg_catalog, public
as $$
begin
  if tg_op = 'UPDATE' then
    if pg_catalog.current_setting('serai.allow_version_ledger_rehome', true) = 'on'
       and new.workspace_id is distinct from old.workspace_id
       and (pg_catalog.to_jsonb(new) - 'workspace_id' - 'project_id')::text
           = (pg_catalog.to_jsonb(old) - 'workspace_id' - 'project_id')::text
    then
      if exists (
        select 1
        from public.agent_enrollments enrollment
        join public.workspaces pen
          on pen.id = enrollment.provisional_workspace_id
         and pen.owner_id = '00000000-0000-4000-8000-000000000001'::uuid
        join public.agent_identities claimed_agent on claimed_agent.id = enrollment.agent_id
        join public.projects destination
          on destination.id = new.project_id and destination.workspace_id = new.workspace_id
        where enrollment.provisional_workspace_id = old.workspace_id
          and enrollment.status = 'pending'
          and claimed_agent.workspace_id = new.workspace_id
      ) then
        return new;
      end if;
    end if;
  end if;

  raise exception using
    errcode = '55000',
    message = pg_catalog.format(
      'war_room_events is append-only; %s is forbidden',
      tg_op
    );
end;
$$;

revoke execute on function public.reject_war_room_event_mutation()
  from public, anon, authenticated, service_role;

comment on function public.reject_war_room_event_mutation() is
  'WORM boundary for retained war-room evidence. UPDATE, DELETE, TRUNCATE, and FK-triggered mutations fail with SQLSTATE 55000; INSERT remains authorized by existing table grants and RLS. The single exception is the claim re-home UPDATE of a provisional pen (serai.allow_version_ledger_rehome on, a pending enrollment names the source workspace and that workspace is owned by the enrollment system owner, only workspace_id/project_id moving into the claimed agent''s workspace). agent_enrollments is writable only by SECURITY DEFINER functions.';

create or replace function public.guard_memory_reconciliation_saga_transition()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if old.tool_name <> 'hub.record_memory' then
    return new;
  end if;

  if (
    new.workspace_id, new.project_id, new.owner_id, new.scope, new.actor_id, new.session_id,
    new.tool_name, new.provider, new.input_hash, new.idempotent, new.final_receipt_id,
    new.approval_id, new.provider_idempotency_key, new.input_payload
  ) is distinct from (
    old.workspace_id, old.project_id, old.owner_id, old.scope, old.actor_id, old.session_id,
    old.tool_name, old.provider, old.input_hash, old.idempotent, old.final_receipt_id,
    old.approval_id, old.provider_idempotency_key, old.input_payload
  ) then
    -- The claim re-home is the only admitted identity change: it moves the saga's tenancy
    -- (workspace/project/owner) with the rest of the pen and touches nothing else. The sticky
    -- state and result rules below still run on the admitted row.
    if not (
      pg_catalog.current_setting('serai.allow_version_ledger_rehome', true) = 'on'
      and new.workspace_id is distinct from old.workspace_id
      and (new.project_id is null) = (old.project_id is null)
      and (pg_catalog.to_jsonb(new) - 'workspace_id' - 'project_id' - 'owner_id')::text
          = (pg_catalog.to_jsonb(old) - 'workspace_id' - 'project_id' - 'owner_id')::text
    ) then
      raise exception 'memory_reconciliation:state_conflict:trusted saga identity is immutable'
        using errcode = '40001';
    end if;
    if not exists (
      select 1
      from public.agent_enrollments enrollment
      join public.workspaces pen
        on pen.id = enrollment.provisional_workspace_id
       and pen.owner_id = '00000000-0000-4000-8000-000000000001'::uuid
      join public.agent_identities claimed_agent on claimed_agent.id = enrollment.agent_id
      where enrollment.provisional_workspace_id = old.workspace_id
        and enrollment.status = 'pending'
        and claimed_agent.workspace_id = new.workspace_id
        and claimed_agent.owner_id = new.owner_id
        and (
          new.project_id is null
          or exists (
            select 1 from public.projects destination
            where destination.id = new.project_id and destination.workspace_id = new.workspace_id
          )
        )
    ) then
      raise exception 'memory_reconciliation:state_conflict:trusted saga identity is immutable'
        using errcode = '40001';
    end if;
  end if;

  if old.result_envelope is not null then
    new.result_envelope := old.result_envelope;
  end if;
  if old.output_hash is not null then
    new.output_hash := old.output_hash;
  end if;

  if (old.state = 'effect_observed' and new.state not in ('effect_observed', 'finalized'))
     or (old.state = 'no_effect_observed' and new.state not in ('no_effect_observed', 'finalized', 'compensated'))
     or (old.state = 'finalized' and new.state <> 'finalized')
     or (old.state = 'compensated' and new.state <> 'compensated')
     or (old.state = 'needs_manual' and new.state <> 'needs_manual') then
    raise exception 'memory_reconciliation:state_conflict:observed saga state is sticky'
      using errcode = '40001';
  end if;

  return new;
end;
$$;

revoke all on function public.guard_memory_reconciliation_saga_transition()
  from public, anon, authenticated, service_role;
