-- A72: retire two bench-latency indexes that remained unscanned across the
-- verified three-week observation window while consuming roughly 75 MB together.
-- Keep bench_latency_spans_workspace_session_ref_idx: its zero-scan evidence came
-- from only one measurement and is not yet sufficient for removal.

-- Plain transactional drops follow the repository's db:push migration model. The
-- retention planner scans by its frozen time boundary; neither dropped shape is a
-- frozen-compaction contract index.
drop index if exists public.bench_latency_spans_trace_idx;
drop index if exists public.bench_latency_spans_workspace_unit_at_idx;
