-- Batch 19: Serai capability recipes are governed workflow contracts, not local scripts.

alter type resource_version_kind add value if not exists 'recipe';
alter type run_event_type add value if not exists 'RecipeLoaded';
alter type run_event_type add value if not exists 'RecipeRunStarted';

create type capability_recipe_status as enum ('draft', 'published', 'archived');
create type capability_recipe_version_status as enum ('draft', 'published');
create type recipe_run_plan_status as enum ('waiting_agent', 'waiting_approval', 'blocked');

create table capability_recipes (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references workspaces(id) on delete cascade,
  project_id uuid references projects(id) on delete cascade,
  owner_id uuid not null,
  scope resource_scope not null default 'project',
  slug text not null,
  title text not null,
  description text not null,
  purpose text not null,
  status capability_recipe_status not null default 'draft',
  current_version_id uuid,
  manifest jsonb not null default '{}'::jsonb,
  created_by uuid references agent_identities(id) on delete set null,
  receipt_id uuid references tool_call_receipts(id) on delete set null,
  metadata jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  published_at timestamptz,
  archived_at timestamptz,
  constraint capability_recipes_scope_check check (
    (scope = 'global' and project_id is null)
    or (scope = 'project' and project_id is not null)
  )
);

create unique index capability_recipes_slug_scope_idx
  on capability_recipes(workspace_id, coalesce(project_id, '00000000-0000-0000-0000-000000000000'::uuid), slug);

create table capability_recipe_versions (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references workspaces(id) on delete cascade,
  project_id uuid references projects(id) on delete cascade,
  owner_id uuid not null,
  scope resource_scope not null default 'project',
  recipe_id uuid not null references capability_recipes(id) on delete cascade,
  version_number integer not null check (version_number > 0),
  status capability_recipe_version_status not null default 'draft',
  manifest_hash text not null,
  manifest jsonb not null,
  source_format text not null default 'object' check (source_format in ('json', 'yaml', 'object')),
  source_receipt_id uuid references tool_call_receipts(id) on delete set null,
  created_by uuid references agent_identities(id) on delete set null,
  created_at timestamptz not null default now(),
  published_at timestamptz,
  constraint capability_recipe_versions_scope_check check (
    (scope = 'global' and project_id is null)
    or (scope = 'project' and project_id is not null)
  )
);

create unique index capability_recipe_versions_number_idx
  on capability_recipe_versions(recipe_id, version_number);

alter table capability_recipes
  add constraint capability_recipes_current_version_fk
  foreign key (current_version_id) references capability_recipe_versions(id) on delete set null;

create table recipe_run_plans (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references workspaces(id) on delete cascade,
  project_id uuid references projects(id) on delete cascade,
  owner_id uuid not null,
  scope resource_scope not null default 'project',
  recipe_id uuid not null references capability_recipes(id) on delete cascade,
  recipe_version_id uuid not null references capability_recipe_versions(id) on delete restrict,
  run_id uuid references runs(id) on delete set null,
  actor_id uuid references agent_identities(id) on delete set null,
  surface agent_surface not null,
  status recipe_run_plan_status not null,
  manifest_hash text not null,
  param_values jsonb not null default '{}'::jsonb,
  readiness jsonb not null default '{}'::jsonb,
  step_plan jsonb not null default '[]'::jsonb,
  approval_id uuid references approval_requests(id) on delete set null,
  receipt_id uuid references tool_call_receipts(id) on delete set null,
  metadata jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now(),
  constraint recipe_run_plans_scope_check check (
    (scope = 'global' and project_id is null)
    or (scope = 'project' and project_id is not null)
  )
);

create index recipe_run_plans_run_idx
  on recipe_run_plans(run_id)
  where run_id is not null;

alter table capability_recipes enable row level security;
alter table capability_recipe_versions enable row level security;
alter table recipe_run_plans enable row level security;

create policy "read recipes" on capability_recipes for select using (can_read_workspace(workspace_id));
create policy "write recipes" on capability_recipes for all using (can_write_workspace(workspace_id)) with check (can_write_workspace(workspace_id));
create policy "read recipe versions" on capability_recipe_versions for select using (can_read_workspace(workspace_id));
create policy "write recipe versions" on capability_recipe_versions for all using (can_write_workspace(workspace_id)) with check (can_write_workspace(workspace_id));
create policy "read recipe run plans" on recipe_run_plans for select using (can_read_workspace(workspace_id));
create policy "write recipe run plans" on recipe_run_plans for all using (can_write_workspace(workspace_id)) with check (can_write_workspace(workspace_id));
