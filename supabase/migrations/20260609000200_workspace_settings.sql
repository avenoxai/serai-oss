alter table workspaces
  add column if not exists settings jsonb not null default '{}'::jsonb;
