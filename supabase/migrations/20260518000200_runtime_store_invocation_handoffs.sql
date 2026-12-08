-- Harden the agent-first runtime spine: replay-safe receipts, input-bound
-- approvals, governed invocation attempts, and cross-agent handoffs.

alter table approval_requests
  add column if not exists surface agent_surface,
  add column if not exists session_id uuid references sessions(id) on delete set null,
  add column if not exists request_hash text,
  add column if not exists input_hash text,
  add column if not exists reusable boolean not null default false,
  add column if not exists decided_by uuid,
  add column if not exists consumed_at timestamptz,
  add column if not exists consumed_receipt_id uuid,
  add column if not exists metadata jsonb not null default '{}'::jsonb;

alter table approval_requests
  add constraint approval_requests_consumed_receipt_fk
  foreign key (consumed_receipt_id) references tool_call_receipts(id) on delete set null;

create unique index if not exists approval_requests_request_hash_idx
  on approval_requests(workspace_id, actor_id, request_hash)
  where request_hash is not null;

create index if not exists approval_requests_input_hash_idx
  on approval_requests(workspace_id, tool_name, input_hash)
  where input_hash is not null;

alter table tool_call_receipts
  add column if not exists idempotency_key text,
  add column if not exists request_hash text,
  add column if not exists sequence integer;

create unique index if not exists tool_call_receipts_idempotency_idx
  on tool_call_receipts(workspace_id, actor_id, idempotency_key)
  where idempotency_key is not null;

create unique index if not exists tool_call_receipts_hash_idx
  on tool_call_receipts(workspace_id, receipt_hash);

create index if not exists tool_call_receipts_session_sequence_idx
  on tool_call_receipts(workspace_id, project_id, actor_id, session_id, sequence);

create table if not exists approval_consumptions (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references workspaces(id) on delete cascade,
  project_id uuid references projects(id) on delete cascade,
  approval_id uuid not null references approval_requests(id) on delete cascade,
  receipt_id uuid not null references tool_call_receipts(id) on delete cascade,
  actor_id uuid not null references agent_identities(id) on delete cascade,
  input_hash text,
  consumed_at timestamptz not null default now(),
  unique (approval_id),
  unique (receipt_id)
);

create table if not exists tool_invocation_attempts (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references workspaces(id) on delete cascade,
  project_id uuid references projects(id) on delete cascade,
  owner_id uuid not null,
  scope resource_scope not null default 'project',
  actor_id uuid not null references agent_identities(id) on delete cascade,
  session_id uuid references sessions(id) on delete set null,
  tool_name text not null,
  canonical_tool_id uuid references tool_catalog_entries(id) on delete set null,
  provider text not null,
  input_hash text not null,
  approval_id uuid references approval_requests(id) on delete set null,
  receipt_id uuid references tool_call_receipts(id) on delete set null,
  status receipt_status not null,
  idempotency_key text,
  provider_trace_id text,
  metadata jsonb not null default '{}'::jsonb,
  started_at timestamptz not null default now(),
  completed_at timestamptz,
  constraint tool_invocation_attempts_scope_check check (
    (scope = 'global' and project_id is null)
    or (scope = 'project' and project_id is not null)
  )
);

create unique index if not exists tool_invocation_attempts_idempotency_idx
  on tool_invocation_attempts(workspace_id, actor_id, idempotency_key)
  where idempotency_key is not null;

create index if not exists tool_invocation_attempts_workspace_started_idx
  on tool_invocation_attempts(workspace_id, started_at desc);

create table if not exists agent_handoffs (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references workspaces(id) on delete cascade,
  project_id uuid references projects(id) on delete cascade,
  owner_id uuid not null,
  scope resource_scope not null default 'project',
  source_actor_id uuid not null references agent_identities(id) on delete cascade,
  source_surface agent_surface not null,
  target_actor_id uuid references agent_identities(id) on delete set null,
  target_surface agent_surface,
  task text not null,
  summary text not null,
  receipt_ids uuid[] not null default '{}'::uuid[],
  memory_ids uuid[] not null default '{}'::uuid[],
  file_refs text[] not null default '{}'::text[],
  pending_approval_ids uuid[] not null default '{}'::uuid[],
  skill_ids uuid[] not null default '{}'::uuid[],
  blockers text[] not null default '{}'::text[],
  context_snapshot_id text,
  expires_at timestamptz,
  status text not null default 'open' check (status in ('open', 'loaded', 'expired')),
  handoff_hash text not null,
  metadata jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now(),
  loaded_at timestamptz,
  loaded_by_actor_id uuid references agent_identities(id) on delete set null,
  constraint agent_handoffs_scope_check check (
    (scope = 'global' and project_id is null)
    or (scope = 'project' and project_id is not null)
  )
);

create unique index if not exists agent_handoffs_hash_idx
  on agent_handoffs(workspace_id, handoff_hash);

create index if not exists agent_handoffs_workspace_status_idx
  on agent_handoffs(workspace_id, status, created_at desc);

alter table approval_consumptions enable row level security;
alter table tool_invocation_attempts enable row level security;
alter table agent_handoffs enable row level security;

create policy "read approval consumptions" on approval_consumptions
  for select using (can_read_workspace(workspace_id));
create policy "write approval consumptions" on approval_consumptions
  for insert with check (can_write_workspace(workspace_id));

create policy "read tool invocation attempts" on tool_invocation_attempts
  for select using (can_read_workspace(workspace_id));
create policy "write tool invocation attempts" on tool_invocation_attempts
  for insert with check (can_write_workspace(workspace_id));

create policy "read agent handoffs" on agent_handoffs
  for select using (can_read_workspace(workspace_id));
create policy "write agent handoffs" on agent_handoffs
  for insert with check (can_write_workspace(workspace_id));
create policy "update agent handoff load state" on agent_handoffs
  for update using (can_write_workspace(workspace_id)) with check (can_write_workspace(workspace_id));
