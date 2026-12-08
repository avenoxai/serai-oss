-- wave2-0924 W2-DB: three security-hardening follow-ups to 20260923051500, one transaction.
--
-- PART 1 (backlog PRLAND-0923-F18): editors could rewrite or delete ANY seat's audience marking.
-- Live pg_class.relacl for public.resource_scope_bindings (read-only, 2026-09-24) was
-- `anon=arwdDxtm, authenticated=arwdDxtm, service_role=arwdDxtm` (Supabase default ALL), and the
-- only write policy was `"write resource scope bindings" FOR ALL USING/WITH CHECK
-- (authz.can_write_workspace(workspace_id))` (20260521000100). So any editor-or-above member could
-- UPDATE or DELETE another seat's marking through PostgREST with their own JWT, un-marking a
-- seat-private resource and widening who reads it (dual-read resolves an absent marking to the
-- resource's scope audience).
--
-- Every writer was inventoried before this revoke (reports/wave2-0924/W2-DB-REPORT.md):
--   * application code writes markings ONLY through the service-role runtime store
--     (packages/core/src/supabase/repositories/sharing.ts persistResourceMarking, an upsert on
--     workspace_id,resource_kind,resource_id). The web sharing routes
--     (api/resources/[kind]/[id]/promotions, …/shares) reach it through withWebWrite /
--     withWebMutationAuth, which run the Cedar promotion policy, the approval gate, the
--     creator-anchored demotion gate and the receipt before the service-role flush. The
--     user-JWT web client only SELECTs the table (apps/web/lib/dao/skills.ts). CLI and MCP go
--     through the same runtime store or the web API.
--   * inside the database every writer is SECURITY DEFINER owned by postgres:
--     ensure_skill_candidate_resource_binding (AFTER INSERT trigger on skill_candidates),
--     reconcile_memory_atomic (service_role only), and the claim re-home loops of claim_agent /
--     claim_agent_with_invitation(_as_invitee) (the table is in agent_enrollment_rehome_tables()).
--     FK actions (workspace/project CASCADE, crew SET NULL) run as the table owner.
-- No user-JWT write path exists, so none moves: the fix is to take direct DML away from the API
-- roles. A SECURITY DEFINER "set marking" RPC was deliberately NOT added: it would have no caller,
-- and a creator-callable RPC that writes an audience directly would bypass the promotion policy,
-- approval gate and receipt that the governed path enforces.
--
-- Part 1a revokes every write privilege from public/anon/authenticated. service_role is untouched
-- (it is the governed writer). SELECT is kept: the web reads markings with the user JWT and RLS
-- still scopes that read.
-- Part 1b is defence in depth for the day a grant comes back (a blanket
-- `grant … on all tables in schema public`, a platform default-privilege re-apply): the FOR ALL
-- editor policy is replaced by per-command policies for `authenticated` only that admit the
-- marking's creator (created_by = auth.uid(), still a writer seat, never assigning the private
-- seat to someone else) or a workspace admin/owner (authz.can_admin_workspace). anon gets no write
-- policy at all.
--
-- PART 2 (PRLAND-0923-F14): PostgreSQL 17 MAINTAIN (`m`) survived the 20260923051500 revoke on
-- agent_enrollments (live relacl `anon=rm, authenticated=rm, service_role=rm`); it lets a raw SQL
-- session LOCK/VACUUM/REINDEX the table. It is revoked here from every API role on
-- agent_enrollments and from public/anon/authenticated on resource_scope_bindings. The privilege
-- does not exist before PostgreSQL 17, so the revoke runs only on a 17+ server.
--
-- PART 3 (PRLAND-0923-F13): thirteen older claim re-home admissions trusted "a pending
-- agent_enrollments row names OLD.workspace_id" without the system-owner check 20260923051500
-- added to its five guards. Each is re-created with exactly one change, the join
--   join public.workspaces pen
--     on pen.id = enrollment.provisional_workspace_id
--    and pen.owner_id = '00000000-0000-4000-8000-000000000001'::uuid
-- (enroll_agent's v_system_owner) inside its enrollment EXISTS. Every other byte of each body is
-- the live definition (verified read-only against production 2026-09-24), and name, signature,
-- language, SECURITY mode, search_path and ACL are unchanged. CREATE OR REPLACE keeps the ACL; the
-- five SECURITY DEFINER guards re-state `revoke execute … from public, anon, authenticated` after
-- their replacement (the house definer convention), which the live ACL
-- `{postgres=X, service_role=X}` already satisfies, so it revokes nothing. The agent_enrollments write revoke of 20260923051500
-- remains the real control; this makes a forged pending row (planted by a table-owner session)
-- unable to aim any of the eighteen admissions at a real tenant.
--
-- Shape: plain statements. Identifiers ending in the splitter's BEGIN-ATOMIC keyword appear only
-- inside dollar-quoted bodies or quoted literals, and scripts/supabase-cli-splitter.test.mjs proves
-- the file reaches the transport one command per statement. Re-applying the file is a no-op.

-- Part 1a: the API roles lose every write privilege on the marking table.
revoke insert, update, delete, truncate, references, trigger
  on table public.resource_scope_bindings
  from public, anon, authenticated;

-- Part 1b: creator-or-admin write policies (reachable only if a write grant is ever restored).
drop policy if exists "write resource scope bindings" on public.resource_scope_bindings;

create policy "insert resource scope bindings as creator or admin"
on public.resource_scope_bindings
for insert
to authenticated
with check (
  authz.can_admin_workspace(workspace_id)
  or (
    authz.can_write_workspace(workspace_id)
    and created_by = (select auth.uid())
    and (seat_owner_id is null or seat_owner_id = (select auth.uid()))
  )
);

create policy "update resource scope bindings as creator or admin"
on public.resource_scope_bindings
for update
to authenticated
using (
  authz.can_admin_workspace(workspace_id)
  or (authz.can_write_workspace(workspace_id) and created_by = (select auth.uid()))
)
with check (
  authz.can_admin_workspace(workspace_id)
  or (
    authz.can_write_workspace(workspace_id)
    and created_by = (select auth.uid())
    and (seat_owner_id is null or seat_owner_id = (select auth.uid()))
  )
);

create policy "delete resource scope bindings as creator or admin"
on public.resource_scope_bindings
for delete
to authenticated
using (
  authz.can_admin_workspace(workspace_id)
  or (authz.can_write_workspace(workspace_id) and created_by = (select auth.uid()))
);

-- Part 2: PostgreSQL 17 MAINTAIN.
do $maintain$
begin
  if pg_catalog.current_setting('server_version_num')::integer >= 170000 then
    execute 'revoke maintain on table public.agent_enrollments from public, anon, authenticated, service_role';
    execute 'revoke maintain on table public.resource_scope_bindings from public, anon, authenticated';
  end if;
end;
$maintain$;

-- Part 3: the system-owner check in the thirteen older claim re-home admissions.
-- tool_call_receipts: assert_tool_call_receipt_chain (previous definition 20260706173646).
create or replace function public.assert_tool_call_receipt_chain()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  expected_previous_hash text;
begin
  if tg_op = 'UPDATE' then
    -- A true no-op update (no column changed at all) is always safe.
    if to_jsonb(new) = to_jsonb(old) then
      return new;
    end if;

    -- Allow an ownership-only re-home (workspace_id / project_id / owner_id) that preserves every
    -- other column byte-for-byte, but ONLY inside the sanctioned claim_agent transaction: the
    -- transaction-local marker must be set AND the source workspace must be a pending-enrollment
    -- holding pen. Abort any other update as an append-only violation.
    if (to_jsonb(new) - 'workspace_id' - 'project_id' - 'owner_id')
       = (to_jsonb(old) - 'workspace_id' - 'project_id' - 'owner_id')
       and current_setting('serai.allow_version_ledger_rehome', true) = 'on'
       and exists (
         select 1
         from public.agent_enrollments enrollment
         join public.workspaces pen
           on pen.id = enrollment.provisional_workspace_id
          and pen.owner_id = '00000000-0000-4000-8000-000000000001'::uuid
         where enrollment.provisional_workspace_id = old.workspace_id
           and enrollment.status = 'pending'
       )
    then
      return new;
    end if;
    raise exception 'tool_call_receipts rows are append-only (only claim_agent re-home may update)'
      using errcode = '23514';
  end if;

  if new.sequence is null then
    raise exception 'tool_call_receipts.sequence is required for receipt chain integrity'
      using errcode = '23514';
  end if;

  if new.sequence = 1 then
    if new.previous_receipt_hash is not null then
      raise exception 'first receipt in a ledger must not declare a previous hash'
        using errcode = '23514';
    end if;
    return new;
  end if;

  select prior.receipt_hash
    into expected_previous_hash
  from public.tool_call_receipts prior
  where prior.workspace_id = new.workspace_id
    and coalesce(prior.project_id, '00000000-0000-0000-0000-000000000000'::uuid)
      = coalesce(new.project_id, '00000000-0000-0000-0000-000000000000'::uuid)
    and prior.actor_id = new.actor_id
    and coalesce(prior.session_id, '00000000-0000-0000-0000-000000000000'::uuid)
      = coalesce(new.session_id, '00000000-0000-0000-0000-000000000000'::uuid)
    and prior.sequence = new.sequence - 1
  for share;

  if expected_previous_hash is null then
    raise exception 'receipt chain predecessor is missing for sequence %', new.sequence
      using errcode = '23514';
  end if;

  if new.previous_receipt_hash <> expected_previous_hash or new.previous_receipt_hash is null then
    raise exception 'receipt chain predecessor hash mismatch for sequence %', new.sequence
      using errcode = '23514';
  end if;

  return new;
end;
$$;

revoke execute on function public.assert_tool_call_receipt_chain() from public, anon, authenticated;

-- resource_versions: assert_resource_version_chain (previous definition 20260616000100).
create or replace function public.assert_resource_version_chain()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  expected_parent_id uuid;
  expected_previous_hash text;
begin
  if tg_op = 'UPDATE' then
    if to_jsonb(new) = to_jsonb(old) then
      return new;
    end if;

    if (to_jsonb(new) - 'workspace_id' - 'project_id' - 'owner_id')
       = (to_jsonb(old) - 'workspace_id' - 'project_id' - 'owner_id')
       and current_setting('serai.allow_version_ledger_rehome', true) = 'on'
       and exists (
         select 1
         from public.agent_enrollments enrollment
         join public.workspaces pen
           on pen.id = enrollment.provisional_workspace_id
          and pen.owner_id = '00000000-0000-4000-8000-000000000001'::uuid
         where enrollment.provisional_workspace_id = old.workspace_id
           and enrollment.status = 'pending'
       )
    then
      return new;
    end if;

    raise exception 'resource_versions rows are append-only (only claim_agent re-home may update)'
      using errcode = '23514';
  end if;

  if new.version = 1 then
    if new.parent_version_id is not null or new.previous_content_hash is not null then
      raise exception 'first resource version must not declare a predecessor'
        using errcode = '23514';
    end if;
    return new;
  end if;

  select prior.id, prior.content_hash
    into expected_parent_id, expected_previous_hash
  from public.resource_versions prior
  where prior.workspace_id = new.workspace_id
    and prior.resource_kind = new.resource_kind
    and prior.resource_id = new.resource_id
    and prior.version = new.version - 1
  for share;

  if expected_parent_id is null then
    raise exception 'resource version predecessor is missing for version %', new.version
      using errcode = '23514';
  end if;

  if new.parent_version_id is null or new.parent_version_id <> expected_parent_id then
    raise exception 'resource version parent does not match the immediate predecessor'
      using errcode = '23514';
  end if;

  if new.previous_content_hash is null or new.previous_content_hash <> expected_previous_hash then
    raise exception 'resource version predecessor content hash mismatch'
      using errcode = '23514';
  end if;

  return new;
end;
$$;

revoke execute on function public.assert_resource_version_chain() from public, anon, authenticated;

-- checkpoints: assert_checkpoint_chain (previous definition 20260616000100).
create or replace function public.assert_checkpoint_chain()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  expected_previous_hash text;
begin
  if tg_op = 'UPDATE' then
    if to_jsonb(new) = to_jsonb(old) then
      return new;
    end if;

    if (to_jsonb(new) - 'workspace_id' - 'project_id' - 'owner_id')
       = (to_jsonb(old) - 'workspace_id' - 'project_id' - 'owner_id')
       and current_setting('serai.allow_version_ledger_rehome', true) = 'on'
       and exists (
         select 1
         from public.agent_enrollments enrollment
         join public.workspaces pen
           on pen.id = enrollment.provisional_workspace_id
          and pen.owner_id = '00000000-0000-4000-8000-000000000001'::uuid
         where enrollment.provisional_workspace_id = old.workspace_id
           and enrollment.status = 'pending'
       )
    then
      return new;
    end if;

    raise exception 'checkpoints rows are append-only (only claim_agent re-home may update)'
      using errcode = '23514';
  end if;

  select prior.checkpoint_hash
    into expected_previous_hash
  from public.checkpoints prior
  where prior.workspace_id = new.workspace_id
    and (
      (new.project_id is null and prior.project_id is null)
      or (new.project_id is not null and (prior.project_id is null or prior.project_id = new.project_id))
    )
  order by prior.created_at desc, prior.id desc
  limit 1
  for share;

  if expected_previous_hash is null then
    if new.previous_checkpoint_hash is not null then
      raise exception 'first checkpoint in scope must not declare a predecessor'
        using errcode = '23514';
    end if;
    return new;
  end if;

  if new.previous_checkpoint_hash is null or new.previous_checkpoint_hash <> expected_previous_hash then
    raise exception 'checkpoint predecessor hash mismatch'
      using errcode = '23514';
  end if;

  return new;
end;
$$;

revoke execute on function public.assert_checkpoint_chain() from public, anon, authenticated;

-- checkpoint_items: assert_checkpoint_item_worm (previous definition 20260616000100).
create or replace function public.assert_checkpoint_item_worm()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  if tg_op = 'UPDATE' then
    if to_jsonb(new) = to_jsonb(old) then
      return new;
    end if;

    if (to_jsonb(new) - 'workspace_id' - 'project_id')
       = (to_jsonb(old) - 'workspace_id' - 'project_id')
       and current_setting('serai.allow_version_ledger_rehome', true) = 'on'
       and exists (
         select 1
         from public.agent_enrollments enrollment
         join public.workspaces pen
           on pen.id = enrollment.provisional_workspace_id
          and pen.owner_id = '00000000-0000-4000-8000-000000000001'::uuid
         where enrollment.provisional_workspace_id = old.workspace_id
           and enrollment.status = 'pending'
       )
    then
      return new;
    end if;

    raise exception 'checkpoint_items rows are append-only (only claim_agent re-home may update)'
      using errcode = '23514';
  end if;

  return new;
end;
$$;

revoke execute on function public.assert_checkpoint_item_worm() from public, anon, authenticated;

-- skill_tombstones: assert_skill_tombstone_worm (previous definition 20260621155541).
create or replace function public.assert_skill_tombstone_worm()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  if tg_op = 'UPDATE' then
    if to_jsonb(new) = to_jsonb(old) then
      return new;
    end if;

    if (to_jsonb(new) - 'workspace_id' - 'project_id' - 'owner_id')
       = (to_jsonb(old) - 'workspace_id' - 'project_id' - 'owner_id')
       and current_setting('serai.allow_version_ledger_rehome', true) = 'on'
       and exists (
         select 1
         from public.agent_enrollments enrollment
         join public.workspaces pen
           on pen.id = enrollment.provisional_workspace_id
          and pen.owner_id = '00000000-0000-4000-8000-000000000001'::uuid
         where enrollment.provisional_workspace_id = old.workspace_id
           and enrollment.status = 'pending'
       )
    then
      return new;
    end if;

    raise exception 'skill_tombstones rows are append-only (only claim_agent re-home may update)'
      using errcode = '23514';
  end if;

  if tg_op = 'DELETE' then
    raise exception 'skill_tombstones rows are append-only and cannot be deleted'
      using errcode = '23514';
  end if;

  if tg_op = 'TRUNCATE' then
    raise exception 'skill_tombstones rows are append-only and cannot be truncated'
      using errcode = '23514';
  end if;

  return coalesce(new, old);
end;
$$;

revoke execute on function public.assert_skill_tombstone_worm() from public, anon, authenticated;

-- metric_snapshots: forbid_metric_snapshot_mutation (previous definition 20260711195223).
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
       join public.workspaces pen
         on pen.id = enrollment.provisional_workspace_id
        and pen.owner_id = '00000000-0000-4000-8000-000000000001'::uuid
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

-- skill_attribution_events: forbid_skill_attribution_event_mutation (previous definition 20260711205000).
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
       join public.workspaces pen
         on pen.id = enrollment.provisional_workspace_id
        and pen.owner_id = '00000000-0000-4000-8000-000000000001'::uuid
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

-- skill_outcome_events: forbid_skill_outcome_event_mutation (previous definition 20260711205000).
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
       join public.workspaces pen
         on pen.id = enrollment.provisional_workspace_id
        and pen.owner_id = '00000000-0000-4000-8000-000000000001'::uuid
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

-- scratchpad_note_occurrences: forbid_scratchpad_note_occurrence_mutation (previous definition 20260721222000).
create or replace function public.forbid_scratchpad_note_occurrence_mutation()
returns trigger
language plpgsql
set search_path = public
as $$
begin
  if to_jsonb(new) = to_jsonb(old) then
    return new;
  end if;

  if (to_jsonb(new) - 'id' - 'workspace_id' - 'project_id' - 'note_id' - 'occurrence_key')
     = (to_jsonb(old) - 'id' - 'workspace_id' - 'project_id' - 'note_id' - 'occurrence_key')
     and current_setting('serai.allow_version_ledger_rehome', true) = 'on'
     and exists (
       select 1
       from public.agent_enrollments enrollment
       join public.workspaces pen
         on pen.id = enrollment.provisional_workspace_id
        and pen.owner_id = '00000000-0000-4000-8000-000000000001'::uuid
       where enrollment.provisional_workspace_id = old.workspace_id
         and enrollment.status = 'pending'
     )
  then
    return new;
  end if;

  raise exception
    'scratchpad_note_occurrences are append-only (only deterministic claim re-home may update)'
    using errcode = '23514';
end;
$$;

-- context_exposures: guard_context_exposure_mutation (previous definition 20260921000200).
create or replace function public.guard_context_exposure_mutation()
returns trigger
language plpgsql
set search_path = public
as $$
begin
  -- Citation use is FIRST-WRITE-WINS, mirroring `patchContextExposuresInDataset` exactly: a later
  -- or concurrent use claim silently keeps the first recorded timestamp. Raising here instead
  -- would fail the whole patch statement and take its rendered/outcome evidence down with it,
  -- and the TypeScript boundary never throws on a replayed use. Use can therefore never be
  -- erased or moved, only established once.
  if old.used_at is not null then
    new.used_at := old.used_at;
  end if;

  if to_jsonb(new) = to_jsonb(old) then
    return new;
  end if;

  if (to_jsonb(new) - 'workspace_id' - 'project_id')
     = (to_jsonb(old) - 'workspace_id' - 'project_id')
     and current_setting('serai.allow_version_ledger_rehome', true) = 'on'
     and exists (
       select 1
       from public.agent_enrollments enrollment
       join public.workspaces pen
         on pen.id = enrollment.provisional_workspace_id
        and pen.owner_id = '00000000-0000-4000-8000-000000000001'::uuid
       where enrollment.provisional_workspace_id = old.workspace_id
         and enrollment.status = 'pending'
     )
  then
    return new;
  end if;

  if (to_jsonb(new) - 'rendered' - 'used_at' - 'outcome') <> (to_jsonb(old) - 'rendered' - 'used_at' - 'outcome') then
    raise exception using errcode = '23514', message = 'context exposure decision evidence is immutable';
  end if;

  if old.rendered and not new.rendered then
    raise exception using errcode = '23514', message = 'context exposure rendered state cannot be reverted';
  end if;
  if old.outcome is not null and coalesce(new.outcome::text, '') <> old.outcome::text then
    raise exception using errcode = '23514', message = 'context exposure outcome cannot be rewritten';
  end if;
  if new.rendered and not new.selected then
    raise exception using errcode = '23514', message = 'context exposure cannot be rendered unless selected';
  end if;
  if new.used_at is not null and not new.rendered then
    raise exception using errcode = '23514', message = 'context exposure citation use requires rendered evidence';
  end if;
  if new.outcome is not null and not new.rendered then
    raise exception using errcode = '23514', message = 'context exposure outcome requires rendered evidence';
  end if;
  return new;
end;
$$;

-- forge_action_events: forbid_forge_action_event_mutation (previous definition 20260823210300).
create or replace function public.forbid_forge_action_event_mutation()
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
       join public.workspaces pen
         on pen.id = enrollment.provisional_workspace_id
        and pen.owner_id = '00000000-0000-4000-8000-000000000001'::uuid
       where enrollment.provisional_workspace_id = old.workspace_id
         and enrollment.status = 'pending'
     )
  then
    return new;
  end if;

  raise exception 'forge_action_events are append-only (only claim_agent re-home may update)'
    using errcode = '23514';
end;
$$;

-- skill_forge_observation_deliveries: guard_skill_forge_observation_delivery_immutable (previous definition 20260912145623).
create or replace function public.guard_skill_forge_observation_delivery_immutable()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  if tg_op = 'UPDATE'
     and (pg_catalog.to_jsonb(new) - 'workspace_id' - 'project_id' - 'owner_id')
       = (pg_catalog.to_jsonb(old) - 'workspace_id' - 'project_id' - 'owner_id')
     and pg_catalog.current_setting('serai.allow_version_ledger_rehome', true) = 'on'
     and exists (
       select 1
       from public.agent_enrollments enrollment
       join public.workspaces pen
         on pen.id = enrollment.provisional_workspace_id
        and pen.owner_id = '00000000-0000-4000-8000-000000000001'::uuid
       where enrollment.provisional_workspace_id = old.workspace_id
         and enrollment.status = 'pending'
     )
  then
    return new;
  end if;
  raise exception 'skill_forge_observation_deliveries rows are immutable'
    using errcode = '23514';
end;
$$;

-- skill_forge_observations: guard_skill_forge_observation_atomic_write (previous definition 20260912145624).
create or replace function public.guard_skill_forge_observation_atomic_write()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  if pg_catalog.current_setting('serai.skill_observation_atomic', true) = 'on' then
    if tg_op = 'DELETE' then return old; end if;
    return new;
  end if;
  if tg_op = 'UPDATE'
     and (pg_catalog.to_jsonb(new) - 'workspace_id' - 'project_id' - 'owner_id')
       = (pg_catalog.to_jsonb(old) - 'workspace_id' - 'project_id' - 'owner_id')
     and pg_catalog.current_setting('serai.allow_version_ledger_rehome', true) = 'on'
     and exists (
       select 1
       from public.agent_enrollments enrollment
       join public.workspaces pen
         on pen.id = enrollment.provisional_workspace_id
        and pen.owner_id = '00000000-0000-4000-8000-000000000001'::uuid
       where enrollment.provisional_workspace_id = old.workspace_id
         and enrollment.status = 'pending'
     )
  then
    return new;
  end if;
  raise exception 'atomic_merge_required: direct skill observation mutation is disabled'
    using errcode = '42501';
end;
$$;
