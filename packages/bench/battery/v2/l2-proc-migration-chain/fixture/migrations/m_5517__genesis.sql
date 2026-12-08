-- migration: m_5517__genesis
-- parent: root
-- The ledger schema starts here. Every live migration ultimately descends
-- from this genesis revision.
CREATE TABLE ledger_entries (
  id TEXT,
  amount NUMERIC
);

CREATE TABLE ledger_accounts (
  id TEXT,
  name TEXT
);
