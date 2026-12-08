-- Frozen system-maintenance selectors for lifecycle apply.
-- Planning records both a retention cutoff and an observation boundary. Apply repeats
-- the exact predicate, so rows created after planning can never enter the delete set.

-- Lifecycle metadata lives in the shared receipt ledger, so markers gain authority only
-- from the exact executed lifecycle tools in the same receipt scope. Timestamp parsing
-- returns NULL on malformed input: malformed creation/expiry timestamps keep an otherwise
-- authentic hold active, while a malformed release can never discharge one.
create or replace function public.try_parse_lifecycle_timestamp(p_value text)
returns timestamptz
language plpgsql
stable
set search_path = pg_catalog
as $$
begin
  if nullif(btrim(p_value), '') is null then
    return null;
  end if;
  begin
    return p_value::timestamptz;
  exception when others then
    return null;
  end;
end;
$$;

revoke execute on function public.try_parse_lifecycle_timestamp(text)
  from public, anon, authenticated;
grant execute on function public.try_parse_lifecycle_timestamp(text)
  to service_role;

create or replace function public.active_lifecycle_holds()
returns table (
  hold_id text,
  workspace_id uuid,
  project_id uuid,
  registry_id text,
  candidate_id text,
  artifact_pattern text,
  created_at timestamptz,
  expires_at timestamptz
)
language sql
stable
security definer
set search_path = public
as $$
  with holds as (
    select
      nullif(btrim(hold_receipt.metadata -> 'lifecycleHold' ->> 'id'), '') as hold_id,
      hold_receipt.workspace_id,
      hold_receipt.project_id,
      nullif(btrim(hold_receipt.metadata -> 'lifecycleHold' ->> 'registryId'), '') as registry_id,
      nullif(btrim(hold_receipt.metadata -> 'lifecycleHold' ->> 'candidateId'), '') as candidate_id,
      nullif(btrim(hold_receipt.metadata -> 'lifecycleHold' ->> 'artifactPattern'), '') as artifact_pattern,
      public.try_parse_lifecycle_timestamp(
        hold_receipt.metadata -> 'lifecycleHold' ->> 'createdAt'
      ) as created_at,
      nullif(btrim(hold_receipt.metadata -> 'lifecycleHold' ->> 'expiresAt'), '') as expires_at_text,
      public.try_parse_lifecycle_timestamp(
        hold_receipt.metadata -> 'lifecycleHold' ->> 'expiresAt'
      ) as expires_at
    from public.tool_call_receipts hold_receipt
    where hold_receipt.tool_name = 'hub_lifecycle_hold_create'
      and hold_receipt.status = 'executed'
      and coalesce(hold_receipt.metadata ->> 'origin', '') <> 'manual'
      and jsonb_typeof(hold_receipt.metadata -> 'lifecycleHold') = 'object'
      and jsonb_typeof(hold_receipt.metadata -> 'lifecycleHold' -> 'createdAt') = 'string'
      and nullif(btrim(hold_receipt.metadata -> 'lifecycleHold' ->> 'createdAt'), '') is not null
      and nullif(btrim(hold_receipt.metadata -> 'lifecycleHold' ->> 'reason'), '') is not null
      and hold_receipt.metadata -> 'lifecycleHold' ->> 'workspaceId'
        = hold_receipt.workspace_id::text
      and coalesce(
        nullif(btrim(hold_receipt.metadata -> 'lifecycleHold' ->> 'projectId'), ''),
        ''
      ) = coalesce(hold_receipt.project_id::text, '')
      and hold_receipt.metadata -> 'lifecycleHold' ->> 'createdBy'
        = hold_receipt.actor_id::text
  )
  select
    active_hold.hold_id,
    active_hold.workspace_id,
    active_hold.project_id,
    active_hold.registry_id,
    active_hold.candidate_id,
    active_hold.artifact_pattern,
    active_hold.created_at,
    active_hold.expires_at
  from holds active_hold
  where active_hold.hold_id is not null
    and coalesce(active_hold.registry_id, active_hold.candidate_id, active_hold.artifact_pattern) is not null
    and (
      active_hold.created_at is null
      or active_hold.expires_at_text is null
      or active_hold.expires_at is null
      or active_hold.expires_at > statement_timestamp()
    )
    and not exists (
      select 1
      from public.tool_call_receipts release_receipt
      where release_receipt.tool_name = 'hub_lifecycle_hold_release'
        and release_receipt.status = 'executed'
        and coalesce(release_receipt.metadata ->> 'origin', '') <> 'manual'
        and release_receipt.workspace_id = active_hold.workspace_id
        and release_receipt.project_id is not distinct from active_hold.project_id
        and jsonb_typeof(release_receipt.metadata -> 'lifecycleHoldRelease') = 'object'
        and release_receipt.metadata -> 'lifecycleHoldRelease' ->> 'holdId' = active_hold.hold_id
        and nullif(
          btrim(release_receipt.metadata -> 'lifecycleHoldRelease' ->> 'reason'),
          ''
        ) is not null
        and public.try_parse_lifecycle_timestamp(
          release_receipt.metadata -> 'lifecycleHoldRelease' ->> 'releasedAt'
        ) >= active_hold.created_at
    );
$$;

revoke execute on function public.active_lifecycle_holds()
  from public, anon, authenticated;
grant execute on function public.active_lifecycle_holds()
  to service_role;

-- Global maintenance is deliberately conservative: any authentic active legal hold in
-- any workspace blocks every global delete.
create or replace function public.active_global_lifecycle_hold_count()
returns bigint
language sql
stable
security definer
set search_path = public
as $$
  select count(*) from public.active_lifecycle_holds();
$$;

revoke execute on function public.active_global_lifecycle_hold_count()
  from public, anon, authenticated;
grant execute on function public.active_global_lifecycle_hold_count()
  to service_role;

-- The SHARE ROW EXCLUSIVE lock serializes global applies and the final check
-- with hold-create/release receipt inserts for the remainder of the transaction.
create or replace function public.assert_no_active_global_lifecycle_holds()
returns void
language plpgsql
security definer
set search_path = public
as $$
begin
  lock table public.tool_call_receipts in share row exclusive mode;
  if public.active_global_lifecycle_hold_count() > 0 then
    raise exception 'global lifecycle maintenance is blocked by an active lifecycle hold';
  end if;
end;
$$;

revoke execute on function public.assert_no_active_global_lifecycle_holds()
  from public, anon, authenticated;
grant execute on function public.assert_no_active_global_lifecycle_holds()
  to service_role;

create or replace function public.lifecycle_glob_matches(
  p_pattern text,
  p_value text
)
returns boolean
language plpgsql
immutable
set search_path = pg_catalog
as $$
declare
  v_like_pattern text;
begin
  if p_pattern is null or p_value is null then
    return false;
  end if;
  v_like_pattern := replace(p_pattern, E'\\', E'\\\\');
  v_like_pattern := replace(v_like_pattern, '%', E'\\%');
  v_like_pattern := replace(v_like_pattern, '_', E'\\_');
  v_like_pattern := replace(v_like_pattern, '*', '%');
  return p_value like v_like_pattern escape E'\\';
end;
$$;

revoke execute on function public.lifecycle_glob_matches(text, text)
  from public, anon, authenticated;
grant execute on function public.lifecycle_glob_matches(text, text)
  to service_role;

-- A cold-tier drop is tenant-scoped, so it checks only authentic holds in that exact
-- workspace/project whose selectors match the manifest. The table lock closes the
-- application-check/RPC race by serializing this check with hold/release receipt inserts.
create or replace function public.assert_no_active_scoped_lifecycle_holds(
  p_workspace_id uuid,
  p_project_id uuid,
  p_registry_id text,
  p_candidate_id text,
  p_artifact_path text
)
returns void
language plpgsql
security definer
set search_path = public
as $$
begin
  if p_workspace_id is null
     or nullif(btrim(p_registry_id), '') is null
     or nullif(btrim(p_candidate_id), '') is null
     or nullif(btrim(p_artifact_path), '') is null then
    raise exception 'scoped lifecycle hold check requires manifest scope and identity';
  end if;
  lock table public.tool_call_receipts in share row exclusive mode;
  if exists (
    select 1
    from public.active_lifecycle_holds() active_hold
    where active_hold.workspace_id = p_workspace_id
      and active_hold.project_id is not distinct from p_project_id
      and (active_hold.registry_id is null or active_hold.registry_id = p_registry_id)
      and (active_hold.candidate_id is null or active_hold.candidate_id = p_candidate_id)
      and (
        active_hold.artifact_pattern is null
        or public.lifecycle_glob_matches(active_hold.artifact_pattern, p_artifact_path)
      )
  ) then
    raise exception 'cold-tier hot receipt drop is blocked by an active lifecycle hold';
  end if;
end;
$$;

revoke execute on function public.assert_no_active_scoped_lifecycle_holds(uuid, uuid, text, text, text)
  from public, anon, authenticated;
grant execute on function public.assert_no_active_scoped_lifecycle_holds(uuid, uuid, text, text, text)
  to service_role;

create or replace function public.plan_frozen_policy_retention(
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
  v_coverage_hash text;
begin
  if p_before is null or p_observed_through is null then
    raise exception 'frozen lifecycle boundaries are required';
  end if;
  select count(*), encode(
    extensions.digest(
      convert_to(coalesce(string_agg(id::text, ',' order by id), ''), 'UTF8'),
      'sha256'
    ),
    'hex'
  )
  into v_eligible, v_coverage_hash
  from public.policy_decision_events
  where expires_at < p_before
    and created_at <= p_observed_through;
  return jsonb_build_object(
    'eligible_rows', v_eligible,
    'active_global_hold_count', public.active_global_lifecycle_hold_count(),
    'coverage_hash', v_coverage_hash
  );
end;
$$;

create or replace function public.apply_frozen_policy_retention(
  p_before timestamptz,
  p_observed_through timestamptz,
  p_coverage_hash text
)
returns integer
language plpgsql
security definer
set search_path = public
as $$
declare
  v_current_hash text;
  v_deleted integer;
begin
  if p_before is null or p_observed_through is null or nullif(btrim(p_coverage_hash), '') is null then
    raise exception 'frozen lifecycle boundaries and coverage hash are required';
  end if;
  perform public.assert_no_active_global_lifecycle_holds();
  drop table if exists pg_temp.serai_policy_apply_candidates;
  create temporary table serai_policy_apply_candidates on commit drop as
  select id
  from public.policy_decision_events
  where expires_at < p_before
    and created_at <= p_observed_through;
  select encode(
    extensions.digest(
      convert_to(coalesce(string_agg(id::text, ',' order by id), ''), 'UTF8'),
      'sha256'
    ),
    'hex'
  ) into v_current_hash
  from pg_temp.serai_policy_apply_candidates;
  if v_current_hash is distinct from p_coverage_hash then
    raise exception 'policy retention coverage changed after planning';
  end if;
  delete from public.policy_decision_events event
  using pg_temp.serai_policy_apply_candidates candidate
  where event.id = candidate.id;
  get diagnostics v_deleted = row_count;
  return v_deleted;
end;
$$;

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
  v_retrieval bigint;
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
    select 'retrieval_receipts'::text, id
    from public.retrieval_receipts
    where created_at < p_before and created_at <= p_observed_through
    union all
    select 'war_room_events'::text, id
    from public.war_room_events
    where occurred_at < p_before and occurred_at <= p_observed_through
  )
  select
    count(*) filter (where relation_name = 'hook_events'),
    count(*) filter (where relation_name = 'retrieval_receipts'),
    count(*) filter (where relation_name = 'war_room_events'),
    encode(
      extensions.digest(
        convert_to(coalesce(string_agg(relation_name || ':' || id::text, ',' order by relation_name, id), ''), 'UTF8'),
        'sha256'
      ),
      'hex'
    )
  into v_hooks, v_retrieval, v_war_room, v_coverage_hash
  from candidates;
  return jsonb_build_object(
    'eligible_rows', v_hooks + v_retrieval + v_war_room,
    'active_global_hold_count', public.active_global_lifecycle_hold_count(),
    'hook_events', v_hooks,
    'retrieval_receipts', v_retrieval,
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
  v_retrieval integer;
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
  select 'retrieval_receipts'::text, id
  from public.retrieval_receipts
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
  delete from public.retrieval_receipts event
  using pg_temp.serai_event_apply_candidates candidate
  where candidate.relation_name = 'retrieval_receipts' and event.id = candidate.id;
  get diagnostics v_retrieval = row_count;
  delete from public.war_room_events event
  using pg_temp.serai_event_apply_candidates candidate
  where candidate.relation_name = 'war_room_events' and event.id = candidate.id;
  get diagnostics v_war_room = row_count;
  return jsonb_build_object(
    'hook_events', v_hooks,
    'retrieval_receipts', v_retrieval,
    'war_room_events', v_war_room
  );
end;
$$;

create or replace function public.plan_frozen_agent_enrollment_retention(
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
  v_coverage_hash text;
begin
  if p_before is null or p_observed_through is null then
    raise exception 'frozen lifecycle boundaries are required';
  end if;
  select count(*), encode(
    extensions.digest(
      convert_to(coalesce(string_agg(id::text, ',' order by id), ''), 'UTF8'),
      'sha256'
    ),
    'hex'
  )
  into v_eligible, v_coverage_hash
  from public.agent_enrollments
  where status = 'pending'
    and last_used_at is null
    and claim_expires_at < p_before
    and created_at <= p_observed_through;
  return jsonb_build_object(
    'eligible_rows', v_eligible,
    'active_global_hold_count', public.active_global_lifecycle_hold_count(),
    'coverage_hash', v_coverage_hash
  );
end;
$$;

create or replace function public.apply_frozen_agent_enrollment_retention(
  p_before timestamptz,
  p_observed_through timestamptz,
  p_coverage_hash text
)
returns integer
language plpgsql
security definer
set search_path = public
as $$
declare
  v_enrollment record;
  v_current_hash text;
  v_count integer := 0;
begin
  if p_before is null or p_observed_through is null or nullif(btrim(p_coverage_hash), '') is null then
    raise exception 'frozen lifecycle boundaries and coverage hash are required';
  end if;
  perform public.assert_no_active_global_lifecycle_holds();
  drop table if exists pg_temp.serai_enrollment_apply_candidates;
  create temporary table serai_enrollment_apply_candidates on commit drop as
  select id, provisional_workspace_id
  from public.agent_enrollments
  where status = 'pending'
    and last_used_at is null
    and claim_expires_at < p_before
    and created_at <= p_observed_through;
  select encode(
    extensions.digest(
      convert_to(coalesce(string_agg(id::text, ',' order by id), ''), 'UTF8'),
      'sha256'
    ),
    'hex'
  ) into v_current_hash
  from pg_temp.serai_enrollment_apply_candidates;
  if v_current_hash is distinct from p_coverage_hash then
    raise exception 'agent enrollment retention coverage changed after planning';
  end if;
  for v_enrollment in
    select id, provisional_workspace_id
    from pg_temp.serai_enrollment_apply_candidates
    order by id
  loop
    update public.agent_enrollments
    set status = 'expired'
    where id = v_enrollment.id
      and status = 'pending'
      and last_used_at is null
      and claim_expires_at < p_before
      and created_at <= p_observed_through;
    if found then
      if v_enrollment.provisional_workspace_id is not null then
        perform set_config('serai.allow_receipt_delete', 'on', true);
        delete from public.workspaces where id = v_enrollment.provisional_workspace_id;
      end if;
      v_count := v_count + 1;
    end if;
  end loop;
  return v_count;
end;
$$;

revoke execute on function public.plan_frozen_policy_retention(timestamptz, timestamptz)
  from public, anon, authenticated;
revoke execute on function public.apply_frozen_policy_retention(timestamptz, timestamptz, text)
  from public, anon, authenticated;
revoke execute on function public.plan_frozen_hub_event_retention(timestamptz, timestamptz)
  from public, anon, authenticated;
revoke execute on function public.apply_frozen_hub_event_retention(timestamptz, timestamptz, text)
  from public, anon, authenticated;
revoke execute on function public.plan_frozen_agent_enrollment_retention(timestamptz, timestamptz)
  from public, anon, authenticated;
revoke execute on function public.apply_frozen_agent_enrollment_retention(timestamptz, timestamptz, text)
  from public, anon, authenticated;

grant execute on function public.plan_frozen_policy_retention(timestamptz, timestamptz)
  to service_role;
grant execute on function public.apply_frozen_policy_retention(timestamptz, timestamptz, text)
  to service_role;
grant execute on function public.plan_frozen_hub_event_retention(timestamptz, timestamptz)
  to service_role;
grant execute on function public.apply_frozen_hub_event_retention(timestamptz, timestamptz, text)
  to service_role;
grant execute on function public.plan_frozen_agent_enrollment_retention(timestamptz, timestamptz)
  to service_role;
grant execute on function public.apply_frozen_agent_enrollment_retention(timestamptz, timestamptz, text)
  to service_role;

-- Bench compaction persists append-only hourly/daily rollups in metric_snapshots.
-- The source hash is frozen over every row in a bucket. Apply recomputes all hashes
-- and refuses the entire delete if any backfill or mutation changed the candidate set.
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
  drop table if exists pg_temp.serai_bench_rollup_stage;
  create temporary table serai_bench_rollup_stage on commit drop as
  with source as (
    select
      span.*,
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
  ),
  expanded as (
    select source.*, resolution,
      case resolution
        when 'hour' then date_trunc('hour', source.at)
        else date_trunc('day', source.at)
      end as bucket_start
    from source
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
        convert_to(string_agg(id::text, ',' order by id), 'UTF8'),
        'sha256'
      ),
      'hex'
    ) as source_hash
  from expanded
  group by
    workspace_id, project_id, resolution, bucket_start, surface,
    unit_kind, unit_name, tool_dim, experiment_dim;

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

  select count(*) into v_eligible
  from public.bench_latency_spans span
  where span.at < p_before
    and span.created_at <= p_observed_through
    and coalesce(span.metadata ->> 'pinned', 'false') = 'true' is false
    and coalesce(span.metadata ->> 'releaseEvidence', 'false') = 'true' is false
    and coalesce(span.metadata ->> 'retentionClass', '') <> 'release-evidence';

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
      convert_to(coalesce(string_agg(span.id::text, ',' order by span.id), ''), 'UTF8'),
      'sha256'
    ),
    'hex'
  )
  into v_coverage_hash
  from public.bench_latency_spans span
  where span.at < p_before
    and span.created_at <= p_observed_through
    and coalesce(span.metadata ->> 'pinned', 'false') = 'true' is false
    and coalesce(span.metadata ->> 'releaseEvidence', 'false') = 'true' is false
    and coalesce(span.metadata ->> 'retentionClass', '') <> 'release-evidence';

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

  drop table if exists pg_temp.serai_bench_apply_candidates;
  create temporary table serai_bench_apply_candidates on commit drop as
  select span.id
  from public.bench_latency_spans span
  where span.at < p_before
    and span.created_at <= p_observed_through
    and coalesce(span.metadata ->> 'pinned', 'false') = 'true' is false
    and coalesce(span.metadata ->> 'releaseEvidence', 'false') = 'true' is false
    and coalesce(span.metadata ->> 'retentionClass', '') <> 'release-evidence';
  select encode(
    extensions.digest(
      convert_to(coalesce(string_agg(candidate.id::text, ',' order by candidate.id), ''), 'UTF8'),
      'sha256'
    ),
    'hex'
  )
  into v_current_hash
  from pg_temp.serai_bench_apply_candidates candidate;

  if v_current_hash is distinct from p_coverage_hash then
    raise exception 'bench compaction coverage changed after planning';
  end if;

  -- Re-run the plan function under the same advisory lock. It is idempotent and
  -- guarantees every current hourly/day bucket has an append-only matching rollup.
  perform public.plan_bench_telemetry_compaction(p_before, p_observed_through);

  with required as (
    select
      span.workspace_id,
      span.project_id,
      resolution,
      case resolution
        when 'hour' then date_trunc('hour', span.at)
        else date_trunc('day', span.at)
      end as bucket_start,
      span.surface,
      span.unit_kind,
      span.unit_name,
      coalesce(
        nullif(span.metadata ->> 'tool', ''),
        nullif(span.metadata ->> 'toolName', ''),
        nullif(span.metadata ->> 'targetToolName', '')
      ) as tool_dim,
      coalesce(
        nullif(span.metadata ->> 'experiment', ''),
        nullif(span.metadata ->> 'experimentId', ''),
        nullif(span.metadata ->> 'experimentArm', '')
      ) as experiment_dim,
      count(*)::bigint as source_count,
      encode(
        extensions.digest(
          convert_to(string_agg(span.id::text, ',' order by span.id), 'UTF8'),
          'sha256'
        ),
        'hex'
      ) as source_hash
    from public.bench_latency_spans span
    join pg_temp.serai_bench_apply_candidates candidate on candidate.id = span.id
    cross join (values ('hour'::text), ('day'::text)) resolutions(resolution)
    group by
      span.workspace_id, span.project_id, resolution, bucket_start, span.surface,
      span.unit_kind, span.unit_name, tool_dim, experiment_dim
  )
  select count(*) into v_missing_groups
  from required
  where not exists (
    select 1
    from public.metric_snapshots snapshot
    where snapshot.workspace_id = required.workspace_id
      and snapshot.project_id is not distinct from required.project_id
      and snapshot.metric_key = 'bench.rollup.count'
      and snapshot.run_ref = 'bench-rollup:' || required.resolution || ':' || required.source_hash
      and snapshot.dims @> jsonb_strip_nulls(jsonb_build_object(
        'resolution', required.resolution,
        'bucketStart', required.bucket_start,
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

-- Cold-tier hot deletion is a logical monthly partition over the current unpartitioned
-- receipt table. The restore-verified manifest/approval contract lives in core; this
-- final transaction re-attests the exact immutable row-id set before allowing the WORM
-- guard opt-out. Row deletion makes pages reusable but does not claim file release.
create or replace function public.drop_frozen_tool_receipt_partition(
  p_workspace_id uuid,
  p_project_id uuid,
  p_manifest_id text,
  p_registry_id text,
  p_partition_key text,
  p_object_path text,
  p_expected_row_count bigint,
  p_expected_row_ids_hash text,
  p_manifest_hash text
)
returns integer
language plpgsql
security definer
set search_path = public
as $$
declare
  v_year integer;
  v_month integer;
  v_start timestamptz;
  v_end timestamptz;
  v_count bigint;
  v_row_ids_hash text;
  v_authoritative_lifecycle_control_receipts bigint;
  v_dependency record;
  v_dependency_references bigint;
  v_deleted integer;
begin
  if p_workspace_id is null
     or nullif(btrim(p_manifest_id), '') is null
     or p_registry_id is null
     or p_registry_id <> 'table:tool_call_receipts'
     or nullif(btrim(p_object_path), '') is null
     or p_partition_key is null
     or p_partition_key !~ '^[0-9]{4}-[0-9]{2}$' then
    raise exception 'cold-tier drop requires manifest, receipt registry, scope, object path, and YYYY-MM partition identity';
  end if;
  if p_expected_row_count is null
     or p_expected_row_count <= 0
     or p_expected_row_ids_hash is null
     or p_expected_row_ids_hash !~ '^[a-f0-9]{64}$'
     or p_manifest_hash is null
     or p_manifest_hash !~ '^[a-f0-9]{64}$' then
    raise exception 'cold-tier drop requires valid manifest count and hashes';
  end if;
  v_year := split_part(p_partition_key, '-', 1)::integer;
  v_month := split_part(p_partition_key, '-', 2)::integer;
  if v_month < 1 or v_month > 12 then
    raise exception 'cold-tier partition month must be between 01 and 12';
  end if;
  v_start := make_timestamptz(v_year, v_month, 1, 0, 0, 0, 'UTC');
  v_end := v_start + interval '1 month';
  if v_end > now() then
    raise exception 'cold-tier partition is not closed';
  end if;

  perform pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtextextended(
      'serai:cold-drop:' || p_workspace_id::text || ':' ||
      coalesce(p_project_id::text, 'global') || ':' || p_manifest_id || ':' ||
      p_partition_key || ':' || p_manifest_hash,
      0
    )
  );
  perform public.assert_no_active_scoped_lifecycle_holds(
    p_workspace_id,
    p_project_id,
    p_registry_id,
    p_manifest_id,
    p_object_path
  );
  drop table if exists pg_temp.serai_receipt_drop_candidates;
  create temporary table serai_receipt_drop_candidates on commit drop as
  select receipt.id, receipt.started_at
  from public.tool_call_receipts receipt
  where receipt.workspace_id = p_workspace_id
    and receipt.project_id is not distinct from p_project_id
    and receipt.started_at >= v_start
    and receipt.started_at < v_end;

  select count(*), encode(
    extensions.digest(
      convert_to(
        '[' || coalesce(string_agg(to_json(id::text)::text, ',' order by started_at, id), '') || ']',
        'UTF8'
      ),
      'sha256'
    ),
    'hex'
  )
  into v_count, v_row_ids_hash
  from pg_temp.serai_receipt_drop_candidates;
  if v_count is distinct from p_expected_row_count
     or v_row_ids_hash is distinct from p_expected_row_ids_hash then
    raise exception 'cold-tier hot receipt set does not match the restore-verified manifest';
  end if;

  -- Holds are projected directly from authoritative create/release receipts. The v1
  -- archive/restore path does not materialize that control state elsewhere, so deleting
  -- either side of the lifecycle history could silently disable or reactivate a hold.
  select count(*)
  into v_authoritative_lifecycle_control_receipts
  from public.tool_call_receipts receipt
  join pg_temp.serai_receipt_drop_candidates candidate
    on candidate.id = receipt.id
  where receipt.status = 'executed'
    and coalesce(receipt.metadata ->> 'origin', '') <> 'manual'
    and (
      (
        receipt.tool_name = 'hub_lifecycle_hold_create'
        and jsonb_typeof(receipt.metadata -> 'lifecycleHold') = 'object'
        and nullif(btrim(receipt.metadata -> 'lifecycleHold' ->> 'id'), '') is not null
        and nullif(btrim(receipt.metadata -> 'lifecycleHold' ->> 'reason'), '') is not null
        and jsonb_typeof(receipt.metadata -> 'lifecycleHold' -> 'createdAt') = 'string'
        and nullif(btrim(receipt.metadata -> 'lifecycleHold' ->> 'createdAt'), '') is not null
        and coalesce(
          nullif(btrim(receipt.metadata -> 'lifecycleHold' ->> 'registryId'), ''),
          nullif(btrim(receipt.metadata -> 'lifecycleHold' ->> 'candidateId'), ''),
          nullif(btrim(receipt.metadata -> 'lifecycleHold' ->> 'artifactPattern'), '')
        ) is not null
        and receipt.metadata -> 'lifecycleHold' ->> 'workspaceId' = receipt.workspace_id::text
        and coalesce(
          nullif(btrim(receipt.metadata -> 'lifecycleHold' ->> 'projectId'), ''),
          ''
        ) = coalesce(receipt.project_id::text, '')
        and receipt.metadata -> 'lifecycleHold' ->> 'createdBy' = receipt.actor_id::text
      )
      or (
        receipt.tool_name = 'hub_lifecycle_hold_release'
        and jsonb_typeof(receipt.metadata -> 'lifecycleHoldRelease') = 'object'
        and nullif(
          btrim(receipt.metadata -> 'lifecycleHoldRelease' ->> 'holdId'),
          ''
        ) is not null
        and nullif(
          btrim(receipt.metadata -> 'lifecycleHoldRelease' ->> 'reason'),
          ''
        ) is not null
        and public.try_parse_lifecycle_timestamp(
          receipt.metadata -> 'lifecycleHoldRelease' ->> 'releasedAt'
        ) is not null
      )
    );
  if v_authoritative_lifecycle_control_receipts > 0 then
    raise exception
      'cold-tier hot receipt drop is blocked by % authoritative lifecycle hold control receipt(s)',
      v_authoritative_lifecycle_control_receipts;
  end if;

  -- Every FK dependency is outside the v1 receipt archive. Discover the current catalog
  -- rather than maintaining a partial allowlist, lock each referencing table against
  -- concurrent links, and fail closed before CASCADE or SET NULL can mutate retained
  -- evidence/control state. Contract tests pin the complete migration FK inventory and
  -- its lifecycle classifications so a new dependency cannot arrive silently.
  for v_dependency in
    select
      dependent_namespace.nspname as schema_name,
      dependent_table.relname as table_name,
      dependent_column.attname as column_name,
      referenced_column.attname as referenced_column_name,
      fk.conname as constraint_name,
      pg_catalog.array_length(fk.conkey, 1) as dependent_column_count,
      pg_catalog.array_length(fk.confkey, 1) as referenced_column_count
    from pg_catalog.pg_constraint fk
    join pg_catalog.pg_class dependent_table
      on dependent_table.oid = fk.conrelid
    join pg_catalog.pg_namespace dependent_namespace
      on dependent_namespace.oid = dependent_table.relnamespace
    cross join lateral pg_catalog.unnest(fk.conkey)
      with ordinality as dependent_key(attnum, position)
    cross join lateral pg_catalog.unnest(fk.confkey)
      with ordinality as referenced_key(attnum, position)
    join pg_catalog.pg_attribute dependent_column
      on dependent_column.attrelid = fk.conrelid
     and dependent_column.attnum = dependent_key.attnum
    join pg_catalog.pg_attribute referenced_column
      on referenced_column.attrelid = fk.confrelid
     and referenced_column.attnum = referenced_key.attnum
    where fk.contype = 'f'
      and fk.confrelid = 'public.tool_call_receipts'::regclass
      and dependent_key.position = referenced_key.position
    order by
      dependent_namespace.nspname,
      dependent_table.relname,
      dependent_column.attname
  loop
    if v_dependency.dependent_column_count <> 1
       or v_dependency.referenced_column_count <> 1
       or v_dependency.referenced_column_name <> 'id' then
      raise exception
        'cold-tier hot receipt drop does not support dependency constraint %',
        v_dependency.constraint_name;
    end if;
    execute pg_catalog.format(
      'lock table %I.%I in share row exclusive mode',
      v_dependency.schema_name,
      v_dependency.table_name
    );
    execute pg_catalog.format(
      'select count(*) from %I.%I dependency ' ||
      'join pg_temp.serai_receipt_drop_candidates candidate ' ||
      'on candidate.id = dependency.%I',
      v_dependency.schema_name,
      v_dependency.table_name,
      v_dependency.column_name
    ) into v_dependency_references;
    if v_dependency_references > 0 then
      raise exception
        'cold-tier hot receipt drop is blocked by % dependent row(s) at %.%',
        v_dependency_references,
        v_dependency.table_name,
        v_dependency.column_name;
    end if;
  end loop;

  perform set_config('serai.allow_receipt_delete', 'on', true);
  delete from public.tool_call_receipts receipt
  using pg_temp.serai_receipt_drop_candidates candidate
  where receipt.id = candidate.id;
  get diagnostics v_deleted = row_count;
  if v_deleted is distinct from p_expected_row_count then
    raise exception 'cold-tier hot receipt drop deleted % rows; expected %', v_deleted, p_expected_row_count;
  end if;
  return v_deleted;
end;
$$;

revoke execute on function public.drop_frozen_tool_receipt_partition(uuid, uuid, text, text, text, text, bigint, text, text)
  from public, anon, authenticated;
grant execute on function public.drop_frozen_tool_receipt_partition(uuid, uuid, text, text, text, text, bigint, text, text)
  to service_role;
