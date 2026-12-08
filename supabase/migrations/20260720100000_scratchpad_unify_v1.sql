-- spr-unify-v1 W0a: exact cross-agent scratchpad dedupe substrate.
--
-- Canonical notes carry the read-path aggregate while an append-only occurrence
-- ledger preserves the evidence behind exact counts. The service-role-only RPC
-- resolves the canonical row, rejects occurrence replays, and applies every
-- aggregate mutation in one Postgres transaction.

alter table public.scratchpad_notes
  add column if not exists content_key text,
  add column if not exists normalization_version smallint,
  add column if not exists labels text[] not null default '{}'::text[],
  add column if not exists occurrence_count integer not null default 1,
  add column if not exists first_seen_at timestamptz,
  add column if not exists last_seen_at timestamptz,
  add column if not exists reporter_actor_ids uuid[] not null default '{}'::uuid[],
  add column if not exists reporter_surfaces text[] not null default '{}'::text[],
  add column if not exists duplicate_of_id uuid references public.scratchpad_notes(id),
  add column if not exists related_note_ids uuid[] not null default '{}'::uuid[];

create unique index if not exists scratchpad_notes_canonical_content_key_uidx
  on public.scratchpad_notes (
    workspace_id,
    coalesce(project_id, '00000000-0000-0000-0000-000000000000'::uuid),
    content_key
  )
  where content_key is not null and duplicate_of_id is null;

create table if not exists public.scratchpad_note_occurrences (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references public.workspaces(id) on delete cascade,
  project_id uuid references public.projects(id) on delete cascade,
  note_id uuid not null references public.scratchpad_notes(id) on delete cascade,
  occurrence_key text not null,
  actor_id uuid not null,
  surface text not null,
  session_id text,
  source_receipt_id uuid,
  task_id uuid,
  run_id uuid,
  created_at timestamptz not null default now(),
  unique (workspace_id, occurrence_key)
);

comment on table public.scratchpad_note_occurrences is
  'Append-only evidence behind exact scratchpad occurrence counts. The janitor must not purge this ledger.';

alter table public.scratchpad_note_occurrences enable row level security;

drop policy if exists "read scratchpad note occurrences" on public.scratchpad_note_occurrences;
drop policy if exists "write scratchpad note occurrences" on public.scratchpad_note_occurrences;
create policy "read scratchpad note occurrences" on public.scratchpad_note_occurrences
  for select using (public.can_read_workspace(workspace_id));
create policy "write scratchpad note occurrences" on public.scratchpad_note_occurrences
  for all using (public.can_write_workspace(workspace_id))
  with check (public.can_write_workspace(workspace_id));

-- Keep each function definition inside one top-level DO statement. The linked project's
-- migration transport rejects a multi-command prepared statement (SQLSTATE 42601), so the
-- DO block executes each DDL command separately while preserving one transaction and no
-- PUBLIC-execute gap. Same shape as 20260713004000_atomic_resource_version_append.sql.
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
language plpgsql
security definer
set search_path = public
as $$
declare
  v_canonical public.scratchpad_notes%rowtype;
  v_occurrence_note_id uuid;
  v_now timestamptz := now();
  v_previous_status text;
  v_outcome text;
  v_labels text[];
  v_source_receipt_ids uuid[];
begin
  if p_note is null or jsonb_typeof(p_note) <> 'object' then
    raise exception 'scratchpad_intake_atomic requires a candidate note object';
  end if;
  if p_occurrence is null or jsonb_typeof(p_occurrence) <> 'object' then
    raise exception 'scratchpad_intake_atomic requires an occurrence object';
  end if;
  if nullif(trim(p_content_key), '') is null then
    raise exception 'scratchpad_intake_atomic requires p_content_key';
  end if;
  if p_normalization_version is null then
    raise exception 'scratchpad_intake_atomic requires p_normalization_version';
  end if;
  if (p_note->>'workspace_id')::uuid <> (p_occurrence->>'workspace_id')::uuid
     or (p_note->>'project_id')::uuid is distinct from (p_occurrence->>'project_id')::uuid then
    raise exception 'scratchpad occurrence scope must match the candidate note scope';
  end if;
  if (p_note->>'id')::uuid <> (p_occurrence->>'note_id')::uuid then
    raise exception 'scratchpad occurrence note_id must be the candidate note id';
  end if;
  if nullif(trim(p_occurrence->>'occurrence_key'), '') is null then
    raise exception 'scratchpad_intake_atomic requires occurrence_key';
  end if;

  select coalesce(array(
    select distinct value
    from jsonb_array_elements_text(coalesce(p_note->'labels', '[]'::jsonb)) as labels(value)
    order by value
    limit 8
  ), '{}'::text[])
  into v_labels;

  select coalesce(array(
    select distinct value::uuid
    from jsonb_array_elements_text(coalesce(p_note->'source_receipt_ids', '[]'::jsonb)) as receipts(value)
    order by value::uuid
    limit 64
  ), '{}'::uuid[])
  into v_source_receipt_ids;
  if nullif(p_occurrence->>'source_receipt_id', '') is not null then
    select coalesce(array(
      select distinct value
      from unnest(v_source_receipt_ids || array[(p_occurrence->>'source_receipt_id')::uuid]) as receipts(value)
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
        v_now,
        v_now,
        array[(p_occurrence->>'actor_id')::uuid],
        array[p_occurrence->>'surface'],
        null,
        coalesce(array(
          select distinct value::uuid
          from jsonb_array_elements_text(coalesce(p_note->'related_note_ids', '[]'::jsonb)) as related(value)
          order by value::uuid
        ), '{}'::uuid[]),
        coalesce(p_note->'metadata', '{}'::jsonb),
        coalesce((p_note->>'created_at')::timestamptz, v_now),
        coalesce((p_note->>'updated_at')::timestamptz, v_now)
      )
      returning * into v_canonical;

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
        coalesce((p_occurrence->>'created_at')::timestamptz, v_now)
      );

      return query select v_canonical, 'created'::text;
      return;
    exception when unique_violation then
      -- The subtransaction rolls back both candidate inserts. Resolve the durable
      -- winner below, then replay or aggregate this occurrence against it.
      null;
    end;

    select *
    into v_canonical
    from public.scratchpad_notes
    where workspace_id = (p_note->>'workspace_id')::uuid
      and project_id is not distinct from (p_note->>'project_id')::uuid
      and content_key = p_content_key
      and duplicate_of_id is null
    for update;

    if not found then
      select notes.*
      into v_canonical
      from public.scratchpad_note_occurrences occurrences
      join public.scratchpad_notes notes on notes.id = occurrences.note_id
      where occurrences.workspace_id = (p_occurrence->>'workspace_id')::uuid
        and occurrences.occurrence_key = p_occurrence->>'occurrence_key';
      if not found or v_canonical.content_key is distinct from p_content_key then
        raise exception 'scratchpad intake uniqueness conflict could not be resolved';
      end if;
    end if;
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
      coalesce((p_occurrence->>'created_at')::timestamptz, v_now)
    );
  exception when unique_violation then
    select note_id
    into v_occurrence_note_id
    from public.scratchpad_note_occurrences
    where workspace_id = (p_occurrence->>'workspace_id')::uuid
      and occurrence_key = p_occurrence->>'occurrence_key';
    if v_occurrence_note_id is distinct from v_canonical.id then
      raise exception 'scratchpad occurrence key already belongs to a different canonical note';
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
      last_seen_at = v_now,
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
            coalesce(current_note.source_receipt_ids, '{}'::uuid[]) || v_source_receipt_ids
          ) as receipts(value)
          order by value
          limit 64
        ) bounded_receipts
      ), '{}'::uuid[]),
      metadata = case when current_note.status = 'resolved'
        then coalesce(current_note.metadata, '{}'::jsonb) || jsonb_build_object(
          'reopen', jsonb_build_object(
            'at', v_now,
            'occurrenceKey', p_occurrence->>'occurrence_key',
            'previousStatus', current_note.status
          )
        )
        else current_note.metadata
      end,
      updated_at = v_now
  where current_note.id = v_canonical.id
  returning * into v_canonical;

  return query select v_canonical, v_outcome;
end;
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

-- Occurrences follow provisional actors into their claimed workspace. Republish
-- the registry wholesale, matching the latest 20260716124500 definition.
do $migration$
begin
  execute $definition$
create or replace function public.agent_enrollment_rehome_tables()
returns text[]
language sql
stable
security definer
set search_path = public
as $$
  select array[
    'resource_permissions',
    'sessions',
    'actor_scope_intents',
    'runs',
    'run_events',
    'trigger_registrations',
    'inbound_events',
    'mcp_connections',
    'integration_connections',
    'extension_catalog_entries',
    'workspace_extension_installs',
    'project_tool_bindings',
    'session_extension_activations',
    'context_sources',
    'documents',
    'document_revisions',
    'document_chunks',
    'document_index_jobs',
    'tool_catalog_entries',
    'capability_recipes',
    'capability_recipe_versions',
    'recipe_run_plans',
    'agent_templates',
    'agent_template_versions',
    'agent_template_installs',
    'workflow_schedules',
    'workflow_tasks',
    'delegation_records',
    'delegation_messages',
    'compaction_artifacts',
    'acp_sessions',
    'acp_capability_snapshots',
    'approval_requests',
    'approval_consumptions',
    'tool_invocation_attempts',
    'tool_trust_presets',
    'tool_call_receipts',
    'memories',
    'memory_provider_connections',
    'memory_offload_candidates',
    'goal_profiles',
    'goal_resource_links',
    'facts',
    'skill_candidates',
    'skill_packages',
    'skill_usage_records',
    'skill_outcome_events',
    'skill_attribution_events',
    'worklog_entries',
    'metric_snapshots',
    'datasets',
    'dataset_ingests',
    'dataset_rows',
    'operations',
    'operation_dataset_links',
    'operation_cycles',
    'skill_sync_state',
    'skill_tombstones',
    'skill_improvements',
    'retrieval_usage_records',
    'skill_forge_reviews',
    'skill_support_files',
    'skill_curation_runs',
    'skill_forge_observations',
    'skill_forge_clusters',
    'skill_forge_feedback',
    'tool_enrichment_feedback',
    'soul_profiles',
    'soul_events',
    'seat_profiles',
    'seat_profile_events',
    'agent_registrations',
    'agent_harness_profiles',
    'hook_events',
    'agent_heartbeats',
    'policy_bundles',
    'policy_rules',
    'policy_decision_events',
    'policy_test_cases',
    'policy_simulation_runs',
    'retrieval_receipts',
    'context_exposures',
    'embedding_docs',
    'embedding_chats',
    'embedding_receipts',
    'embedding_repo_chunks',
    'embedding_memories',
    'skills_embeddings',
    'tools_embeddings',
    'encryption_key_records',
    'encrypted_payloads',
    'resource_versions',
    'checkpoints',
    'checkpoint_items',
    'audit_events',
    'agent_handoffs',
    'handoff_loads',
    'resource_crews',
    'resource_crew_members',
    'resource_scope_bindings',
    'resource_share_grants',
    'resource_promotions',
    'resource_contributors',
    'workflow_live_items',
    'war_room_events',
    'agent_enrollments',
    'bench_traces',
    'bench_experiment_events',
    'workspace_tuning_overrides',
    'scratchpad_notes',
    'scratchpad_note_occurrences',
    'workspace_setup_progress',
    'health_score_snapshots',
    'bench_latency_spans',
    'tool_invocation_sagas'
  ]::text[];
$$;
$definition$;

  execute $revoke$
revoke execute on function public.agent_enrollment_rehome_tables()
  from public, anon, authenticated;
$revoke$;

  execute $grant$
grant execute on function public.agent_enrollment_rehome_tables()
  to service_role;
$grant$;
end;
$migration$;
