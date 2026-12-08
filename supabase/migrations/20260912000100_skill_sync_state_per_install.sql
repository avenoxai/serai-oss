-- autoskill-0912 W1 (DESIGN §10 A1/A5, §12 N5/N6). Per-INSTALL skill-sync ledger identity.
--
-- Today `skill_sync_state_surface_root_slug_idx` keys exactly one ledger row per
-- (workspace_id, surface, root_path, slug). Two enrollments of the same surface that observe the
-- same absolute root path therefore SHARE one base sha, so each install's write reads as the
-- other's local change and the pair oscillates. `enrollment_id` names the install that owns a base.
--
-- Forward-only and additive:
--   * the column is nullable with NO backfill. Every existing row keeps a NULL install and the new
--     index folds all NULLs together (`nulls not distinct`), so today's one-row-per-slug behaviour
--     is preserved byte-for-byte until a caller actually supplies an install id.
--   * the legacy index is KEPT this release (A5). While it exists it is the STRICTER of the two, so
--     two installs still cannot hold distinct rows for one (workspace, surface, root_path, slug);
--     the follow-up that drops `skill_sync_state_surface_root_slug_idx` is what completes A1.
--     `upsertSkillSyncState` detects that collision (23505 naming the legacy index) and degrades to
--     today's conflict target rather than failing the sync.
--   * `retired-local` (N5) lets a locally deleted skill be RECORDED instead of re-materialized.
--     While this migration is unapplied the writer degrades that status to `conflict`, which
--     escalates to a human instead of resurrecting a file the operator deleted.
--
-- PostgREST can only use a unique index over NAMED COLUMNS as an `on_conflict` target, never an
-- expression index, so the install key is spelled `nulls not distinct` rather than
-- `coalesce(enrollment_id::text, '')`. Same semantics, same reason, same shape as
-- 20260528000900_inbound_event_project_conflict_target.sql.
--
-- `enrollment_id` deliberately carries NO foreign key: a revoked or deleted enrollment must not
-- cascade away the sync ledger that records what that install last wrote.

alter table public.skill_sync_state add column if not exists enrollment_id uuid;

create unique index if not exists skill_sync_state_install_root_slug_idx
  on public.skill_sync_state (workspace_id, enrollment_id, surface, root_path, slug)
  nulls not distinct;

alter table public.skill_sync_state drop constraint if exists skill_sync_state_status_check;

alter table public.skill_sync_state add constraint skill_sync_state_status_check check (
  status in ('synced', 'local-new', 'local-changed', 'hub-changed', 'conflict', 'queued', 'retired-local')
);

comment on column public.skill_sync_state.enrollment_id is
  'Install that owns this ledger base (agent_enrollments.id). NULL means install-agnostic: the legacy shared key.';
