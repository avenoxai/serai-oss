-- migration: m_5520__add_currency
-- parent: m_5519__add_status
-- Multi-currency support. NOTE: m_5520 is also a stale head candidate — the
-- live head is one revision further along the gold line.
ALTER TABLE ledger_entries ADD COLUMN currency TEXT;
