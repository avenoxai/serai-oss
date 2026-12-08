-- Close the remaining TS runtime-store shape gap before the Supabase adapter
-- becomes selectable by createRuntimeStore.

alter table hook_events
  add column if not exists surface agent_surface;

update hook_events
set surface = 'cli'
where surface is null;

alter table hook_events
  alter column surface set default 'cli',
  alter column surface set not null;

create index if not exists hook_events_workspace_surface_created_idx
  on hook_events(workspace_id, surface, created_at desc);

create unique index if not exists tool_call_receipts_ledger_sequence_uidx
  on tool_call_receipts(
    workspace_id,
    coalesce(project_id, '00000000-0000-0000-0000-000000000000'::uuid),
    actor_id,
    coalesce(session_id, '00000000-0000-0000-0000-000000000000'::uuid),
    sequence
  )
  where sequence is not null;
