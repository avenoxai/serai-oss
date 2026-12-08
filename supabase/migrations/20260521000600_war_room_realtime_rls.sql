-- Batch 8 follow-up (review finding #8): authorize the private war-room Broadcast channel.
--
-- The war_room_events trigger broadcasts each SAFE event to the private Realtime topic
-- 'warroom:project:<project_id>' (see 20260521000200 / 20260521000500). Supabase private
-- Broadcast requires BOTH (a) an authenticated Realtime connection AND (b) an RLS SELECT
-- policy on realtime.messages authorizing the topic.
--
-- IMPORTANT: realtime.messages only exists once Realtime Broadcast-from-Database is
-- provisioned on the project. Where it is ABSENT this migration is a deliberate NO-OP, so
-- it never blocks the migration pipeline, and the war room runs on its HTTP polling
-- fallback (which is correct and lossless). Where realtime IS provisioned, this grants
-- members RECEIVE (select) on their project's broadcast topic — mirroring the
-- war_room_events "read" policy (can_read_workspace). The server-side broadcast trigger
-- runs security-definer and is unaffected. The browser client is made session-aware
-- separately (createBrowserClient) so Realtime carries the signed-in user's JWT.

do $do$
begin
  if to_regclass('realtime.messages') is null then
    raise notice 'realtime.messages not present; skipping war-room broadcast RLS policy (Realtime broadcast not provisioned on this project).';
    return;
  end if;

  execute 'drop policy if exists "war_room members read project broadcast" on realtime.messages';
  execute $pol$
    create policy "war_room members read project broadcast"
    on realtime.messages
    for select
    to authenticated
    using (
      realtime.messages.extension = 'broadcast'
      and exists (
        select 1
        from public.projects p
        where 'warroom:project:' || p.id::text = realtime.topic()
          and public.can_read_workspace(p.workspace_id)
      )
    )
  $pol$;
end
$do$;
