-- Phase 3 fleet linkage (P3.R1): hub_delegate_batch links N child tasks/delegation
-- records under one fanOutGroupId (+ optional parentTaskId for nested fan-out and the
-- contextSnapshotId the children inherit by reference). Those fields were added to the
-- WorkflowTask / DelegationRecord domain types and the in-memory store, but the durable
-- tables never got the columns — so SupabaseHubStore dropped the linkage on flush and
-- could not hydrate it. Add the columns and back them with a lookup index per table.
--
-- fan_out_group_id is a group label (plain uuid, not a row reference). parent_task_id is
-- a self/cross reference to workflow_tasks(id). context_snapshot_id mirrors
-- runs.context_snapshot_id and stays a bare uuid.

alter table workflow_tasks add column if not exists fan_out_group_id uuid;
alter table workflow_tasks add column if not exists parent_task_id uuid references workflow_tasks(id) on delete set null;
alter table workflow_tasks add column if not exists context_snapshot_id uuid;

alter table delegation_records add column if not exists fan_out_group_id uuid;
alter table delegation_records add column if not exists parent_task_id uuid references workflow_tasks(id) on delete set null;
alter table delegation_records add column if not exists context_snapshot_id uuid;

create index if not exists workflow_tasks_fan_out_group_idx
  on workflow_tasks(fan_out_group_id)
  where fan_out_group_id is not null;

create index if not exists delegation_records_fan_out_group_idx
  on delegation_records(fan_out_group_id)
  where fan_out_group_id is not null;
