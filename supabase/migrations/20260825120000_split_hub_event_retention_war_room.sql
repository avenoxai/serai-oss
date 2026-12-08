-- Operator ruling 2026-08-24: `war_room_events` and the `run_events.war_room_event_id`
-- provenance edge must survive. Two generic event-retention families deleted war-room rows,
-- both currently effective from `20260810044000_retrieval_receipts_retention_fail_closed.sql`:
--
--   * `purge_expired_hub_events(integer)`                     (legacy compatibility purge)
--   * `plan_/apply_frozen_hub_event_retention(...)`           (frozen janitor `events` step)
--
-- Both bound hook_events and war_room_events into ONE candidate set, so any generic event
-- retention necessarily destroyed war-room audit rows. Split them: hook_events reclaims
-- alone, and after this migration NO effective function deletes from public.war_room_events.
-- This also closes the 2026-07-13 storage/DB audit finding SDB-01 (war-room rows treated as
-- a retention-bounded projection while carrying receipt-linked evidence).
--
-- Deliberately NOT done here:
--   * No `*_war_room_*` twin planner/applier is created. A separate RPC would manufacture a
--     deletion path for exactly the rows the ruling protects. war_room_events is now a
--     `retain-explicit` terminal path in `packages/core/src/data-lifecycle/registry.ts`,
--     with no executor at all.
--   * No result key carries a permanent `war_room_events: 0`. A zero-valued relation key can
--     still be consumed as a relation/deletion capability signal by a generic client, so the
--     key is omitted — the same compatibility reasoning `20260810044000` applied to
--     `retrieval_receipts`. Callers must treat these objects as per-relation summaries, not
--     as fixed-width response tuples.
--
-- Second defect closed here (recon 2026-08-25): `hook_closeout_checkpoints.hook_event_id`
-- (`20260823210100:12`) is `on delete restrict`, and it is one of only two FKs into
-- hook_events (the other, `run_events.hook_event_id`, is `set null`). The retention DELETE was
-- unconditional, so once a checkpointed hook event ages past the retention horizon the whole
-- `events` step raises SQLSTATE 23503 and aborts — silently, on the single largest reclaimable
-- relation live (199,594 rows / 181 MB on 2026-08-25). All three functions now EXCLUDE
-- checkpointed hook events from their candidate set instead of failing on them.
--
-- Timing, measured rather than assumed: no hook event has EVER been eligible. The oldest row
-- in either relation is 2026-06-10 (76 days) and the default horizon is 90 days
-- (`eventDays`), so zero of 199,594 hook_events and zero of 4,226 war_room_events are past the
-- cutoff today; first eligibility is roughly 2026-09-08. The 15 non-dry-run
-- `hub_janitor_events` applies on record (2026-07-11 .. 2026-07-24) all ran against an
-- entirely ineligible window. So this is a landmine with a delay fuse, not a fire — fixed here
-- because this function is already being rewritten and the marginal cost is near zero, and
-- because lowering `eventDays` is a supported knob that would pull the fuse forward.
--
-- Why exclude rather than flip the FK to `on delete cascade`. The replay-window argument for
-- cascade does hold on its own terms: `hookCloseoutCheckpointIdempotency`
-- (`packages/core/src/host-integration.ts:496-505`) hashes the hook event's own id, so a
-- replay can only ever come from a client retrying that exact Stop event — a retry window, not
-- a 90-day one. It is not the deciding argument. The deciding one is classification: the
-- canonical policy puts `hook_closeout_checkpoints` in `immutable-evidence` with
-- `genericDeletion: "forbidden"` (`packages/core/src/data-lifecycle/policy.ts`), and
-- `schema-contract.test.ts` pins it. Cascade would hard-delete rows of a forbidden-deletion
-- class as an invisible side effect of a hook_events sweep — the exact WORM failure mode this
-- migration exists to close for war_room_events — and would do it permanently and unobservably.
-- Exclusion is reversible and visible. `restrict` is also the FK author's stated intent; a
-- retention pass is not the place to overrule it. If the operator later decides the checkpoint
-- is a cache rather than evidence, the honest sequence is: reclassify it in policy.ts, update
-- the schema-contract pin, THEN cascade — not cascade first and let the classification rot.
--
-- Growth consequence, stated out loud: checkpointed hook events are now pinned for as long as
-- their checkpoint row lives, and `hook_closeout_checkpoints` has no retention of its own
-- (terminalAction `tier`). Only `Stop` writes a checkpoint
-- (`packages/core/src/host-integration.ts:1207-1224`), and Stop is 4,770 of 199,594 live
-- hook_events = 2.39% (measured 2026-08-25), so ~97.6% of the relation stays reclaimable. Only
-- events written after the closeout writer deploys carry a checkpoint at all, so the pinned
-- share is bounded by session count, not tool-call count. If it ever stops being cheap, the
-- fix is a bounded lifecycle for the checkpoint table itself — its useful life is a
-- client-retry window, not 90 days — not a cascade bolted onto someone else's sweep.
--
-- The plan and apply candidate predicates are byte-identical on purpose: they feed the same
-- coverage hash, so any divergence would turn every apply into a spurious
-- `coverage changed after planning` refusal.
--
-- Coverage-hash compatibility across the deploy boundary: the frozen candidate encoding keeps
-- the `<relation>:<id>` prefix, so a plan produced by the OLD two-relation function still
-- matches this apply whenever nothing was war-room-eligible (the apply then removes strictly
-- fewer rows than the stale plan advertised), and raises `hub event retention coverage
-- changed after planning` whenever it was. Both branches fail safe.
--
-- Transport: plpgsql function DDL fails with SQLSTATE 42601 through this transport unless the
-- definition is wrapped in `do $migration$ ... execute $definition$ ... $definition$`.

do $migration$
begin
  execute $definition$
create or replace function public.purge_expired_hub_events(p_days integer default 90)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_before timestamptz;
  v_hooks integer;
begin
  if p_days < 0 then
    raise exception 'p_days must be non-negative';
  end if;

  v_before := now() - make_interval(days => p_days);

  delete from public.hook_events
  where created_at < v_before
    and not exists (
      select 1
      from public.hook_closeout_checkpoints checkpoint
      where checkpoint.hook_event_id = hook_events.id
    );
  get diagnostics v_hooks = row_count;

  return jsonb_build_object(
    'hook_events', v_hooks
  );
end;
$$;
  $definition$;
  execute $stmt0$
revoke execute on function public.purge_expired_hub_events(integer)
  from public, anon, authenticated;
  $stmt0$;
  execute $stmt1$
grant execute on function public.purge_expired_hub_events(integer)
  to service_role;
  $stmt1$;
  execute $stmt2$
comment on function public.purge_expired_hub_events(integer) is
  'Retention only for hook_events. war_room_events is retained evidence under the 2026-08-24 operator ruling; retrieval receipts and WORM evidence stay excluded and must follow their dedicated tier/archive contract.';
  $stmt2$;
end;
$migration$;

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
set search_path = public
as $$
declare
  v_hooks bigint;
  v_coverage_hash text;
begin
  if p_before is null or p_observed_through is null then
    raise exception 'frozen lifecycle boundaries are required';
  end if;
  with candidates as (
    select 'hook_events'::text as relation_name, id
    from public.hook_events
    where created_at < p_before and created_at <= p_observed_through
      and not exists (
        select 1
        from public.hook_closeout_checkpoints checkpoint
        where checkpoint.hook_event_id = hook_events.id
      )
  )
  select
    count(*) filter (where relation_name = 'hook_events'),
    encode(
      extensions.digest(
        convert_to(coalesce(string_agg(relation_name || ':' || id::text, ',' order by relation_name, id), ''), 'UTF8'),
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
  execute $stmt0$
revoke execute on function public.plan_frozen_hub_event_retention(timestamptz, timestamptz)
  from public, anon, authenticated;
  $stmt0$;
  execute $stmt1$
grant execute on function public.plan_frozen_hub_event_retention(timestamptz, timestamptz)
  to service_role;
  $stmt1$;
  execute $stmt2$
comment on function public.plan_frozen_hub_event_retention(timestamptz, timestamptz) is
  'Frozen retention planner for hook_events only. war_room_events is an explicit retain decision (operator ruling 2026-08-24) and is neither selected, counted, advertised, nor deleted here.';
  $stmt2$;
end;
$migration$;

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
set search_path = public
as $$
declare
  v_current_hash text;
  v_hooks integer;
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
    and not exists (
      select 1
      from public.hook_closeout_checkpoints checkpoint
      where checkpoint.hook_event_id = hook_events.id
    );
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
  return jsonb_build_object(
    'hook_events', v_hooks
  );
end;
$$;
  $definition$;
  execute $stmt0$
revoke execute on function public.apply_frozen_hub_event_retention(timestamptz, timestamptz, text)
  from public, anon, authenticated;
  $stmt0$;
  execute $stmt1$
grant execute on function public.apply_frozen_hub_event_retention(timestamptz, timestamptz, text)
  to service_role;
  $stmt1$;
  execute $stmt2$
comment on function public.apply_frozen_hub_event_retention(timestamptz, timestamptz, text) is
  'Frozen retention applier for hook_events only. war_room_events rows and the run_events.war_room_event_id provenance edge are never touched (operator ruling 2026-08-24).';
  $stmt2$;
end;
$migration$;
