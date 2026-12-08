-- SER-C2: keep the live war-room projection from bypassing war_room_events RLS.
--
-- Plain Postgres views run as the view owner by default. That lets a public view
-- skip the base table's can_read_workspace(workspace_id) policy. Replacing the
-- view as security_invoker makes the caller's privileges and RLS policies apply
-- when the reconnect snapshot reads the 60-minute live window.

create or replace view public.war_room_live_events
with (security_invoker = true)
as
select *
from public.war_room_events
where occurred_at >= now() - interval '60 minutes'
  and archived_at is null;
