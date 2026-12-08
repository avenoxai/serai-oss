-- G2: skill_candidates has no usable ANN index in production. The original Skill Forge schema
-- declared a bare IVFFlat index (20260520000300) that did not materialize live, and the 2026-07-03
-- HNSW sweep (20260703000100) covered only the embedding_* retrieval clones and skipped this table.
-- Its single ANN reader, public.search_skill_candidates_by_embedding (20260705000100), therefore
-- falls back to a sequential scan — consistent with the live recon finding that 76 of 77 real ANN
-- attempts exhaust the 400ms combined embed+search budget.
--
-- HNSW is the repository standard for incrementally maintained embedding indexes and avoids the
-- stale-centroid posture of a bare IVFFlat built against an empty table. The partial predicate
-- mirrors the reader's own `sc.embedding is not null` filter exactly, so the planner can prove the
-- predicate and use the index; that reader is the only vector-distance query over this table. The
-- exact-name drop is a no-op wherever the legacy declaration never materialized, and removes the
-- dead IVFFlat where it did.
--
-- This index does not depend on any embedding-space migration: the serai catalog is already a
-- single space (openai-compatible / text-embedding-3-small), and the RPC's own provider/model/
-- inputVersion/dims guard keeps cross-space rows out of every ranking regardless.
--
-- skill_forge_observations_embedding_idx is deliberately left untouched: ~93.5% of that column is
-- NULL by write diet, AND the index is pinned by exact name in the operator cost-snapshot templates
-- (packages/core/src/db-cost-snapshot-templates.ts, Q21/Q22), so retiring it is a separate change
-- that must move those templates in the same commit.

drop index if exists public.skill_candidates_embedding_idx;

create index if not exists skill_candidates_embedding_hnsw_idx
  on public.skill_candidates using hnsw (embedding vector_cosine_ops)
  where embedding is not null;
