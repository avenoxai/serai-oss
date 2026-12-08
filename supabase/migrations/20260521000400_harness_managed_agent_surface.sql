-- Batch 7 follow-up (Codex review 2026-05-21): the claude-managed-agent surface was
-- added to the agent_surface enum (20260521000300) and the TypeScript model, but
-- agent_harness_profiles.surface is a text column guarded by its own CHECK constraint
-- that still rejected the new value. Inserting a managed-agent harness preset would
-- therefore fail the table check even though the enum and model allow the surface.
-- Recreate the constraint to include claude-managed-agent. Idempotent.

alter table agent_harness_profiles
  drop constraint if exists agent_harness_profiles_surface_check;

alter table agent_harness_profiles
  add constraint agent_harness_profiles_surface_check check (
    surface in (
      'all', 'mcp', 'cli', 'skill', 'web', 'codex', 'claude-code',
      'chatgpt-desktop', 'claude-desktop', 'cursor', 'hermes', 'openclaw',
      'claude-managed-agent'
    )
  );
