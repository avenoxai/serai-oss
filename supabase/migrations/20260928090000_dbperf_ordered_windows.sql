-- DBPERF-0928 DB-H: ordered paths for the 2026-09-27 pg_stat_statements snapshot, SMALL tables.
-- Readers: supabase/refresh.ts through supabase-store.ts selectWindowedRows /
-- selectWindowedRowsIfTableExists / selectRows / selectRowsPaged, and projectScopedRows in
-- supabase/row-mappers.ts. All constrain workspace_id; project visibility is
-- project_id IS NULL OR project_id = $p (NULL-only without a project).
--
-- PostgreSQL 17 design trade-off:
-- (a) workspace_id, reader ORDER BY gives one ordered scan, avoiding a Sort and allowing
--     LIMIT + OFFSET qualifying rows to stop the scan. Project remains a residual filter.
-- (b) workspace_id, project_id, time groups NULL and $p separately, NOT in combined time
--     order. Putting project_id after time or in INCLUDE does not bound entries visited.
--     INCLUDE cannot make the wide `select *` windows index-only; the one narrow reader,
--     checkpoint_items (checkpoint_id, version_id, created_at), carries INCLUDE (project_id)
--     so its full-corpus traversal can be an Index Only Scan on this WORM table.
-- (c) NULL/non-NULL partial indexes likewise cannot merge the current OR into ordered
--     branches: BitmapOr loses order and needs a Sort. Fixed-project partial indexes
--     cannot cover arbitrary projects. Keep existing project-prefixed paths for planner
--     choice, but DO NOT claim a LIMIT-sized scan for rare projects with this SQL.
-- No generic B-tree shape bounds both dominant- and rare-project work for this unchanged
-- OR query. Worst case remains the workspace range; OFFSET and expanded keyset ORs can
-- also scan earlier entries. A reader/RPC follow-up must merge separately bounded global
-- and project ordered branches in ONE snapshot (including cursor, offset and tie semantics).
-- https://www.postgresql.org/docs/17/indexes-ordering.html
-- https://www.postgresql.org/docs/17/indexes-bitmap-scans.html
-- https://www.postgresql.org/docs/17/indexes-index-only-scans.html
--
-- Preserve each reader's order exactly: only readers already ordering by id get id here.
-- metric_snapshots uses the ROW helper's created_at, not the EVENT override recorded_at.
-- No index here for hook_events, run_events, skill_forge_observations or skill_forge_clusters:
-- their existing prefix indexes (hook_events_workspace_created_idx,
-- run_events_workspace_occurred_idx, skill_forge_observations_workspace_created_idx, and
-- skill_forge_clusters_workspace_updated_idx scanned backward) already feed an Incremental
-- Sort that stops at LIMIT, so a full-order copy only adds write cost and build lock time.
-- resource_version_heads (evidence [24]) is DISTINCT ON: its lineage index already serves
-- head selection. embedding_all [13] is a UNION view with id=ANY and exact count, not this
-- window shape. Full-corpus readers [6,8,31] still read every qualifying row across pages.
--
-- Files and order. The DBPERF-0928 indexes are split by table size so each file commits, and
-- releases its locks, before the next one builds: this file holds the tables whose heap is
-- under 10 MB in the snapshot or was not measured; 20260928090050 holds the two 10-20 MB
-- tables; 20260928090100 holds the 445 MB receipt heap. Inside each file the builds run
-- smallest heap first, so the tables locked earliest wait the least. The four unmeasured
-- tables go last here: if one is larger than expected, the fewest locks wait behind it.
--
-- Apply mechanics: docs/DB_PLAN.md section 6 and scripts/db-push-guarded.mjs use Supabase
-- db push, one transaction per file, so CREATE INDEX CONCURRENTLY is impossible here (there
-- are ZERO executable CONCURRENTLY statements in the chain). Plain CREATE INDEX takes a
-- ShareLock, blocks writes (not ordinary SELECT), and holds it until this file commits.
-- IF NOT EXISTS takes that ShareLock BEFORE its existence check, so even a prebuilt index
-- costs a brief lock. The guards below: a 3 s lock wait per statement, a 2 min budget per
-- statement, and on PostgreSQL 17+ (live) a 3 min bound on the WHOLE file, which terminates
-- the session (SQLSTATE 25P04) and rolls the file back with no version recorded. The CLI
-- prints a cosmetic "SET LOCAL can only be used in transaction blocks" warning (25P01); the
-- settings still apply to the file's implicit transaction. The operator APPLY PLAN is the
-- DBPERF-0928 entry of docs/DB_PLAN.md: REQUIRED concurrent prebuilds of the 20260928090050
-- and 20260928090100 indexes (and of any table here whose heap now measures 10 MB or more),
-- each verified indisvalid before the exact-set push, then a read-only postflight. A plain
-- build blocks every write to its table, receipt appends included, until its file commits.
-- IF NOT EXISTS does not repair an invalid or differently-defined preexisting index:
-- verify pg_index.indisvalid and pg_get_indexdef, not just names.
-- No drops, runner changes, or apply are authorized by this authoring lane.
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

-- [7] document chunk row window (1.8 MB heap), no id tie-breaker in the reader.
create index if not exists document_chunks_dbperf_window_idx
  on public.document_chunks (workspace_id, created_at desc);

-- [11] row helper defaults to created_at (3.4 MB); recorded_at is a different access path.
create index if not exists metric_snapshots_dbperf_window_idx
  on public.metric_snapshots (workspace_id, created_at desc);

-- [10] sequence window (4.4 MB), not occurred_at; no id tie-breaker in the reader.
create index if not exists war_room_events_dbperf_window_idx
  on public.war_room_events (workspace_id, sequence desc);

-- [1,6] complete keyset traversal in ascending order (4.6 MB); preserve completeness.
create index if not exists scratchpad_notes_dbperf_window_idx
  on public.scratchpad_notes (workspace_id, updated_at asc, id asc);

-- [8] complete paging in ascending order (6.8 MB heap, 202 rows).
create index if not exists skill_candidates_dbperf_window_idx
  on public.skill_candidates (workspace_id, created_at asc, id asc);

-- Unmeasured heaps from here on; the operator preflight records them (DB_PLAN DBPERF-0928).
-- [27] coach suppression row window, no id tie-breaker in the reader.
create index if not exists coach_suppressions_dbperf_window_idx
  on public.coach_suppressions (workspace_id, updated_at desc);

-- [21] document revision row window, no id tie-breaker in the reader.
create index if not exists document_revisions_dbperf_window_idx
  on public.document_revisions (workspace_id, created_at desc);

-- [31] complete checkpoint-item traversal; INCLUDE (project_id) makes it index-only.
create index if not exists checkpoint_items_dbperf_window_idx
  on public.checkpoint_items (workspace_id, created_at asc, checkpoint_id asc, version_id asc)
  include (project_id);

-- [30] context exposure row window, no id tie-breaker in the reader.
create index if not exists context_exposures_dbperf_window_idx
  on public.context_exposures (workspace_id, created_at desc);
