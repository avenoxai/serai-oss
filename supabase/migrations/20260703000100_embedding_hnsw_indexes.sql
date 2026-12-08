-- ctx-audit-v1 P3d: move the live retrieval tables from IVFFlat to HNSW, and drop the
-- one HNSW index the schema DID have — which sat on a column nothing writes.
--
-- Why:
--   * Every table embedding_all unions (docs/chats/receipts/repo_chunks/skills/tools/
--     memories) carried `using ivfflat (embedding vector_cosine_ops)` with no `lists`
--     tuning and no post-backfill reindex. IVFFlat centroids are fixed at build time —
--     ours were built on empty/small tables, so recall degrades as the corpus grows.
--     HNSW builds incrementally, needs no list tuning, and gives strictly better
--     recall/latency at this corpus scale (thousands of rows).
--   * document_chunks_embedding_hnsw_idx (initial schema) indexes
--     document_chunks.embedding, which persistDocumentChunk never writes (the live
--     semantic arm rides embedding_docs). An all-NULL HNSW index is pure write-path
--     overhead on every chunk upsert.
--
-- The IVFFlat index names are not all statically known — embedding_memories was created
-- via `like embedding_docs including all`, which generates its index names — so the drop
-- discovers them from pg_indexes instead of hardcoding.

-- HNSW builds want more working memory than the 32MB instance default. Plain SET (not
-- SET LOCAL) for the same autocommit-compatibility reason as 20260605000100.
set maintenance_work_mem = '128MB';

-- Drop every IVFFlat vector index on the seven live retrieval tables.
do $$
declare idx record;
begin
  for idx in
    select indexname
    from pg_indexes
    where schemaname = 'public'
      and tablename in (
        'embedding_docs', 'embedding_chats', 'embedding_receipts', 'embedding_repo_chunks',
        'skills_embeddings', 'tools_embeddings', 'embedding_memories'
      )
      and indexdef ilike '%using ivfflat%'
  loop
    execute format('drop index if exists public.%I', idx.indexname);
  end loop;
end $$;

-- Recreate the semantic-arm indexes as HNSW (pgvector defaults m=16, ef_construction=64
-- are appropriate at this scale; revisit only if build time becomes a migration cost).
create index if not exists embedding_docs_vector_hnsw_idx
  on embedding_docs using hnsw (embedding vector_cosine_ops);
create index if not exists embedding_chats_vector_hnsw_idx
  on embedding_chats using hnsw (embedding vector_cosine_ops);
create index if not exists embedding_receipts_vector_hnsw_idx
  on embedding_receipts using hnsw (embedding vector_cosine_ops);
create index if not exists embedding_repo_chunks_vector_hnsw_idx
  on embedding_repo_chunks using hnsw (embedding vector_cosine_ops);
create index if not exists skills_embeddings_vector_hnsw_idx
  on skills_embeddings using hnsw (embedding vector_cosine_ops);
create index if not exists tools_embeddings_vector_hnsw_idx
  on tools_embeddings using hnsw (embedding vector_cosine_ops);
create index if not exists embedding_memories_vector_hnsw_idx
  on embedding_memories using hnsw (embedding vector_cosine_ops);

-- Dead index removal: all-NULL column, maintained on every document_chunks write.
-- The column itself stays (dropping it is a separate schema decision; the chunk
-- metadata columns embedding_model/embedding_dimensions remain in use).
drop index if exists public.document_chunks_embedding_hnsw_idx;
