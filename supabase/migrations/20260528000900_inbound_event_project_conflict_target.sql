-- PostgREST `onConflict` can target named columns, not expression indexes.
-- Keep global events idempotent with NULLS NOT DISTINCT while exposing the
-- project_id column in the unique index target used by SupabaseHubStore.

drop index if exists inbound_events_idempotency_idx;

create unique index if not exists inbound_events_idempotency_idx
  on inbound_events (
    workspace_id,
    project_id,
    source_provider,
    source_event,
    idempotency_key
  )
  nulls not distinct;
