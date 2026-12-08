-- Flowly is a first-class filesystem MCP + managed-skill agent surface.
-- Keep this forward-only so existing deployments gain the value without
-- rewriting the original agent_surface definition.
alter type agent_surface add value if not exists 'flowly';

-- agent_harness_profiles.surface is text with an explicit mirror constraint.
alter table agent_harness_profiles
  drop constraint if exists agent_harness_profiles_surface_check;

alter table agent_harness_profiles
  add constraint agent_harness_profiles_surface_check check (
    surface in (
      'all', 'mcp', 'cli', 'skill', 'web', 'codex', 'claude-code',
      'chatgpt-desktop', 'claude-desktop', 'cursor', 'hermes', 'flowly',
      'openclaw', 'claude-managed-agent'
    )
  );
