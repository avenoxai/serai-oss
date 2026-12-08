create table if not exists policy_bundles (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references workspaces(id) on delete cascade,
  project_id uuid references projects(id) on delete cascade,
  scope resource_scope not null,
  bundle_key text not null,
  name text not null,
  version text not null,
  namespace text not null default 'Vegrun',
  description text,
  status text not null default 'draft' check (status in ('draft', 'active', 'archived')),
  cedar_schema jsonb not null default '{}'::jsonb,
  source_receipt_id uuid references tool_call_receipts(id) on delete set null,
  created_by uuid references agent_identities(id) on delete set null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint policy_bundles_scope_check check (
    (scope = 'global' and project_id is null) or
    (scope = 'project' and project_id is not null)
  )
);

create table if not exists policy_rules (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references workspaces(id) on delete cascade,
  project_id uuid references projects(id) on delete cascade,
  scope resource_scope not null,
  bundle_id uuid not null references policy_bundles(id) on delete cascade,
  rule_key text not null,
  effect text not null check (effect in ('permit', 'forbid')),
  resource_kind text not null check (resource_kind in ('Tool', 'Memory', 'Skill', 'Receipt', 'ContextSource', '*')),
  action_family text not null,
  cedar_policy text not null,
  metadata jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now(),
  constraint policy_rules_scope_check check (
    (scope = 'global' and project_id is null) or
    (scope = 'project' and project_id is not null)
  ),
  constraint policy_rules_unique_key unique (bundle_id, rule_key)
);

create table if not exists policy_decision_events (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references workspaces(id) on delete cascade,
  project_id uuid references projects(id) on delete cascade,
  scope resource_scope not null,
  actor_id uuid references agent_identities(id) on delete set null,
  session_id uuid references sessions(id) on delete set null,
  bundle_id uuid references policy_bundles(id) on delete set null,
  bundle_key text not null,
  bundle_version text not null,
  decision text not null check (decision in ('allow', 'block', 'needs_approval')),
  resource_kind text not null check (resource_kind in ('Tool', 'Memory', 'Skill', 'Receipt', 'ContextSource')),
  resource_id text not null,
  action_family text not null,
  risk_level risk_level,
  matched_policy_ids text[] not null default '{}'::text[],
  sliced_policy_ids text[] not null default '{}'::text[],
  evaluation_ms numeric(10, 4) not null default 0,
  input_hash text,
  metadata jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now(),
  expires_at timestamptz not null default (now() + interval '90 days'),
  constraint policy_decision_events_scope_check check (
    (scope = 'global' and project_id is null) or
    (scope = 'project' and project_id is not null)
  )
);

create table if not exists policy_test_cases (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references workspaces(id) on delete cascade,
  project_id uuid references projects(id) on delete cascade,
  scope resource_scope not null,
  bundle_id uuid references policy_bundles(id) on delete cascade,
  name text not null,
  input jsonb not null,
  expected_decision text not null check (expected_decision in ('allow', 'block', 'needs_approval')),
  created_at timestamptz not null default now(),
  constraint policy_test_cases_scope_check check (
    (scope = 'global' and project_id is null) or
    (scope = 'project' and project_id is not null)
  )
);

create table if not exists policy_simulation_runs (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references workspaces(id) on delete cascade,
  project_id uuid references projects(id) on delete cascade,
  scope resource_scope not null,
  bundle_id uuid references policy_bundles(id) on delete set null,
  actor_id uuid references agent_identities(id) on delete set null,
  status text not null default 'passed' check (status in ('passed', 'failed')),
  total_cases integer not null default 0 check (total_cases >= 0),
  failed_cases integer not null default 0 check (failed_cases >= 0),
  p95_eval_ms numeric(10, 4),
  results jsonb not null default '[]'::jsonb,
  created_at timestamptz not null default now(),
  constraint policy_simulation_runs_scope_check check (
    (scope = 'global' and project_id is null) or
    (scope = 'project' and project_id is not null)
  )
);

create index if not exists policy_bundles_workspace_status_idx
  on policy_bundles(workspace_id, project_id, status, updated_at desc);

create unique index if not exists policy_bundles_unique_version_idx
  on policy_bundles(workspace_id, coalesce(project_id, '00000000-0000-0000-0000-000000000000'::uuid), bundle_key, version);

create index if not exists policy_rules_slice_idx
  on policy_rules(workspace_id, project_id, resource_kind, action_family);

create index if not exists policy_decision_events_workspace_created_idx
  on policy_decision_events(workspace_id, project_id, created_at desc);

create index if not exists policy_decision_events_expiry_idx
  on policy_decision_events(expires_at);

create index if not exists policy_test_cases_bundle_idx
  on policy_test_cases(bundle_id, name);

create index if not exists policy_simulation_runs_bundle_idx
  on policy_simulation_runs(bundle_id, created_at desc);

create or replace function purge_expired_policy_decision_events()
returns integer
language plpgsql
security definer
set search_path = public
as $$
declare
  deleted_count integer;
begin
  delete from policy_decision_events
  where expires_at < now();

  get diagnostics deleted_count = row_count;
  return deleted_count;
end;
$$;

alter table policy_bundles enable row level security;
alter table policy_rules enable row level security;
alter table policy_decision_events enable row level security;
alter table policy_test_cases enable row level security;
alter table policy_simulation_runs enable row level security;

create policy "read policy bundles"
on policy_bundles
for select
using (can_read_workspace(workspace_id));

create policy "admin policy bundles"
on policy_bundles
for all
using (can_admin_workspace(workspace_id))
with check (can_admin_workspace(workspace_id));

create policy "read policy rules"
on policy_rules
for select
using (can_read_workspace(workspace_id));

create policy "admin policy rules"
on policy_rules
for all
using (can_admin_workspace(workspace_id))
with check (can_admin_workspace(workspace_id));

create policy "read policy decision events"
on policy_decision_events
for select
using (can_read_workspace(workspace_id));

create policy "write policy decision events"
on policy_decision_events
for all
using (can_write_workspace(workspace_id))
with check (can_write_workspace(workspace_id));

create policy "read policy test cases"
on policy_test_cases
for select
using (can_read_workspace(workspace_id));

create policy "admin policy test cases"
on policy_test_cases
for all
using (can_admin_workspace(workspace_id))
with check (can_admin_workspace(workspace_id));

create policy "read policy simulation runs"
on policy_simulation_runs
for select
using (can_read_workspace(workspace_id));

create policy "write policy simulation runs"
on policy_simulation_runs
for all
using (can_write_workspace(workspace_id))
with check (can_write_workspace(workspace_id));
