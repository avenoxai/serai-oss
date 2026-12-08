-- Retrieval receipts are immutable lifecycle evidence and cannot be hard-deleted by
-- generic event retention. Recreate every effective event-retention entry point so
-- hook_events and war_room_events retain their current behavior while
-- retrieval_receipts is neither selected, counted, advertised, nor deleted.
--
-- Compatibility decision: omit the historical retrieval_receipts JSON count instead
-- of returning a permanent zero. A zero-valued relation key could still be consumed as
-- a relation/deletion capability signal by a generic client. Callers must treat the
-- returned object as a per-relation summary, not as a fixed-width response tuple.

create or replace function public.purge_expired_hub_events(p_days integer default 90)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_before timestamptz;
  v_hooks integer;
  v_war_room integer;
begin
  if p_days < 0 then
    raise exception 'p_days must be non-negative';
  end if;

  v_before := now() - make_interval(days => p_days);

  delete from public.hook_events where created_at < v_before;
  get diagnostics v_hooks = row_count;

  delete from public.war_room_events where occurred_at < v_before;
  get diagnostics v_war_room = row_count;

  return jsonb_build_object(
    'hook_events', v_hooks,
    'war_room_events', v_war_room
  );
end;
$$;

comment on function public.purge_expired_hub_events(integer) is
  'Retention only for hook_events and war_room_events. Retrieval receipts and WORM evidence are excluded; immutable evidence must follow its dedicated tier/archive contract.';

create or replace function public.plan_frozen_hub_event_retention(
  p_before timestamptz,
  p_observed_through timestamptz
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_hooks bigint;
  v_war_room bigint;
  v_coverage_hash text;
begin
  if p_before is null or p_observed_through is null then
    raise exception 'frozen lifecycle boundaries are required';
  end if;
  with candidates as (
    select 'hook_events'::text as relation_name, id
    from public.hook_events
    where created_at < p_before and created_at <= p_observed_through
    union all
    select 'war_room_events'::text, id
    from public.war_room_events
    where occurred_at < p_before and occurred_at <= p_observed_through
  )
  select
    count(*) filter (where relation_name = 'hook_events'),
    count(*) filter (where relation_name = 'war_room_events'),
    encode(
      extensions.digest(
        convert_to(coalesce(string_agg(relation_name || ':' || id::text, ',' order by relation_name, id), ''), 'UTF8'),
        'sha256'
      ),
      'hex'
    )
  into v_hooks, v_war_room, v_coverage_hash
  from candidates;
  return jsonb_build_object(
    'eligible_rows', v_hooks + v_war_room,
    'active_global_hold_count', public.active_global_lifecycle_hold_count(),
    'hook_events', v_hooks,
    'war_room_events', v_war_room,
    'coverage_hash', v_coverage_hash
  );
end;
$$;

create or replace function public.apply_frozen_hub_event_retention(
  p_before timestamptz,
  p_observed_through timestamptz,
  p_coverage_hash text
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_current_hash text;
  v_hooks integer;
  v_war_room integer;
begin
  if p_before is null or p_observed_through is null or nullif(btrim(p_coverage_hash), '') is null then
    raise exception 'frozen lifecycle boundaries and coverage hash are required';
  end if;
  perform public.assert_no_active_global_lifecycle_holds();
  drop table if exists pg_temp.serai_event_apply_candidates;
  create temporary table serai_event_apply_candidates on commit drop as
  select 'hook_events'::text as relation_name, id
  from public.hook_events
  where created_at < p_before and created_at <= p_observed_through
  union all
  select 'war_room_events'::text, id
  from public.war_room_events
  where occurred_at < p_before and occurred_at <= p_observed_through;
  select encode(
    extensions.digest(
      convert_to(coalesce(string_agg(relation_name || ':' || id::text, ',' order by relation_name, id), ''), 'UTF8'),
      'sha256'
    ),
    'hex'
  ) into v_current_hash
  from pg_temp.serai_event_apply_candidates;
  if v_current_hash is distinct from p_coverage_hash then
    raise exception 'hub event retention coverage changed after planning';
  end if;
  delete from public.hook_events event
  using pg_temp.serai_event_apply_candidates candidate
  where candidate.relation_name = 'hook_events' and event.id = candidate.id;
  get diagnostics v_hooks = row_count;
  delete from public.war_room_events event
  using pg_temp.serai_event_apply_candidates candidate
  where candidate.relation_name = 'war_room_events' and event.id = candidate.id;
  get diagnostics v_war_room = row_count;
  return jsonb_build_object(
    'hook_events', v_hooks,
    'war_room_events', v_war_room
  );
end;
$$;

revoke execute on function public.purge_expired_hub_events(integer)
  from public, anon, authenticated;
revoke execute on function public.plan_frozen_hub_event_retention(timestamptz, timestamptz)
  from public, anon, authenticated;
revoke execute on function public.apply_frozen_hub_event_retention(timestamptz, timestamptz, text)
  from public, anon, authenticated;

grant execute on function public.purge_expired_hub_events(integer)
  to service_role;
grant execute on function public.plan_frozen_hub_event_retention(timestamptz, timestamptz)
  to service_role;
grant execute on function public.apply_frozen_hub_event_retention(timestamptz, timestamptz, text)
  to service_role;
