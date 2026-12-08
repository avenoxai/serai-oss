-- Trigger dispatch linkage round-trip (T1-14).
--
-- recordInboundEventAndDispatch (P4.R1) materializes a claimable triggered-run task and
-- marks the firing inbound event dispatched, linking the triad in the in-memory dataset:
--   * inbound_events.workflow_task_id -> the materialized task
--   * workflow_tasks.inbound_event_id -> the firing event
--   * workflow_tasks.trigger_id       -> the firing trigger
-- Those fields exist on the InboundEventRecord / WorkflowTask domain types and the
-- in-memory store, but the durable tables never got the columns. Worse, persistInboundEvent
-- upserted with ignoreDuplicates=true, so a dispatch (or any redelivery) that conflicted on
-- the idempotency target kept the FIRST insert verbatim — the status flip to 'dispatched',
-- the dispatched_at stamp, and the task back-link were silently dropped. A reloaded
-- UI/API snapshot then showed stale 'received' events and tasks with no traceable origin.
--
-- Add the durable columns so the triad round-trips, and back them with lookup indexes. The
-- companion store change persists the columns AND drops ignoreDuplicates on the inbound
-- upsert so the conflict path UPDATEs the mutable dispatch columns (status, dispatched_at,
-- workflow_task_id, queued_at, failed_at, error) instead of keeping the first insert —
-- redelivery idempotency is preserved by the idempotency unique index (no duplicate rows;
-- the upsert resolves to a single ON CONFLICT DO UPDATE against the existing row).

alter table inbound_events
  add column if not exists workflow_task_id uuid references workflow_tasks(id) on delete set null;

alter table workflow_tasks
  add column if not exists inbound_event_id uuid references inbound_events(id) on delete set null;
alter table workflow_tasks
  add column if not exists trigger_id uuid references trigger_registrations(id) on delete set null;

create index if not exists inbound_events_workflow_task_idx
  on inbound_events(workflow_task_id)
  where workflow_task_id is not null;

create index if not exists workflow_tasks_inbound_event_idx
  on workflow_tasks(inbound_event_id)
  where inbound_event_id is not null;

create index if not exists workflow_tasks_trigger_idx
  on workflow_tasks(trigger_id)
  where trigger_id is not null;
