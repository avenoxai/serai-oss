-- Hub janitor v1: bounded retention RPCs plus the first scheduled janitor target.
-- Forward-only and idempotent-safe. Runtime execution remains service-role only.

create or replace function public.purge_expired_bench_rows(p_days integer default 30)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_before timestamptz;
  v_spans integer;
  v_traces integer;
  v_experiments integer;
begin
  if p_days < 0 then
    raise exception 'p_days must be non-negative';
  end if;

  v_before := now() - make_interval(days => p_days);

  delete from public.bench_latency_spans where at < v_before;
  get diagnostics v_spans = row_count;

  delete from public.bench_traces where at < v_before;
  get diagnostics v_traces = row_count;

  delete from public.bench_experiment_events where at < v_before;
  get diagnostics v_experiments = row_count;

  return jsonb_build_object(
    'bench_latency_spans', v_spans,
    'bench_traces', v_traces,
    'bench_experiment_events', v_experiments
  );
end;
$$;

comment on function public.purge_expired_bench_rows(integer) is
  'Retention only for bench_latency_spans, bench_traces, and bench_experiment_events. WORM tables it must never touch: tool_call_receipts, resource_versions, checkpoints, checkpoint_items, worklog_entries, metric_snapshots, skill_attribution_events, skill_outcome_events, health_score_snapshots.';

revoke execute on function public.purge_expired_bench_rows(integer)
  from public, anon, authenticated;

grant execute on function public.purge_expired_bench_rows(integer)
  to service_role;

create or replace function public.purge_expired_hub_events(p_days integer default 90)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_before timestamptz;
  v_hooks integer;
  v_retrieval integer;
  v_war_room integer;
begin
  if p_days < 0 then
    raise exception 'p_days must be non-negative';
  end if;

  v_before := now() - make_interval(days => p_days);

  delete from public.hook_events where created_at < v_before;
  get diagnostics v_hooks = row_count;

  delete from public.retrieval_receipts where created_at < v_before;
  get diagnostics v_retrieval = row_count;

  delete from public.war_room_events where occurred_at < v_before;
  get diagnostics v_war_room = row_count;

  return jsonb_build_object(
    'hook_events', v_hooks,
    'retrieval_receipts', v_retrieval,
    'war_room_events', v_war_room
  );
end;
$$;

comment on function public.purge_expired_hub_events(integer) is
  'Retention only for hook_events, retrieval_receipts, and war_room_events. WORM tables it must never touch: tool_call_receipts, resource_versions, checkpoints, checkpoint_items, worklog_entries, metric_snapshots, skill_attribution_events, skill_outcome_events, health_score_snapshots.';

revoke execute on function public.purge_expired_hub_events(integer)
  from public, anon, authenticated;

grant execute on function public.purge_expired_hub_events(integer)
  to service_role;

alter type workflow_schedule_target_kind add value if not exists 'janitor';

alter table public.workflow_schedules
  drop constraint if exists workflow_schedules_target_check;

alter table public.workflow_schedules
  add constraint workflow_schedules_target_check check (
    (target_kind::text = 'recipe' and (target_recipe_id is not null or target_recipe_slug is not null))
    or (target_kind::text = 'tool' and target_tool_name is not null)
    or (target_kind::text = 'workflow' and target_workflow_id is not null)
    or (target_kind::text = 'operation' and target_operation_id is not null)
    or target_kind::text = 'gardener'
    or target_kind::text = 'metric-snapshot'
    or target_kind::text = 'janitor'
  );
