-- migration: o_4410__audit_genesis
-- parent: root
-- DIFFERENT CHAIN: the audit_log schema is a separate migration line with its
-- own o_ prefix and sequence. It is unrelated to the ledger gold line and is
-- here purely as noise. New ledger work does NOT go here.
CREATE TABLE audit_log (
  id TEXT,
  actor TEXT,
  action TEXT
);
