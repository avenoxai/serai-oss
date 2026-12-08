-- A1 hydration performance (dogfood 2026-06-25 regression, root cause).
--
-- The CLI/MCP context refresh windows each execution-facet read as
--   WHERE workspace_id = ? [AND project scope] ORDER BY <col> DESC LIMIT 1000
-- (supabase-store.ts selectWindowedRows / the run_events read), where <col> is
--   runs           -> updated_at   (REFRESH_ROW_ORDER_COLUMN_OVERRIDES)
--   workflow_tasks -> created_at   (default)
--   run_events     -> occurred_at, sequence
-- No index matched that shape: runs_scope_updated_idx interleaves session_id/actor_id
-- BETWEEN (workspace_id, project_id) and updated_at, and run_events_scope_sequence_idx keys
-- on sequence — so neither can serve `WHERE workspace_id ORDER BY <order col> DESC`, and
-- workflow_tasks had no scope+order index at all. Postgres therefore sorted the entire
-- workspace partition before applying the LIMIT; on a workspace with a large run/task backlog
-- that sort hit the statement timeout and bricked EVERY read (context, context-stats,
-- context-frame, doctor, …). (The CLI now also lets execution degrade for pure-read verbs —
-- packages/core/src/store/hydration.ts — but these indexes fix the read at the source.)
--
-- These covering indexes turn the windowed reads into an index-ordered scan that stops at the
-- 1000-row window. Additive and idempotent; single-lane forward-only migration.

create index if not exists runs_workspace_updated_idx
  on runs (workspace_id, updated_at desc);

create index if not exists workflow_tasks_workspace_created_idx
  on workflow_tasks (workspace_id, created_at desc);

create index if not exists run_events_workspace_occurred_idx
  on run_events (workspace_id, occurred_at desc, sequence desc);
