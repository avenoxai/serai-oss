-- DB02 cutover: the versioned definer RPC becomes the sole application mutation boundary.
-- Apply only after the upgraded producer/mirror cohort and incompatible queue have been inventoried.
--
-- Keep this migration as one top-level statement. The Supabase CLI statement splitter treats any
-- identifier ending in `atomic` as the start of a BEGIN ATOMIC body and stops splitting on `;`, so the
-- transport would send several commands as one prepared statement (SQLSTATE 42601). The DO block
-- executes each original command separately, in order, inside the same transaction.
do $migration$
begin
  execute $stmt_01$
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
$stmt_01$;

  execute $stmt_02$
drop trigger if exists skill_forge_observations_atomic_write_guard on public.skill_forge_observations;
$stmt_02$;

  execute $stmt_03$
create trigger skill_forge_observations_atomic_write_guard
before insert or update or delete on public.skill_forge_observations
for each row execute function public.guard_skill_forge_observation_atomic_write();
$stmt_03$;

  execute $stmt_04$
create or replace function public.guard_skill_forge_observation_atomic_truncate()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  raise exception 'atomic_merge_required: direct skill observation truncation is disabled'
    using errcode = '42501';
end;
$$;
$stmt_04$;

  execute $stmt_05$
drop trigger if exists skill_forge_observations_atomic_truncate_guard on public.skill_forge_observations;
$stmt_05$;

  execute $stmt_06$
create trigger skill_forge_observations_atomic_truncate_guard
before truncate on public.skill_forge_observations
for each statement execute function public.guard_skill_forge_observation_atomic_truncate();
$stmt_06$;

  execute $stmt_07$
drop policy if exists "write skill forge observations" on public.skill_forge_observations;
$stmt_07$;

  execute $stmt_08$
revoke insert, update, delete, truncate on public.skill_forge_observations
  from public, anon, authenticated, service_role;
$stmt_08$;

  execute $stmt_09$
revoke insert, update, delete, truncate on public.skill_forge_observation_deliveries
  from public, anon, authenticated, service_role;
$stmt_09$;

  execute $stmt_10$
revoke update (
  id, workspace_id, project_id, owner_id, scope, actor_id, session_id, session_ref,
  session_ref_kind, source_observation_id, surface, event_name, workflow_fingerprint,
  correction_hash, summary, signal_kinds, source_receipt_ids, embedding,
  embedding_provenance, mint_input_hash, metadata, created_at
) on public.skill_forge_observations from public, anon, authenticated, service_role;
$stmt_10$;

  execute $stmt_11$
revoke insert (
  id, workspace_id, project_id, owner_id, scope, actor_id, session_id, session_ref,
  session_ref_kind, source_observation_id, surface, event_name, workflow_fingerprint,
  correction_hash, summary, signal_kinds, source_receipt_ids, embedding,
  embedding_provenance, mint_input_hash, metadata, created_at
) on public.skill_forge_observations from public, anon, authenticated, service_role;
$stmt_11$;

  execute $stmt_12$
revoke update (
  id, workspace_id, project_id, owner_id, scope, actor_id, session_id, session_ref,
  session_ref_kind, surface, observation_id, source_observation_id, identity_hash,
  contribution_count, source_receipt_ids, signal_kinds, observed_at, delivery_payload, created_at
) on public.skill_forge_observation_deliveries from public, anon, authenticated, service_role;
$stmt_12$;

  execute $stmt_13$
revoke insert (
  id, workspace_id, project_id, owner_id, scope, actor_id, session_id, session_ref,
  session_ref_kind, surface, observation_id, source_observation_id, identity_hash,
  contribution_count, source_receipt_ids, signal_kinds, observed_at, delivery_payload, created_at
) on public.skill_forge_observation_deliveries from public, anon, authenticated, service_role;
$stmt_13$;

  execute $stmt_14$
revoke execute on function public.guard_skill_forge_observation_atomic_write() from public, anon, authenticated, service_role;
$stmt_14$;

  execute $stmt_15$
revoke execute on function public.guard_skill_forge_observation_atomic_truncate() from public, anon, authenticated, service_role;
$stmt_15$;

  execute $stmt_16$
revoke execute on function public.merge_skill_forge_observation_atomic(jsonb) from public, anon, authenticated;
$stmt_16$;

  execute $stmt_17$
grant execute on function public.merge_skill_forge_observation_atomic(jsonb) to service_role;
$stmt_17$;
end;
$migration$;
