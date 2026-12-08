-- Org-Mind keystone — fact supersession linkage + agent-confirmed/inferred provenance.
-- Forward-only, additive, idempotent. Mirror of 20260530000200_phase5_memory_supersedes.sql.
-- Applied via `pnpm db:push` from the laptop against the remote Supabase project; never on Contabo.
--
-- INV1 (the hub never decides what is true): provenance is a closed 2-value discriminator at the
-- DB boundary so an inferred guess can never be persisted as a confirmed fact. entity_type stays
-- bare `text` (INV3 — an OPEN registry of labels, NO CHECK/enum).
alter table facts
  add column if not exists supersedes uuid[];

alter table facts
  add column if not exists provenance text not null default 'confirmed';

-- default 'confirmed' backfills legacy rows, consistent with the application coalescing rule
-- (an absent provenance reads as "confirmed").
alter table facts drop constraint if exists facts_provenance_check;
alter table facts add constraint facts_provenance_check
  check (provenance in ('confirmed', 'inferred'));
