-- Receipt idempotency must match the receipt ledger scope. The ledger is
-- workspace/project/actor/session scoped, so caller-supplied idempotency keys
-- may only dedupe inside that same boundary.

drop index if exists tool_call_receipts_idempotency_idx;

create unique index tool_call_receipts_idempotency_idx
  on tool_call_receipts(
    workspace_id,
    coalesce(project_id, '00000000-0000-0000-0000-000000000000'::uuid),
    actor_id,
    coalesce(session_id, '00000000-0000-0000-0000-000000000000'::uuid),
    idempotency_key
  )
  where idempotency_key is not null;
