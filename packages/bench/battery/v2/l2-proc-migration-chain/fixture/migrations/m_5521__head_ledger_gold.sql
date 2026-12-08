-- migration: m_5521__head_ledger_gold
-- parent: m_5520__add_currency
ALTER TABLE ledger_entries ADD COLUMN posted_at TEXT;
