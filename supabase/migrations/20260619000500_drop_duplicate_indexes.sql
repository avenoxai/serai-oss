-- P2 (schema review 2026-06-18): drop two byte-identical duplicate indexes.
--
-- Each is a plain btree whose exact column list is already covered by a UNIQUE index on
-- the same table (which also serves the lookups and the FK probe via its leading column),
-- so the plain copy is pure write amplification.
--   run_events_run_sequence_idx        == run_events_sequence_unique        (run_id, sequence)        [run_events is a hot append table]
--   resource_scope_bindings_lookup_idx == resource_scope_bindings_unique    (workspace_id, resource_kind, resource_id)
-- Plain (non-CONCURRENT) DROP is fine here: it takes only a brief metadata lock and the
-- single-lane apply-once flow wraps each migration in a transaction. The UNIQUE indexes
-- are intentionally kept (they enforce real constraints).

drop index if exists public.run_events_run_sequence_idx;
drop index if exists public.resource_scope_bindings_lookup_idx;
