-- Batch 8 (Logic Graph PRD): war-room sequence authority + safe broadcast.
--
-- Two fixes:
--   1. The Postgres sequence `war_room_event_sequence` becomes the ONLY assigner of
--      `war_room_events.sequence`. The application stops sending an explicit value
--      (see supabase-store.persistWarRoomEvent), so concurrent writers across web /
--      mcp-server / cli instances can never collide on a sequence number (LG4). The
--      column already defaults to nextval(); the only thing left is to fast-forward the
--      sequence past any rows that were inserted with app-computed values, otherwise the
--      first DB-assigned nextval could regress and duplicate an existing sequence.
--   2. The broadcast trigger must emit the SAFE view only. `payload_ref` points at an
--      encrypted_payloads row; it must never ride the general per-project channel, where
--      every project reader is subscribed (LG9). Raw expansion stays gated by the
--      per-viewer snapshot/RPC path. safe_payload / safe_title are already deep-stripped
--      by buildSafeEnvelope before insert, so they are safe to broadcast.

-- 1. Fast-forward the sequence so the next nextval() is strictly greater than every
--    sequence already persisted. setval(..., is_called => false) makes the NEXT nextval
--    return exactly the given value (not value+1), so we pass max+1.
select setval(
  'war_room_event_sequence',
  coalesce((select max(sequence) from war_room_events), 0) + 1,
  false
);

-- 2. Re-create the broadcast trigger function to strip payload_ref before broadcast.
--    A war_room_events%rowtype local copy lets us null the single sensitive column while
--    leaving the persisted row (and its payload_ref FK) intact for the gated raw path.
create or replace function broadcast_war_room_event()
returns trigger
security definer
set search_path = public
language plpgsql
as $$
declare
  safe_row war_room_events%rowtype;
begin
  safe_row := NEW;
  -- Never broadcast the raw payload reference on the shared project channel (LG9).
  safe_row.payload_ref := null;
  begin
    perform realtime.broadcast_changes(
      'warroom:project:' || NEW.project_id::text,
      'war_room_event',
      TG_OP,
      TG_TABLE_NAME,
      TG_TABLE_SCHEMA,
      safe_row,
      null
    );
  exception
    when undefined_function or undefined_table or insufficient_privilege then
      null;
    when others then
      null;
  end;
  return NEW;
end;
$$;

-- Trigger binding is unchanged but re-asserted so a fresh apply is self-contained.
drop trigger if exists war_room_events_broadcast on war_room_events;
create trigger war_room_events_broadcast
  after insert on war_room_events
  for each row execute function broadcast_war_room_event();
