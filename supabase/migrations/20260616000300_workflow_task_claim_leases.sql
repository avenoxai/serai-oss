-- Workflow task claim leases.
-- A worker must claim a waiting task before acting, then present the claim token
-- when writing the terminal result. This gives the hub a durable lease/version
-- primitive for concurrent fleets instead of stale snapshot upserts.

alter table workflow_tasks add column if not exists version integer not null default 1;
alter table workflow_tasks add column if not exists claimed_by_actor_id uuid references agent_identities(id) on delete set null;
alter table workflow_tasks add column if not exists claim_token text;
alter table workflow_tasks add column if not exists claim_lease_expires_at timestamptz;

create index if not exists workflow_tasks_claimable_idx
  on workflow_tasks(workspace_id, project_id, assigned_actor_id, status, created_at)
  where status = 'waiting_agent';

create index if not exists workflow_tasks_active_claim_idx
  on workflow_tasks(workspace_id, project_id, claimed_by_actor_id, claim_lease_expires_at)
  where claim_token is not null;
