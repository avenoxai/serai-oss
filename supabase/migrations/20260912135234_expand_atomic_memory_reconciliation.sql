-- G02 expand: typed atomic memory reconciliation over the existing governed invocation saga.
-- Deploy before code. Direct legacy DML remains until the following cutover migration.

-- Advance only the exact native predecessor schema. IDs, scope, disabled state,
-- risk/approval posture, descriptions, metadata and customized schemas remain untouched.
-- Existing local/JSONL catalogs use the explicit receipt/version-backed
-- `pnpm catalog:reconcile` path, which applies the same fingerprint guard.
--
-- Keep this migration as one top-level statement. The Supabase CLI statement splitter treats any
-- identifier ending in `atomic` as the start of a BEGIN ATOMIC body and stops splitting on `;`, so the
-- transport would send several commands as one prepared statement (SQLSTATE 42601). The DO block
-- executes each original command separately, in order, inside the same transaction.
do $migration$
begin
  execute $stmt_01$
update public.tool_catalog_entries
set input_schema = '{
  "operation":"string",
  "candidate":"object?",
  "priors":"object[]",
  "sourceReceiptIds":"string[]",
  "rationale":"string"
}'::jsonb
where provider = 'native'
  and namespace = 'hub'
  and name = 'hub.record_memory'
  and input_schema = '{
    "namespace":"string",
    "subject":"string",
    "content":"string",
    "confidence":"number?",
    "deleteMemoryId":"string?",
    "reason":"string?"
  }'::jsonb;
$stmt_01$;

  execute $stmt_02$
alter table public.memories
  add column if not exists revision bigint not null default 1,
  add column if not exists valid_until timestamptz,
  add column if not exists source_receipt_ids uuid[] not null default '{}'::uuid[],
  add column if not exists aliases text[] not null default '{}'::text[],
  add column if not exists stable_entity_ref jsonb,
  add column if not exists relation text,
  add column if not exists rationale text,
  add column if not exists tombstone boolean not null default false;
$stmt_02$;

  execute $stmt_03$
alter table public.memories
  drop constraint if exists memories_revision_positive_check,
  add constraint memories_revision_positive_check check (revision > 0),
  drop constraint if exists memories_validity_interval_check,
  add constraint memories_validity_interval_check check (
    valid_at is null or valid_until is null or valid_at < valid_until
  ),
  drop constraint if exists memories_relation_check,
  add constraint memories_relation_check check (
    relation is null or relation in ('equivalent', 'supersedes', 'contradictory', 'unrelated', 'uncertain')
  ),
  drop constraint if exists memories_aliases_bound_check,
  add constraint memories_aliases_bound_check check (cardinality(aliases) <= 32),
  drop constraint if exists memories_evidence_bound_check,
  add constraint memories_evidence_bound_check check (cardinality(source_receipt_ids) between 0 and 32),
  drop constraint if exists memories_rationale_bound_check,
  add constraint memories_rationale_bound_check check (char_length(rationale) between 1 and 2000);
$stmt_03$;

  execute $stmt_04$
create index if not exists memories_atomic_live_subject_idx
  on public.memories (
    workspace_id,
    coalesce(project_id, '00000000-0000-0000-0000-000000000000'::uuid),
    namespace,
    subject,
    id
  )
  where invalid_at is null;
$stmt_04$;

  execute $stmt_05$
alter table public.tool_invocation_sagas
  add column if not exists input_payload jsonb,
  add column if not exists result_envelope jsonb;
$stmt_05$;

  execute $stmt_06$
alter table public.tool_invocation_sagas
  drop constraint if exists tool_invocation_sagas_state_check,
  add constraint tool_invocation_sagas_state_check check (
    state in ('pending_effect', 'effect_observed', 'no_effect_observed', 'finalized', 'compensated', 'needs_manual')
  );
$stmt_06$;

  execute $stmt_07$
create unique index if not exists tool_invocation_sagas_memory_idempotency_uidx
  on public.tool_invocation_sagas (
    workspace_id,
    coalesce(project_id, '00000000-0000-0000-0000-000000000000'::uuid),
    actor_id,
    coalesce(session_id, '00000000-0000-0000-0000-000000000000'::uuid),
    provider_idempotency_key
  )
  where tool_name = 'hub.record_memory' and provider_idempotency_key is not null;
$stmt_07$;

  execute $stmt_08$
create or replace function public.guard_memory_reconciliation_saga_transition()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if old.tool_name <> 'hub.record_memory' then
    return new;
  end if;

  if (
    new.workspace_id, new.project_id, new.owner_id, new.scope, new.actor_id, new.session_id,
    new.tool_name, new.provider, new.input_hash, new.idempotent, new.final_receipt_id,
    new.approval_id, new.provider_idempotency_key, new.input_payload
  ) is distinct from (
    old.workspace_id, old.project_id, old.owner_id, old.scope, old.actor_id, old.session_id,
    old.tool_name, old.provider, old.input_hash, old.idempotent, old.final_receipt_id,
    old.approval_id, old.provider_idempotency_key, old.input_payload
  ) then
    raise exception 'memory_reconciliation:state_conflict:trusted saga identity is immutable'
      using errcode = '40001';
  end if;

  if old.result_envelope is not null then
    new.result_envelope := old.result_envelope;
  end if;
  if old.output_hash is not null then
    new.output_hash := old.output_hash;
  end if;

  if (old.state = 'effect_observed' and new.state not in ('effect_observed', 'finalized'))
     or (old.state = 'no_effect_observed' and new.state not in ('no_effect_observed', 'finalized', 'compensated'))
     or (old.state = 'finalized' and new.state <> 'finalized')
     or (old.state = 'compensated' and new.state <> 'compensated')
     or (old.state = 'needs_manual' and new.state <> 'needs_manual') then
    raise exception 'memory_reconciliation:state_conflict:observed saga state is sticky'
      using errcode = '40001';
  end if;

  return new;
end;
$$;
$stmt_08$;

  execute $stmt_09$
revoke all on function public.guard_memory_reconciliation_saga_transition()
  from public, anon, authenticated, service_role;
$stmt_09$;

  execute $stmt_10$
drop trigger if exists tool_invocation_sagas_memory_sticky_guard on public.tool_invocation_sagas;
$stmt_10$;

  execute $stmt_11$
create trigger tool_invocation_sagas_memory_sticky_guard
before update on public.tool_invocation_sagas
for each row execute function public.guard_memory_reconciliation_saga_transition();
$stmt_11$;

  execute $stmt_12$
create or replace function authz.memory_actor_can_read_audience(
  p_actor_id uuid,
  p_workspace_id uuid,
  p_project_id uuid,
  p_audience text,
  p_seat_owner_id uuid,
  p_crew_id uuid,
  p_audience_project_id uuid,
  p_max_audience text
)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  with actor as (
    select a.owner_id
    from public.agent_identities a
    where a.id = p_actor_id and a.workspace_id = p_workspace_id
  ),
  membership as (
    select case
      when exists (
        select 1 from public.workspaces w
        join actor on actor.owner_id = w.owner_id
        where w.id = p_workspace_id
      ) then 'owner'
      else (
        select m.role::text
        from public.workspace_members m
        join actor on actor.owner_id = m.user_id
        where m.workspace_id = p_workspace_id and m.status = 'active'
      )
    end as role,
    (select owner_id from actor) as owner_id
  )
  select coalesce((
    select
      role = 'owner'
      or (p_seat_owner_id is not null and p_seat_owner_id = owner_id)
      or (
        role = 'admin'
        and (p_max_audience is null or p_max_audience = 'workspace-shared')
      )
      or (
        role is not null
        and (
          p_audience = 'workspace-shared'
          or (p_audience = 'project-shared' and p_project_id is not null and p_audience_project_id = p_project_id)
          or (
            p_audience = 'seat-crew'
            and exists (
              select 1 from public.resource_crew_members cm
              where cm.workspace_id = p_workspace_id
                and cm.crew_id = p_crew_id
                and cm.owner_id = membership.owner_id
            )
          )
        )
      )
    from membership
  ), false)
$$;
$stmt_12$;

  execute $stmt_13$
create or replace function authz.memory_actor_can_mutate_prior(
  p_actor_id uuid,
  p_workspace_id uuid,
  p_resource_id text,
  p_audience text,
  p_seat_owner_id uuid,
  p_max_audience text
)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  with actor as (
    select a.owner_id
    from public.agent_identities a
    where a.id = p_actor_id and a.workspace_id = p_workspace_id
  ),
  membership as (
    select case
      when exists (
        select 1 from public.workspaces w
        join actor on actor.owner_id = w.owner_id
        where w.id = p_workspace_id
      ) then 'owner'
      else (
        select m.role::text
        from public.workspace_members m
        join actor on actor.owner_id = m.user_id
        where m.workspace_id = p_workspace_id and m.status = 'active'
      )
    end as role,
    (select owner_id from actor) as owner_id
  )
  select coalesce((
    select
      role = 'owner'
      or (p_seat_owner_id is not null and p_seat_owner_id = owner_id)
      or (role = 'admin' and (p_max_audience is null or p_max_audience = 'workspace-shared'))
      or exists (
        select 1
        from public.resource_share_grants g
        where g.workspace_id = p_workspace_id
          and g.resource_kind = 'memory'
          and g.resource_id = p_resource_id
          and g.grantee_workspace_id = p_workspace_id
          and (g.grantee_owner_id is null or g.grantee_owner_id = membership.owner_id)
          and g.status = 'active'
          and g.revoked_at is null
          and g.expires_at > pg_catalog.now()
          and g.permission = 'write'
          and p_max_audience is null
      )
    from membership
  ), false)
$$;
$stmt_13$;

  execute $stmt_14$
create or replace function authz.memory_audience_contains(
  p_workspace_id uuid,
  p_source_audience text,
  p_source_seat_owner_id uuid,
  p_source_crew_id uuid,
  p_source_project_id uuid,
  p_source_max_audience text,
  p_target_audience text,
  p_target_seat_owner_id uuid,
  p_target_crew_id uuid,
  p_target_project_id uuid
)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select
    (
      p_source_max_audience is null
      or p_source_max_audience = 'workspace-shared'
      or (p_source_max_audience = 'project-shared' and p_target_audience in ('seat-private', 'seat-crew', 'project-shared'))
      or (p_source_max_audience = 'seat-crew' and p_target_audience in ('seat-private', 'seat-crew'))
      or (p_source_max_audience = 'seat-private' and p_target_audience = 'seat-private')
    )
    and case p_source_audience
      when 'workspace-shared' then true
      when 'project-shared' then
        p_source_project_id is not null and p_source_project_id = p_target_project_id
      when 'seat-crew' then
        (p_target_audience = 'seat-crew' and p_source_crew_id is not null and p_source_crew_id = p_target_crew_id)
        or (
          p_target_audience = 'seat-private'
          and p_source_crew_id is not null
          and p_target_seat_owner_id is not null
          and exists (
            select 1 from public.resource_crew_members cm
            where cm.workspace_id = p_workspace_id
              and cm.crew_id = p_source_crew_id
              and cm.owner_id = p_target_seat_owner_id
          )
        )
      when 'seat-private' then
        p_target_audience = 'seat-private'
        and p_source_seat_owner_id is not null
        and p_source_seat_owner_id = p_target_seat_owner_id
      else false
    end
$$;
$stmt_14$;

  execute $stmt_15$
revoke all on function authz.memory_actor_can_read_audience(uuid, uuid, uuid, text, uuid, uuid, uuid, text)
  from public, anon, authenticated, service_role;
$stmt_15$;

  execute $stmt_16$
revoke all on function authz.memory_actor_can_mutate_prior(uuid, uuid, text, text, uuid, text)
  from public, anon, authenticated, service_role;
$stmt_16$;

  execute $stmt_17$
revoke all on function authz.memory_audience_contains(uuid, text, uuid, uuid, uuid, text, text, uuid, uuid, uuid)
  from public, anon, authenticated, service_role;
$stmt_17$;

  execute $stmt_18$
create or replace function public.reconcile_memory_atomic(
  p_saga_id uuid,
  p_proposal jsonb
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_saga public.tool_invocation_sagas%rowtype;
  v_actor public.agent_identities%rowtype;
  v_prior public.memories%rowtype;
  v_first_prior public.memories%rowtype;
  v_receipt public.tool_call_receipts%rowtype;
  v_marking public.resource_scope_bindings%rowtype;
  v_first_marking public.resource_scope_bindings%rowtype;
  v_op text;
  v_rationale text;
  v_candidate jsonb;
  v_priors jsonb;
  v_evidence jsonb;
  v_prior_spec jsonb;
  v_receipt_id uuid;
  v_first_prior_id uuid;
  v_source_audience text;
  v_source_owner uuid;
  v_source_crew uuid;
  v_source_project uuid;
  v_source_max text;
  v_target_audience text;
  v_target_owner uuid;
  v_target_crew uuid;
  v_target_project uuid;
  v_target_max text;
  v_expected_revision bigint;
  v_conflicts jsonb := '[]'::jsonb;
  v_retired jsonb := '[]'::jsonb;
  v_new_id uuid;
  v_marking_id uuid;
  v_now timestamptz := pg_catalog.clock_timestamp();
  v_valid_at timestamptz;
  v_valid_until timestamptz;
  v_source_receipt_ids uuid[];
  v_aliases text[];
  v_supersedes uuid[];
  v_relation text;
  v_memory_json jsonb;
  v_marking_json jsonb;
  v_result jsonb;
  v_role text;
begin
  if auth.role() is distinct from 'service_role' then
    raise exception 'memory_reconciliation:identity_mismatch:service role required' using errcode = '42501';
  end if;
  if p_saga_id is null or pg_catalog.jsonb_typeof(p_proposal) is distinct from 'object' then
    raise exception 'memory_reconciliation:invalid_proposal:object proposal and saga id required' using errcode = '22023';
  end if;

  select * into v_saga
  from public.tool_invocation_sagas
  where id = p_saga_id;
  if v_saga.id is null then
    raise exception 'memory_reconciliation:identity_mismatch:saga not found' using errcode = '42501';
  end if;

  perform pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtext(v_saga.workspace_id::text || ':' || coalesce(v_saga.project_id::text, 'global')),
    pg_catalog.hashtext(v_saga.actor_id::text || ':' || coalesce(v_saga.session_id::text, 'sessionless'))
  );
  select * into v_saga
  from public.tool_invocation_sagas
  where id = p_saga_id
  for update;

  if v_saga.tool_name <> 'hub.record_memory'
     or v_saga.final_receipt_id is null
     or v_saga.provider_idempotency_key is null
     or v_saga.input_hash is null
     or v_saga.input_payload is distinct from p_proposal then
    raise exception 'memory_reconciliation:identity_mismatch:proposal does not match trusted saga payload' using errcode = '42501';
  end if;
  if v_saga.result_envelope is not null then
    if v_saga.result_envelope ->> 'proposalHash' is distinct from v_saga.input_hash then
      raise exception 'memory_reconciliation:idempotency_conflict:stored proposal hash differs' using errcode = '22023';
    end if;
    return pg_catalog.jsonb_set(v_saga.result_envelope -> 'result', '{idempotent}', 'true'::jsonb, true);
  end if;
  if v_saga.state <> 'pending_effect' then
    raise exception 'memory_reconciliation:identity_mismatch:saga is not pending' using errcode = '42501';
  end if;

  select * into v_actor
  from public.agent_identities
  where id = v_saga.actor_id and workspace_id = v_saga.workspace_id;
  if v_actor.id is null
     or (v_actor.project_id is not null and v_actor.project_id is distinct from v_saga.project_id)
     or (v_saga.project_id is null and v_actor.scope <> 'global') then
    raise exception 'memory_reconciliation:identity_mismatch:actor scope mismatch' using errcode = '42501';
  end if;
  select case
    when exists (select 1 from public.workspaces w where w.id = v_saga.workspace_id and w.owner_id = v_actor.owner_id)
      then 'owner'
    else (
      select m.role::text from public.workspace_members m
      where m.workspace_id = v_saga.workspace_id
        and m.user_id = v_actor.owner_id
        and m.status = 'active'
    )
  end into v_role;
  if v_role is null then
    raise exception 'memory_reconciliation:identity_mismatch:actor has no active workspace role' using errcode = '42501';
  end if;

  v_op := pg_catalog.upper(coalesce(p_proposal ->> 'operation', ''));
  v_rationale := p_proposal ->> 'rationale';
  v_candidate := p_proposal -> 'candidate';
  v_priors := coalesce(p_proposal -> 'priors', '[]'::jsonb);
  v_evidence := coalesce(p_proposal -> 'sourceReceiptIds', '[]'::jsonb);
  if v_op not in ('ADD', 'UPDATE', 'DELETE', 'NOOP')
     or v_rationale is null or pg_catalog.char_length(v_rationale) not between 1 and 2000
     or pg_catalog.jsonb_typeof(v_priors) <> 'array'
     or pg_catalog.jsonb_array_length(v_priors) > 32
     or pg_catalog.jsonb_typeof(v_evidence) <> 'array'
     or pg_catalog.jsonb_array_length(v_evidence) not between 1 and 32
     or ((v_op in ('ADD', 'UPDATE')) is distinct from (v_candidate is not null))
     or (v_op in ('UPDATE', 'DELETE') and pg_catalog.jsonb_array_length(v_priors) = 0) then
    raise exception 'memory_reconciliation:invalid_proposal:operation shape or bounds invalid' using errcode = '22023';
  end if;
  if (select pg_catalog.count(*) from pg_catalog.jsonb_array_elements(v_priors)) is distinct from
     (select pg_catalog.count(distinct item.value ->> 'id') from pg_catalog.jsonb_array_elements(v_priors) item)
     or (select pg_catalog.count(*) from pg_catalog.jsonb_array_elements_text(v_evidence)) is distinct from
        (select pg_catalog.count(distinct value) from pg_catalog.jsonb_array_elements_text(v_evidence)) then
    raise exception 'memory_reconciliation:invalid_proposal:duplicate prior or evidence id' using errcode = '22023';
  end if;

  if v_candidate is not null then
    if pg_catalog.jsonb_typeof(v_candidate) <> 'object'
       or not (v_candidate ?& array['namespace','subject','content','source','confidence','audience'])
       or pg_catalog.jsonb_typeof(v_candidate -> 'audience') <> 'object'
       or coalesce(v_candidate ->> 'namespace', '') = ''
       or coalesce(v_candidate ->> 'subject', '') = ''
       or coalesce(v_candidate ->> 'content', '') = ''
       or coalesce(v_candidate ->> 'source', '') not in ('agent', 'document', 'human', 'integration')
       or (v_candidate ->> 'confidence')::numeric not between 0 and 1
       or pg_catalog.jsonb_array_length(coalesce(v_candidate -> 'aliases', '[]'::jsonb)) > 32 then
      raise exception 'memory_reconciliation:invalid_proposal:candidate fields invalid' using errcode = '22023';
    end if;
    v_valid_at := (v_candidate -> 'validity' ->> 'validAt')::timestamptz;
    v_valid_until := (v_candidate -> 'validity' ->> 'validUntil')::timestamptz;
    if v_valid_at is not null and v_valid_until is not null and v_valid_at >= v_valid_until then
      raise exception 'memory_reconciliation:temporal_mismatch:validAt must precede validUntil' using errcode = '22023';
    end if;
    v_target_audience := v_candidate -> 'audience' ->> 'audience';
    v_target_owner := (v_candidate -> 'audience' ->> 'seatOwnerId')::uuid;
    v_target_crew := (v_candidate -> 'audience' ->> 'crewId')::uuid;
    v_target_max := v_candidate -> 'audience' ->> 'maxAudience';
    v_target_project := v_saga.project_id;
  elsif v_op = 'NOOP' then
    v_target_audience := 'seat-private';
    v_target_owner := v_actor.owner_id;
    v_target_project := v_saga.project_id;
  else
    select (value ->> 'id')::uuid into v_first_prior_id
    from pg_catalog.jsonb_array_elements(v_priors)
    order by (value ->> 'id')::uuid
    limit 1;
    select b.* into v_first_marking
    from pg_catalog.jsonb_array_elements(v_priors) spec
    join public.resource_scope_bindings b
      on b.workspace_id = v_saga.workspace_id
     and b.resource_kind = 'memory'
     and b.resource_id = spec.value ->> 'id'
    order by (spec.value ->> 'id')::uuid
    limit 1;
    if v_first_marking.id is null then
      raise exception 'memory_reconciliation:prior_audience_unknown:delete prior has no marking' using errcode = '42501';
    end if;
    v_target_audience := v_first_marking.audience;
    v_target_owner := v_first_marking.seat_owner_id;
    v_target_crew := v_first_marking.crew_id;
    v_target_project := v_first_marking.project_id;
    v_target_max := v_first_marking.max_audience;
  end if;

  if v_target_audience is null
     or v_target_audience not in ('seat-private', 'seat-crew', 'project-shared', 'workspace-shared')
     or (v_target_audience = 'seat-private' and v_target_owner is null)
     or (v_target_audience = 'seat-crew' and v_target_crew is null)
     or (v_target_audience = 'project-shared' and v_saga.project_id is null)
     or (v_target_max is not null and (
       (v_target_max = 'seat-private' and v_target_audience <> 'seat-private')
       or (v_target_max = 'seat-crew' and v_target_audience not in ('seat-private', 'seat-crew'))
       or (v_target_max = 'project-shared' and v_target_audience = 'workspace-shared')
     )) then
    raise exception 'memory_reconciliation:audience_intersection_empty:target audience invalid' using errcode = '42501';
  end if;
  if v_target_audience = 'seat-private' and v_target_owner <> v_actor.owner_id and v_role not in ('owner', 'admin') then
    raise exception 'memory_reconciliation:audience_intersection_empty:private target owner not authorized' using errcode = '42501';
  end if;

  select pg_catalog.array_agg(value::uuid order by value::uuid)
    into v_source_receipt_ids
  from pg_catalog.jsonb_array_elements_text(v_evidence);

  foreach v_receipt_id in array v_source_receipt_ids loop
    select * into v_receipt
    from public.tool_call_receipts
    where id = v_receipt_id
    for update;
    if v_receipt.id is null then
      raise exception 'memory_reconciliation:source_receipt_not_found:evidence missing' using errcode = '42501';
    end if;
    if v_receipt.workspace_id <> v_saga.workspace_id
       or (v_saga.project_id is null and v_receipt.project_id is not null)
       or (v_saga.project_id is not null and v_receipt.project_id is not null and v_receipt.project_id <> v_saga.project_id) then
      raise exception 'memory_reconciliation:source_receipt_scope_mismatch:evidence scope mismatch' using errcode = '42501';
    end if;
    if v_receipt.status in ('blocked', 'failed') then
      raise exception 'memory_reconciliation:source_receipt_not_eligible:evidence status rejected' using errcode = '42501';
    end if;
    select * into v_marking from public.resource_scope_bindings
    where workspace_id = v_saga.workspace_id and resource_kind = 'receipt' and resource_id = v_receipt.id::text
    for update;
    v_source_audience := coalesce(v_marking.audience, case when v_receipt.project_id is null then 'workspace-shared' else 'project-shared' end);
    v_source_owner := v_marking.seat_owner_id;
    v_source_crew := v_marking.crew_id;
    v_source_project := coalesce(v_marking.project_id, v_receipt.project_id);
    v_source_max := v_marking.max_audience;
    if not authz.memory_actor_can_read_audience(
      v_saga.actor_id, v_saga.workspace_id, v_saga.project_id, v_source_audience,
      v_source_owner, v_source_crew, v_source_project, v_source_max
    ) then
      raise exception 'memory_reconciliation:source_receipt_not_readable:evidence hidden' using errcode = '42501';
    end if;
    if not authz.memory_audience_contains(
      v_saga.workspace_id, v_source_audience, v_source_owner, v_source_crew, v_source_project, v_source_max,
      v_target_audience, v_target_owner, v_target_crew, v_target_project
    ) then
      raise exception 'memory_reconciliation:audience_intersection_empty:evidence audience excludes target' using errcode = '42501';
    end if;
  end loop;

  for v_prior_spec in
    select value from pg_catalog.jsonb_array_elements(v_priors)
    order by (value ->> 'id')::uuid
  loop
    if not (v_prior_spec ?& array['id','expectedRevision','relation'])
       or coalesce(v_prior_spec ->> 'relation', '') not in
       ('equivalent', 'supersedes', 'contradictory', 'unrelated', 'uncertain')
       or (v_prior_spec ->> 'expectedRevision')::bigint < 1
       or (v_op in ('UPDATE', 'DELETE') and v_prior_spec ->> 'relation' not in ('equivalent', 'supersedes'))
       or (v_op = 'DELETE' and v_prior_spec ->> 'relation' <> 'supersedes')
       or (v_op = 'ADD' and v_prior_spec ->> 'relation' in ('equivalent', 'supersedes')) then
      raise exception 'memory_reconciliation:invalid_proposal:prior relation invalid' using errcode = '22023';
    end if;
    select * into v_prior
    from public.memories
    where id = (v_prior_spec ->> 'id')::uuid
    for update;
    if v_prior.id is null then
      raise exception 'memory_reconciliation:prior_not_found:prior missing' using errcode = '42501';
    end if;
    if v_prior.workspace_id <> v_saga.workspace_id or v_prior.project_id is distinct from v_saga.project_id then
      raise exception 'memory_reconciliation:prior_scope_mismatch:prior outside scope' using errcode = '42501';
    end if;
    select * into v_marking from public.resource_scope_bindings
    where workspace_id = v_saga.workspace_id and resource_kind = 'memory' and resource_id = v_prior.id::text
    for update;
    if v_marking.id is null then
      raise exception 'memory_reconciliation:prior_audience_unknown:prior marking missing' using errcode = '42501';
    end if;
    if v_prior.id = v_first_prior_id then
      v_first_prior := v_prior;
      if (v_marking.audience, v_marking.seat_owner_id, v_marking.crew_id, v_marking.project_id, v_marking.max_audience)
         is distinct from
         (v_target_audience, v_target_owner, v_target_crew, v_target_project, v_target_max) then
        raise exception 'memory_reconciliation:stale_revision:delete audience changed during validation' using errcode = '40001';
      end if;
    end if;
    if not authz.memory_actor_can_read_audience(
      v_saga.actor_id, v_saga.workspace_id, v_saga.project_id, v_marking.audience,
      v_marking.seat_owner_id, v_marking.crew_id, v_marking.project_id, v_marking.max_audience
    ) then
      raise exception 'memory_reconciliation:prior_not_readable:prior hidden' using errcode = '42501';
    end if;
    if not authz.memory_actor_can_mutate_prior(
      v_saga.actor_id, v_saga.workspace_id, v_prior.id::text, v_marking.audience,
      v_marking.seat_owner_id, v_marking.max_audience
    ) then
      raise exception 'memory_reconciliation:prior_not_mutable:prior immutable for actor' using errcode = '42501';
    end if;
    if not authz.memory_audience_contains(
      v_saga.workspace_id, v_marking.audience, v_marking.seat_owner_id, v_marking.crew_id,
      v_marking.project_id, v_marking.max_audience,
      v_target_audience, v_target_owner, v_target_crew, v_target_project
    ) then
      raise exception 'memory_reconciliation:audience_intersection_empty:prior audience excludes target' using errcode = '42501';
    end if;
    v_expected_revision := (v_prior_spec ->> 'expectedRevision')::bigint;
    if v_prior.revision <> v_expected_revision or v_prior.invalid_at is not null then
      v_conflicts := v_conflicts || pg_catalog.jsonb_build_array(pg_catalog.jsonb_build_object(
        'id', v_prior.id::text,
        'expectedRevision', v_expected_revision,
        'actualRevision', v_prior.revision
      ));
    end if;
    if v_op = 'UPDATE' and not (
      coalesce(v_prior.valid_at, '-infinity'::timestamptz) < coalesce(v_valid_until, 'infinity'::timestamptz)
      and coalesce(v_valid_at, '-infinity'::timestamptz) < coalesce(v_prior.valid_until, 'infinity'::timestamptz)
    ) then
      raise exception 'memory_reconciliation:temporal_mismatch:prior interval is disjoint' using errcode = '22023';
    end if;
  end loop;

  if pg_catalog.jsonb_array_length(v_conflicts) > 0 then
    v_result := pg_catalog.jsonb_build_object(
      'status', 'stale',
      'code', 'stale_revision',
      'conflicts', v_conflicts,
      'sagaId', v_saga.id::text,
      'idempotent', false
    );
    update public.tool_invocation_sagas
      set state = 'no_effect_observed',
          result_envelope = pg_catalog.jsonb_build_object(
            'proposalHash', v_saga.input_hash,
            'disposition', 'stale',
            'result', v_result
          ),
          updated_at = v_now
      where id = v_saga.id;
    return v_result;
  end if;

  if v_op = 'NOOP' then
    v_result := pg_catalog.jsonb_build_object(
      'status', 'noop',
      'operation', 'NOOP',
      'observed', v_priors,
      'sagaId', v_saga.id::text,
      'idempotent', false
    );
    update public.tool_invocation_sagas
      set state = 'no_effect_observed',
          result_envelope = pg_catalog.jsonb_build_object(
            'proposalHash', v_saga.input_hash,
            'disposition', 'accepted_noop',
            'result', v_result
          ),
          updated_at = v_now
      where id = v_saga.id;
    return v_result;
  end if;

  v_new_id := extensions.gen_random_uuid();
  v_marking_id := extensions.gen_random_uuid();
  select pg_catalog.array_agg((value ->> 'id')::uuid order by (value ->> 'id')::uuid)
    into v_supersedes
  from pg_catalog.jsonb_array_elements(v_priors);
  select value ->> 'relation' into v_relation
  from pg_catalog.jsonb_array_elements(v_priors)
  order by (value ->> 'id')::uuid
  limit 1;
  select coalesce(pg_catalog.array_agg(value order by value), '{}'::text[])
    into v_aliases
  from pg_catalog.jsonb_array_elements_text(coalesce(v_candidate -> 'aliases', '[]'::jsonb));

  insert into public.memories (
    id, workspace_id, project_id, owner_id, scope, namespace, subject, content, source,
    confidence, valid_at, valid_until, invalid_at, supersedes, revision, source_receipt_ids,
    aliases, stable_entity_ref, relation, rationale, tombstone, metadata, created_at
  ) values (
    v_new_id, v_saga.workspace_id, v_saga.project_id, v_actor.owner_id, v_saga.scope,
    case when v_op = 'DELETE' then v_first_prior.namespace else v_candidate ->> 'namespace' end,
    case when v_op = 'DELETE' then v_first_prior.subject else v_candidate ->> 'subject' end,
    case when v_op = 'DELETE'
      then 'Memory ' || pg_catalog.array_to_string(v_supersedes, ', ') || ' deleted.'
      else v_candidate ->> 'content'
    end,
    case when v_op = 'DELETE' then 'agent' else v_candidate ->> 'source' end,
    case when v_op = 'DELETE' then v_first_prior.confidence else (v_candidate ->> 'confidence')::numeric end,
    case when v_op = 'DELETE' then null else v_valid_at end,
    case when v_op = 'DELETE' then null else v_valid_until end,
    case when v_op = 'DELETE' then v_now else null end,
    v_supersedes,
    1,
    v_source_receipt_ids,
    v_aliases,
    case when v_op = 'DELETE' then null else v_candidate -> 'stableEntityRef' end,
    v_relation,
    v_rationale,
    v_op = 'DELETE',
    '{}'::jsonb,
    v_now
  );

  insert into public.resource_scope_bindings (
    id, workspace_id, resource_kind, resource_id, audience, max_audience,
    seat_owner_id, crew_id, project_id, created_by, created_at, updated_at
  ) values (
    v_marking_id, v_saga.workspace_id, 'memory', v_new_id::text, v_target_audience, v_target_max,
    v_target_owner, v_target_crew, v_target_project, v_actor.owner_id, v_now, v_now
  );

  for v_prior_spec in
    select value from pg_catalog.jsonb_array_elements(v_priors)
    order by (value ->> 'id')::uuid
  loop
    update public.memories
      set invalid_at = v_now, revision = revision + 1
      where id = (v_prior_spec ->> 'id')::uuid
        and revision = (v_prior_spec ->> 'expectedRevision')::bigint
        and invalid_at is null
      returning revision into v_expected_revision;
    if not found then
      raise exception 'memory_reconciliation:stale_revision:prior changed during commit' using errcode = '40001';
    end if;
    v_retired := v_retired || pg_catalog.jsonb_build_array(pg_catalog.jsonb_build_object(
      'id', v_prior_spec ->> 'id',
      'revision', v_expected_revision
    ));
  end loop;

  v_memory_json := pg_catalog.jsonb_strip_nulls(pg_catalog.jsonb_build_object(
    'id', v_new_id::text,
    'workspaceId', v_saga.workspace_id::text,
    'projectId', v_saga.project_id::text,
    'scope', v_saga.scope::text,
    'namespace', case when v_op = 'DELETE' then v_first_prior.namespace else v_candidate ->> 'namespace' end,
    'subject', case when v_op = 'DELETE' then v_first_prior.subject else v_candidate ->> 'subject' end,
    'content', case when v_op = 'DELETE'
      then 'Memory ' || pg_catalog.array_to_string(v_supersedes, ', ') || ' deleted.'
      else v_candidate ->> 'content'
    end,
    'source', case when v_op = 'DELETE' then 'agent' else v_candidate ->> 'source' end,
    'confidence', case when v_op = 'DELETE' then v_first_prior.confidence else (v_candidate ->> 'confidence')::numeric end,
    'validAt', case when v_op = 'DELETE' then null else v_valid_at end,
    'validUntil', case when v_op = 'DELETE' then null else v_valid_until end,
    'invalidAt', case when v_op = 'DELETE' then v_now else null end,
    'supersedes', to_jsonb(coalesce(v_supersedes, '{}'::uuid[])),
    'revision', 1,
    'sourceReceiptIds', to_jsonb(v_source_receipt_ids),
    'aliases', to_jsonb(v_aliases),
    'stableEntityRef', case when v_op = 'DELETE' then null else v_candidate -> 'stableEntityRef' end,
    'relation', v_relation,
    'rationale', v_rationale,
    'tombstone', v_op = 'DELETE',
    'createdAt', v_now
  ));
  v_marking_json := pg_catalog.jsonb_strip_nulls(pg_catalog.jsonb_build_object(
    'id', v_marking_id::text,
    'workspaceId', v_saga.workspace_id::text,
    'resourceKind', 'memory',
    'resourceId', v_new_id::text,
    'audience', v_target_audience,
    'maxAudience', v_target_max,
    'seatOwnerId', v_target_owner::text,
    'crewId', v_target_crew::text,
    'projectId', v_target_project::text,
    'createdBy', v_actor.owner_id::text,
    'createdAt', v_now,
    'updatedAt', v_now
  ));
  v_result := pg_catalog.jsonb_build_object(
    'status', 'applied',
    'operation', v_op,
    'memory', v_memory_json,
    'retired', v_retired,
    'marking', v_marking_json,
    'sagaId', v_saga.id::text,
    'idempotent', false
  );
  update public.tool_invocation_sagas
    set state = 'effect_observed',
        output_hash = pg_catalog.encode(
          extensions.digest(pg_catalog.convert_to(v_result::text, 'UTF8'), 'sha256'),
          'hex'
        ),
        result_envelope = pg_catalog.jsonb_build_object(
          'proposalHash', v_saga.input_hash,
          'disposition', 'effect_applied',
          'result', v_result
        ),
        updated_at = v_now
    where id = v_saga.id;
  return v_result;
exception
  when invalid_text_representation or numeric_value_out_of_range or datetime_field_overflow then
    raise exception 'memory_reconciliation:invalid_proposal:typed field is malformed' using errcode = '22023';
end;
$$;
$stmt_18$;

  execute $stmt_19$
revoke all on function public.reconcile_memory_atomic(uuid, jsonb)
  from public, anon, authenticated;
$stmt_19$;

  execute $stmt_20$
grant execute on function public.reconcile_memory_atomic(uuid, jsonb)
  to service_role;
$stmt_20$;

  execute $stmt_21$
comment on function public.reconcile_memory_atomic(uuid, jsonb) is
  'G02 service-role entry. Uses the persisted invocation saga for self-authorization and atomically commits memory, retirement, marking, and observed saga outcome.';
$stmt_21$;
end;
$migration$;
