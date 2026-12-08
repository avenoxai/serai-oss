-- Persist one Stop closeout checkpoint as one transaction. The checkpoint row is written last, so
-- a database error rolls the receipt, skill ledgers, and hook event back together; a lost client
-- response replays the stored result without appending a second unit.
create table if not exists public.hook_closeout_checkpoints (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references public.workspaces(id) on delete cascade,
  project_id uuid references public.projects(id) on delete cascade,
  session_id uuid references public.sessions(id) on delete set null,
  event_id uuid not null,
  checkpoint_idempotency text not null,
  receipt_id uuid not null references public.tool_call_receipts(id) on delete restrict,
  hook_event_id uuid not null references public.hook_events(id) on delete restrict,
  result jsonb not null,
  created_at timestamptz not null default now(),
  constraint hook_closeout_checkpoints_result_object check (jsonb_typeof(result) = 'object'),
  constraint hook_closeout_checkpoints_scope_unique unique (workspace_id, checkpoint_idempotency)
);

create index if not exists hook_closeout_checkpoints_session_idx
  on public.hook_closeout_checkpoints(workspace_id, session_id, created_at desc);

alter table public.hook_closeout_checkpoints enable row level security;
revoke all on table public.hook_closeout_checkpoints from public, anon, authenticated;
grant select, insert on table public.hook_closeout_checkpoints to service_role;

do $migration$
begin
  execute $definition$
create or replace function public.append_hook_closeout_atomic(
  p_checkpoint_idempotency text,
  p_receipt jsonb,
  p_receipt_hash_fields jsonb,
  p_skill_usage jsonb default '[]'::jsonb,
  p_skill_outcome_events jsonb default '[]'::jsonb,
  p_skill_attribution_events jsonb default '[]'::jsonb,
  p_skill_forge_clusters jsonb default '[]'::jsonb,
  p_forge_action_events jsonb default '[]'::jsonb,
  p_hook_event jsonb default '{}'::jsonb
)
returns jsonb
language plpgsql
security invoker
set search_path = ''
as $$
declare
  v_existing public.hook_closeout_checkpoints%rowtype;
  v_receipt public.tool_call_receipts%rowtype;
  v_hook_event public.hook_events%rowtype;
  v_result jsonb;
  v_workspace_id uuid;
  v_project_id uuid;
  v_owner_id uuid;
  v_actor_id uuid;
  v_session_id uuid;
  v_event_id uuid;
begin
  if nullif(pg_catalog.btrim(p_checkpoint_idempotency), '') is null then
    raise exception 'append_hook_closeout_atomic requires checkpoint idempotency'
      using errcode = '22023';
  end if;
  if pg_catalog.jsonb_typeof(p_receipt) <> 'object'
     or pg_catalog.jsonb_typeof(p_hook_event) <> 'object'
     or pg_catalog.jsonb_typeof(p_receipt_hash_fields) <> 'object'
     or pg_catalog.jsonb_typeof(p_skill_usage) <> 'array'
     or pg_catalog.jsonb_typeof(p_skill_outcome_events) <> 'array'
     or pg_catalog.jsonb_typeof(p_skill_attribution_events) <> 'array'
     or pg_catalog.jsonb_typeof(p_skill_forge_clusters) <> 'array'
     or pg_catalog.jsonb_typeof(p_forge_action_events) <> 'array' then
    raise exception 'append_hook_closeout_atomic received a malformed closeout payload'
      using errcode = '22023';
  end if;

  v_workspace_id := (p_receipt ->> 'workspace_id')::uuid;
  v_project_id := (p_receipt ->> 'project_id')::uuid;
  v_owner_id := (p_receipt ->> 'owner_id')::uuid;
  v_actor_id := (p_receipt ->> 'actor_id')::uuid;
  v_session_id := (p_receipt ->> 'session_id')::uuid;
  v_event_id := (p_hook_event ->> 'id')::uuid;

  if (p_hook_event ->> 'workspace_id')::uuid is distinct from v_workspace_id
     or (p_hook_event ->> 'project_id')::uuid is distinct from v_project_id
     or (p_hook_event ->> 'actor_id')::uuid is distinct from v_actor_id
     or (p_hook_event ->> 'session_id')::uuid is distinct from v_session_id
     or p_hook_event ->> 'event_name' <> 'Stop' then
    raise exception 'append_hook_closeout_atomic requires one Stop workspace/project/actor/session identity'
      using errcode = '22023';
  end if;

  -- This RPC executes as service_role and therefore bypasses every child table's RLS policy.
  -- Bind every populated closeout row to the receipt identity before any DML so a malformed or
  -- future caller cannot smuggle a sibling tenant/project into this transaction.
  if exists (
    select 1
    from pg_catalog.jsonb_array_elements(p_skill_usage) item
    where (item.value ->> 'workspace_id')::uuid is distinct from v_workspace_id
       or (item.value ->> 'project_id')::uuid is distinct from v_project_id
       or (item.value ->> 'owner_id')::uuid is distinct from v_owner_id
  ) or exists (
    select 1
    from pg_catalog.jsonb_array_elements(p_skill_outcome_events) item
    where (item.value ->> 'workspace_id')::uuid is distinct from v_workspace_id
       or (item.value ->> 'project_id')::uuid is distinct from v_project_id
       or (item.value ->> 'owner_id')::uuid is distinct from v_owner_id
       or (item.value ->> 'session_id')::uuid is distinct from v_session_id
  ) or exists (
    select 1
    from pg_catalog.jsonb_array_elements(p_skill_attribution_events) item
    where (item.value ->> 'workspace_id')::uuid is distinct from v_workspace_id
       or (item.value ->> 'project_id')::uuid is distinct from v_project_id
       or (item.value ->> 'owner_id')::uuid is distinct from v_owner_id
       or (item.value ->> 'session_id')::uuid is distinct from v_session_id
  ) or exists (
    select 1
    from pg_catalog.jsonb_array_elements(p_skill_forge_clusters) item
    where (item.value ->> 'workspace_id')::uuid is distinct from v_workspace_id
       or (item.value ->> 'project_id')::uuid is distinct from v_project_id
       or (item.value ->> 'owner_id')::uuid is distinct from v_owner_id
  ) or exists (
    select 1
    from pg_catalog.jsonb_array_elements(p_forge_action_events) item
    where (item.value ->> 'workspace_id')::uuid is distinct from v_workspace_id
       or (item.value ->> 'project_id')::uuid is distinct from v_project_id
       or (item.value ->> 'owner_id')::uuid is distinct from v_owner_id
       or (item.value ->> 'actor_id')::uuid is distinct from v_actor_id
       or (item.value ->> 'session_id')::uuid is distinct from v_session_id
       or (item.value ->> 'receipt_id')::uuid is distinct from (p_receipt ->> 'id')::uuid
  ) then
    raise exception 'append_hook_closeout_atomic child rows must share the receipt workspace/project/owner/session identity'
      using errcode = '22023';
  end if;

  perform pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtext(v_workspace_id::text),
    pg_catalog.hashtext(p_checkpoint_idempotency)
  );

  select checkpoint.*
    into v_existing
  from public.hook_closeout_checkpoints checkpoint
  where checkpoint.workspace_id = v_workspace_id
    and checkpoint.checkpoint_idempotency = p_checkpoint_idempotency;

  if found then
    if v_existing.project_id is distinct from v_project_id
       or v_existing.session_id is distinct from v_session_id
       or v_existing.event_id <> v_event_id then
      raise exception 'hook closeout checkpoint idempotency collision'
        using errcode = '23505';
    end if;
    return pg_catalog.jsonb_set(v_existing.result, '{replayed}', 'true'::jsonb, false);
  end if;

  select prior.*
    into v_receipt
  from public.tool_call_receipts prior
  where prior.workspace_id = v_workspace_id
    and prior.project_id is not distinct from v_project_id
    and prior.actor_id = v_actor_id
    and prior.session_id is not distinct from v_session_id
    and prior.idempotency_key = p_checkpoint_idempotency
  limit 1;

  if not found then
    select appended.*
      into v_receipt
    from public.append_tool_call_receipt_atomic(
      (p_receipt ->> 'id')::uuid,
      v_workspace_id,
      v_project_id,
      (p_receipt ->> 'owner_id')::uuid,
      (p_receipt ->> 'scope')::public.resource_scope,
      v_actor_id,
      v_session_id,
      (p_receipt ->> 'approval_id')::uuid,
      p_receipt ->> 'tool_name',
      (p_receipt ->> 'risk')::public.risk_level,
      p_receipt ->> 'input_hash',
      p_receipt ->> 'output_hash',
      (p_receipt ->> 'status')::public.receipt_status,
      p_checkpoint_idempotency,
      p_receipt ->> 'request_hash',
      p_receipt -> 'safe_summary',
      coalesce(p_receipt -> 'metadata', '{}'::jsonb),
      (p_receipt ->> 'started_at')::timestamptz,
      (p_receipt ->> 'completed_at')::timestamptz,
      p_receipt_hash_fields
    ) appended;
  end if;

  insert into public.skill_usage_records
  select incoming.*
  from pg_catalog.jsonb_array_elements(p_skill_usage) item
  cross join lateral pg_catalog.jsonb_populate_record(null::public.skill_usage_records, item.value) incoming
  on conflict (workspace_id, skill_id) do update set
    project_id = excluded.project_id,
    owner_id = excluded.owner_id,
    scope = excluded.scope,
    name = excluded.name,
    origin = excluded.origin,
    lifecycle_state = excluded.lifecycle_state,
    agent_created = excluded.agent_created,
    pinned = excluded.pinned,
    view_count = excluded.view_count,
    use_count = excluded.use_count,
    patch_count = excluded.patch_count,
    outcomes = excluded.outcomes,
    last_outcome_at = excluded.last_outcome_at,
    updated_at = excluded.updated_at,
    last_viewed_at = excluded.last_viewed_at,
    last_used_at = excluded.last_used_at,
    last_patched_at = excluded.last_patched_at,
    archived_at = excluded.archived_at,
    metadata = excluded.metadata;

  insert into public.skill_outcome_events
  select incoming.*
  from pg_catalog.jsonb_array_elements(p_skill_outcome_events) item
  cross join lateral pg_catalog.jsonb_populate_record(null::public.skill_outcome_events, item.value) incoming
  on conflict do nothing;

  insert into public.skill_attribution_events
  select incoming.*
  from pg_catalog.jsonb_array_elements(p_skill_attribution_events) item
  cross join lateral pg_catalog.jsonb_populate_record(null::public.skill_attribution_events, item.value) incoming
  on conflict do nothing;

  insert into public.skill_forge_clusters
  select incoming.*
  from pg_catalog.jsonb_array_elements(p_skill_forge_clusters) item
  cross join lateral pg_catalog.jsonb_populate_record(null::public.skill_forge_clusters, item.value) incoming
  on conflict (id) do update set
    project_id = excluded.project_id,
    owner_id = excluded.owner_id,
    scope = excluded.scope,
    workflow_fingerprint = excluded.workflow_fingerprint,
    correction_hash = excluded.correction_hash,
    observation_ids = excluded.observation_ids,
    observation_count = excluded.observation_count,
    session_count = excluded.session_count,
    actor_ids = excluded.actor_ids,
    signal_kinds = excluded.signal_kinds,
    centroid_embedding = excluded.centroid_embedding,
    recommended_action = excluded.recommended_action,
    recommended_skill_id = excluded.recommended_skill_id,
    confidence = excluded.confidence,
    revision = excluded.revision,
    metadata = excluded.metadata,
    updated_at = excluded.updated_at;

  insert into public.forge_action_events
  select incoming.*
  from pg_catalog.jsonb_array_elements(p_forge_action_events) item
  cross join lateral pg_catalog.jsonb_populate_record(null::public.forge_action_events, item.value) incoming
  on conflict (workspace_id, decision_key) do nothing;

  insert into public.hook_events
  select incoming.*
  from pg_catalog.jsonb_populate_record(null::public.hook_events, p_hook_event) incoming
  on conflict (id) do update set
    workspace_id = excluded.workspace_id,
    project_id = excluded.project_id,
    owner_id = excluded.owner_id,
    scope = excluded.scope,
    actor_id = excluded.actor_id,
    surface = excluded.surface,
    session_id = excluded.session_id,
    event_name = excluded.event_name,
    tool_name = excluded.tool_name,
    decision = excluded.decision,
    reason = excluded.reason,
    receipt_id = excluded.receipt_id,
    approval_id = excluded.approval_id,
    payload_hash = excluded.payload_hash,
    metadata = excluded.metadata,
    created_at = excluded.created_at
  returning * into v_hook_event;

  v_result := pg_catalog.jsonb_build_object(
    'version', 'hook-closeout-atomic.v2',
    'checkpointIdempotency', p_checkpoint_idempotency,
    'replayed', false,
    'receipt', pg_catalog.to_jsonb(v_receipt),
    'hookEventId', v_hook_event.id,
    'counts', pg_catalog.jsonb_build_object(
      'skillUsage', pg_catalog.jsonb_array_length(p_skill_usage),
      'skillOutcomeEvents', pg_catalog.jsonb_array_length(p_skill_outcome_events),
      'skillAttributionEvents', pg_catalog.jsonb_array_length(p_skill_attribution_events),
      'skillForgeClusters', pg_catalog.jsonb_array_length(p_skill_forge_clusters),
      'forgeActionEvents', pg_catalog.jsonb_array_length(p_forge_action_events)
    )
  );

  insert into public.hook_closeout_checkpoints (
    workspace_id,
    project_id,
    session_id,
    event_id,
    checkpoint_idempotency,
    receipt_id,
    hook_event_id,
    result
  ) values (
    v_workspace_id,
    v_project_id,
    v_session_id,
    v_event_id,
    p_checkpoint_idempotency,
    v_receipt.id,
    v_hook_event.id,
    v_result
  );

  return v_result;
end;
$$;
  $definition$;
  execute $stmt0$
revoke execute on function public.append_hook_closeout_atomic(text, jsonb, jsonb, jsonb, jsonb, jsonb, jsonb, jsonb, jsonb)
  from public, anon, authenticated;
  $stmt0$;
  execute $stmt1$
grant execute on function public.append_hook_closeout_atomic(text, jsonb, jsonb, jsonb, jsonb, jsonb, jsonb, jsonb, jsonb)
  to service_role;
  $stmt1$;
  execute $stmt2$
comment on function public.append_hook_closeout_atomic(text, jsonb, jsonb, jsonb, jsonb, jsonb, jsonb, jsonb, jsonb) is
  'Service-role Stop closeout append. Persists the final receipt, skill records, Forge action, and hook event in one idempotent transaction.';
  $stmt2$;
end;
$migration$;

-- Bounded session attribution for Stop eligibility. Each family reads at most cap + 1 rows; the
-- extra row proves truncation without hydrating the workspace history.
do $migration$
begin
  execute $definition$
create or replace function public.read_hook_closeout_state_bounded(
  p_workspace_id uuid,
  p_session_id uuid,
  p_cap integer default 64
)
returns jsonb
language plpgsql
stable
security invoker
set search_path = ''
as $$
declare
  v_cap integer := least(256, greatest(1, coalesce(p_cap, 64)));
  v_hook_rows jsonb;
  v_observation_rows jsonb;
  v_receipt_rows jsonb;
  v_complete boolean;
begin
  select coalesce(pg_catalog.jsonb_agg(pg_catalog.to_jsonb(rows_) order by rows_.created_at desc, rows_.id desc), '[]'::jsonb)
    into v_hook_rows
  from (
    select hook.*
    from public.hook_events hook
    where hook.workspace_id = p_workspace_id
      and hook.session_id = p_session_id
    order by hook.created_at desc, hook.id desc
    limit v_cap + 1
  ) rows_;

  select coalesce(pg_catalog.jsonb_agg(pg_catalog.to_jsonb(rows_) order by rows_.created_at desc, rows_.id desc), '[]'::jsonb)
    into v_observation_rows
  from (
    select observation.*
    from public.skill_forge_observations observation
    where observation.workspace_id = p_workspace_id
      and observation.session_id = p_session_id
    order by observation.created_at desc, observation.id desc
    limit v_cap + 1
  ) rows_;

  select coalesce(pg_catalog.jsonb_agg(pg_catalog.to_jsonb(rows_) order by rows_.started_at desc, rows_.id desc), '[]'::jsonb)
    into v_receipt_rows
  from (
    select receipt.*
    from public.tool_call_receipts receipt
    where receipt.workspace_id = p_workspace_id
      and receipt.session_id = p_session_id
    order by receipt.started_at desc, receipt.id desc
    limit v_cap + 1
  ) rows_;

  v_complete := pg_catalog.jsonb_array_length(v_hook_rows) <= v_cap
    and pg_catalog.jsonb_array_length(v_observation_rows) <= v_cap
    and pg_catalog.jsonb_array_length(v_receipt_rows) <= v_cap;

  return pg_catalog.jsonb_build_object(
    'authoritative', true,
    'blockedMarkerPresent', exists (
      select 1 from public.hook_events hook
      where hook.workspace_id = p_workspace_id
        and hook.session_id = p_session_id
        and hook.metadata ->> 'closeoutEnforcement' = 'blocked'
    ),
    'satisfiedMarkerPresent', exists (
      select 1 from public.hook_events hook
      where hook.workspace_id = p_workspace_id
        and hook.session_id = p_session_id
        and hook.metadata ->> 'closeoutEnforcement' = 'satisfied'
    ),
    'ratedOutcomesPresent', exists (
      select 1 from public.skill_outcome_events outcome
      where outcome.workspace_id = p_workspace_id
        and outcome.session_id = p_session_id
    ),
    'testingStageNotePresent', exists (
      select 1 from public.scratchpad_notes note
      where note.workspace_id = p_workspace_id
        and note.session_id = p_session_id
    ),
    'receiptSessionAttribution', pg_catalog.jsonb_build_object(
      'cap', v_cap,
      'complete', v_complete,
      'hookEvents', coalesce((
        select pg_catalog.jsonb_agg(item.value order by item.ordinality)
        from pg_catalog.jsonb_array_elements(v_hook_rows) with ordinality item(value, ordinality)
        where item.ordinality <= v_cap
      ), '[]'::jsonb),
      'skillForgeObservations', coalesce((
        select pg_catalog.jsonb_agg(item.value order by item.ordinality)
        from pg_catalog.jsonb_array_elements(v_observation_rows) with ordinality item(value, ordinality)
        where item.ordinality <= v_cap
      ), '[]'::jsonb),
      'receipts', coalesce((
        select pg_catalog.jsonb_agg(item.value order by item.ordinality)
        from pg_catalog.jsonb_array_elements(v_receipt_rows) with ordinality item(value, ordinality)
        where item.ordinality <= v_cap
      ), '[]'::jsonb)
    )
  );
end;
$$;
  $definition$;
  execute $stmt0$
revoke execute on function public.read_hook_closeout_state_bounded(uuid, uuid, integer)
  from public, anon, authenticated;
  $stmt0$;
  execute $stmt1$
grant execute on function public.read_hook_closeout_state_bounded(uuid, uuid, integer)
  to service_role;
  $stmt1$;
  execute $stmt2$
comment on function public.read_hook_closeout_state_bounded(uuid, uuid, integer) is
  'Service-role bounded Stop read model. Returns closeout signals plus capped session receipt attribution with an explicit completeness flag.';
  $stmt2$;
end;
$migration$;
