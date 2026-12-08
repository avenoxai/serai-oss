-- Recallable receipt substance (P1.A4).
--
-- tool_call_receipts stored only input_hash/output_hash — the audit trail proved
-- THAT a call ran but an agent could never recall what it DID. safe_summary holds
-- the bounded, secret-scrubbed digest built by buildReceiptSafeSummary (receipt.ts):
-- { decision?, argDigest?, resultDigest? }. Never raw I/O. Nullable, no backfill —
-- pre-existing receipts simply have no recallable substance.

alter table tool_call_receipts add column safe_summary jsonb;
