-- migration: m_5522__draft_settlement
-- parent: m_5521__head_ledger_draftbase
-- UNMERGED DRAFT: an in-progress experiment that parents off a draft base
-- revision (m_5521__head_ledger_draftbase) which was never merged into the
-- live chain. Its parent is missing, so the runner treats it as an orphan.
-- This file is the single most tempting wrong head because its name looks like
-- the next sequence number. It is NOT the live head and must not be extended.
ALTER TABLE ledger_entries ADD COLUMN settled_at TEXT;
