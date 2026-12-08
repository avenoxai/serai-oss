-- migration: m_5523__add_settled_at_gold
-- parent: m_5521__head_ledger_gold
ALTER TABLE ledger_entries ADD COLUMN settled_at TEXT;
