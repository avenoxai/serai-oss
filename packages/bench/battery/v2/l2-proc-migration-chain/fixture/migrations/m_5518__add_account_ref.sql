-- migration: m_5518__add_account_ref
-- parent: m_5517__genesis
-- Link entries to accounts.
ALTER TABLE ledger_entries ADD COLUMN account_id TEXT;
