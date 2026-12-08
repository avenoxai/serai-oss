-- Skill Forge observation authority: a workspace-global actor may observe into its own workspace.
--
-- Found live 2026-09-21. Every outbox drain ended `completed-with-errors`; each failing record was
-- `Skill Forge atomic observation RPC failed before acceptance: observation_actor_authority_mismatch`,
-- classified permanent and dead-lettered (6,435 records / 36 MB and growing ~22 per cycle, with three
-- earlier DLQ generations of 17,746 records already dropped). No observation had reached
-- `skill_forge_observations` since 2026-09-13: the learning loop was starved.
--
-- Cause: agent-first enrollment gives the observing identity `scope = 'global'` with
-- `project_id is null` — a durable token names the actor and the workspace and never supplies
-- project scope — while the observation it delivers carries the bound repository's project. The
-- actor predicate introduced by 20260912145623 demanded
-- `a.project_id is not distinct from v_project_id and a.scope = v_scope`, which a workspace-global
-- actor can never satisfy. The sibling atomic RPCs never made that demand
-- (`20260912135234_expand_atomic_memory_reconciliation.sql`,
-- `20260918000100_atomic_approval_decision_receipt.sql` authorise on id + workspace + owner), so the
-- observation RPC was the outlier.
--
-- This migration is a `create or replace` of `public.merge_skill_forge_observation_atomic(jsonb)`
-- whose body is copied byte-for-byte from 20260912145623 (the newest definition; no later migration
-- redefines it) with exactly ONE semantic change: the actor predicate now also admits an identity
-- that is workspace-global in the SAME workspace and owner. A project-scoped actor keeps today's
-- rule — its own project only, never a global observation. The workspace, project, session and
-- receipt authority checks around it are unchanged, as are the signature, `language`,
-- `security definer`, `set search_path = ''`, the owner and the comment. No table, enum, policy,
-- trigger or grant changes; the ACL lines are re-stated so the SECURITY DEFINER ACL guard holds
-- whatever `CREATE OR REPLACE` does to them. Re-applying the file is a no-op.
--
-- Keep this migration as one top-level statement. The Supabase CLI statement splitter treats any
-- identifier ending in `atomic` as the start of a BEGIN ATOMIC body and stops splitting on `;`, so
-- the transport would send several commands as one prepared statement (SQLSTATE 42601). The DO block
-- executes each command separately, in order, inside the same transaction.
do $migration$
begin
  execute $stmt_01$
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
      and (
        (a.scope = 'global' and a.project_id is null)
        or (a.project_id is not distinct from v_project_id and a.scope = v_scope)
      )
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
$stmt_01$;

  execute $stmt_02$
alter function public.merge_skill_forge_observation_atomic(jsonb) owner to postgres;
$stmt_02$;

  execute $stmt_03$
revoke execute on function public.merge_skill_forge_observation_atomic(jsonb) from public, anon, authenticated;
$stmt_03$;

  execute $stmt_04$
grant execute on function public.merge_skill_forge_observation_atomic(jsonb) to service_role;
$stmt_04$;

  execute $stmt_05$
comment on function public.merge_skill_forge_observation_atomic(jsonb) is
  'DB02 v1: accepts one immutable original observation delivery and atomically appends its ledger row plus canonical aggregates. Exact source retries return delta zero.';
$stmt_05$;
end;
$migration$;
