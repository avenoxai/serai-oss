-- Batch 20: persistent scheduled workflow tasks, governed delegation, and compaction artifacts.

alter type resource_version_kind add value if not exists 'workflow-schedule';
alter type resource_version_kind add value if not exists 'workflow-task';
alter type resource_version_kind add value if not exists 'delegation-record';
alter type resource_version_kind add value if not exists 'compaction-artifact';

alter type run_event_type add value if not exists 'DelegationStarted';
alter type run_event_type add value if not exists 'DelegationResult';
alter type run_event_type add value if not exists 'CheckpointWritten';
alter type run_event_type add value if not exists 'CompactionArtifactWritten';

create type workflow_schedule_status as enum ('active', 'paused', 'archived');
create type workflow_schedule_target_kind as enum ('recipe', 'tool', 'workflow');
create type workflow_task_kind as enum ('delegation', 'scheduled-run', 'manual');
create type workflow_task_status as enum ('waiting_agent', 'waiting_approval', 'running', 'blocked', 'cancelled', 'succeeded', 'failed');
create type delegation_record_status as enum ('waiting_agent', 'waiting_approval', 'running', 'cancelled', 'succeeded', 'failed', 'blocked');
create type compaction_artifact_kind as enum ('run-summary', 'receipt-range', 'tool-output', 'chat-summary', 'retrieval-claim');

create table workflow_schedules (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references workspaces(id) on delete cascade,
  project_id uuid references projects(id) on delete cascade,
  owner_id uuid not null,
  scope resource_scope not null default 'project',
  actor_id uuid not null references agent_identities(id) on delete cascade,
  surface agent_surface not null,
  name text not null,
  description text,
  status workflow_schedule_status not null default 'active',
  target_kind workflow_schedule_target_kind not null,
  target_recipe_id uuid references capability_recipes(id) on delete set null,
  target_recipe_slug text,
  target_tool_name text,
  target_workflow_id uuid,
  param_values jsonb not null default '{}'::jsonb,
  tool_input jsonb not null default '{}'::jsonb,
  interval_minutes integer check (interval_minutes is null or interval_minutes > 0),
  timezone text,
  next_run_at timestamptz not null,
  last_run_at timestamptz,
  last_run_id uuid references runs(id) on delete set null,
  last_task_id uuid,
  created_by uuid references agent_identities(id) on delete set null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  paused_at timestamptz,
  archived_at timestamptz,
  receipt_id uuid references tool_call_receipts(id) on delete set null,
  metadata jsonb not null default '{}'::jsonb,
  constraint workflow_schedules_scope_check check (
    (scope = 'global' and project_id is null)
    or (scope = 'project' and project_id is not null)
  ),
  constraint workflow_schedules_target_check check (
    (target_kind = 'recipe' and (target_recipe_id is not null or target_recipe_slug is not null))
    or (target_kind = 'tool' and target_tool_name is not null)
    or (target_kind = 'workflow' and target_workflow_id is not null)
  )
);

create index workflow_schedules_due_idx
  on workflow_schedules(workspace_id, project_id, status, next_run_at);

create unique index workflow_schedules_idempotency_idx
  on workflow_schedules(workspace_id, coalesce(project_id, '00000000-0000-0000-0000-000000000000'::uuid), (metadata->>'idempotencyKey'))
  where metadata ? 'idempotencyKey';

create table workflow_tasks (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references workspaces(id) on delete cascade,
  project_id uuid references projects(id) on delete cascade,
  owner_id uuid not null,
  scope resource_scope not null default 'project',
  kind workflow_task_kind not null,
  status workflow_task_status not null,
  title text not null,
  description text,
  run_id uuid references runs(id) on delete set null,
  schedule_id uuid references workflow_schedules(id) on delete set null,
  recipe_run_plan_id uuid references recipe_run_plans(id) on delete set null,
  delegation_id uuid,
  actor_id uuid not null references agent_identities(id) on delete cascade,
  assigned_actor_id uuid references agent_identities(id) on delete set null,
  assigned_surface agent_surface,
  provider_adapter text,
  target_tool_name text,
  target_recipe_id uuid references capability_recipes(id) on delete set null,
  target_recipe_slug text,
  target_workflow_id uuid,
  approval_id uuid references approval_requests(id) on delete set null,
  receipt_id uuid references tool_call_receipts(id) on delete set null,
  result_receipt_id uuid references tool_call_receipts(id) on delete set null,
  idempotency_key text,
  safe_input jsonb not null default '{}'::jsonb,
  safe_result jsonb not null default '{}'::jsonb,
  source_receipt_ids uuid[] not null default '{}'::uuid[],
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  started_at timestamptz,
  completed_at timestamptz,
  cancelled_at timestamptz,
  cancel_reason text,
  error text,
  metadata jsonb not null default '{}'::jsonb,
  constraint workflow_tasks_scope_check check (
    (scope = 'global' and project_id is null)
    or (scope = 'project' and project_id is not null)
  )
);

create unique index workflow_tasks_idempotency_idx
  on workflow_tasks(workspace_id, coalesce(project_id, '00000000-0000-0000-0000-000000000000'::uuid), actor_id, idempotency_key)
  where idempotency_key is not null;

create index workflow_tasks_schedule_idx
  on workflow_tasks(schedule_id)
  where schedule_id is not null;

create index workflow_tasks_run_idx
  on workflow_tasks(run_id)
  where run_id is not null;

create table delegation_records (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references workspaces(id) on delete cascade,
  project_id uuid references projects(id) on delete cascade,
  owner_id uuid not null,
  scope resource_scope not null default 'project',
  task_id uuid not null references workflow_tasks(id) on delete cascade,
  run_id uuid references runs(id) on delete set null,
  actor_id uuid not null references agent_identities(id) on delete cascade,
  assigned_actor_id uuid references agent_identities(id) on delete set null,
  assigned_surface agent_surface,
  provider_adapter text,
  target_tool_name text,
  target_recipe_id uuid references capability_recipes(id) on delete set null,
  target_workflow_id uuid,
  status delegation_record_status not null,
  approval_id uuid references approval_requests(id) on delete set null,
  receipt_id uuid references tool_call_receipts(id) on delete set null,
  result_receipt_id uuid references tool_call_receipts(id) on delete set null,
  instructions text not null,
  safe_context jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  completed_at timestamptz,
  metadata jsonb not null default '{}'::jsonb,
  constraint delegation_records_scope_check check (
    (scope = 'global' and project_id is null)
    or (scope = 'project' and project_id is not null)
  )
);

alter table workflow_tasks
  add constraint workflow_tasks_delegation_fk
  foreign key (delegation_id) references delegation_records(id) on delete set null;

alter table workflow_schedules
  add constraint workflow_schedules_last_task_fk
  foreign key (last_task_id) references workflow_tasks(id) on delete set null;

create index delegation_records_task_idx
  on delegation_records(task_id);

create table compaction_artifacts (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references workspaces(id) on delete cascade,
  project_id uuid references projects(id) on delete cascade,
  owner_id uuid not null,
  scope resource_scope not null default 'project',
  kind compaction_artifact_kind not null,
  title text not null,
  summary text not null,
  actor_id uuid not null references agent_identities(id) on delete cascade,
  surface agent_surface not null,
  session_id uuid references sessions(id) on delete set null,
  run_id uuid references runs(id) on delete set null,
  source_run_id uuid references runs(id) on delete set null,
  source_event_ids uuid[] not null default '{}'::uuid[],
  source_receipt_ids uuid[] not null default '{}'::uuid[],
  safe_content jsonb not null default '{}'::jsonb,
  content_hash text not null,
  receipt_id uuid references tool_call_receipts(id) on delete set null,
  created_at timestamptz not null default now(),
  metadata jsonb not null default '{}'::jsonb,
  constraint compaction_artifacts_scope_check check (
    (scope = 'global' and project_id is null)
    or (scope = 'project' and project_id is not null)
  )
);

create index compaction_artifacts_source_receipts_gin
  on compaction_artifacts using gin(source_receipt_ids);

create unique index compaction_artifacts_idempotency_idx
  on compaction_artifacts(workspace_id, coalesce(project_id, '00000000-0000-0000-0000-000000000000'::uuid), (metadata->>'idempotencyKey'))
  where metadata ? 'idempotencyKey';

alter table workflow_schedules enable row level security;
alter table workflow_tasks enable row level security;
alter table delegation_records enable row level security;
alter table compaction_artifacts enable row level security;

create policy "read workflow schedules" on workflow_schedules for select using (can_read_workspace(workspace_id));
create policy "write workflow schedules" on workflow_schedules for all using (can_write_workspace(workspace_id)) with check (can_write_workspace(workspace_id));
create policy "read workflow tasks" on workflow_tasks for select using (can_read_workspace(workspace_id));
create policy "write workflow tasks" on workflow_tasks for all using (can_write_workspace(workspace_id)) with check (can_write_workspace(workspace_id));
create policy "read delegation records" on delegation_records for select using (can_read_workspace(workspace_id));
create policy "write delegation records" on delegation_records for all using (can_write_workspace(workspace_id)) with check (can_write_workspace(workspace_id));
create policy "read compaction artifacts" on compaction_artifacts for select using (can_read_workspace(workspace_id));
create policy "write compaction artifacts" on compaction_artifacts for all using (can_write_workspace(workspace_id)) with check (can_write_workspace(workspace_id));
