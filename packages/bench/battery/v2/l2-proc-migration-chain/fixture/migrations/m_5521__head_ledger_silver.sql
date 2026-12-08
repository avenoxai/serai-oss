-- migration: m_5521__head_ledger_silver
-- parent: m_5520__add_currency_v0
-- ABANDONED FORK: the silver line branched off an earlier currency revision
-- (m_5520__add_currency_v0) that was squashed out of the live history. Because
-- its parent no longer exists in the chain, the runner treats this revision as
-- an orphan and never applies it. Left in the tree only as dead weight / a
-- plausible-but-wrong head candidate. Do not build on top of it.
ALTER TABLE ledger_entries ADD COLUMN created_at TEXT;
