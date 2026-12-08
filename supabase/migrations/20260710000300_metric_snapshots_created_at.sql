-- metric_snapshots omitted the house-standard created_at column; the generic
-- windowed hydration path (selectWindowedRows) orders and filters by it, so
-- live hydration of the metrics facet failed with "column does not exist".
-- Additive, forward-only. recorded_at stays the semantic reading time; the
-- two coincide for rows appended at collection time.
alter table public.metric_snapshots
  add column if not exists created_at timestamptz not null default now();
