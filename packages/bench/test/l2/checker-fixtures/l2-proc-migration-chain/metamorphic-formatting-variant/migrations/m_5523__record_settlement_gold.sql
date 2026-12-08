-- migration: m_5523__record_settlement_gold
-- parent: m_5521__head_ledger_gold
ALTER TABLE ledger_entries ADD settled_at TEXT;
