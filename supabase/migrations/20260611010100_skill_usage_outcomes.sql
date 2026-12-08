alter table skill_usage_records
  add column if not exists outcomes jsonb not null default '{}'::jsonb,
  add column if not exists last_outcome_at timestamptz;
