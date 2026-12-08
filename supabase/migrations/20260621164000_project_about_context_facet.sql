-- WS-A S9: project-about context facet source. Nullable/default-null per the
-- forward-only schema lane; consumers treat null/empty as "not configured".

alter table public.projects
  add column if not exists about text;

alter table public.projects
  add column if not exists updated_at timestamptz;
