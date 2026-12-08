-- Forward-only repair for frozen bench compaction.
--
-- The original planner hashed only span ids. A same-id mutation to latency/status/sample-rate
-- or a grouping dimension therefore survived the plan/apply coverage check and could leave an
-- append-only stale rollup behind before the raw evidence was deleted. The original planner also
-- rolled protected spans into its stage while apply excluded them, making mixed protected/eligible
-- buckets impossible to compact. Keep the public RPC signatures, but bind both phases to the same
-- exact eligible row content.

create or replace function public.bench_compaction_row_fingerprint(
  p_id uuid,
  p_at timestamptz,
  p_created_at timestamptz,
  p_workspace_id uuid,
  p_project_id uuid,
  p_surface text,
  p_unit_kind text,
  p_unit_name text,
  p_duration_ms double precision,
  p_status text,
  p_sample_rate double precision,
  p_tool_dim text,
  p_experiment_dim text
)
returns text
language sql
immutable
parallel safe
set search_path = pg_catalog
as $$
  select pg_catalog.encode(
    extensions.digest(
      pg_catalog.convert_to(
        pg_catalog.jsonb_build_object(
          'id', p_id,
          'atEpoch', pg_catalog.date_part('epoch', p_at)::text,
          'createdAtEpoch', pg_catalog.date_part('epoch', p_created_at)::text,
          'workspaceId', p_workspace_id,
          'projectId', p_project_id,
          'surface', p_surface,
          'unitKind', p_unit_kind,
          'unitName', p_unit_name,
          'durationMs', p_duration_ms,
          'status', p_status,
          'sampleRate', p_sample_rate,
          'tool', p_tool_dim,
          'experiment', p_experiment_dim
        )::text,
        'UTF8'
      ),
      'sha256'
    ),
    'hex'
  )
$$;

revoke execute on function public.bench_compaction_row_fingerprint(
  uuid, timestamptz, timestamptz, uuid, uuid, text, text, text,
  double precision, text, double precision, text, text
) from public, anon, authenticated;
grant execute on function public.bench_compaction_row_fingerprint(
  uuid, timestamptz, timestamptz, uuid, uuid, text, text, text,
  double precision, text, double precision, text, text
) to service_role;

create or replace function public.plan_bench_telemetry_compaction(
  p_before timestamptz,
  p_observed_through timestamptz
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_eligible bigint;
  v_pinned bigint;
  v_groups bigint;
  v_coverage_hash text;
begin
  if p_before is null or p_observed_through is null then
    raise exception 'frozen lifecycle boundaries are required';
  end if;
  perform pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtextextended('serai:bench-telemetry-compaction', 0)
  );
  -- Hold the source stable across stage materialization, coverage attestation, and (when called
  -- from apply) deletion. The advisory lock only coordinates these RPCs; table writers do not
  -- participate in it.
  lock table public.bench_latency_spans in share row exclusive mode;

  drop table if exists pg_temp.serai_bench_plan_candidates;
  create temporary table serai_bench_plan_candidates on commit drop as
  select source.*,
    public.bench_compaction_row_fingerprint(
      source.id,
      source.at,
      source.created_at,
      source.workspace_id,
      source.project_id,
      source.surface,
      source.unit_kind,
      source.unit_name,
      source.duration_ms,
      source.status,
      source.sample_rate,
      source.tool_dim,
      source.experiment_dim
    ) as row_fingerprint
  from (
    select
      span.id,
      span.at,
      span.created_at,
      span.workspace_id,
      span.project_id,
      span.surface,
      span.unit_kind,
      span.unit_name,
      span.duration_ms,
      span.status,
      span.sample_rate,
      coalesce(
        nullif(span.metadata ->> 'tool', ''),
        nullif(span.metadata ->> 'toolName', ''),
        nullif(span.metadata ->> 'targetToolName', '')
      ) as tool_dim,
      coalesce(
        nullif(span.metadata ->> 'experiment', ''),
        nullif(span.metadata ->> 'experimentId', ''),
        nullif(span.metadata ->> 'experimentArm', '')
      ) as experiment_dim
    from public.bench_latency_spans span
    where span.at < p_before
      and span.created_at <= p_observed_through
      and coalesce(span.metadata ->> 'pinned', 'false') = 'true' is false
      and coalesce(span.metadata ->> 'releaseEvidence', 'false') = 'true' is false
      and coalesce(span.metadata ->> 'retentionClass', '') <> 'release-evidence'
  ) source;

  drop table if exists pg_temp.serai_bench_rollup_stage;
  create temporary table serai_bench_rollup_stage on commit drop as
  with expanded as (
    select source.*, resolution,
      case resolution
        when 'hour' then date_trunc('hour', source.at)
        else date_trunc('day', source.at)
      end as bucket_start
    from pg_temp.serai_bench_plan_candidates source
    cross join (values ('hour'::text), ('day'::text)) resolutions(resolution)
  )
  select
    workspace_id,
    project_id,
    resolution,
    bucket_start,
    case resolution
      when 'hour' then bucket_start + interval '1 hour'
      else bucket_start + interval '1 day'
    end as bucket_end,
    surface,
    unit_kind,
    unit_name,
    tool_dim,
    experiment_dim,
    count(*)::bigint as source_count,
    sum(case when sample_rate > 0 and sample_rate <= 1 then 1 / sample_rate else 1 end)::double precision
      as estimated_volume,
    count(*) filter (where status = 'error')::bigint as error_count,
    (count(*) filter (where status = 'error')::double precision / count(*)::double precision)
      as error_rate,
    percentile_cont(0.50) within group (order by duration_ms)::double precision as p50_ms,
    percentile_cont(0.95) within group (order by duration_ms)::double precision as p95_ms,
    percentile_cont(0.99) within group (order by duration_ms)::double precision as p99_ms,
    min(duration_ms)::double precision as min_ms,
    max(duration_ms)::double precision as max_ms,
    encode(
      extensions.digest(
        convert_to(string_agg(row_fingerprint, ',' order by id), 'UTF8'),
        'sha256'
      ),
      'hex'
    ) as source_hash
  from expanded
  group by
    workspace_id, project_id, resolution, bucket_start, surface,
    unit_kind, unit_name, tool_dim, experiment_dim;

  select count(*) into v_eligible from pg_temp.serai_bench_plan_candidates;

  select count(*) into v_pinned
  from public.bench_latency_spans span
  where span.at < p_before
    and span.created_at <= p_observed_through
    and (
      coalesce(span.metadata ->> 'pinned', 'false') = 'true'
      or coalesce(span.metadata ->> 'releaseEvidence', 'false') = 'true'
      or coalesce(span.metadata ->> 'retentionClass', '') = 'release-evidence'
    );

  select count(*) into v_groups from pg_temp.serai_bench_rollup_stage;
  select encode(
    extensions.digest(
      convert_to(jsonb_build_object(
        'beforeEpoch', date_part('epoch', p_before)::text,
        'observedThroughEpoch', date_part('epoch', p_observed_through)::text,
        'rows', coalesce(string_agg(candidate.row_fingerprint, ',' order by candidate.id), '')
      )::text, 'UTF8'),
      'sha256'
    ),
    'hex'
  )
  into v_coverage_hash
  from pg_temp.serai_bench_plan_candidates candidate;

  return jsonb_build_object(
    'eligible_rows', v_eligible,
    'active_global_hold_count', public.active_global_lifecycle_hold_count(),
    'pinned_rows', v_pinned,
    'blocked_rows', 0,
    'rollup_groups', v_groups,
    'coverage_hash', v_coverage_hash
  );
end;
$$;

create or replace function public.apply_frozen_bench_telemetry_compaction(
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
  v_missing_groups bigint;
  v_deleted bigint;
begin
  if p_before is null or p_observed_through is null or nullif(btrim(p_coverage_hash), '') is null then
    raise exception 'frozen bench compaction boundaries and coverage hash are required';
  end if;
  perform public.assert_no_active_global_lifecycle_holds();
  perform pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtextextended('serai:bench-telemetry-compaction', 0)
  );
  lock table public.bench_latency_spans in share row exclusive mode;

  drop table if exists pg_temp.serai_bench_apply_candidates;
  create temporary table serai_bench_apply_candidates on commit drop as
  select source.*,
    public.bench_compaction_row_fingerprint(
      source.id,
      source.at,
      source.created_at,
      source.workspace_id,
      source.project_id,
      source.surface,
      source.unit_kind,
      source.unit_name,
      source.duration_ms,
      source.status,
      source.sample_rate,
      source.tool_dim,
      source.experiment_dim
    ) as row_fingerprint
  from (
    select
      span.id,
      span.at,
      span.created_at,
      span.workspace_id,
      span.project_id,
      span.surface,
      span.unit_kind,
      span.unit_name,
      span.duration_ms,
      span.status,
      span.sample_rate,
      coalesce(
        nullif(span.metadata ->> 'tool', ''),
        nullif(span.metadata ->> 'toolName', ''),
        nullif(span.metadata ->> 'targetToolName', '')
      ) as tool_dim,
      coalesce(
        nullif(span.metadata ->> 'experiment', ''),
        nullif(span.metadata ->> 'experimentId', ''),
        nullif(span.metadata ->> 'experimentArm', '')
      ) as experiment_dim
    from public.bench_latency_spans span
    where span.at < p_before
      and span.created_at <= p_observed_through
      and coalesce(span.metadata ->> 'pinned', 'false') = 'true' is false
      and coalesce(span.metadata ->> 'releaseEvidence', 'false') = 'true' is false
      and coalesce(span.metadata ->> 'retentionClass', '') <> 'release-evidence'
  ) source;

  select encode(
    extensions.digest(
      convert_to(jsonb_build_object(
        'beforeEpoch', date_part('epoch', p_before)::text,
        'observedThroughEpoch', date_part('epoch', p_observed_through)::text,
        'rows', coalesce(string_agg(candidate.row_fingerprint, ',' order by candidate.id), '')
      )::text, 'UTF8'),
      'sha256'
    ),
    'hex'
  )
  into v_current_hash
  from pg_temp.serai_bench_apply_candidates candidate;

  if v_current_hash is distinct from p_coverage_hash then
    raise exception 'bench compaction coverage changed after planning';
  end if;

  -- Planning is side-effect-free for durable tables. Only after the caller's content hash matches
  -- under the table lock do we materialize rollups, verify all eight rows, and delete atomically.
  perform public.plan_bench_telemetry_compaction(p_before, p_observed_through);

  insert into public.metric_snapshots (
    workspace_id, project_id, metric_key, dims, value, "window", run_ref, source, recorded_at
  )
  select
    stage.workspace_id,
    stage.project_id,
    metric.metric_key,
    jsonb_strip_nulls(jsonb_build_object(
      'resolution', stage.resolution,
      'bucketStart', stage.bucket_start,
      'bucketEnd', stage.bucket_end,
      'surface', stage.surface,
      'unitKind', stage.unit_kind,
      'unitName', stage.unit_name,
      'tool', stage.tool_dim,
      'experiment', stage.experiment_dim,
      'sourceHash', stage.source_hash,
      'sourceCount', stage.source_count
    )),
    metric.value,
    stage.resolution,
    'bench-rollup:' || stage.resolution || ':' || stage.source_hash,
    'bench',
    p_observed_through
  from pg_temp.serai_bench_rollup_stage stage
  cross join lateral (values
    ('bench.rollup.count', stage.source_count::double precision),
    ('bench.rollup.estimated_volume', stage.estimated_volume),
    ('bench.rollup.error_rate', stage.error_rate),
    ('bench.rollup.p50_ms', stage.p50_ms),
    ('bench.rollup.p95_ms', stage.p95_ms),
    ('bench.rollup.p99_ms', stage.p99_ms),
    ('bench.rollup.min_ms', stage.min_ms),
    ('bench.rollup.max_ms', stage.max_ms)
  ) metric(metric_key, value)
  where not exists (
    select 1
    from public.metric_snapshots existing
    where existing.workspace_id = stage.workspace_id
      and existing.project_id is not distinct from stage.project_id
      and existing.metric_key = metric.metric_key
      and existing.run_ref = 'bench-rollup:' || stage.resolution || ':' || stage.source_hash
      and existing.dims = jsonb_strip_nulls(jsonb_build_object(
        'resolution', stage.resolution,
        'bucketStart', stage.bucket_start,
        'bucketEnd', stage.bucket_end,
        'surface', stage.surface,
        'unitKind', stage.unit_kind,
        'unitName', stage.unit_name,
        'tool', stage.tool_dim,
        'experiment', stage.experiment_dim,
        'sourceHash', stage.source_hash,
        'sourceCount', stage.source_count
      ))
  );

  with expanded as (
    select candidate.*, resolution,
      case resolution
        when 'hour' then date_trunc('hour', candidate.at)
        else date_trunc('day', candidate.at)
      end as bucket_start
    from pg_temp.serai_bench_apply_candidates candidate
    cross join (values ('hour'::text), ('day'::text)) resolutions(resolution)
  ), required as (
    select
      workspace_id,
      project_id,
      resolution,
      bucket_start,
      case resolution
        when 'hour' then bucket_start + interval '1 hour'
        else bucket_start + interval '1 day'
      end as bucket_end,
      surface,
      unit_kind,
      unit_name,
      tool_dim,
      experiment_dim,
      count(*)::bigint as source_count,
      sum(case when sample_rate > 0 and sample_rate <= 1 then 1 / sample_rate else 1 end)::double precision
        as estimated_volume,
      (count(*) filter (where status = 'error')::double precision / count(*)::double precision)
        as error_rate,
      percentile_cont(0.50) within group (order by duration_ms)::double precision as p50_ms,
      percentile_cont(0.95) within group (order by duration_ms)::double precision as p95_ms,
      percentile_cont(0.99) within group (order by duration_ms)::double precision as p99_ms,
      min(duration_ms)::double precision as min_ms,
      max(duration_ms)::double precision as max_ms,
      encode(
        extensions.digest(
          convert_to(string_agg(row_fingerprint, ',' order by id), 'UTF8'),
          'sha256'
        ),
        'hex'
      ) as source_hash
    from expanded
    group by
      workspace_id, project_id, resolution, bucket_start, surface,
      unit_kind, unit_name, tool_dim, experiment_dim
  ), required_metrics as (
    select
      required.*,
      metric.metric_key,
      metric.value
    from required
    cross join lateral (values
      ('bench.rollup.count', required.source_count::double precision),
      ('bench.rollup.estimated_volume', required.estimated_volume),
      ('bench.rollup.error_rate', required.error_rate),
      ('bench.rollup.p50_ms', required.p50_ms),
      ('bench.rollup.p95_ms', required.p95_ms),
      ('bench.rollup.p99_ms', required.p99_ms),
      ('bench.rollup.min_ms', required.min_ms),
      ('bench.rollup.max_ms', required.max_ms)
    ) metric(metric_key, value)
  )
  select count(*) into v_missing_groups
  from required_metrics required
  where not exists (
    select 1
    from public.metric_snapshots snapshot
    where snapshot.workspace_id = required.workspace_id
      and snapshot.project_id is not distinct from required.project_id
      and snapshot.metric_key = required.metric_key
      and snapshot.run_ref = 'bench-rollup:' || required.resolution || ':' || required.source_hash
      and snapshot.value is not distinct from required.value
      and snapshot."window" = required.resolution
      and snapshot.source = 'bench'
      and snapshot.recorded_at = p_observed_through
      and snapshot.dims = jsonb_strip_nulls(jsonb_build_object(
        'resolution', required.resolution,
        'bucketStart', required.bucket_start,
        'bucketEnd', required.bucket_end,
        'surface', required.surface,
        'unitKind', required.unit_kind,
        'unitName', required.unit_name,
        'tool', required.tool_dim,
        'experiment', required.experiment_dim,
        'sourceHash', required.source_hash,
        'sourceCount', required.source_count
      ))
  );

  if v_missing_groups > 0 then
    raise exception 'bench compaction is missing % hourly/day rollup group(s)', v_missing_groups;
  end if;

  delete from public.bench_latency_spans span
  using pg_temp.serai_bench_apply_candidates candidate
  where span.id = candidate.id;
  get diagnostics v_deleted = row_count;

  analyze public.bench_latency_spans;
  return jsonb_build_object(
    'bench_latency_spans', v_deleted,
    'bench_traces', 0,
    'bench_experiment_events', 0
  );
end;
$$;

revoke execute on function public.plan_bench_telemetry_compaction(timestamptz, timestamptz)
  from public, anon, authenticated;
revoke execute on function public.apply_frozen_bench_telemetry_compaction(timestamptz, timestamptz, text)
  from public, anon, authenticated;
grant execute on function public.plan_bench_telemetry_compaction(timestamptz, timestamptz)
  to service_role;
grant execute on function public.apply_frozen_bench_telemetry_compaction(timestamptz, timestamptz, text)
  to service_role;
