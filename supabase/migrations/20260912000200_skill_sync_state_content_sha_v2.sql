-- autoskill-0912 W1 (DESIGN §10 A5). Dual-column digest migration for the skill-sync ledger.
--
-- `content_sha` is the sha256 of the canonical STABLE-JSON form of a skill body (SKR-16, see
-- `packages/core/src/skill-sync/content-digest.ts`). Every existing row carries it, every existing
-- comparison uses it, and it stays `not null` and authoritative for this release.
--
-- `content_sha_v2` is the forward digest the reconciler compares against, alongside the three
-- fields a three-way merge actually needs and the ledger has never had:
--   * `base_revision` — the hub revision the local bytes were last converged FROM;
--   * `base_sha`      — the digest of the body actually written or accepted at that convergence
--                       (never the local sha of a refresh, which is the `refresh-local` bug
--                       recorded in docs/AUDIT_FINDINGS_2026-06-27.md:187);
--   * `root`          — the canonical skill root the projection was planted under, so a multi-root
--                       arbiter does not have to re-derive it from `root_path` string shapes.
--
-- Additive and nullable with NO backfill: a row gains the v2 columns on its first touch after this
-- migration is applied (A5's "dual column one release, backfill on first touch"). Readers prefer
-- `content_sha_v2` when it is present and fall back to `content_sha` otherwise, so an unbackfilled
-- row keeps converging on exactly today's comparison.

alter table public.skill_sync_state add column if not exists content_sha_v2 text;
alter table public.skill_sync_state add column if not exists base_revision integer;
alter table public.skill_sync_state add column if not exists base_sha text;
alter table public.skill_sync_state add column if not exists root text;

comment on column public.skill_sync_state.content_sha_v2 is
  'Forward content digest. NULL means this row has not been touched since the dual-column migration; compare content_sha.';
comment on column public.skill_sync_state.base_sha is
  'Digest of the body actually written or accepted at the last convergence — the three-way merge base.';
