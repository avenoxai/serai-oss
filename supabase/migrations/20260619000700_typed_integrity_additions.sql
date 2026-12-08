-- P3 (schema review 2026-06-18): three additive integrity constraints. All verified
-- safe against the live DB (no existing row violates them) and against the TypeScript
-- code unions (so no valid future write is rejected).

-- bench_traces.decision_kind: pin to the BenchTraceDecisionKind union
-- (packages/core/src/bench-trace/types.ts). All 7617 live rows already match.
alter table bench_traces
  add constraint bench_traces_decision_kind_check
  check (decision_kind = any (array['retrieval.rank','frame.compile','hints.skills','hints.tools','hook.decision','context.output']));

-- integration_connections.status: pin to the IntegrationConnection status union
-- (packages/core/src/types/entities.ts:1060). Table is empty live.
alter table integration_connections
  add constraint integration_connections_status_check
  check (status = any (array['pending_auth','connected','disabled','error']));

-- documents.current_revision_id: a populated pointer (119/119 live, 0 dangling) that
-- carried no FK. SET NULL on delete is safe -- the read path (supabase-store.ts:2310)
-- already falls back to the document's own id when current_revision_id is null.
alter table documents
  add constraint documents_current_revision_id_fkey
  foreign key (current_revision_id) references document_revisions(id) on delete set null not valid;
alter table documents validate constraint documents_current_revision_id_fkey;
