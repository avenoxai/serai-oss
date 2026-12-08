-- DBPERF-0928 DB-H: active_lifecycle_holds(), defined in 20260725190000.
-- Snapshot 2026-09-27: 4 calls / 8,917 ms / 199,836 shared blocks read against
-- tool_call_receipts (445,128,704 heap bytes, ~361,576 rows). Restrict the index to
-- authentic executed hold-create/release receipts; do not index the large metadata payload.
--
-- tool_name first serves the function's all-workspace create scan (SECURITY DEFINER
-- prevents caller scope pushdown). The release NOT EXISTS uses tool_name + workspace_id
-- + metadata.lifecycleHoldRelease.holdId as equalities. Match the JSON expression exactly.
-- project_id comes LAST: IS NOT DISTINCT FROM is a residual nullable comparison on PG17,
-- so placing it before holdId would obstruct the selective equality prefix. PostgreSQL
-- still evaluates that comparison and all reason/type/actor/scope/expiry/time validation
-- in the unchanged function. No expired/manual/malformed row is newly trusted by an index.
-- Create receipts have a NULL release holdId key; no join on receipt id or actor_id exists.
-- Do not put try_parse_lifecycle_timestamp or statement_timestamp in the predicate:
-- expiry is dynamic and parsing remains function-owned. Do not INCLUDE full JSON metadata.
--
-- Apply convention: Supabase db push wraps each file in a transaction (DB_PLAN section 6),
-- so CREATE INDEX CONCURRENTLY is forbidden. Plain CREATE INDEX takes ShareLock until
-- commit, blocking receipt writes but not ordinary reads; even a selective index scans
-- the whole heap once to build. This is the largest DBPERF-0928 build, so it is the LAST
-- file of the set and alone in it. The operator prebuilds it with CREATE INDEX
-- CONCURRENTLY off-peak (APPLY PLAN in the DBPERF-0928 entry of docs/DB_PLAN.md) and
-- verifies pg_index.indisvalid and pg_get_indexdef before the exact-set push: a same-name
-- invalid/wrong index is NOT repaired by IF NOT EXISTS, and IF NOT EXISTS still takes the
-- ShareLock briefly (before its existence check) when the index already exists.
-- Guards: 3 s lock wait and 2 min per statement, and on PostgreSQL 17+ (live) a 3 min bound
-- on the whole file, which terminates the session (25P04) and rolls the file back with no
-- version recorded. The CLI's 25P01 "SET LOCAL can only be used in transaction blocks"
-- warning is cosmetic: the settings apply to the file's implicit transaction. No apply here.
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

create index if not exists tool_call_receipts_lifecycle_hold_idx
  on public.tool_call_receipts (
    tool_name,
    workspace_id,
    (metadata -> 'lifecycleHoldRelease' ->> 'holdId'),
    project_id
  )
  where tool_name in ('hub_lifecycle_hold_create', 'hub_lifecycle_hold_release')
    and status = 'executed'
    and coalesce(metadata ->> 'origin', '') <> 'manual';
