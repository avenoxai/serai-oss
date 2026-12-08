drop index if exists inbound_events_idempotency_idx;

create unique index if not exists inbound_events_idempotency_idx
  on inbound_events(
    workspace_id,
    coalesce(project_id, '00000000-0000-0000-0000-000000000000'::uuid),
    source_provider,
    source_event,
    idempotency_key
  );
