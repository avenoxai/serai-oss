-- P2.A5: retrieval usage-feedback loop.
--
-- 1) retrieval_usage_records: workspace-level useCount/lastUsedAt aggregate per retrieved
--    source (sourceKind, sourceId). `useful` enrichment feedback increments it; retrieval
--    ranking applies a bounded, recency-decayed boost (capped in TS — the table stores only
--    the honest counters). Mirrors skill_usage_records.
-- 2) tool_enrichment_feedback.used_items: the (sourceKind, sourceId) pairs the agent marked
--    as actually used, persisted on the feedback row for auditability/replay.

create table if not exists retrieval_usage_records (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references workspaces(id) on delete cascade,
  project_id uuid references projects(id) on delete cascade,
  scope resource_scope not null default 'global',
  owner_id uuid not null references auth.users(id) on delete cascade,
  source_kind text not null,
  source_id text not null,
  use_count integer not null default 0,
  last_used_at timestamptz not null default now(),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint retrieval_usage_records_scope_check check (
    (scope = 'global' and project_id is null) or
    (scope = 'project' and project_id is not null)
  ),
  constraint retrieval_usage_records_source_unique unique (workspace_id, source_kind, source_id)
);

-- The refresh window orders by recent USE, not creation — an old aggregate incremented
-- today must stay inside the bounded read.
create index if not exists retrieval_usage_records_workspace_last_used_idx
  on retrieval_usage_records(workspace_id, last_used_at desc);

alter table retrieval_usage_records enable row level security;

create policy "read retrieval usage records"
on retrieval_usage_records for select using (can_read_workspace(workspace_id));

create policy "write retrieval usage records"
on retrieval_usage_records for all
using (can_write_workspace(workspace_id)) with check (can_write_workspace(workspace_id));

alter table tool_enrichment_feedback
  add column if not exists used_items jsonb;
