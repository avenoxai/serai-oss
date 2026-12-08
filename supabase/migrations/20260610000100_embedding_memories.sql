-- Embed memories + facts (P1.A3).
--
-- Memories and facts both emit retrieval records with source_kind 'memories'
-- (packages/core/src/retrieval/records.ts), but that kind was absent from the
-- per-source embedding table map — so memory recall was lexical token-overlap
-- only, even on the pgvector arm, with semantic recall punted entirely to the
-- external mem0 provider. This adds the per-source embedding table following
-- the federated-retrieval pattern (20260520000400) and appends the 'memories'
-- arm to embedding_all so hybrid_retrieve_embeddings picks it up with zero
-- RPC changes (source weights flow through arg_source_weights ->> source_kind).
--
-- `like embedding_docs including all` copies columns, defaults, the generated
-- search_tsv, CHECK constraints, and the tsv/ivfflat/exact indexes that now
-- exist on embedding_docs. The named scope check is re-added to match the
-- sibling tables' convention. Backfill is opportunistic: ensureRetrievalEmbeddings
-- repairs up to MAX_OPPORTUNISTIC_REPAIR_PER_TABLE rows per context read.

create table embedding_memories (like embedding_docs including all);
alter table embedding_memories add constraint embedding_memories_scope_check check (
  (scope = 'global' and project_id is null)
  or (scope = 'project' and project_id is not null)
);

create or replace view embedding_all
with (security_invoker = true)
as
  select id, workspace_id, project_id, source_id, 'docs'::text as source_kind, title, content, scope_path, semantic_path, embedding, search_tsv, created_at, source_metadata from embedding_docs
  union all
  select id, workspace_id, project_id, source_id, 'chats'::text as source_kind, title, content, scope_path, semantic_path, embedding, search_tsv, created_at, source_metadata from embedding_chats
  union all
  select id, workspace_id, project_id, source_id, 'receipts'::text as source_kind, title, content, scope_path, semantic_path, embedding, search_tsv, created_at, source_metadata from embedding_receipts
  union all
  select id, workspace_id, project_id, source_id, 'repo_code'::text as source_kind, title, content, scope_path, semantic_path, embedding, search_tsv, created_at, source_metadata from embedding_repo_chunks
  union all
  select id, workspace_id, project_id, source_id, 'skills'::text as source_kind, title, content, scope_path, semantic_path, embedding, search_tsv, created_at, source_metadata from skills_embeddings
  union all
  select id, workspace_id, project_id, source_id, 'tools'::text as source_kind, title, content, scope_path, semantic_path, embedding, search_tsv, created_at, source_metadata from tools_embeddings
  union all
  select id, workspace_id, project_id, source_id, 'memories'::text as source_kind, title, content, scope_path, semantic_path, embedding, search_tsv, created_at, source_metadata from embedding_memories;

alter table embedding_memories enable row level security;

create policy "read embedding memories" on embedding_memories for select using (can_read_workspace(workspace_id));
create policy "write embedding memories" on embedding_memories for all using (can_write_workspace(workspace_id)) with check (can_write_workspace(workspace_id));
