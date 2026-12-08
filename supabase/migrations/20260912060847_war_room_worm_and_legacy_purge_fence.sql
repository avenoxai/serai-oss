-- G03 / M01: make the retained war-room ledger physically append-only and remove
-- the last callable unfrozen event-retention path.
--
-- Compatibility was audited before this migration was authored (delegation question
-- 496790f9-3ddc-4e00-95f5-060454ef8b49). The only application writer is the
-- insert-only repository path. Foreign-key actions are implicit writers too:
-- workspace/project ON DELETE CASCADE and the session/actor/seat/live-item/payload/
-- approval/receipt/handoff ON DELETE SET NULL edges all attempt DELETE or UPDATE on
-- this table. They deliberately fail at the same WORM boundary; there is no bypass.
--
-- The function signature for purge_expired_hub_events(integer) remains so stale
-- clients fail with a precise compatibility error instead of function-not-found, but
-- no runtime role retains EXECUTE. The frozen hook-only plan/apply signatures, guards,
-- and result shape stay fixed while their coverage hash is strengthened from id-only to
-- a deterministic full-row fingerprint (question 90b7b89e-0bd8-4dee-8ed7-53904a7ee445).

do $migration$
begin
  execute $definition$
create or replace function public.reject_war_room_event_mutation()
returns trigger
language plpgsql
set search_path = pg_catalog, public
as $$
begin
  raise exception using
    errcode = '55000',
    message = format(
      'war_room_events is append-only; %s is forbidden',
      tg_op
    );
end;
$$;
  $definition$;
end;
$migration$;

revoke execute on function public.reject_war_room_event_mutation()
  from public, anon, authenticated, service_role;

drop trigger if exists war_room_events_reject_update_delete
  on public.war_room_events;
create trigger war_room_events_reject_update_delete
  before update or delete on public.war_room_events
  for each row execute function public.reject_war_room_event_mutation();

drop trigger if exists war_room_events_reject_truncate
  on public.war_room_events;
create trigger war_room_events_reject_truncate
  before truncate on public.war_room_events
  for each statement execute function public.reject_war_room_event_mutation();

comment on function public.reject_war_room_event_mutation() is
  'WORM boundary for retained war-room evidence. UPDATE, DELETE, TRUNCATE, and FK-triggered mutations fail with SQLSTATE 55000; INSERT remains authorized by existing table grants and RLS.';

do $migration$
begin
  execute $definition$
create or replace function public.purge_expired_hub_events(p_days integer default 90)
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
begin
  raise exception using
    errcode = '0A000',
    message = 'purge_expired_hub_events(integer) is disabled; use the frozen hook-retention plan/apply contract';
end;
$$;
  $definition$;
end;
$migration$;

revoke execute on function public.purge_expired_hub_events(integer)
  from public, anon, authenticated, service_role;

comment on function public.purge_expired_hub_events(integer) is
  'Disabled compatibility signature. Unfrozen cutoff deletion is forbidden; service_role must use plan_frozen_hub_event_retention/apply_frozen_hub_event_retention for hook_events only.';

do $migration$
begin
  execute $definition$
create or replace function public.hook_event_retention_fingerprint(p_event public.hook_events)
returns text
language sql
immutable
strict
parallel safe
set search_path = pg_catalog, public
as $$
  select encode(
    extensions.digest(
      convert_to(
        (
          (to_jsonb(p_event) - 'created_at')
          || jsonb_build_object(
            'created_at_epoch_us',
            trunc(extract(epoch from (p_event).created_at) * 1000000)::bigint
          )
        )::text,
        'UTF8'
      ),
      'sha256'
    ),
    'hex'
  )
$$;
  $definition$;
end;
$migration$;

revoke execute on function public.hook_event_retention_fingerprint(public.hook_events)
  from public, anon, authenticated, service_role;

comment on function public.hook_event_retention_fingerprint(public.hook_events) is
  'Canonical full-row hook retention fingerprint. JSONB canonicalizes key order; created_at is encoded as UTC-independent epoch microseconds so TimeZone and DateStyle cannot change frozen coverage.';

do $migration$
begin
  execute $definition$
create or replace function public.plan_frozen_hub_event_retention(
  p_before timestamptz,
  p_observed_through timestamptz
)
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
declare
  v_hooks bigint;
  v_coverage_hash text;
begin
  if p_before is null or p_observed_through is null then
    raise exception 'frozen lifecycle boundaries are required';
  end if;
  with candidates as (
    select
      'hook_events'::text as relation_name,
      event.id,
      public.hook_event_retention_fingerprint(event) as row_fingerprint
    from public.hook_events event
    where event.created_at < p_before
      and event.created_at <= p_observed_through
      and not exists (
        select 1
        from public.hook_closeout_checkpoints checkpoint
        where checkpoint.hook_event_id = event.id
      )
  )
  select
    count(*),
    encode(
      extensions.digest(
        convert_to(
          'serai-hook-retention-v2|' || coalesce(
            string_agg(
              relation_name || ':' || id::text || ':' || row_fingerprint,
              ',' order by relation_name, id
            ),
            ''
          ),
          'UTF8'
        ),
        'sha256'
      ),
      'hex'
    )
  into v_hooks, v_coverage_hash
  from candidates;
  return jsonb_build_object(
    'eligible_rows', v_hooks,
    'active_global_hold_count', public.active_global_lifecycle_hold_count(),
    'hook_events', v_hooks,
    'coverage_hash', v_coverage_hash
  );
end;
$$;
  $definition$;
end;
$migration$;

revoke execute on function public.plan_frozen_hub_event_retention(timestamptz, timestamptz)
  from public, anon, authenticated;
grant execute on function public.plan_frozen_hub_event_retention(timestamptz, timestamptz)
  to service_role;

comment on function public.plan_frozen_hub_event_retention(timestamptz, timestamptz) is
  'Frozen retention planner for hook_events only. Coverage binds exact membership and canonical full-row content while checkpoint-referenced hooks and all war_room_events stay excluded.';

do $migration$
begin
  execute $definition$
create or replace function public.apply_frozen_hub_event_retention(
  p_before timestamptz,
  p_observed_through timestamptz,
  p_coverage_hash text
)
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
declare
  v_current_hash text;
  v_expected_hooks bigint;
  v_hooks bigint;
begin
  if p_before is null or p_observed_through is null or nullif(btrim(p_coverage_hash), '') is null then
    raise exception 'frozen lifecycle boundaries and coverage hash are required';
  end if;
  perform public.assert_no_active_global_lifecycle_holds();

  -- Freeze content, membership, and checkpoint exclusion from observation through DELETE.
  -- SHARE ROW EXCLUSIVE blocks concurrent INSERT/UPDATE/DELETE on both relations without
  -- changing the separate DB04 receipt/hold serialization protocol above this function.
  lock table public.hook_events in share row exclusive mode;
  lock table public.hook_closeout_checkpoints in share row exclusive mode;

  drop table if exists pg_temp.serai_event_apply_candidates;
  create temporary table serai_event_apply_candidates on commit drop as
  select
    'hook_events'::text as relation_name,
    event.id,
    public.hook_event_retention_fingerprint(event) as row_fingerprint
  from public.hook_events event
  where event.created_at < p_before
    and event.created_at <= p_observed_through
    and not exists (
      select 1
      from public.hook_closeout_checkpoints checkpoint
      where checkpoint.hook_event_id = event.id
    );

  select
    count(*),
    encode(
      extensions.digest(
        convert_to(
          'serai-hook-retention-v2|' || coalesce(
            string_agg(
              relation_name || ':' || id::text || ':' || row_fingerprint,
              ',' order by relation_name, id
            ),
            ''
          ),
          'UTF8'
        ),
        'sha256'
      ),
      'hex'
    )
  into v_expected_hooks, v_current_hash
  from pg_temp.serai_event_apply_candidates;

  if v_current_hash is distinct from p_coverage_hash then
    raise exception 'hub event retention coverage changed after planning';
  end if;

  delete from public.hook_events event
  using pg_temp.serai_event_apply_candidates candidate
  where event.id = candidate.id
    and public.hook_event_retention_fingerprint(event) = candidate.row_fingerprint;
  get diagnostics v_hooks = row_count;

  if v_hooks is distinct from v_expected_hooks then
    raise exception 'hub event retention content changed during apply';
  end if;

  return jsonb_build_object('hook_events', v_hooks);
end;
$$;
  $definition$;
end;
$migration$;

revoke execute on function public.apply_frozen_hub_event_retention(timestamptz, timestamptz, text)
  from public, anon, authenticated;
grant execute on function public.apply_frozen_hub_event_retention(timestamptz, timestamptz, text)
  to service_role;

comment on function public.apply_frozen_hub_event_retention(timestamptz, timestamptz, text) is
  'Frozen hook-only retention applier. It locks hook/checkpoint membership, rechecks the canonical full-row coverage hash, and deletes by id plus row fingerprint; war_room_events is never touched.';
