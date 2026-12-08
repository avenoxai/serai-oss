-- migration: m_5519__add_status
-- parent: m_5518__add_account_ref
-- Entry lifecycle status. NOTE: m_5519 is an older head from a previous
-- release train; it is NOT the current head — newer revisions sit on top of it.
ALTER TABLE ledger_entries ADD COLUMN status TEXT;
