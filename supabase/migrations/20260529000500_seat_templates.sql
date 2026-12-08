-- Seat templates ("positions"): owner-defined onboarding defaults a new seat inherits
-- — base role, risk ceiling, capability grants, default data-sharing audience, and tool
-- allow/ask/deny defaults. The four built-in *system* positions are computed at runtime
-- and are NOT stored here; this table holds only owner-authored (workspace) positions,
-- which shadow a system position when they reuse its key.

alter type resource_version_kind add value if not exists 'seat-template';

create table if not exists seat_templates (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references workspaces(id) on delete cascade,
  project_id uuid references projects(id) on delete cascade,
  scope resource_scope not null default 'global',
  key text not null,
  label text not null,
  description text,
  source text not null default 'workspace' check (source in ('system', 'workspace')),
  status text not null default 'active' check (status in ('active', 'archived')),
  base_role seat_role not null,
  risk_ceiling risk_level not null default 'write',
  default_audience text not null default 'seat-private'
    check (default_audience in ('seat-private', 'seat-crew', 'project-shared', 'workspace-shared')),
  capabilities jsonb not null default '{}'::jsonb,
  tool_defaults jsonb not null default '[]'::jsonb,
  is_default boolean not null default false,
  created_by uuid references agent_identities(id) on delete set null,
  source_receipt_ids uuid[] not null default '{}'::uuid[],
  metadata jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  -- Ownership of the workspace is controlled by workspaces.owner_id; a position can
  -- never confer the owner role.
  constraint seat_templates_base_role_not_owner check (base_role <> 'owner'),
  constraint seat_templates_scope_target_check check (
    (scope = 'global' and project_id is null)
    or (scope = 'project' and project_id is not null)
  ),
  constraint seat_templates_workspace_key_unique unique (workspace_id, key)
);

create index if not exists seat_templates_workspace_idx
  on seat_templates(workspace_id, status, updated_at desc);

alter table seat_templates enable row level security;

-- A seat records the position it was onboarded under: the durable key (stable across
-- built-in positions, which carry synthetic ids) plus the resolved row id for audit.
alter table workspace_members add column if not exists seat_template_key text;
alter table workspace_members add column if not exists seat_template_id uuid references seat_templates(id) on delete set null;
