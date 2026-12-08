-- Presence is latest-state, not an append-only history. Bound it to one row per
-- workspace actor surface so every tick advances the existing observation.
create unique index if not exists agent_heartbeats_workspace_actor_surface_key
  on agent_heartbeats(workspace_id, actor_id, surface);
