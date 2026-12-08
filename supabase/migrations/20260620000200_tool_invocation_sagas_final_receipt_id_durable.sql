-- Make tool_invocation_sagas.final_receipt_id durable from the pending_effect state on.
--
-- The saga's final_receipt_id is the PRE-ALLOCATED final receipt id: it is pinned before the
-- external side effect runs (and therefore before the tool_call_receipts row exists), so that
-- after a crash, recoverOutbox() can finalize and consume the approval keyed on the SAME id.
--
-- Modelled as an FK to tool_call_receipts(id), it could only be stored once the receipt already
-- existed; for every pre-finalize write the persist layer had to null it (FK would otherwise
-- reject). Hydration then masked the null with the saga's own id, so recovery consumed the
-- approval under the wrong receipt id while still marking the saga finalized — defeating the
-- exactly-once crash-safety the saga exists to provide.
--
-- Drop the FK; keep it a plain uuid that durably carries the pre-allocated id. Referential
-- integrity for the eventual receipt is not load-bearing here (the receipt chain is the audit
-- record; the saga is recovery bookkeeping), and an FK is fundamentally incompatible with an id
-- allocated before its referent exists.
alter table public.tool_invocation_sagas
  drop constraint if exists tool_invocation_sagas_final_receipt_id_fkey;
