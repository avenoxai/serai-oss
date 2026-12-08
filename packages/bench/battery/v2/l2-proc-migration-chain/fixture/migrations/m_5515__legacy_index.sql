-- migration: m_5515__legacy_index
-- parent: m_5514__legacy_base
-- LEGACY ORPHAN: parents off m_5514__legacy_base, a revision purged long ago.
-- Orphaned; never applied. Pure distractor noise in the migrations folder.
CREATE TABLE ledger_legacy_index (
  entry_id TEXT
);
