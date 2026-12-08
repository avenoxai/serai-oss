-- One host-owned transport finalization receipt intentionally consumes two
-- approvals: the non-human host-execution ticket and the original human gate.
-- Consume-once is per approval, not per receipt. Keep the approval_id UNIQUE
-- constraint as the structural one-shot boundary, relax only the historical
-- receipt_id uniqueness, and retain an ordinary lookup index for audit joins.

alter table public.approval_consumptions
  drop constraint if exists approval_consumptions_receipt_id_key;

create index if not exists approval_consumptions_receipt_id_idx
  on public.approval_consumptions(receipt_id);

comment on column public.approval_consumptions.receipt_id is
  'Final receipt that consumed this approval; one receipt may finalize multiple approvals while each approval remains consume-once.';
