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
  select id, workspace_id, project_id, source_id, 'tools'::text as source_kind, title, content, scope_path, semantic_path, embedding, search_tsv, created_at, source_metadata from tools_embeddings;

revoke execute on function public.hybrid_retrieve_embeddings(
  text,
  vector,
  uuid,
  uuid,
  integer,
  integer,
  jsonb
) from public, anon, authenticated;

grant execute on function public.hybrid_retrieve_embeddings(
  text,
  vector,
  uuid,
  uuid,
  integer,
  integer,
  jsonb
) to service_role;
