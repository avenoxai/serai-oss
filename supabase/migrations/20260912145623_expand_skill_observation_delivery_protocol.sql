-- DB02 preparation: preserve original observation deliveries and expose one atomic writer.
-- This migration does not reinterpret or backfill historical identities/counts.
--
-- Keep this migration as one top-level statement. The Supabase CLI statement splitter treats any
-- identifier ending in `atomic` as the start of a BEGIN ATOMIC body and stops splitting on `;`, so the
-- transport would send several commands as one prepared statement (SQLSTATE 42601). The DO block
-- executes each original command separately, in order, inside the same transaction.
do $migration$
begin
  execute $stmt_01$
alter table public.skill_forge_observations
  add column if not exists session_ref text,
  add column if not exists session_ref_kind text,
  add column if not exists source_observation_id text;
$stmt_01$;

  execute $stmt_02$
alter table public.skill_forge_observations
  drop constraint if exists skill_forge_observations_delivery_identity_check,
  add constraint skill_forge_observations_delivery_identity_check check (
    (source_observation_id is null and session_ref is null and session_ref_kind is null)
    or (
      source_observation_id is not null
      and octet_length(source_observation_id) between 1 and 256
      and (
        (session_ref_kind = 'unknown' and session_ref is null and session_id is null)
        or (session_ref_kind = 'uuid' and session_ref is not null and octet_length(session_ref) between 1 and 512 and session_id is not null)
        or (session_ref_kind = 'opaque' and session_ref is not null and octet_length(session_ref) between 1 and 512 and session_id is not null)
      )
    )
  );
$stmt_02$;

  execute $stmt_03$
create unique index if not exists skill_forge_observations_opaque_identity_idx
  on public.skill_forge_observations (
    workspace_id,
    actor_id,
    session_ref,
    event_name,
    workflow_fingerprint,
    (coalesce(correction_hash, '')),
    (coalesce(project_id, '00000000-0000-0000-0000-000000000000'::uuid))
  )
  where session_ref_kind = 'opaque';
$stmt_03$;

  execute $stmt_04$
create index if not exists skill_forge_observations_unknown_capacity_idx
  on public.skill_forge_observations (workspace_id, actor_id, created_at desc, id)
  where session_ref_kind = 'unknown';
$stmt_04$;

  execute $stmt_05$
create table if not exists public.skill_forge_observation_deliveries (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references public.workspaces(id) on delete restrict,
  project_id uuid references public.projects(id) on delete restrict,
  owner_id uuid not null,
  scope resource_scope not null,
  actor_id uuid not null references public.agent_identities(id) on delete restrict,
  session_id uuid references public.sessions(id) on delete restrict,
  session_ref text,
  session_ref_kind text not null check (session_ref_kind in ('uuid', 'opaque', 'unknown')),
  surface agent_surface not null,
  observation_id uuid not null references public.skill_forge_observations(id) on delete restrict,
  source_observation_id text not null,
  identity_hash text not null check (identity_hash ~ '^[0-9a-f]{64}$'),
  contribution_count integer not null check (contribution_count = 1),
  source_receipt_ids uuid[] not null,
  signal_kinds skill_signal_kind[] not null,
  observed_at timestamptz not null,
  delivery_payload jsonb not null,
  created_at timestamptz not null default now(),
  constraint skill_forge_observation_deliveries_scope_check check (
    (scope = 'global' and project_id is null)
    or (scope = 'project' and project_id is not null)
  ),
  constraint skill_forge_observation_deliveries_session_check check (
    (session_ref_kind = 'unknown' and session_ref is null and session_id is null)
    or (session_ref_kind in ('uuid', 'opaque') and session_ref is not null and octet_length(session_ref) between 1 and 512 and session_id is not null)
  ),
  constraint skill_forge_observation_deliveries_source_check check (
    octet_length(source_observation_id) between 1 and 256
  ),
  unique (workspace_id, actor_id, source_observation_id)
);
$stmt_05$;

  execute $stmt_06$
create index if not exists skill_forge_observation_deliveries_observation_idx
  on public.skill_forge_observation_deliveries (observation_id, created_at, id);
$stmt_06$;

  execute $stmt_07$
alter table public.skill_forge_observation_deliveries enable row level security;
$stmt_07$;

  execute $stmt_08$
drop policy if exists "read skill forge observation deliveries" on public.skill_forge_observation_deliveries;
$stmt_08$;

  execute $stmt_09$
create policy "read skill forge observation deliveries"
  on public.skill_forge_observation_deliveries for select
  using (authz.can_read_workspace(workspace_id));
$stmt_09$;

  execute $stmt_10$
create or replace function public.guard_skill_forge_observation_delivery_immutable()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  if tg_op = 'UPDATE'
     and (pg_catalog.to_jsonb(new) - 'workspace_id' - 'project_id' - 'owner_id')
       = (pg_catalog.to_jsonb(old) - 'workspace_id' - 'project_id' - 'owner_id')
     and pg_catalog.current_setting('serai.allow_version_ledger_rehome', true) = 'on'
     and exists (
       select 1
       from public.agent_enrollments enrollment
       where enrollment.provisional_workspace_id = old.workspace_id
         and enrollment.status = 'pending'
     )
  then
    return new;
  end if;
  raise exception 'skill_forge_observation_deliveries rows are immutable'
    using errcode = '23514';
end;
$$;
$stmt_10$;

  execute $stmt_11$
drop trigger if exists skill_forge_observation_deliveries_update_guard on public.skill_forge_observation_deliveries;
$stmt_11$;

  execute $stmt_12$
create trigger skill_forge_observation_deliveries_update_guard
before update or delete on public.skill_forge_observation_deliveries
for each row execute function public.guard_skill_forge_observation_delivery_immutable();
$stmt_12$;

  execute $stmt_13$
drop trigger if exists skill_forge_observation_deliveries_truncate_guard on public.skill_forge_observation_deliveries;
$stmt_13$;

  execute $stmt_14$
create trigger skill_forge_observation_deliveries_truncate_guard
before truncate on public.skill_forge_observation_deliveries
for each statement execute function public.guard_skill_forge_observation_delivery_immutable();
$stmt_14$;

  execute $stmt_15$
revoke execute on function public.guard_skill_forge_observation_delivery_immutable() from public, anon, authenticated, service_role;
$stmt_15$;

  execute $stmt_16$
-- Claiming a provisional agent must re-home accepted observations and their immutable
-- delivery index together before the holding-pen workspace can be retired. Keep this
-- last-definition-wins registry aligned with the complete local schema.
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
    'forge_action_events',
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
    'skill_forge_observation_deliveries',
    'skill_forge_clusters',
    'skill_forge_feedback',
    'tool_enrichment_feedback',
    'soul_profiles',
    'soul_events',
    'seat_profiles',
    'seat_profile_events',
    'agent_registrations',
    'agent_harness_profiles',
    'hook_closeout_checkpoints',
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
$stmt_16$;

  execute $stmt_17$
-- CREATE OR REPLACE preserves the prior function ACL, but repeat the intended boundary here so
-- this last definition remains reviewable and safe even when applied to a drifted catalog.
revoke execute on function public.agent_enrollment_rehome_tables() from public, anon, authenticated;
$stmt_17$;

  execute $stmt_18$
grant execute on function public.agent_enrollment_rehome_tables() to service_role;
$stmt_18$;

  execute $stmt_19$
-- One canonical encoder for new acceptance, exact replay and refresh. The full
-- row and immutable-ledger cardinality are read by one SQL statement snapshot;
-- clients hash these PostgreSQL jsonb::text bytes rather than recreating the
-- server's key/number serialization in JavaScript.
create or replace function public.skill_forge_observation_projection_envelope(p_observation_id uuid)
returns jsonb
language sql
stable
security definer
set search_path = ''
as $$
  select pg_catalog.jsonb_build_object(
    'projectionCodec', 'postgres-jsonb-text.v1',
    'projectionCanonical', snapshot.canonical_text,
    'projectionDigest', pg_catalog.encode(
      extensions.digest(pg_catalog.convert_to(snapshot.canonical_text, 'UTF8'), 'sha256'),
      'hex'
    ),
    'projectionOrder', pg_catalog.jsonb_build_object(
      'scheme', 'accepted-delivery-cardinality.v1',
      'revision', snapshot.delivery_count
    )
  )
  from (
    select pg_catalog.to_jsonb(observation)::text as canonical_text,
      (
        select pg_catalog.count(*)::text
        from public.skill_forge_observation_deliveries delivery
        where delivery.observation_id = observation.id
      ) as delivery_count
    from public.skill_forge_observations observation
    where observation.id = p_observation_id
  ) snapshot
$$;
$stmt_19$;

  execute $stmt_20$
alter function public.skill_forge_observation_projection_envelope(uuid) owner to postgres;
$stmt_20$;

  execute $stmt_21$
revoke execute on function public.skill_forge_observation_projection_envelope(uuid)
  from public, anon, authenticated;
$stmt_21$;

  execute $stmt_22$
grant execute on function public.skill_forge_observation_projection_envelope(uuid)
  to service_role;
$stmt_22$;

  execute $stmt_23$
create or replace view public.skill_forge_observation_projections
with (security_invoker = true)
as
select observation.id,
  observation.workspace_id,
  observation.project_id,
  observation.created_at,
  public.skill_forge_observation_projection_envelope(observation.id) as projection_envelope
from public.skill_forge_observations observation;
$stmt_23$;

  execute $stmt_24$
revoke all on public.skill_forge_observation_projections from public, anon, authenticated;
$stmt_24$;

  execute $stmt_25$
grant select on public.skill_forge_observation_projections to service_role;
$stmt_25$;

  execute $stmt_26$
-- Ordinary evaluation needs accepted ordering but not the potentially large embedding or
-- canonical envelope. Keep the authoritative full-row digest while projecting only the reader
-- diet over the wire. Explicit aggregation continues to use the full projection view above.
create or replace view public.skill_forge_observation_window_projections
with (security_invoker = true)
as
select observation.id,
  observation.source_observation_id,
  observation.workspace_id,
  observation.project_id,
  observation.owner_id,
  observation.scope,
  observation.actor_id,
  observation.session_id,
  observation.session_ref,
  observation.session_ref_kind,
  observation.surface,
  observation.event_name,
  observation.workflow_fingerprint,
  observation.correction_hash,
  observation.summary,
  observation.signal_kinds,
  observation.source_receipt_ids,
  observation.embedding_provenance,
  observation.mint_input_hash,
  observation.metadata,
  observation.created_at,
  projection.envelope ->> 'projectionCodec' as projection_codec,
  projection.envelope ->> 'projectionDigest' as projection_digest,
  projection.envelope #>> '{projectionOrder,scheme}' as projection_order_scheme,
  projection.envelope #>> '{projectionOrder,revision}' as projection_revision
from public.skill_forge_observations observation
cross join lateral (
  select public.skill_forge_observation_projection_envelope(observation.id) as envelope
) projection;
$stmt_26$;

  execute $stmt_27$
revoke all on public.skill_forge_observation_window_projections from public, anon, authenticated;
$stmt_27$;

  execute $stmt_28$
grant select on public.skill_forge_observation_window_projections to service_role;
$stmt_28$;

  execute $stmt_29$
create or replace function public.merge_skill_forge_observation_atomic(p_request jsonb)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_workspace_id uuid;
  v_project_id uuid;
  v_owner_id uuid;
  v_actor_id uuid;
  v_session_id uuid;
  v_canonical_id uuid;
  v_source_id text;
  v_session_ref text;
  v_session_kind text;
  v_surface public.agent_surface;
  v_event_name text;
  v_fingerprint text;
  v_correction_hash text;
  v_summary text;
  v_scope public.resource_scope;
  v_observed_at timestamptz;
  v_metadata jsonb;
  v_embedding_provenance jsonb;
  v_mint_input_hash text;
  v_receipts uuid[];
  v_signals public.skill_signal_kind[];
  v_embedding public.vector(1536);
  v_identity_payload jsonb;
  v_identity_hash text;
  v_rehomed_identity_hash text;
  v_existing_delivery public.skill_forge_observation_deliveries%rowtype;
  v_canonical public.skill_forge_observations%rowtype;
  v_found boolean := false;
  v_new_canonical boolean := false;
  v_existing_receipts uuid[];
  v_merged_receipts uuid[];
  v_merged_signals public.skill_signal_kind[];
  v_receipt uuid;
  v_signal public.skill_signal_kind;
  v_ceiling integer;
  v_dropped integer := 0;
  v_dropped_before integer := 0;
  v_occurrence numeric;
  v_last_seen timestamptz;
  v_provenance_delta integer := 0;
begin
  if p_request is null or jsonb_typeof(p_request) <> 'object' then
    raise exception 'observation_request_invalid' using errcode = '22023';
  end if;
  if octet_length(pg_catalog.convert_to(p_request::text, 'UTF8')) > 262144 then
    raise exception 'observation_request_too_large' using errcode = '22023';
  end if;
  if p_request->>'version' is distinct from 'skill-forge-observation-delivery.v1' then
    raise exception 'observation_version_unsupported' using errcode = '22023';
  end if;

  begin
    v_workspace_id := (p_request->>'workspace_id')::uuid;
    v_project_id := nullif(p_request->>'project_id', '')::uuid;
    v_owner_id := (p_request->>'owner_id')::uuid;
    v_actor_id := (p_request->>'actor_id')::uuid;
    v_session_id := nullif(p_request->>'session_id', '')::uuid;
    v_canonical_id := (p_request->>'id')::uuid;
    v_scope := (p_request->>'scope')::public.resource_scope;
    v_surface := (p_request->>'surface')::public.agent_surface;
    v_observed_at := (p_request->>'observed_at')::timestamptz;
  exception when others then
    raise exception 'observation_typed_identity_invalid' using errcode = '22023';
  end;

  v_source_id := p_request->>'source_observation_id';
  v_session_ref := p_request->>'session_ref';
  v_session_kind := p_request->>'session_ref_kind';
  v_event_name := p_request->>'event_name';
  v_fingerprint := p_request->>'workflow_fingerprint';
  v_correction_hash := p_request->>'correction_hash';
  v_summary := p_request->>'summary';
  v_metadata := coalesce(p_request->'metadata', '{}'::jsonb);
  v_embedding_provenance := p_request->'embedding_provenance';
  v_mint_input_hash := p_request->>'mint_input_hash';

  if v_source_id is null or octet_length(v_source_id) not between 1 and 256 then
    raise exception 'observation_source_id_invalid' using errcode = '22023';
  end if;
  if v_summary is null or octet_length(v_summary) > 16384 then
    raise exception 'observation_summary_invalid' using errcode = '22023';
  end if;
  if v_fingerprint !~ '^[0-9a-f]{64}$'
    or (v_correction_hash is not null and v_correction_hash !~ '^[0-9a-f]{64}$')
    or (v_mint_input_hash is not null and v_mint_input_hash !~ '^[0-9a-f]{64}$') then
    raise exception 'observation_hash_invalid' using errcode = '22023';
  end if;
  if jsonb_typeof(v_metadata) <> 'object' or octet_length(pg_catalog.convert_to(v_metadata::text, 'UTF8')) > 32768 then
    raise exception 'observation_metadata_invalid' using errcode = '22023';
  end if;
  if v_scope = 'global' and v_project_id is not null or v_scope = 'project' and v_project_id is null then
    raise exception 'observation_scope_invalid' using errcode = '22023';
  end if;
  if v_session_kind not in ('uuid', 'opaque', 'unknown')
    or (v_session_kind = 'unknown' and (v_session_ref is not null or v_session_id is not null))
    or (v_session_kind in ('uuid', 'opaque') and (v_session_ref is null or v_session_id is null or octet_length(v_session_ref) not between 1 and 512)) then
    raise exception 'observation_session_identity_invalid' using errcode = '22023';
  end if;
  if v_session_kind = 'uuid' then
    begin
      if v_session_ref::uuid <> v_session_id then
        raise exception 'observation_session_uuid_mismatch' using errcode = '22023';
      end if;
    exception when invalid_text_representation then
      raise exception 'observation_session_uuid_invalid' using errcode = '22023';
    end;
  end if;

  -- Serialize pending observation acceptance with claim_agent's enrollment-row lock. If this
  -- transaction wins, claim waits and re-homes the committed evidence; if claim wins, this
  -- request resumes against the actor's new authority and the stale provisional scope refuses
  -- before any FK/DML effect.
  perform 1
  from public.agent_enrollments enrollment
  where enrollment.agent_id = v_actor_id
  for share;

  if jsonb_typeof(coalesce(p_request->'source_receipt_ids', '[]'::jsonb)) <> 'array'
    or jsonb_array_length(coalesce(p_request->'source_receipt_ids', '[]'::jsonb)) > 4096 then
    raise exception 'observation_receipts_invalid' using errcode = '22023';
  end if;
  begin
    select coalesce(array_agg(value::uuid order by value::uuid), '{}'::uuid[])
      into v_receipts
      from (select distinct jsonb_array_elements_text(coalesce(p_request->'source_receipt_ids', '[]'::jsonb)) as value) receipt_values;
  exception when others then
    raise exception 'observation_receipts_invalid' using errcode = '22023';
  end;
  if cardinality(v_receipts) <> jsonb_array_length(coalesce(p_request->'source_receipt_ids', '[]'::jsonb)) then
    raise exception 'observation_receipts_duplicate' using errcode = '22023';
  end if;

  if jsonb_typeof(coalesce(p_request->'signal_kinds', '[]'::jsonb)) <> 'array'
    or jsonb_array_length(coalesce(p_request->'signal_kinds', '[]'::jsonb)) > 10 then
    raise exception 'observation_signals_invalid' using errcode = '22023';
  end if;
  begin
    select coalesce(array_agg(value::public.skill_signal_kind order by value::public.skill_signal_kind), '{}'::public.skill_signal_kind[])
      into v_signals
      from (select distinct jsonb_array_elements_text(coalesce(p_request->'signal_kinds', '[]'::jsonb)) as value) signal_values;
  exception when others then
    raise exception 'observation_signals_invalid' using errcode = '22023';
  end;
  if cardinality(v_signals) <> jsonb_array_length(coalesce(p_request->'signal_kinds', '[]'::jsonb)) then
    raise exception 'observation_signals_duplicate' using errcode = '22023';
  end if;

  if (p_request->'embedding') = 'null'::jsonb then
    if v_embedding_provenance <> 'null'::jsonb or v_mint_input_hash is not null then
      raise exception 'observation_embedding_group_incomplete' using errcode = '22023';
    end if;
    v_embedding_provenance := null;
  else
    if jsonb_typeof(p_request->'embedding') <> 'array'
      or jsonb_array_length(p_request->'embedding') <> 1536
      or jsonb_typeof(v_embedding_provenance) <> 'object'
      or (v_embedding_provenance->>'dims')::integer <> 1536
      or octet_length(pg_catalog.convert_to(v_embedding_provenance::text, 'UTF8')) > 2048
      or v_mint_input_hash is null then
      raise exception 'observation_embedding_group_invalid' using errcode = '22023';
    end if;
    begin
      v_embedding := (p_request->'embedding')::text::public.vector(1536);
    exception when others then
      raise exception 'observation_embedding_invalid' using errcode = '22023';
    end;
  end if;

  if not exists (select 1 from public.workspaces w where w.id = v_workspace_id and w.owner_id = v_owner_id) then
    raise exception 'observation_workspace_authority_mismatch' using errcode = '42501';
  end if;
  if v_project_id is not null and not exists (
    select 1 from public.projects p where p.id = v_project_id and p.workspace_id = v_workspace_id and p.owner_id = v_owner_id
  ) then
    raise exception 'observation_project_authority_mismatch' using errcode = '42501';
  end if;
  if not exists (
    select 1 from public.agent_identities a
    where a.id = v_actor_id and a.workspace_id = v_workspace_id and a.owner_id = v_owner_id
      and a.project_id is not distinct from v_project_id and a.scope = v_scope
  ) then
    raise exception 'observation_actor_authority_mismatch' using errcode = '42501';
  end if;
  if v_session_id is not null and not exists (
    select 1 from public.sessions s
    where s.id = v_session_id and s.workspace_id = v_workspace_id and s.owner_id = v_owner_id
      and s.project_id is not distinct from v_project_id and s.scope = v_scope and s.agent_id = v_actor_id
  ) then
    raise exception 'observation_session_authority_mismatch' using errcode = '42501';
  end if;
  if exists (
    select 1 from unnest(v_receipts) receipt_id
    left join public.tool_call_receipts r on r.id = receipt_id
    where r.id is null or r.workspace_id <> v_workspace_id or r.owner_id <> v_owner_id
      or r.project_id is distinct from v_project_id or r.scope <> v_scope or r.actor_id <> v_actor_id
      or r.session_id is distinct from v_session_id
  ) then
    raise exception 'observation_receipt_authority_mismatch' using errcode = '42501';
  end if;

  v_identity_payload := jsonb_build_object(
    'version', 'skill-forge-observation-delivery.v1',
    'workspace_id', v_workspace_id, 'project_id', v_project_id, 'owner_id', v_owner_id,
    'scope', v_scope, 'actor_id', v_actor_id, 'session_id', v_session_id,
    'session_ref', v_session_ref, 'session_ref_kind', v_session_kind,
    'surface', v_surface, 'event_name', v_event_name,
    'workflow_fingerprint', v_fingerprint, 'correction_hash', v_correction_hash,
    'summary', v_summary, 'signal_kinds', to_jsonb(v_signals),
    'source_receipt_ids', to_jsonb(v_receipts), 'embedding', p_request->'embedding',
    'embedding_provenance', v_embedding_provenance, 'mint_input_hash', v_mint_input_hash,
    'metadata', v_metadata, 'observed_at', v_observed_at
  );
  v_identity_hash := pg_catalog.encode(
    extensions.digest(pg_catalog.convert_to(v_identity_payload::text, 'UTF8'), 'sha256'),
    'hex'
  );

  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(
    v_workspace_id::text || ':' || v_actor_id::text || ':' || v_source_id, 0
  ));

  select * into v_existing_delivery
  from public.skill_forge_observation_deliveries d
  where d.workspace_id = v_workspace_id and d.actor_id = v_actor_id and d.source_observation_id = v_source_id;
  if found then
    if v_existing_delivery.identity_hash <> v_identity_hash then
      -- A claim-agent rehome changes only the delivery row's tenant ownership columns while
      -- deliberately preserving the original payload and hash. Recompute the one permissible
      -- translated identity from those current row columns so an ACK-lost delivery can replay
      -- after claim without rewriting its original evidence bytes.
      if pg_catalog.jsonb_typeof(v_existing_delivery.delivery_payload) = 'object' then
        v_rehomed_identity_hash := pg_catalog.encode(
          extensions.digest(pg_catalog.convert_to((
            v_existing_delivery.delivery_payload || pg_catalog.jsonb_build_object(
              'workspace_id', v_existing_delivery.workspace_id,
              'project_id', v_existing_delivery.project_id,
              'owner_id', v_existing_delivery.owner_id
            )
          )::text, 'UTF8'), 'sha256'),
          'hex'
        );
      end if;
      if v_rehomed_identity_hash is distinct from v_identity_hash then
        raise exception 'source_identity_mismatch' using errcode = '23505';
      end if;
    end if;
    select * into v_canonical from public.skill_forge_observations o where o.id = v_existing_delivery.observation_id;
    return jsonb_build_object(
      'version', 'skill-forge-observation-delivery.v1', 'replayed', true,
      'source_observation_id', v_source_id, 'occurrenceDelta', 0, 'provenanceDelta', 0,
      'canonical_id', v_canonical.id
    ) || public.skill_forge_observation_projection_envelope(v_canonical.id);
  end if;

  if v_session_kind = 'unknown' then
    perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(
      'skill-forge-unknown-capacity:' || v_workspace_id::text || ':' || v_actor_id::text, 0
    ));
    if (select count(*) from public.skill_forge_observations o
        where o.workspace_id = v_workspace_id and o.actor_id = v_actor_id
          and (o.session_ref_kind = 'unknown' or (o.session_ref_kind is null and o.session_id is null))) >= 2000 then
      raise exception 'unknown_observation_capacity_exceeded' using errcode = 'P0001';
    end if;
  else
    perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(
      'skill-forge-semantic:' || v_workspace_id::text || ':' || v_actor_id::text || ':' || v_session_id::text
      || ':' || v_event_name || ':' || v_fingerprint || ':' || coalesce(v_correction_hash, '')
      || ':' || coalesce(v_project_id::text, 'global'), 0
    ));
    select * into v_canonical
    from public.skill_forge_observations o
    where o.workspace_id = v_workspace_id and o.actor_id = v_actor_id and o.session_id = v_session_id
      and o.event_name = v_event_name and o.workflow_fingerprint = v_fingerprint
      and o.correction_hash is not distinct from v_correction_hash
      and o.project_id is not distinct from v_project_id
    order by o.created_at desc, o.id desc
    limit 1 for update;
    v_found := found;
    if v_found and v_canonical.surface <> v_surface then
      raise exception 'surface_identity_mismatch' using errcode = '23505';
    end if;
    if v_found and v_canonical.session_ref is not null
      and (v_canonical.session_ref <> v_session_ref or v_canonical.session_ref_kind <> v_session_kind) then
      raise exception 'session_identity_mismatch' using errcode = '23505';
    end if;
  end if;

  perform pg_catalog.set_config('serai.skill_observation_atomic', 'on', true);
  if not v_found then
    v_new_canonical := true;
    v_metadata := (v_metadata - 'occurrenceCount' - 'sourceReceiptIdsDropped' - 'lastSeenAt')
      || jsonb_build_object('occurrenceCount', 1, 'lastSeenAt', v_observed_at);
    insert into public.skill_forge_observations (
      id, workspace_id, project_id, owner_id, scope, actor_id, session_id,
      session_ref, session_ref_kind, source_observation_id, surface, event_name,
      workflow_fingerprint, correction_hash, summary, signal_kinds, source_receipt_ids,
      embedding, embedding_provenance, mint_input_hash, metadata, created_at
    ) values (
      v_canonical_id, v_workspace_id, v_project_id, v_owner_id, v_scope, v_actor_id, v_session_id,
      v_session_ref, v_session_kind, v_source_id, v_surface, v_event_name,
      v_fingerprint, v_correction_hash, v_summary, v_signals, v_receipts,
      v_embedding, v_embedding_provenance, v_mint_input_hash, v_metadata, v_observed_at
    ) returning * into v_canonical;
    v_provenance_delta := cardinality(v_receipts);
  else
    if v_canonical.source_observation_id is null then
      update public.skill_forge_observations
      set session_ref = v_session_ref, session_ref_kind = v_session_kind, source_observation_id = v_source_id
      where id = v_canonical.id returning * into v_canonical;
    end if;
  end if;

  insert into public.skill_forge_observation_deliveries (
    workspace_id, project_id, owner_id, scope, actor_id, session_id, session_ref,
    session_ref_kind, surface, observation_id, source_observation_id, identity_hash,
    contribution_count, source_receipt_ids, signal_kinds, observed_at, delivery_payload
  ) values (
    v_workspace_id, v_project_id, v_owner_id, v_scope, v_actor_id, v_session_id, v_session_ref,
    v_session_kind, v_surface, v_canonical.id, v_source_id, v_identity_hash,
    1, v_receipts, v_signals, v_observed_at, v_identity_payload
  );

  if not v_new_canonical then
    v_existing_receipts := coalesce(v_canonical.source_receipt_ids, '{}'::uuid[]);
    v_merged_receipts := v_existing_receipts;
    foreach v_receipt in array v_receipts loop
      if not (v_receipt = any(v_merged_receipts)) then
        v_merged_receipts := array_append(v_merged_receipts, v_receipt);
        v_provenance_delta := v_provenance_delta + 1;
      end if;
    end loop;
    v_ceiling := greatest(50, cardinality(v_existing_receipts));
    if cardinality(v_merged_receipts) > v_ceiling then
      v_dropped := cardinality(v_merged_receipts) - v_ceiling;
      v_merged_receipts := v_merged_receipts[(v_dropped + 1):cardinality(v_merged_receipts)];
    end if;
    v_merged_signals := coalesce(v_canonical.signal_kinds, '{}'::public.skill_signal_kind[]);
    foreach v_signal in array v_signals loop
      if not (v_signal = any(v_merged_signals)) then
        v_merged_signals := array_append(v_merged_signals, v_signal);
      end if;
    end loop;
    begin
      v_last_seen := greatest(
        v_canonical.created_at,
        coalesce((v_canonical.metadata->>'lastSeenAt')::timestamptz, v_canonical.created_at),
        v_observed_at
      );
    exception when others then
      v_last_seen := greatest(v_canonical.created_at, v_observed_at);
    end;
    if jsonb_typeof(v_canonical.metadata->'occurrenceCount') = 'number'
      and (v_canonical.metadata->>'occurrenceCount')::numeric >= 1 then
      v_occurrence := trunc((v_canonical.metadata->>'occurrenceCount')::numeric) + 1;
      v_metadata := jsonb_set(v_canonical.metadata, '{occurrenceCount}', to_jsonb(v_occurrence), true);
    else
      v_metadata := v_canonical.metadata || jsonb_build_object('occurrenceCountUnknown', true);
    end if;
    v_metadata := jsonb_set(v_metadata, '{lastSeenAt}', to_jsonb(v_last_seen), true);
    if v_dropped > 0 then
      if jsonb_typeof(v_metadata->'sourceReceiptIdsDropped') = 'number'
        and (v_metadata->>'sourceReceiptIdsDropped')::numeric >= 0 then
        v_dropped_before := trunc((v_metadata->>'sourceReceiptIdsDropped')::numeric)::integer;
      end if;
      v_metadata := jsonb_set(
        v_metadata,
        '{sourceReceiptIdsDropped}',
        to_jsonb(v_dropped_before + v_dropped),
        true
      );
    end if;
    update public.skill_forge_observations
    set signal_kinds = v_merged_signals,
        source_receipt_ids = v_merged_receipts,
        metadata = v_metadata,
        embedding = case
          when embedding is null and embedding_provenance is null and mint_input_hash is null
            and v_embedding is not null then v_embedding
          else embedding end,
        embedding_provenance = case
          when embedding is null and embedding_provenance is null and mint_input_hash is null
            and v_embedding is not null then v_embedding_provenance
          else embedding_provenance end,
        mint_input_hash = case
          when embedding is null and embedding_provenance is null and mint_input_hash is null
            and v_embedding is not null then v_mint_input_hash
          else mint_input_hash end
    where id = v_canonical.id
    returning * into v_canonical;
  end if;

  return jsonb_build_object(
    'version', 'skill-forge-observation-delivery.v1', 'replayed', false,
    'source_observation_id', v_source_id, 'occurrenceDelta', 1,
    'provenanceDelta', v_provenance_delta,
    'canonical_id', v_canonical.id
  ) || public.skill_forge_observation_projection_envelope(v_canonical.id);
end;
$$;
$stmt_29$;

  execute $stmt_30$
alter function public.merge_skill_forge_observation_atomic(jsonb) owner to postgres;
$stmt_30$;

  execute $stmt_31$
revoke execute on function public.merge_skill_forge_observation_atomic(jsonb) from public, anon, authenticated;
$stmt_31$;

  execute $stmt_32$
grant execute on function public.merge_skill_forge_observation_atomic(jsonb) to service_role;
$stmt_32$;

  execute $stmt_33$
comment on function public.merge_skill_forge_observation_atomic(jsonb) is
  'DB02 v1: accepts one immutable original observation delivery and atomically appends its ledger row plus canonical aggregates. Exact source retries return delta zero.';
$stmt_33$;
end;
$migration$;
