-- gptpro-0916 W-36-17: durable per-scope completion stamp for retrieval-index maintenance.
--
-- The opportunistic embedding repair/GC pass used to run on every context read, throttled only by
-- a cooldown map on the store INSTANCE — empty in every fresh CLI process and in apps/web's
-- per-request runtime store, so the throttle never held where it mattered. Moving the pass into the
-- sync-daemon job needs its window to survive the process, which is what this table is: one small
-- bookkeeping row per (workspace, project, job), upserted by the job and read by the read path's
-- cheap staleness check.
--
-- No existing relation could host it: `workspace_setup_progress` pins a closed onboarding
-- `step_key` CHECK, `document_index_jobs` requires NOT NULL document/revision FKs,
-- `skill_sync_state` is keyed by skill surface/root/slug, `workspace_tuning_overrides` is authored
-- governance, and `metric_snapshots` is append-only (a stamp needs upsert semantics and bounded
-- growth). Hence a new table rather than a reused settings row.
--
-- Forward-only. Creates one base table; no function, enum or policy outside it is touched.

create table if not exists public.retrieval_maintenance_state (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references public.workspaces(id) on delete cascade,
  project_id uuid references public.projects(id) on delete cascade,
  owner_id uuid not null,
  scope resource_scope not null default 'project',
  -- Which maintenance job this row stamps. One value today (`retrieval_embeddings`); the column
  -- exists so a sibling scope-level job can share the relation instead of adding another table.
  job text not null default 'retrieval_embeddings' check (
    octet_length(job) between 1 and 64
  ),
  completed_at timestamptz not null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint retrieval_maintenance_state_scope_check check (
    (scope = 'global' and project_id is null)
    or (scope = 'project' and project_id is not null)
  )
);

-- Natural key, split global vs project so a NULL project_id participates (DB_PLAN §2).
create unique index if not exists retrieval_maintenance_state_global_job_idx
  on public.retrieval_maintenance_state (workspace_id, job)
  where project_id is null;
create unique index if not exists retrieval_maintenance_state_project_job_idx
  on public.retrieval_maintenance_state (workspace_id, project_id, job)
  where project_id is not null;

-- The read path's staleness check is exactly this predicate; keep it index-only.
create index if not exists retrieval_maintenance_state_scope_completed_idx
  on public.retrieval_maintenance_state (workspace_id, project_id, job, completed_at desc);

alter table public.retrieval_maintenance_state enable row level security;

drop policy if exists "read retrieval maintenance state" on public.retrieval_maintenance_state;
create policy "read retrieval maintenance state"
  on public.retrieval_maintenance_state for select
  using (authz.can_read_workspace(workspace_id));

drop policy if exists "write retrieval maintenance state" on public.retrieval_maintenance_state;
create policy "write retrieval maintenance state"
  on public.retrieval_maintenance_state for all
  using (authz.can_write_workspace(workspace_id))
  with check (authz.can_write_workspace(workspace_id));
