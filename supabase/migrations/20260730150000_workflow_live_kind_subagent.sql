-- Subagent live items are already emitted by the TypeScript war-room runtime.
-- Keep the enum extension standalone: Postgres requires ALTER TYPE ... ADD VALUE
-- to commit before the new value is used, and this migration performs no such use.
alter type workflow_live_kind add value if not exists 'subagent';
