-- Phase 5 (Reach & Recall Amplifiers) — P5.R4 supersession on write.
-- A memory that supersedes prior live (namespace, subject) records links them here so the
-- audit + recall can see the supersession chain. Schema-only, additive, nullable.
-- Applied via `pnpm db:push` from the laptop against the remote Supabase project; never on Contabo.
alter table memories
  add column if not exists supersedes uuid[];
