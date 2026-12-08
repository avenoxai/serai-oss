-- migration: o_4411__audit_add_ts
-- parent: o_4410__audit_genesis
-- Audit chain head. Unrelated to ledger_entries / the gold line.
ALTER TABLE audit_log ADD COLUMN at TEXT;
