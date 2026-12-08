-- Batch 15: durable approval decisions and Goose-simple tool trust presets.

alter type resource_version_kind add value if not exists 'policy-bundle';
alter type run_event_type add value if not exists 'ApprovalDecided';

alter table approval_requests
  add column if not exists run_id uuid references runs(id) on delete set null,
  add column if not exists policy_decision_event_id uuid references policy_decision_events(id) on delete set null,
  add column if not exists request_receipt_id uuid references tool_call_receipts(id) on delete set null,
  add column if not exists decision_reason text,
  add column if not exists decision_receipt_id uuid references tool_call_receipts(id) on delete set null;

create index if not exists approval_requests_run_idx
  on approval_requests(run_id)
  where run_id is not null;

create index if not exists approval_requests_decision_receipt_idx
  on approval_requests(decision_receipt_id)
  where decision_receipt_id is not null;

create table if not exists tool_trust_presets (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references workspaces(id) on delete cascade,
  project_id uuid references projects(id) on delete cascade,
  owner_id uuid not null,
  scope resource_scope not null default 'project',
  trust_scope text not null default 'project' check (trust_scope in ('workspace', 'project', 'session')),
  role_scope text check (role_scope in ('owner', 'admin', 'editor', 'operator', 'viewer')),
  actor_id uuid references agent_identities(id) on delete cascade,
  surface agent_surface,
  session_id uuid references sessions(id) on delete cascade,
  tool_pattern text not null,
  risk risk_level,
  decision text not null check (decision in ('always_allow', 'ask_before', 'never_allow')),
  reason text not null,
  expires_at timestamptz,
  created_by uuid references agent_identities(id) on delete set null,
  cedar_policy_id text not null,
  policy_bundle_key text not null,
  policy_bundle_version text not null,
  policy_bundle_version_id uuid references resource_versions(id) on delete set null,
  receipt_id uuid references tool_call_receipts(id) on delete set null,
  metadata jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint tool_trust_presets_scope_check check (
    (scope = 'global' and project_id is null)
    or (scope = 'project' and project_id is not null)
  ),
  constraint tool_trust_presets_session_scope_check check (
    trust_scope <> 'session' or session_id is not null
  )
);

create unique index if not exists tool_trust_presets_unique_matrix_idx
  on tool_trust_presets (
    workspace_id,
    project_id,
    trust_scope,
    role_scope,
    actor_id,
    surface,
    session_id,
    tool_pattern,
    risk
  )
  nulls not distinct;

create index if not exists tool_trust_presets_scope_idx
  on tool_trust_presets(workspace_id, project_id, decision, updated_at desc);

create index if not exists tool_trust_presets_expiry_idx
  on tool_trust_presets(expires_at)
  where expires_at is not null;

alter table tool_trust_presets enable row level security;

create policy "read tool trust presets"
on tool_trust_presets
for select
using (can_read_workspace(workspace_id));

create policy "write tool trust presets"
on tool_trust_presets
for all
using (can_write_workspace(workspace_id))
with check (can_write_workspace(workspace_id));
