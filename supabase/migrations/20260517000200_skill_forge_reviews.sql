create type skill_signal_kind as enum (
  'receipt-threshold',
  'tool-sequence',
  'loaded-skill-used',
  'existing-skill-gap',
  'user-correction',
  'workflow-correction',
  'error-recovery',
  'integration-pattern',
  'repo-convention',
  'explicit-human-request'
);

create type skill_forge_action as enum (
  'update-loaded-skill',
  'update-existing-skill',
  'add-support-file',
  'create-umbrella-skill',
  'record-no-skill'
);

create type skill_usage_lifecycle as enum ('active', 'stale', 'archived', 'pinned');

create table skill_forge_reviews (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references workspaces(id) on delete cascade,
  project_id uuid references projects(id) on delete cascade,
  owner_id uuid not null,
  scope resource_scope not null default 'project',
  session_id uuid references sessions(id) on delete set null,
  actor_id uuid references agent_identities(id) on delete set null,
  surface agent_surface not null,
  task text,
  action skill_forge_action not null,
  target_skill_id uuid references skill_candidates(id) on delete set null,
  candidate_id uuid references skill_candidates(id) on delete set null,
  confidence numeric not null default 0,
  rationale text not null,
  no_skill_reason text,
  source_receipt_ids uuid[] not null default '{}'::uuid[],
  signals jsonb not null default '[]'::jsonb,
  support_files jsonb not null default '[]'::jsonb,
  evidence jsonb not null default '{}'::jsonb,
  validation jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now(),
  constraint skill_forge_reviews_scope_check check (
    (scope = 'global' and project_id is null)
    or (scope = 'project' and project_id is not null)
  )
);

create table skill_usage_records (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references workspaces(id) on delete cascade,
  project_id uuid references projects(id) on delete cascade,
  owner_id uuid not null,
  scope resource_scope not null default 'project',
  skill_id uuid not null,
  name text not null,
  origin skill_origin not null default 'agent',
  lifecycle_state skill_usage_lifecycle not null default 'active',
  agent_created boolean not null default false,
  pinned boolean not null default false,
  view_count integer not null default 0,
  use_count integer not null default 0,
  patch_count integer not null default 0,
  last_viewed_at timestamptz,
  last_used_at timestamptz,
  last_patched_at timestamptz,
  archived_at timestamptz,
  metadata jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint skill_usage_records_scope_check check (
    (scope = 'global' and project_id is null)
    or (scope = 'project' and project_id is not null)
  )
);

create table skill_support_files (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references workspaces(id) on delete cascade,
  project_id uuid references projects(id) on delete cascade,
  owner_id uuid not null,
  scope resource_scope not null default 'project',
  candidate_id uuid references skill_candidates(id) on delete cascade,
  package_id uuid references skill_packages(id) on delete cascade,
  path text not null,
  kind text not null check (kind in ('reference', 'template', 'script', 'asset')),
  purpose text not null,
  source_hash text,
  source_receipt_ids uuid[] not null default '{}'::uuid[],
  created_at timestamptz not null default now(),
  constraint skill_support_files_safe_path check (
    path !~ '^/' and path !~ '\\.\\.' and (
      path like 'references/%'
      or path like 'templates/%'
      or path like 'scripts/%'
      or path like 'assets/%'
    )
  ),
  constraint skill_support_files_scope_check check (
    (scope = 'global' and project_id is null)
    or (scope = 'project' and project_id is not null)
  )
);

create table skill_curation_runs (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references workspaces(id) on delete cascade,
  project_id uuid references projects(id) on delete cascade,
  owner_id uuid not null,
  scope resource_scope not null default 'project',
  actor_id uuid references agent_identities(id) on delete set null,
  actions jsonb not null default '[]'::jsonb,
  summary jsonb not null default '{}'::jsonb,
  policy jsonb not null default '{}'::jsonb,
  dry_run boolean not null default true,
  created_at timestamptz not null default now(),
  constraint skill_curation_runs_scope_check check (
    (scope = 'global' and project_id is null)
    or (scope = 'project' and project_id is not null)
  )
);

create index skill_forge_reviews_workspace_created_idx on skill_forge_reviews(workspace_id, created_at desc);
create index skill_forge_reviews_actor_idx on skill_forge_reviews(actor_id, created_at desc);
create index skill_usage_records_workspace_idx on skill_usage_records(workspace_id, lifecycle_state, updated_at desc);
create unique index skill_usage_records_skill_idx on skill_usage_records(workspace_id, skill_id);
create index skill_support_files_candidate_idx on skill_support_files(candidate_id);
create index skill_curation_runs_workspace_created_idx on skill_curation_runs(workspace_id, created_at desc);

alter table skill_forge_reviews enable row level security;
alter table skill_usage_records enable row level security;
alter table skill_support_files enable row level security;
alter table skill_curation_runs enable row level security;

create policy "read skill forge reviews" on skill_forge_reviews for select using (can_read_workspace(workspace_id));
create policy "write skill forge reviews" on skill_forge_reviews for all using (can_write_workspace(workspace_id)) with check (can_write_workspace(workspace_id));
create policy "read skill usage records" on skill_usage_records for select using (can_read_workspace(workspace_id));
create policy "write skill usage records" on skill_usage_records for all using (can_write_workspace(workspace_id)) with check (can_write_workspace(workspace_id));
create policy "read skill support files" on skill_support_files for select using (can_read_workspace(workspace_id));
create policy "write skill support files" on skill_support_files for all using (can_write_workspace(workspace_id)) with check (can_write_workspace(workspace_id));
create policy "read skill curation runs" on skill_curation_runs for select using (can_read_workspace(workspace_id));
create policy "write skill curation runs" on skill_curation_runs for all using (can_write_workspace(workspace_id)) with check (can_write_workspace(workspace_id));
