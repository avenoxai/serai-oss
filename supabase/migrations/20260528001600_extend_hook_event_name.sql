-- dogfood-recon R6: the hook_event_name enum was missing lifecycle events that
-- Serai's own code already emits and that Codex (plus Claude Code's subagent
-- tool) actually fire.
--
-- Live bug: harness.ts emits PreCompact and defaultHookEvents has always listed
-- it, but the enum created in 20260516000100_initial_hub_schema.sql never
-- included it. Persisting a PreCompact hook event to Supabase would have been
-- rejected by the enum. The four remaining values bring the DB enum up to the
-- full HookEventName union (PostCompact, PermissionRequest, SubagentStart,
-- SubagentStop) so subagent and post-compact activity stays auditable.
--
-- `add value if not exists` is idempotent and safe to re-run. Each statement is
-- standalone (Postgres requires ALTER TYPE ... ADD VALUE to commit before the
-- new value is used; nothing in this migration uses the values).

alter type hook_event_name add value if not exists 'PreCompact';
alter type hook_event_name add value if not exists 'PostCompact';
alter type hook_event_name add value if not exists 'PermissionRequest';
alter type hook_event_name add value if not exists 'SubagentStart';
alter type hook_event_name add value if not exists 'SubagentStop';
