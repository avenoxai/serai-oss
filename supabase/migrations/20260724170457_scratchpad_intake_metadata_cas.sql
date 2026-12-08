-- Scratchpad duplicate intake metadata CAS.
-- Version 20260724170457 avoids the published 20260724130000 encrypted-payload migration.
--
-- The original atomic intake function inserted occurrence evidence before it
-- normalized legacy canonical metadata or built resolved-note reopen metadata.
-- Application-only cleanup cannot undo that committed retry-key consumption.
--
-- This forward migration adds:
--   1. a bounded metadata probe that never transports oversized JSON,
--   2. a distinct v2 intake RPC that attests the locked canonical metadata by
--      id + sha256 before repairing it, and
--   3. a fail-closed compatibility wrapper for the old four-argument RPC.
--
-- Every function is SECURITY INVOKER. The production caller is the service-role
-- store, which already owns the required table privileges and bypasses RLS. The
-- explicit ACLs keep these helpers and RPCs unavailable to public/anon/authenticated.
--
-- Rollout order is application first, migration second. The fixed repository
-- intentionally fails closed while these v2 RPCs are unavailable; do not add a
-- fallback to the legacy RPC. Conversely, the compatibility wrapper below can
-- still create first notes and therefore depends on the already-deployed
-- application bounds, redaction, and label normalization. Duplicate/race calls
-- through that wrapper fail closed with SQLSTATE 40001.

-- Keep each function definition inside one top-level DO statement. The linked
-- project's migration transport rejects a multi-command prepared statement
-- (SQLSTATE 42601), so the DO block executes definition + ACL commands separately
-- while preserving one transaction and no PUBLIC-execute gap.
do $migration$
begin
  execute $definition$
create or replace function public.scratchpad_assert_metadata_bounds_v1(
  p_metadata jsonb
)
returns void
language plpgsql
immutable
security invoker
set search_path = ''
as $$
declare
  v_metadata_octets integer;
  v_max_depth integer;
  v_total_keys integer;
  v_total_array_items integer;
  v_max_string_octets integer;
  v_max_key_octets integer;
begin
  if p_metadata is null or jsonb_typeof(p_metadata) <> 'object' then
    raise exception 'scratchpad metadata must be a JSON object'
      using errcode = '22023';
  end if;

  v_metadata_octets := octet_length(convert_to(p_metadata::text, 'UTF8'));
  if v_metadata_octets > 32768 then
    raise exception 'scratchpad metadata must serialize to at most 32768 UTF-8 bytes'
      using errcode = '22023';
  end if;

  with recursive walk(value, depth) as (
    select p_metadata, 0
    union all
    select child.value, walk.depth + 1
    from walk
    cross join lateral (
      select object_item.value
      from jsonb_each(
        case
          when jsonb_typeof(walk.value) = 'object' then walk.value
          else '{}'::jsonb
        end
      ) as object_item(key, value)
      union all
      select array_item.value
      from jsonb_array_elements(
        case
          when jsonb_typeof(walk.value) = 'array' then walk.value
          else '[]'::jsonb
        end
      ) as array_item(value)
    ) as child
    -- Observe depth 9 so the limit check can reject it, but never recurse into
    -- an arbitrarily deep adversarial value even when it fits under 32 KiB.
    where walk.depth < 9
  )
  select
    coalesce(max(walk.depth), 0),
    coalesce(sum(
      case when jsonb_typeof(walk.value) = 'object'
        then (
          select count(*)
          from jsonb_object_keys(walk.value)
        )
        else 0
      end
    ), 0)::integer,
    coalesce(sum(
      case when jsonb_typeof(walk.value) = 'array'
        then jsonb_array_length(walk.value)
        else 0
      end
    ), 0)::integer,
    coalesce(max(
      case when jsonb_typeof(walk.value) = 'string'
        then octet_length(convert_to(walk.value #>> '{}', 'UTF8'))
        else 0
      end
    ), 0),
    coalesce(max(
      case when jsonb_typeof(walk.value) = 'object'
        then (
          select coalesce(max(octet_length(convert_to(keys.key, 'UTF8'))), 0)
          from jsonb_object_keys(walk.value) as keys(key)
        )
        else 0
      end
    ), 0)
  into
    v_max_depth,
    v_total_keys,
    v_total_array_items,
    v_max_string_octets,
    v_max_key_octets
  from walk;

  if v_max_depth > 8 then
    raise exception 'scratchpad metadata must contain at most 8 nested levels'
      using errcode = '22023';
  end if;
  if v_total_keys > 128 then
    raise exception 'scratchpad metadata must contain at most 128 total object keys'
      using errcode = '22023';
  end if;
  if v_total_array_items > 128 then
    raise exception 'scratchpad metadata must contain at most 128 total array items'
      using errcode = '22023';
  end if;
  if v_max_string_octets > 4096 then
    raise exception 'scratchpad metadata strings must contain at most 4096 UTF-8 bytes'
      using errcode = '22023';
  end if;
  if v_max_key_octets > 128 then
    raise exception 'scratchpad metadata keys must contain at most 128 UTF-8 bytes'
      using errcode = '22023';
  end if;
end;
$$;
$definition$;

  execute $revoke$
revoke execute on function public.scratchpad_assert_metadata_bounds_v1(jsonb)
  from public, anon, authenticated;
$revoke$;

  execute $grant$
grant execute on function public.scratchpad_assert_metadata_bounds_v1(jsonb)
  to service_role;
$grant$;
end;
$migration$;

do $migration$
begin
  execute $definition$
create or replace function public.scratchpad_intake_metadata_probe(
  p_workspace_id uuid,
  p_project_id uuid,
  p_content_key text
)
returns table(
  canonical_id uuid,
  metadata jsonb,
  metadata_sha256 text,
  metadata_octets integer,
  metadata_too_large boolean
)
language sql
stable
security invoker
set search_path = public, extensions
as $$
  with canonical as (
    select note.id, note.metadata
    from public.scratchpad_notes as note
    where note.workspace_id = p_workspace_id
      and note.project_id is not distinct from p_project_id
      and note.content_key = p_content_key
      and note.duplicate_of_id is null
    limit 1
  ),
  facts as (
    select
      octet_length(convert_to(canonical.metadata::text, 'UTF8'))::integer as metadata_octets,
      encode(
        extensions.digest(convert_to(canonical.metadata::text, 'UTF8'), 'sha256'),
        'hex'
      ) as metadata_sha256
    from canonical
  )
  select
    canonical.id,
    case when facts.metadata_octets <= 32768 then canonical.metadata else null end,
    facts.metadata_sha256,
    facts.metadata_octets,
    facts.metadata_octets > 32768
  from canonical
  cross join facts
  union all
  select
    null::uuid,
    null::jsonb,
    null::text,
    null::integer,
    false
  where not exists (select 1 from canonical);
$$;
$definition$;

  execute $revoke$
revoke execute on function public.scratchpad_intake_metadata_probe(uuid, uuid, text)
  from public, anon, authenticated;
$revoke$;

  execute $grant$
grant execute on function public.scratchpad_intake_metadata_probe(uuid, uuid, text)
  to service_role;
$grant$;
end;
$migration$;

do $migration$
begin
  execute $definition$
create or replace function public.scratchpad_intake_atomic_v2(
  p_note jsonb,
  p_content_key text,
  p_normalization_version smallint,
  p_occurrence jsonb,
  p_expected_canonical_id uuid,
  p_expected_metadata_sha256 text,
  p_safe_canonical_metadata jsonb
)
returns table(note public.scratchpad_notes, outcome text)
language plpgsql
security invoker
set search_path = public, extensions
as $$
declare
  v_canonical public.scratchpad_notes%rowtype;
  v_occurrence_note_id uuid;
  v_now timestamptz := now();
  v_occurrence_at timestamptz;
  v_previous_status text;
  v_outcome text;
  v_labels text[];
  v_source_receipt_ids uuid[];
  v_metadata_sha256 text;
  v_candidate_metadata jsonb;
  v_next_metadata jsonb;
begin
  if p_note is null or jsonb_typeof(p_note) <> 'object' then
    raise exception 'scratchpad_intake_atomic_v2 requires a candidate note object'
      using errcode = '22023';
  end if;
  if p_occurrence is null or jsonb_typeof(p_occurrence) <> 'object' then
    raise exception 'scratchpad_intake_atomic_v2 requires an occurrence object'
      using errcode = '22023';
  end if;
  if nullif(trim(p_content_key), '') is null then
    raise exception 'scratchpad_intake_atomic_v2 requires p_content_key'
      using errcode = '22023';
  end if;
  if p_normalization_version is null then
    raise exception 'scratchpad_intake_atomic_v2 requires p_normalization_version'
      using errcode = '22023';
  end if;
  if (p_note->>'workspace_id')::uuid <> (p_occurrence->>'workspace_id')::uuid
     or (p_note->>'project_id')::uuid is distinct from (p_occurrence->>'project_id')::uuid then
    raise exception 'scratchpad occurrence scope must match the candidate note scope'
      using errcode = '22023';
  end if;
  if (p_note->>'id')::uuid <> (p_occurrence->>'note_id')::uuid then
    raise exception 'scratchpad occurrence note_id must be the candidate note id'
      using errcode = '22023';
  end if;
  if nullif(trim(p_occurrence->>'occurrence_key'), '') is null then
    raise exception 'scratchpad_intake_atomic_v2 requires occurrence_key'
      using errcode = '22023';
  end if;

  v_occurrence_at := coalesce(
    nullif(p_occurrence->>'created_at', '')::timestamptz,
    v_now
  );
  v_candidate_metadata := coalesce(p_note->'metadata', '{}'::jsonb);
  perform public.scratchpad_assert_metadata_bounds_v1(v_candidate_metadata);

  select coalesce(array(
    select distinct value
    from jsonb_array_elements_text(coalesce(p_note->'labels', '[]'::jsonb)) as labels(value)
    order by value
    limit 8
  ), '{}'::text[])
  into v_labels;

  select coalesce(array(
    select distinct value::uuid
    from jsonb_array_elements_text(
      coalesce(p_note->'source_receipt_ids', '[]'::jsonb)
    ) as receipts(value)
    order by value::uuid
    limit 64
  ), '{}'::uuid[])
  into v_source_receipt_ids;
  if nullif(p_occurrence->>'source_receipt_id', '') is not null then
    select coalesce(array(
      select distinct value
      from unnest(
        v_source_receipt_ids || array[(p_occurrence->>'source_receipt_id')::uuid]
      ) as receipts(value)
      order by value
      limit 64
    ), '{}'::uuid[])
    into v_source_receipt_ids;
  end if;

  select *
  into v_canonical
  from public.scratchpad_notes
  where workspace_id = (p_note->>'workspace_id')::uuid
    and project_id is not distinct from (p_note->>'project_id')::uuid
    and content_key = p_content_key
    and duplicate_of_id is null
  for update;

  if not found then
    if p_expected_canonical_id is not null
       or p_expected_metadata_sha256 is not null
       or p_safe_canonical_metadata is not null then
      raise exception 'scratchpad canonical changed after metadata probe'
        using errcode = '40001';
    end if;

    begin
      insert into public.scratchpad_notes (
        id,
        workspace_id,
        project_id,
        owner_id,
        scope,
        created_by,
        surface,
        runtime_family,
        agent_label,
        session_id,
        kind,
        area,
        severity,
        status,
        title,
        body,
        source_receipt_ids,
        content_key,
        normalization_version,
        labels,
        occurrence_count,
        first_seen_at,
        last_seen_at,
        reporter_actor_ids,
        reporter_surfaces,
        duplicate_of_id,
        related_note_ids,
        metadata,
        created_at,
        updated_at
      ) values (
        (p_note->>'id')::uuid,
        (p_note->>'workspace_id')::uuid,
        (p_note->>'project_id')::uuid,
        (p_note->>'owner_id')::uuid,
        (p_note->>'scope')::public.resource_scope,
        (p_note->>'created_by')::uuid,
        p_note->>'surface',
        p_note->>'runtime_family',
        nullif(p_note->>'agent_label', ''),
        nullif(p_note->>'session_id', ''),
        p_note->>'kind',
        nullif(p_note->>'area', ''),
        nullif(p_note->>'severity', ''),
        p_note->>'status',
        p_note->>'title',
        p_note->>'body',
        v_source_receipt_ids,
        p_content_key,
        p_normalization_version,
        v_labels,
        1,
        v_occurrence_at,
        v_occurrence_at,
        array[(p_occurrence->>'actor_id')::uuid],
        array[p_occurrence->>'surface'],
        null,
        coalesce(array(
          select distinct value::uuid
          from jsonb_array_elements_text(
            coalesce(p_note->'related_note_ids', '[]'::jsonb)
          ) as related(value)
          order by value::uuid
        ), '{}'::uuid[]),
        v_candidate_metadata,
        coalesce(nullif(p_note->>'created_at', '')::timestamptz, v_occurrence_at),
        coalesce(nullif(p_note->>'updated_at', '')::timestamptz, v_occurrence_at)
      )
      returning * into v_canonical;
    exception when unique_violation then
      select *
      into v_canonical
      from public.scratchpad_notes
      where workspace_id = (p_note->>'workspace_id')::uuid
        and project_id is not distinct from (p_note->>'project_id')::uuid
        and content_key = p_content_key
        and duplicate_of_id is null
      for update;

      if found then
        -- Two absent probes raced. The loser must re-probe and attest the
        -- winner before it may repair metadata or consume occurrence evidence.
        raise exception 'scratchpad canonical changed after metadata probe'
          using errcode = '40001';
      end if;
      raise exception 'scratchpad canonical insert uniqueness conflict'
        using errcode = '23505';
    end;

    begin
      insert into public.scratchpad_note_occurrences (
        id,
        workspace_id,
        project_id,
        note_id,
        occurrence_key,
        actor_id,
        surface,
        session_id,
        source_receipt_id,
        task_id,
        run_id,
        created_at
      ) values (
        (p_occurrence->>'id')::uuid,
        (p_occurrence->>'workspace_id')::uuid,
        (p_occurrence->>'project_id')::uuid,
        v_canonical.id,
        p_occurrence->>'occurrence_key',
        (p_occurrence->>'actor_id')::uuid,
        p_occurrence->>'surface',
        nullif(p_occurrence->>'session_id', ''),
        nullif(p_occurrence->>'source_receipt_id', '')::uuid,
        nullif(p_occurrence->>'task_id', '')::uuid,
        nullif(p_occurrence->>'run_id', '')::uuid,
        v_occurrence_at
      );
    exception when unique_violation then
      select note_id
      into v_occurrence_note_id
      from public.scratchpad_note_occurrences
      where workspace_id = (p_occurrence->>'workspace_id')::uuid
        and occurrence_key = p_occurrence->>'occurrence_key';
      if v_occurrence_note_id is distinct from v_canonical.id then
        raise exception 'scratchpad occurrence key already belongs to a different canonical note'
          using errcode = '23505';
      end if;
      return query select v_canonical, 'replayed'::text;
      return;
    end;

    return query select v_canonical, 'created'::text;
    return;
  end if;

  if p_expected_canonical_id is null
     or p_expected_metadata_sha256 is null
     or p_safe_canonical_metadata is null then
    -- This is also the compatibility wrapper's duplicate fail-closed gate.
    raise exception 'scratchpad canonical changed after metadata probe'
      using errcode = '40001';
  end if;

  v_metadata_sha256 := encode(
    extensions.digest(convert_to(v_canonical.metadata::text, 'UTF8'), 'sha256'),
    'hex'
  );
  if not (p_expected_canonical_id = v_canonical.id)
     or not (p_expected_metadata_sha256 = v_metadata_sha256) then
    raise exception 'scratchpad canonical changed after metadata probe'
      using errcode = '40001';
  end if;

  perform public.scratchpad_assert_metadata_bounds_v1(p_safe_canonical_metadata);
  v_next_metadata := p_safe_canonical_metadata;
  if v_canonical.status = 'resolved' then
    v_next_metadata := v_next_metadata || jsonb_build_object(
      'reopen', jsonb_build_object(
        'at', v_occurrence_at,
        'occurrenceKey', p_occurrence->>'occurrence_key',
        'previousStatus', v_canonical.status
      )
    );
  end if;
  -- The prospective merged value is checked before occurrence evidence exists.
  perform public.scratchpad_assert_metadata_bounds_v1(v_next_metadata);

  -- A same-key replay may retain only the safe metadata repair, but never a
  -- prospective reopen marker and never an increment. A later different-note
  -- occurrence collision raises and rolls this repair back.
  if v_canonical.metadata <> p_safe_canonical_metadata then
    update public.scratchpad_notes as current_note
    set metadata = p_safe_canonical_metadata
    where current_note.id = v_canonical.id
    returning * into v_canonical;
  end if;

  begin
    insert into public.scratchpad_note_occurrences (
      id,
      workspace_id,
      project_id,
      note_id,
      occurrence_key,
      actor_id,
      surface,
      session_id,
      source_receipt_id,
      task_id,
      run_id,
      created_at
    ) values (
      (p_occurrence->>'id')::uuid,
      (p_occurrence->>'workspace_id')::uuid,
      (p_occurrence->>'project_id')::uuid,
      v_canonical.id,
      p_occurrence->>'occurrence_key',
      (p_occurrence->>'actor_id')::uuid,
      p_occurrence->>'surface',
      nullif(p_occurrence->>'session_id', ''),
      nullif(p_occurrence->>'source_receipt_id', '')::uuid,
      nullif(p_occurrence->>'task_id', '')::uuid,
      nullif(p_occurrence->>'run_id', '')::uuid,
      v_occurrence_at
    );
  exception when unique_violation then
    select note_id
    into v_occurrence_note_id
    from public.scratchpad_note_occurrences
    where workspace_id = (p_occurrence->>'workspace_id')::uuid
      and occurrence_key = p_occurrence->>'occurrence_key';
    if v_occurrence_note_id is distinct from v_canonical.id then
      raise exception 'scratchpad occurrence key already belongs to a different canonical note'
        using errcode = '23505';
    end if;
    return query select v_canonical, 'replayed'::text;
    return;
  end;

  v_previous_status := v_canonical.status;
  v_outcome := case when v_previous_status = 'resolved' then 'reopened' else 'aggregated' end;

  update public.scratchpad_notes as current_note
  set severity = case greatest(
        case current_note.severity when 'low' then 1 when 'medium' then 2 when 'high' then 3 else 0 end,
        case nullif(p_note->>'severity', '') when 'low' then 1 when 'medium' then 2 when 'high' then 3 else 0 end
      )
        when 1 then 'low'
        when 2 then 'medium'
        when 3 then 'high'
        else null
      end,
      status = case when current_note.status = 'resolved' then 'open' else current_note.status end,
      labels = coalesce((
        select array_agg(value order by value)
        from (
          select distinct value
          from unnest(coalesce(current_note.labels, '{}'::text[]) || v_labels) as labels(value)
          order by value
          limit 8
        ) bounded_labels
      ), '{}'::text[]),
      occurrence_count = coalesce(current_note.occurrence_count, 1) + 1,
      last_seen_at = greatest(
        coalesce(current_note.last_seen_at, v_occurrence_at),
        v_occurrence_at
      ),
      reporter_actor_ids = coalesce((
        select array_agg(value order by value)
        from (
          select distinct value
          from unnest(
            coalesce(current_note.reporter_actor_ids, '{}'::uuid[]) ||
            array[(p_occurrence->>'actor_id')::uuid]
          ) as actors(value)
          order by value
          limit 64
        ) bounded_actors
      ), '{}'::uuid[]),
      reporter_surfaces = coalesce((
        select array_agg(value order by value)
        from (
          select distinct value
          from unnest(
            coalesce(current_note.reporter_surfaces, '{}'::text[]) ||
            array[p_occurrence->>'surface']
          ) as surfaces(value)
          order by value
          limit 64
        ) bounded_surfaces
      ), '{}'::text[]),
      source_receipt_ids = coalesce((
        select array_agg(value order by value)
        from (
          select distinct value
          from unnest(
            coalesce(current_note.source_receipt_ids, '{}'::uuid[]) ||
            v_source_receipt_ids
          ) as receipts(value)
          order by value
          limit 64
        ) bounded_receipts
      ), '{}'::uuid[]),
      metadata = v_next_metadata,
      updated_at = v_occurrence_at
  where current_note.id = v_canonical.id
  returning * into v_canonical;

  return query select v_canonical, v_outcome;
end;
$$;
$definition$;

  execute $revoke$
revoke execute on function public.scratchpad_intake_atomic_v2(
  jsonb,
  text,
  smallint,
  jsonb,
  uuid,
  text,
  jsonb
)
  from public, anon, authenticated;
$revoke$;

  execute $grant$
grant execute on function public.scratchpad_intake_atomic_v2(
  jsonb,
  text,
  smallint,
  jsonb,
  uuid,
  text,
  jsonb
)
  to service_role;
$grant$;
end;
$migration$;

do $migration$
begin
  execute $definition$
create or replace function public.scratchpad_intake_atomic(
  p_note jsonb,
  p_content_key text,
  p_normalization_version smallint,
  p_occurrence jsonb
)
returns table(note public.scratchpad_notes, outcome text)
language sql
security invoker
set search_path = public, extensions
as $$
  select *
  from public.scratchpad_intake_atomic_v2(
    p_note,
    p_content_key,
    p_normalization_version,
    p_occurrence,
    null::uuid,
    null::text,
    null::jsonb
  );
$$;
$definition$;

  execute $revoke$
revoke execute on function public.scratchpad_intake_atomic(jsonb, text, smallint, jsonb)
  from public, anon, authenticated;
$revoke$;

  execute $grant$
grant execute on function public.scratchpad_intake_atomic(jsonb, text, smallint, jsonb)
  to service_role;
$grant$;
end;
$migration$;
