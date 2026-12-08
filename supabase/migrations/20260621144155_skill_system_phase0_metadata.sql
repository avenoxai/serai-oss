alter table public.skill_candidates
  add column if not exists metadata jsonb not null default '{}'::jsonb;
