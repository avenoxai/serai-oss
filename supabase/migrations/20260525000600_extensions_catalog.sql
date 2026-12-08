-- Batch 17: governed extension catalog, workspace installs, project bindings,
-- and per-session activations/readiness.

alter type resource_version_kind add value if not exists 'extension-catalog-entry';
alter type resource_version_kind add value if not exists 'extension-install';
alter type resource_version_kind add value if not exists 'project-tool-binding';
alter type resource_version_kind add value if not exists 'session-extension-activation';

alter table tool_catalog_entries
  add column if not exists metadata jsonb not null default '{}'::jsonb;

create table if not exists extension_catalog_entries (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references workspaces(id) on delete cascade,
  project_id uuid references projects(id) on delete cascade,
  owner_id uuid not null,
  scope resource_scope not null default 'global',
  source_type text not null check (source_type in ('native', 'composio', 'mcp-stdio', 'mcp-streamable-http', 'manual', 'acp')),
  provider integration_provider not null,
  slug text not null,
  display_name text not null,
  description text not null default '',
  tools jsonb not null default '[]'::jsonb,
  credential_requirements jsonb not null default '[]'::jsonb,
  default_allowlist text[] not null default '{}',
  descriptor jsonb not null default '{}'::jsonb,
  metadata jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now(),
  constraint extension_catalog_entries_scope_check check (
    (scope = 'global' and project_id is null)
    or (scope = 'project' and project_id is not null)
  )
);

create unique index if not exists extension_catalog_entries_slug_idx
  on extension_catalog_entries(workspace_id, coalesce(project_id, '00000000-0000-0000-0000-000000000000'::uuid), slug);

create table if not exists workspace_extension_installs (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references workspaces(id) on delete cascade,
  project_id uuid references projects(id) on delete cascade,
  owner_id uuid not null,
  scope resource_scope not null default 'global',
  catalog_entry_id uuid not null references extension_catalog_entries(id) on delete cascade,
  installed_by uuid references agent_identities(id) on delete set null,
  status text not null default 'installed' check (status in ('installed', 'disabled')),
  credential_refs jsonb not null default '{}'::jsonb,
  config jsonb not null default '{}'::jsonb,
  metadata jsonb not null default '{}'::jsonb,
  installed_at timestamptz not null default now(),
  disabled_at timestamptz,
  disabled_by uuid references agent_identities(id) on delete set null,
  constraint workspace_extension_installs_scope_check check (scope = 'global' and project_id is null)
);

create index if not exists workspace_extension_installs_catalog_idx
  on workspace_extension_installs(workspace_id, catalog_entry_id, status);

create table if not exists project_tool_bindings (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references workspaces(id) on delete cascade,
  project_id uuid not null references projects(id) on delete cascade,
  owner_id uuid not null,
  scope resource_scope not null default 'project',
  install_id uuid not null references workspace_extension_installs(id) on delete cascade,
  catalog_entry_id uuid not null references extension_catalog_entries(id) on delete cascade,
  tool_slug text not null,
  tool_id uuid not null references tool_catalog_entries(id) on delete cascade,
  allowed_surfaces text[] not null default '{}',
  status text not null default 'active' check (status in ('active', 'disabled', 'needs_credentials', 'degraded')),
  bound_by uuid references agent_identities(id) on delete set null,
  bound_at timestamptz not null default now(),
  metadata jsonb not null default '{}'::jsonb,
  constraint project_tool_bindings_scope_check check (scope = 'project' and project_id is not null)
);

create unique index if not exists project_tool_bindings_unique_tool_idx
  on project_tool_bindings(workspace_id, project_id, install_id, tool_slug);

create table if not exists session_extension_activations (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references workspaces(id) on delete cascade,
  project_id uuid not null references projects(id) on delete cascade,
  owner_id uuid not null,
  scope resource_scope not null default 'project',
  install_id uuid not null references workspace_extension_installs(id) on delete cascade,
  binding_id uuid not null references project_tool_bindings(id) on delete cascade,
  catalog_entry_id uuid not null references extension_catalog_entries(id) on delete cascade,
  tool_id uuid not null references tool_catalog_entries(id) on delete cascade,
  session_id uuid references sessions(id) on delete cascade,
  actor_id uuid references agent_identities(id) on delete set null,
  surface agent_surface not null,
  readiness jsonb not null default '{}'::jsonb,
  metadata jsonb not null default '{}'::jsonb,
  activated_at timestamptz not null default now(),
  constraint session_extension_activations_scope_check check (scope = 'project' and project_id is not null)
);

create index if not exists session_extension_activations_session_idx
  on session_extension_activations(workspace_id, project_id, session_id, activated_at desc);

alter table extension_catalog_entries enable row level security;
alter table workspace_extension_installs enable row level security;
alter table project_tool_bindings enable row level security;
alter table session_extension_activations enable row level security;

create policy "read extension catalog"
on extension_catalog_entries for select
using (can_read_workspace(workspace_id));

create policy "admin extension catalog"
on extension_catalog_entries for all
using (can_admin_workspace(workspace_id))
with check (can_admin_workspace(workspace_id));

create policy "read extension installs"
on workspace_extension_installs for select
using (can_read_workspace(workspace_id));

create policy "admin extension installs"
on workspace_extension_installs for all
using (can_admin_workspace(workspace_id))
with check (can_admin_workspace(workspace_id));

create policy "read project tool bindings"
on project_tool_bindings for select
using (can_read_workspace(workspace_id));

create policy "admin project tool bindings"
on project_tool_bindings for all
using (can_admin_workspace(workspace_id))
with check (can_admin_workspace(workspace_id));

create policy "read session extension activations"
on session_extension_activations for select
using (can_read_workspace(workspace_id));

create policy "admin session extension activations"
on session_extension_activations for all
using (can_admin_workspace(workspace_id))
with check (can_admin_workspace(workspace_id));
