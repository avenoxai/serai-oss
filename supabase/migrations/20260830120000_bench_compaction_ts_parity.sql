-- Forward-only parity repair for live bench latency compaction.
--
-- The TypeScript lifecycle oracle decides at one coarse cohort grain:
--   workspace / project / UTC day / surface / span kind.
-- A cohort emits one daily group plus one group per occupied hour, at eight append-only metric
-- rows per group. It pays only when there are strictly fewer rollup rows than retired raw rows.
-- Five newest error spans stay raw per cohort. High-cardinality unit names, tools, and experiments
-- remain content-bound by the coverage hash but never split the rollup grain.
-- Rollup sourceHash/runRef use the same versioned semantic byte encoding as TypeScript: UTF-8
-- fields carry signed big-endian length prefixes, nullable text uses -1, timestamps normalize to
-- UTC milliseconds, and finite duration/sample-rate values retain their exact IEEE-754 bytes.
-- A cohort containing NaN or either infinity in either metric input is invalid as a whole: it
-- emits no rollup and retires no raw row, while the stronger plan/apply content fence still binds it.
--
-- Keep this migration as one top-level statement. The linked project's migration transport can
-- reject multi-command prepared statements, so the DO block executes all definitions and every
-- ACL command separately while preserving one transaction and no PUBLIC-execute gap.

do $migration$
begin
  execute $semantic_row_definition$
create or replace function public.bench_rollup_semantic_row_v1(
  p_id uuid,
  p_at timestamptz,
  p_workspace_id uuid,
  p_project_id uuid,
  p_surface text,
  p_unit_kind text,
  p_unit_name text,
  p_span_kind text,
  p_duration_ms double precision,
  p_status text,
  p_sample_rate double precision
)
returns bytea
language sql
immutable
parallel safe
set search_path = pg_catalog
as $semantic_row_body$
  with fields as (
    select
      pg_catalog.convert_to(p_id::text, 'UTF8') as id_bytes,
      pg_catalog.convert_to(
        pg_catalog.to_char(
          pg_catalog.date_trunc('milliseconds', p_at at time zone 'UTC'),
          'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'
        ),
        'UTF8'
      ) as at_bytes,
      pg_catalog.convert_to(p_workspace_id::text, 'UTF8') as workspace_bytes,
      pg_catalog.convert_to(p_project_id::text, 'UTF8') as project_bytes,
      pg_catalog.convert_to(p_surface, 'UTF8') as surface_bytes,
      pg_catalog.convert_to(p_unit_kind, 'UTF8') as unit_kind_bytes,
      pg_catalog.convert_to(p_unit_name, 'UTF8') as unit_name_bytes,
      pg_catalog.convert_to(p_span_kind, 'UTF8') as span_kind_bytes,
      pg_catalog.convert_to(p_status, 'UTF8') as status_bytes
  )
  select
    pg_catalog.int4send(pg_catalog.octet_length(id_bytes)) || id_bytes
    || pg_catalog.int4send(pg_catalog.octet_length(at_bytes)) || at_bytes
    || pg_catalog.int4send(pg_catalog.octet_length(workspace_bytes)) || workspace_bytes
    || case when project_bytes is null then pg_catalog.int4send(-1)
      else pg_catalog.int4send(pg_catalog.octet_length(project_bytes)) || project_bytes end
    || case when surface_bytes is null then pg_catalog.int4send(-1)
      else pg_catalog.int4send(pg_catalog.octet_length(surface_bytes)) || surface_bytes end
    || pg_catalog.int4send(pg_catalog.octet_length(unit_kind_bytes)) || unit_kind_bytes
    || pg_catalog.int4send(pg_catalog.octet_length(unit_name_bytes)) || unit_name_bytes
    || pg_catalog.int4send(pg_catalog.octet_length(span_kind_bytes)) || span_kind_bytes
    || pg_catalog.int4send(8) || pg_catalog.float8send(p_duration_ms)
    || pg_catalog.int4send(pg_catalog.octet_length(status_bytes)) || status_bytes
    || pg_catalog.int4send(8) || pg_catalog.float8send(p_sample_rate)
  from fields
$semantic_row_body$;
$semantic_row_definition$;

  execute $plan_definition$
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
  v_blocked bigint;
  v_groups bigint;
  v_error_samples bigint;
  v_sub_cost_cohorts bigint;
  v_invalid_cohorts bigint;
  v_invalid_rows bigint;
  v_rollup_row_cost bigint;
  v_retired_row_count bigint;
  v_coverage_hash text;
begin
  if p_before is null or p_observed_through is null then
    raise exception 'frozen lifecycle boundaries are required';
  end if;
  perform pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtextextended('serai:bench-telemetry-compaction', 0)
  );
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
    ) as row_fingerprint,
    public.bench_rollup_semantic_row_v1(
      source.id,
      source.at,
      source.workspace_id,
      source.project_id,
      source.surface,
      source.unit_kind,
      source.unit_name,
      source.span_kind,
      source.duration_ms,
      source.status,
      source.sample_rate
    ) as semantic_row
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
      date_trunc('day', span.at at time zone 'UTC') as day_start,
      date_trunc('hour', span.at at time zone 'UTC') as hour_start,
      case
        when span.unit_name in ('hook.SessionStart', 'cli.session-start') then 'session_start'
        when span.unit_kind = 'hook' or span.unit_name like 'hook.%' then 'hook'
        else replace(span.unit_kind, '-', '_')
      end as span_kind,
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

  drop table if exists pg_temp.serai_bench_error_samples;
  create temporary table serai_bench_error_samples on commit drop as
  select ranked.id
  from (
    select
      candidate.id,
      row_number() over (
        partition by candidate.workspace_id, candidate.project_id, candidate.day_start,
          candidate.surface, candidate.span_kind
        order by candidate.at desc, candidate.id asc
      ) as error_rank
    from pg_temp.serai_bench_plan_candidates candidate
    where candidate.status = 'error'
  ) ranked
  where ranked.error_rank <= 5;

  drop table if exists pg_temp.serai_bench_cohort_costs;
  create temporary table serai_bench_cohort_costs on commit drop as
  with aggregate_cost as (
    select
      candidate.workspace_id,
      candidate.project_id,
      candidate.day_start,
      candidate.surface,
      candidate.span_kind,
      count(*)::bigint as span_count,
      count(distinct candidate.hour_start)::bigint as hour_bucket_count,
      count(error_sample.id)::bigint as error_sample_count,
      count(*) filter (where
        candidate.duration_ms in (
          'NaN'::double precision,
          'Infinity'::double precision,
          '-Infinity'::double precision
        )
        or candidate.sample_rate in (
          'NaN'::double precision,
          'Infinity'::double precision,
          '-Infinity'::double precision
        )
      )::bigint as invalid_metric_input_count
    from pg_temp.serai_bench_plan_candidates candidate
    left join pg_temp.serai_bench_error_samples error_sample on error_sample.id = candidate.id
    group by candidate.workspace_id, candidate.project_id, candidate.day_start,
      candidate.surface, candidate.span_kind
  ), priced as (
    select aggregate_cost.*,
      (span_count - error_sample_count)::bigint as retired_row_count,
      ((hour_bucket_count + 1) * 8)::bigint as rollup_row_cost
    from aggregate_cost
  )
  select priced.*,
    (
      priced.invalid_metric_input_count = 0
      and priced.rollup_row_cost < priced.retired_row_count
    ) as pays_for_itself
  from priced;

  drop table if exists pg_temp.serai_bench_deletable_candidates;
  create temporary table serai_bench_deletable_candidates on commit drop as
  select candidate.*
  from pg_temp.serai_bench_plan_candidates candidate
  join pg_temp.serai_bench_cohort_costs cohort
    on cohort.workspace_id = candidate.workspace_id
    and cohort.project_id is not distinct from candidate.project_id
    and cohort.day_start = candidate.day_start
    and cohort.surface is not distinct from candidate.surface
    and cohort.span_kind = candidate.span_kind
    and cohort.pays_for_itself
  left join pg_temp.serai_bench_error_samples error_sample on error_sample.id = candidate.id
  where error_sample.id is null;

  drop table if exists pg_temp.serai_bench_rollup_stage;
  create temporary table serai_bench_rollup_stage on commit drop as
  with paying as (
    select candidate.*
    from pg_temp.serai_bench_plan_candidates candidate
    join pg_temp.serai_bench_cohort_costs cohort
      on cohort.workspace_id = candidate.workspace_id
      and cohort.project_id is not distinct from candidate.project_id
      and cohort.day_start = candidate.day_start
      and cohort.surface is not distinct from candidate.surface
      and cohort.span_kind = candidate.span_kind
      and cohort.pays_for_itself
  ), expanded as (
    select paying.*, resolution,
      case resolution
        when 'hour' then paying.hour_start
        else paying.day_start
      end as bucket_start_utc
    from paying
    cross join (values ('hour'::text), ('day'::text)) resolutions(resolution)
  ), metric_aggregates as (
    select
      workspace_id,
      project_id,
      resolution,
      pg_catalog.to_char(
        bucket_start_utc,
        'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'
      ) as bucket_start,
      pg_catalog.to_char(
        bucket_start_utc + case resolution
          when 'hour' then interval '1 hour'
          else interval '24 hours'
        end,
        'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'
      ) as bucket_end,
      surface,
      span_kind,
      count(*)::bigint as source_count,
      sum(
        case when sample_rate > 0 and sample_rate <= 1 then 1 / sample_rate else 1 end
        order by id
      )
        as estimated_volume_input,
      count(*) filter (where status = 'error')::bigint as error_count,
      (count(*) filter (where status = 'error'))::double precision
        / count(*)::double precision as error_rate_input,
      percentile_disc(0.50) within group (order by duration_ms) as p50_ms_input,
      percentile_disc(0.95) within group (order by duration_ms) as p95_ms_input,
      percentile_disc(0.99) within group (order by duration_ms) as p99_ms_input,
      min(duration_ms) as min_ms_input,
      max(duration_ms) as max_ms_input,
      encode(
        extensions.digest(
          pg_catalog.convert_to('serai-bench-rollup-source-v1', 'UTF8')
          || pg_catalog.string_agg(
            pg_catalog.int4send(pg_catalog.octet_length(semantic_row)) || semantic_row,
            ''::bytea order by id, semantic_row
          ),
          'sha256'
        ),
        'hex'
      ) as source_hash
    from expanded
    group by workspace_id, project_id, resolution, bucket_start_utc, surface, span_kind
  ), metric_inputs as (
    select aggregate_row.*, metric.metric_name, metric.metric_value
    from metric_aggregates aggregate_row
    cross join lateral (values
      ('estimated_volume', aggregate_row.estimated_volume_input),
      ('error_rate', aggregate_row.error_rate_input),
      ('p50_ms', aggregate_row.p50_ms_input),
      ('p95_ms', aggregate_row.p95_ms_input),
      ('p99_ms', aggregate_row.p99_ms_input),
      ('min_ms', aggregate_row.min_ms_input),
      ('max_ms', aggregate_row.max_ms_input)
    ) metric(metric_name, metric_value)
  ), metric_binary as (
    select metric_inputs.*, pg_catalog.float8send(metric_value) as metric_bits
    from metric_inputs
  ), metric_components as (
    select metric_binary.*,
      (
        (pg_catalog.get_byte(metric_bits, 0) & 127) * 16
        + (pg_catalog.get_byte(metric_bits, 1) >> 4)
      ) as exponent_bits,
      (
        ((pg_catalog.get_byte(metric_bits, 1) & 15)::bigint * 281474976710656::bigint)
        + (pg_catalog.get_byte(metric_bits, 2)::bigint * 1099511627776::bigint)
        + (pg_catalog.get_byte(metric_bits, 3)::bigint * 4294967296::bigint)
        + (pg_catalog.get_byte(metric_bits, 4)::bigint * 16777216::bigint)
        + (pg_catalog.get_byte(metric_bits, 5)::bigint * 65536::bigint)
        + (pg_catalog.get_byte(metric_bits, 6)::bigint * 256::bigint)
        + pg_catalog.get_byte(metric_bits, 7)::bigint
      ) as fraction_bits,
      (pg_catalog.get_byte(metric_bits, 0) & 128) <> 0 as negative
    from metric_binary
  ), metric_shifted as (
    select metric_components.*,
      case
        when exponent_bits = 0 then fraction_bits
        else 4503599627370496::bigint + fraction_bits
      end as significand,
      case
        when exponent_bits = 0 then -1074
        else exponent_bits - 1075
      end as binary_shift
    from metric_components
  ), metric_fixed_units as (
    -- Number(value.toFixed(4)) rounds the exact finite IEEE-754 value, not its shortest
    -- decimal rendering. Work on the binary significand and exponent so decimal-half cases
    -- such as 10.00005 and 3 / 20000 follow JavaScript rather than numeric rounding.
    select metric_shifted.*,
      case
        when exponent_bits = 2047
          or pg_catalog.abs(metric_value) >= 1e21::double precision then null::numeric
        when binary_shift >= 0 then
          significand::numeric
            * pg_catalog.power(2::numeric, binary_shift::numeric)
            * 10000::numeric
        else
          pg_catalog.div(
            significand::numeric * 10000::numeric
              + pg_catalog.div(
                pg_catalog.power(2::numeric, (-binary_shift)::numeric),
                2::numeric
              ),
            pg_catalog.power(2::numeric, (-binary_shift)::numeric)
          )
      end as fixed_units
    from metric_shifted
  ), metric_rounded as (
    select metric_fixed_units.*,
      case
        -- ECMAScript delegates non-finite values and magnitudes >= 1e21 to Number::toString;
        -- parsing that representation returns the original double precision value.
        when exponent_bits = 2047
          or pg_catalog.abs(metric_value) >= 1e21::double precision then metric_value
        -- Number((-0).toFixed(4)) is positive zero.
        when metric_value = 0::double precision then 0::double precision
        -- A negative nonzero magnitude that rounds below 0.00005 parses back as negative zero.
        when negative and fixed_units = 0::numeric then '-0'::double precision
        else (
          (case when negative then -1::numeric else 1::numeric end)
          * fixed_units
          * 0.0001::numeric
        )::double precision
      end as rounded_value
    from metric_fixed_units
  )
  select
    workspace_id,
    project_id,
    resolution,
    bucket_start,
    bucket_end,
    surface,
    span_kind,
    max(source_count) as source_count,
    max(rounded_value) filter (where metric_name = 'estimated_volume') as estimated_volume,
    max(error_count) as error_count,
    max(rounded_value) filter (where metric_name = 'error_rate') as error_rate,
    max(rounded_value) filter (where metric_name = 'p50_ms') as p50_ms,
    max(rounded_value) filter (where metric_name = 'p95_ms') as p95_ms,
    max(rounded_value) filter (where metric_name = 'p99_ms') as p99_ms,
    max(rounded_value) filter (where metric_name = 'min_ms') as min_ms,
    max(rounded_value) filter (where metric_name = 'max_ms') as max_ms,
    max(source_hash) as source_hash
  from metric_rounded
  group by workspace_id, project_id, resolution, bucket_start, bucket_end, surface, span_kind;

  select count(*) into v_eligible from pg_temp.serai_bench_deletable_candidates;
  select count(*) into v_error_samples
  from pg_temp.serai_bench_error_samples error_sample
  join pg_temp.serai_bench_plan_candidates candidate on candidate.id = error_sample.id
  join pg_temp.serai_bench_cohort_costs cohort
    on cohort.workspace_id = candidate.workspace_id
    and cohort.project_id is not distinct from candidate.project_id
    and cohort.day_start = candidate.day_start
    and cohort.surface is not distinct from candidate.surface
    and cohort.span_kind = candidate.span_kind
    and cohort.pays_for_itself;
  select count(*) into v_groups from pg_temp.serai_bench_rollup_stage;
  select count(*) into v_sub_cost_cohorts
  from pg_temp.serai_bench_cohort_costs
  where pays_for_itself is false
    and invalid_metric_input_count = 0;
  select
    count(*),
    coalesce(sum(span_count), 0)::bigint
  into v_invalid_cohorts, v_invalid_rows
  from pg_temp.serai_bench_cohort_costs
  where invalid_metric_input_count > 0;
  select
    coalesce(sum(rollup_row_cost) filter (where pays_for_itself), 0),
    coalesce(sum(retired_row_count) filter (where pays_for_itself), 0)
  into v_rollup_row_cost, v_retired_row_count
  from pg_temp.serai_bench_cohort_costs;
  -- A retained error sample is deliberate raw evidence, not a coverage failure. Match the
  -- TypeScript planner by reserving blocked_rows for whole cohorts that are sub-cost or invalid.
  select coalesce(sum(cohort.span_count), 0)::bigint into v_blocked
  from pg_temp.serai_bench_cohort_costs cohort
  where cohort.pays_for_itself is false;

  select count(*) into v_pinned
  from public.bench_latency_spans span
  where span.at < p_before
    and span.created_at <= p_observed_through
    and (
      coalesce(span.metadata ->> 'pinned', 'false') = 'true'
      or coalesce(span.metadata ->> 'releaseEvidence', 'false') = 'true'
      or coalesce(span.metadata ->> 'retentionClass', '') = 'release-evidence'
    );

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
    'blocked_rows', v_blocked,
    'error_sample_rows', v_error_samples,
    'sub_cost_cohorts', v_sub_cost_cohorts,
    'invalid_cohorts', v_invalid_cohorts,
    'invalid_rows', v_invalid_rows,
    'rollup_groups', v_groups,
    'rollup_row_cost', v_rollup_row_cost,
    'retired_row_count', v_retired_row_count,
    'net_row_delta', v_rollup_row_cost - v_retired_row_count,
    'coverage_hash', v_coverage_hash
  );
end;
$$;
$plan_definition$;

  execute $apply_definition$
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
  v_plan jsonb;
  v_current_hash text;
  v_missing_metrics bigint;
  v_expected_deletes bigint;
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

  -- The pure planner materializes the exact paying cohorts, retained errors, rollups, and
  -- deletable rows under this same table lock. The content hash covers every unpinned candidate.
  select public.plan_bench_telemetry_compaction(p_before, p_observed_through) into v_plan;
  v_current_hash := v_plan ->> 'coverage_hash';
  if v_current_hash is distinct from p_coverage_hash then
    raise exception 'bench compaction coverage changed after planning';
  end if;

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
      'spanKind', stage.span_kind,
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
        'spanKind', stage.span_kind,
        'sourceHash', stage.source_hash,
        'sourceCount', stage.source_count
      ))
  );

  with required_metrics as (
    select stage.*, metric.metric_key, metric.value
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
  )
  select count(*) into v_missing_metrics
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
        'spanKind', required.span_kind,
        'sourceHash', required.source_hash,
        'sourceCount', required.source_count
      ))
  );
  if v_missing_metrics > 0 then
    raise exception 'bench compaction is missing % hourly/day rollup metric row(s)', v_missing_metrics;
  end if;

  select count(*) into v_expected_deletes from pg_temp.serai_bench_deletable_candidates;
  delete from public.bench_latency_spans span
  using pg_temp.serai_bench_deletable_candidates candidate
  where span.id = candidate.id;
  get diagnostics v_deleted = row_count;
  if v_deleted <> v_expected_deletes then
    raise exception 'bench compaction deleted % of % frozen candidates', v_deleted, v_expected_deletes;
  end if;

  analyze public.bench_latency_spans;
  return jsonb_build_object(
    'bench_latency_spans', v_deleted,
    'bench_traces', 0,
    'bench_experiment_events', 0,
    'rollup_rows', (v_plan ->> 'rollup_row_cost')::bigint,
    'error_sample_rows', (v_plan ->> 'error_sample_rows')::bigint,
    'sub_cost_cohorts', (v_plan ->> 'sub_cost_cohorts')::bigint,
    'invalid_cohorts', (v_plan ->> 'invalid_cohorts')::bigint,
    'invalid_rows', (v_plan ->> 'invalid_rows')::bigint,
    'net_row_delta', (v_plan ->> 'net_row_delta')::bigint
  );
end;
$$;
$apply_definition$;

  execute $revoke_semantic_row$
revoke execute on function public.bench_rollup_semantic_row_v1(
  uuid, timestamptz, uuid, uuid, text, text, text, text,
  double precision, text, double precision
) from public, anon, authenticated;
$revoke_semantic_row$;

  execute $revoke_plan$
revoke execute on function public.plan_bench_telemetry_compaction(timestamptz, timestamptz)
  from public, anon, authenticated;
$revoke_plan$;

  execute $revoke_apply$
revoke execute on function public.apply_frozen_bench_telemetry_compaction(timestamptz, timestamptz, text)
  from public, anon, authenticated;
$revoke_apply$;

  execute $grant_semantic_row$
grant execute on function public.bench_rollup_semantic_row_v1(
  uuid, timestamptz, uuid, uuid, text, text, text, text,
  double precision, text, double precision
) to service_role;
$grant_semantic_row$;

  execute $grant_plan$
grant execute on function public.plan_bench_telemetry_compaction(timestamptz, timestamptz)
  to service_role;
$grant_plan$;

  execute $grant_apply$
grant execute on function public.apply_frozen_bench_telemetry_compaction(timestamptz, timestamptz, text)
  to service_role;
$grant_apply$;
end;
$migration$;
