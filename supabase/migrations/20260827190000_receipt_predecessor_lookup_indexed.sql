-- Make the atomic receipt append predecessor lookup use the ledger unique index.
--
-- The 20260823200100 lookup filtered project_id/session_id with IS NOT DISTINCT FROM, which is not
-- a btree-indexable operator, so the planner could only use the workspace_id prefix of
-- tool_call_receipts_ledger_sequence_uidx (workspace_id, coalesce(project_id, zero), actor_id,
-- coalesce(session_id, zero), sequence) WHERE sequence IS NOT NULL and had to sort every receipt of
-- the workspace for each append: pg_stat_statements 2026-08-24..27 showed 5,603 calls at 1,482 ms
-- mean (42% of all database time) on a 222k-row / 421 MB table, and every governed hub write pays
-- it. Rewriting the two predicates as the exact coalesce expressions the unique index is built on
-- turns the lookup into a single backward index scan (limit 1) with no new index, no index build
-- lock on the live table, and no extra write amplification.
--
-- Semantics are unchanged: the zero-uuid sentinel is already what the ledger unique index uses to
-- treat NULL project/session as one ledger, so a stored zero uuid was never distinguishable from
-- NULL for chain purposes. Everything else in the function body is byte-identical to 20260823200100.
--
-- Keep this migration as one top-level statement. The linked project migration transport can
-- reject multi-command prepared statements, so the DO block executes definition and ACL commands
-- separately while preserving one transaction and no PUBLIC-execute gap.
do $migration$
begin
  execute $definition$
create or replace function public.append_tool_call_receipt_atomic(
  p_id uuid,
  p_workspace_id uuid,
  p_project_id uuid,
  p_owner_id uuid,
  p_scope public.resource_scope,
  p_actor_id uuid,
  p_session_id uuid,
  p_approval_id uuid,
  p_tool_name text,
  p_risk public.risk_level,
  p_input_hash text,
  p_output_hash text,
  p_status public.receipt_status,
  p_idempotency_key text,
  p_request_hash text,
  p_safe_summary jsonb,
  p_metadata jsonb,
  p_started_at timestamptz,
  p_completed_at timestamptz,
  p_receipt_hash_fields jsonb
)
returns public.tool_call_receipts
language plpgsql
security invoker
set search_path = ''
as $$
declare
  v_previous public.tool_call_receipts%rowtype;
  v_inserted public.tool_call_receipts%rowtype;
  v_next_sequence integer;
  v_hash_fields jsonb;
  v_hash_payload text;
  v_receipt_hash text;
begin
  if p_receipt_hash_fields is null
     or pg_catalog.jsonb_typeof(p_receipt_hash_fields) <> 'object' then
    raise exception 'append_tool_call_receipt_atomic requires receipt hash fields'
      using errcode = '22023';
  end if;

  if exists (
    select 1
    from pg_catalog.jsonb_each(p_receipt_hash_fields) as field(key, value)
    where pg_catalog.jsonb_typeof(field.value) <> 'string'
  ) then
    raise exception 'append_tool_call_receipt_atomic receipt hash fields must be JSON fragments'
      using errcode = '22023';
  end if;

  perform pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtext(
      p_workspace_id::text || ':' || coalesce(p_project_id::text, 'global')
    ),
    pg_catalog.hashtext(
      p_actor_id::text || ':' || coalesce(p_session_id::text, 'sessionless')
    )
  );

  select prior.*
    into v_previous
  from public.tool_call_receipts prior
  where prior.workspace_id = p_workspace_id
    and coalesce(prior.project_id, '00000000-0000-0000-0000-000000000000'::uuid)
      = coalesce(p_project_id, '00000000-0000-0000-0000-000000000000'::uuid)
    and prior.actor_id = p_actor_id
    and coalesce(prior.session_id, '00000000-0000-0000-0000-000000000000'::uuid)
      = coalesce(p_session_id, '00000000-0000-0000-0000-000000000000'::uuid)
    and prior.sequence is not null
  order by prior.sequence desc
  limit 1
  for update;

  v_next_sequence := coalesce(v_previous.sequence, 0) + 1;
  v_hash_fields := (
    p_receipt_hash_fields
      - 'receiptHash'
      - 'previousReceiptHash'
      - 'sequence'
  ) || pg_catalog.jsonb_build_object('sequence', v_next_sequence::text);

  if v_previous.receipt_hash is not null then
    v_hash_fields := v_hash_fields || pg_catalog.jsonb_build_object(
      'previousReceiptHash',
      pg_catalog.to_jsonb(v_previous.receipt_hash)::text
    );
  end if;

  select '{' || coalesce(
    pg_catalog.string_agg(
      pg_catalog.to_jsonb(field.key)::text || ':' || field.fragment,
      ',' order by field.key
    ),
    ''
  ) || '}'
    into v_hash_payload
  from pg_catalog.jsonb_each_text(v_hash_fields) as field(key, fragment);

  v_receipt_hash := pg_catalog.encode(
    extensions.digest(pg_catalog.convert_to(v_hash_payload, 'UTF8'), 'sha256'),
    'hex'
  );

  insert into public.tool_call_receipts (
    id,
    workspace_id,
    project_id,
    owner_id,
    scope,
    actor_id,
    session_id,
    approval_id,
    tool_name,
    risk,
    input_hash,
    output_hash,
    status,
    previous_receipt_hash,
    receipt_hash,
    idempotency_key,
    request_hash,
    sequence,
    safe_summary,
    metadata,
    started_at,
    completed_at
  ) values (
    p_id,
    p_workspace_id,
    p_project_id,
    p_owner_id,
    p_scope,
    p_actor_id,
    p_session_id,
    p_approval_id,
    p_tool_name,
    p_risk,
    p_input_hash,
    p_output_hash,
    p_status,
    v_previous.receipt_hash,
    v_receipt_hash,
    p_idempotency_key,
    p_request_hash,
    v_next_sequence,
    p_safe_summary,
    coalesce(p_metadata, '{}'::jsonb),
    p_started_at,
    p_completed_at
  )
  returning * into v_inserted;

  return v_inserted;
end;
$$;
$definition$;

  execute $revoke$
revoke execute on function public.append_tool_call_receipt_atomic(
  uuid, uuid, uuid, uuid, public.resource_scope, uuid, uuid, uuid, text, public.risk_level,
  text, text, public.receipt_status, text, text, jsonb, jsonb, timestamptz, timestamptz, jsonb
) from public, anon, authenticated;
$revoke$;

  execute $grant$
grant execute on function public.append_tool_call_receipt_atomic(
  uuid, uuid, uuid, uuid, public.resource_scope, uuid, uuid, uuid, text, public.risk_level,
  text, text, public.receipt_status, text, text, jsonb, jsonb, timestamptz, timestamptz, jsonb
) to service_role;
$grant$;

  execute $comment$
comment on function public.append_tool_call_receipt_atomic(
  uuid, uuid, uuid, uuid, public.resource_scope, uuid, uuid, uuid, text, public.risk_level,
  text, text, public.receipt_status, text, text, jsonb, jsonb, timestamptz, timestamptz, jsonb
) is
  'Service-role receipt append. Serializes one ledger and allocates its predecessor, sequence, and receipt hash atomically.';
$comment$;
end;
$migration$;
