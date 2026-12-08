-- DBPERF-0928 DB-H: ordered paths for the 2026-09-27 pg_stat_statements snapshot, LARGER tables.
-- Same reader contract, index shape and trade-offs as 20260928090000_dbperf_ordered_windows.sql
-- (read its header): workspace_id, then the reader's exact ORDER BY; project visibility stays
-- a residual filter; no partial predicate, so no global or project row leaves this path.
--
-- Why a separate file: these are the two window tables whose heap is 10 MB or more in the
-- snapshot (skill_attribution_events 10.9 MB, retrieval_receipts 20.7 MB), both written on
-- the hot hook/retrieval paths. On their own they commit, and release their ShareLocks,
-- without holding the small tables of 20260928090000 hostage, and they are the indexes the
-- operator prebuilds with CREATE INDEX CONCURRENTLY before the exact-set push (APPLY PLAN in
-- the DBPERF-0928 entry of docs/DB_PLAN.md). Once prebuilt and verified valid, the IF NOT
-- EXISTS statements below only take their ShareLock briefly (it is taken BEFORE the
-- existence check) and skip the build. Smallest heap first, largest last.
--
-- Apply mechanics are those of 20260928090000: one transaction per file under Supabase db
-- push, so no CONCURRENTLY here; a 3 s lock wait and a 2 min budget per statement, and on
-- PostgreSQL 17+ (live) a 3 min bound on the whole file, which terminates the session
-- (25P04) and rolls the file back with no version recorded. The CLI's 25P01 "SET LOCAL can
-- only be used in transaction blocks" warning is cosmetic. IF NOT EXISTS does not repair an
-- invalid or differently-defined preexisting index. No apply in this lane.
set local lock_timeout = '3s';
set local statement_timeout = '2min';
do $dbperf_transaction_timeout$
begin
  -- transaction_timeout exists from PostgreSQL 17 (live); older local servers skip it.
  if pg_catalog.current_setting('server_version_num')::integer >= 170000 then
    perform pg_catalog.set_config('transaction_timeout', '3min', true);
  end if;
end;
$dbperf_transaction_timeout$;

-- [3] explicit occurred_at override (10.9 MB heap), no id tie-breaker in the reader.
create index if not exists skill_attribution_events_dbperf_window_idx
  on public.skill_attribution_events (workspace_id, occurred_at desc);

-- [2,25] retrieval window / keyset continuation (20.7 MB heap): time, then id.
create index if not exists retrieval_receipts_dbperf_window_idx
  on public.retrieval_receipts (workspace_id, created_at desc, id desc);
