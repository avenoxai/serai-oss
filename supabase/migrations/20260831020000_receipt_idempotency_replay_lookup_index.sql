-- Tool-router replay deliberately deduplicates one actor's key across process sessions. The
-- per-session unique index puts session_id before idempotency_key, so dropping the session
-- predicate cannot use that index to reach the key or satisfy deterministic candidate ordering.
-- Keep the cross-session recovery path bounded and index-backed without changing uniqueness.

create index if not exists tool_call_receipts_project_idempotency_replay_idx
  on public.tool_call_receipts(
    workspace_id,
    project_id,
    actor_id,
    idempotency_key,
    started_at desc,
    id asc
  )
  where project_id is not null
    and idempotency_key is not null;

create index if not exists tool_call_receipts_global_idempotency_replay_idx
  on public.tool_call_receipts(
    workspace_id,
    actor_id,
    idempotency_key,
    started_at desc,
    id asc
  )
  where project_id is null
    and idempotency_key is not null;
