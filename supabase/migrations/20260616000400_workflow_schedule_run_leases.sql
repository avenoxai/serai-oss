-- Workflow schedule due-run leases.
-- A scheduler tick claims a due schedule before materializing the task, preventing
-- concurrent runners from firing the same due item while preserving lease expiry
-- for crash recovery.

alter table workflow_schedules add column if not exists version integer not null default 1;
alter table workflow_schedules add column if not exists claimed_by_actor_id uuid references agent_identities(id) on delete set null;
alter table workflow_schedules add column if not exists claim_token text;
alter table workflow_schedules add column if not exists claim_lease_expires_at timestamptz;
alter table workflow_schedules add column if not exists claim_due_at timestamptz;

create index if not exists workflow_schedules_due_claimable_idx
  on workflow_schedules(workspace_id, project_id, status, next_run_at)
  where status = 'active' and claim_token is null;

create index if not exists workflow_schedules_active_claim_idx
  on workflow_schedules(workspace_id, project_id, claimed_by_actor_id, claim_lease_expires_at)
  where claim_token is not null;
