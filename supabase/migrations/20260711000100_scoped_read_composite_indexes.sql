-- Supabase hardening rung 5: scoped hydration-read composite indexes.
--
-- Source: reports/supabase-forensics-2026-07-10.md. Read-only live EXPLAIN
-- evidence on 2026-07-11 showed these three reads using Seq Scan + Sort:
--   workflow_tasks:     288 total/scoped rows, 70 heap buffers per status slice;
--                       non-terminal scan removed 283 rows to return 5.
--   delegation_records: 282 total/scoped rows, 48 heap buffers to return 282.
--   scratchpad_notes:   203 total/scoped rows, 32 heap buffers to return 203.
-- These tables are small today, but each cold hydration repeats the full scoped scan
-- and sort, and the cost grows linearly. Equality predicates lead; the chronological
-- column follows in the direction used by bounded newest-first reads.
--
-- skill_forge_clusters is intentionally absent: live catalog inspection found the
-- existing skill_forge_clusters_workspace_updated_idx (workspace_id, updated_at desc),
-- which already covers its tenant/order path. Adding the report's project variant would
-- be a near-duplicate, while the global-or-project OR remains a residual predicate.
--
-- Plain CREATE INDEX is deliberate: these small-table statements run in the repository's
-- single transaction-wrapped migration lane, where CONCURRENTLY is not allowed.

create index if not exists workflow_tasks_scope_status_updated_idx
  on public.workflow_tasks (workspace_id, project_id, status, updated_at desc);

create index if not exists delegation_records_scope_created_idx
  on public.delegation_records (workspace_id, project_id, created_at desc);

create index if not exists scratchpad_notes_scope_updated_idx
  on public.scratchpad_notes (workspace_id, project_id, updated_at desc);
