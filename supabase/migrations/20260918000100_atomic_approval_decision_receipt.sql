-- Atomic Supabase approval decision + WORM receipt. Apply before deploying its caller.
-- Reuse the existing ledger allocation/hash and authoritative approval CAS/ACL checks.
-- A failed decision rolls back its newly inserted receipt in this same transaction.
-- No legacy fallback: missing migration must not restore the two-write crash window.
do $migration$
begin
  execute $definition$
create or replace function public.append_approval_decision_atomic(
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
  p_receipt_hash_fields jsonb,
  p_decision text,
  p_reason text,
  p_owner_override boolean default false
)
returns jsonb
language plpgsql
security invoker
set search_path = ''
as $function$
declare
  receipt public.tool_call_receipts%rowtype;
  approval public.approval_requests%rowtype;
begin
  if p_status is distinct from 'executed'::public.receipt_status
    or p_approval_id is null
    or p_decision is null or p_decision not in ('approved', 'rejected', 'expired')
    or p_tool_name is distinct from (case when p_decision = 'expired'
      then 'hub_expire_approval' else 'hub_decide_approval' end)
    or p_scope is distinct from (case when p_project_id is null
      then 'global'::public.resource_scope else 'project'::public.resource_scope end)
    or not exists (select 1 from public.agent_identities a
      where a.id = p_actor_id and a.workspace_id = p_workspace_id
        and a.owner_id = p_owner_id) then
    raise exception 'invalid atomic approval decision receipt' using errcode = '22023';
  end if;

  select * into receipt from public.append_tool_call_receipt_atomic(
    p_id, p_workspace_id, p_project_id, p_owner_id, p_scope, p_actor_id, p_session_id, p_approval_id, p_tool_name, p_risk, p_input_hash, p_output_hash, p_status, p_idempotency_key, p_request_hash, p_safe_summary, p_metadata, p_started_at, p_completed_at, p_receipt_hash_fields
  );
  select * into approval from public.approval_decide(
    p_approval_id, p_workspace_id, p_project_id, p_actor_id,
    p_decision, receipt.id, p_reason, p_owner_override
  );
  return pg_catalog.jsonb_build_object('receipt', pg_catalog.to_jsonb(receipt),
    'approval', pg_catalog.to_jsonb(approval));
end;
$function$;
$definition$;
  execute 'revoke all on function public.append_approval_decision_atomic(uuid, uuid, uuid, uuid, public.resource_scope, uuid, uuid, uuid, text, public.risk_level, text, text, public.receipt_status, text, text, jsonb, jsonb, timestamptz, timestamptz, jsonb, text, text, boolean) from public, anon, authenticated';
  execute 'grant execute on function public.append_approval_decision_atomic(uuid, uuid, uuid, uuid, public.resource_scope, uuid, uuid, uuid, text, public.risk_level, text, text, public.receipt_status, text, text, jsonb, jsonb, timestamptz, timestamptz, jsonb, text, text, boolean) to service_role';
end;
$migration$;
