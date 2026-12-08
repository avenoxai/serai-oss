-- Even out retrieval index coverage across every source the hybrid RPC queries
-- (optimization-readiness finding #9).
--
-- hybrid_retrieve_embeddings fans out over embedding_all, a union of six source tables.
-- The original federated-retrieval migration (20260520000400) indexed those tables
-- unevenly:
--   * embedding_chats had a GIN tsv index but NO ivfflat vector index, so the semantic
--     arm (`order by embedding <=> query` / `1 - (embedding <=> query)`) seq-scans every
--     chat embedding before the candidate_limit cut.
--   * skills_embeddings and tools_embeddings had ivfflat vector indexes but NO GIN tsv
--     index, so the lexical arm (`search_tsv @@ tsq`, `ts_rank_cd`) seq-scans every skill
--     and tool embedding.
--
-- The RPC treats all sources uniformly, so a gap in any one source becomes a seq scan
-- under either retrieval arm once that source grows. Add the missing indexes so every
-- source has both a vector and a tsv index, matching embedding_docs / embedding_receipts /
-- embedding_repo_chunks. `if not exists` keeps this idempotent if a hotfix already added one.

-- Building the ivfflat vector index needs more working memory than the instance default: the
-- build reported ~61 MB required against a 32 MB maintenance_work_mem. maintenance_work_mem is
-- USERSET, so raise it for THIS migration's transaction only (SET LOCAL reverts at commit and
-- never leaks to later migrations in the same push session).
set local maintenance_work_mem = '128MB';

-- Semantic arm: vector index for chats (mirrors embedding_docs_vector_idx).
create index if not exists embedding_chats_vector_idx
  on embedding_chats using ivfflat (embedding vector_cosine_ops);

-- Lexical arm: GIN tsv indexes for skills and tools (mirror embedding_docs_tsv_idx).
create index if not exists skills_embeddings_tsv_idx
  on skills_embeddings using gin(search_tsv);

create index if not exists tools_embeddings_tsv_idx
  on tools_embeddings using gin(search_tsv);
