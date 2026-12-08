create extension if not exists "vector";

create table embedding_docs (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references workspaces(id) on delete cascade,
  project_id uuid references projects(id) on delete cascade,
  owner_id uuid not null,
  scope resource_scope not null default 'project',
  source_id uuid not null,
  title text not null,
  content text not null,
  scope_path text not null,
  semantic_path text not null,
  source_metadata jsonb not null default '{}'::jsonb,
  embedding vector(1536),
  search_tsv tsvector generated always as (to_tsvector('english', title || ' ' || content || ' ' || scope_path || ' ' || semantic_path)) stored,
  tokenizer_name text not null,
  tokenizer_library text not null,
  tokenizer_library_version text not null,
  embedding_token_count integer not null,
  chunker_version text not null,
  embedding_model text not null,
  embedding_dimensions integer not null,
  redacted_for_embedding boolean not null default false,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint embedding_docs_scope_check check (
    (scope = 'global' and project_id is null)
    or (scope = 'project' and project_id is not null)
  )
);

create table embedding_chats (like embedding_docs including all);
alter table embedding_chats add constraint embedding_chats_scope_check check (
  (scope = 'global' and project_id is null)
  or (scope = 'project' and project_id is not null)
);

create table embedding_receipts (like embedding_docs including all);
alter table embedding_receipts add constraint embedding_receipts_scope_check check (
  (scope = 'global' and project_id is null)
  or (scope = 'project' and project_id is not null)
);

create table embedding_repo_chunks (like embedding_docs including all);
alter table embedding_repo_chunks add constraint embedding_repo_chunks_scope_check check (
  (scope = 'global' and project_id is null)
  or (scope = 'project' and project_id is not null)
);

create table skills_embeddings (like embedding_docs including all);
alter table skills_embeddings add constraint skills_embeddings_scope_check check (
  (scope = 'global' and project_id is null)
  or (scope = 'project' and project_id is not null)
);

create table tools_embeddings (like embedding_docs including all);
alter table tools_embeddings add constraint tools_embeddings_scope_check check (
  (scope = 'global' and project_id is null)
  or (scope = 'project' and project_id is not null)
);

create table retrieval_receipts (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references workspaces(id) on delete cascade,
  project_id uuid references projects(id) on delete cascade,
  owner_id uuid not null,
  scope resource_scope not null default 'project',
  actor_id uuid references agent_identities(id) on delete set null,
  surface agent_surface not null,
  task text,
  task_hint text,
  event_name hook_event_name,
  query text not null,
  budget jsonb not null,
  item_ids text[] not null default '{}'::text[],
  citation_ids text[] not null default '{}'::text[],
  truncated boolean not null default false,
  cache_status text not null check (cache_status in ('hit', 'miss', 'bypass')),
  source_counts jsonb not null default '{}'::jsonb,
  metadata jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now(),
  constraint retrieval_receipts_scope_check check (
    (scope = 'global' and project_id is null)
    or (scope = 'project' and project_id is not null)
  )
);

create index embedding_docs_tsv_idx on embedding_docs using gin(search_tsv);
create index embedding_docs_vector_idx on embedding_docs using ivfflat (embedding vector_cosine_ops);
create index embedding_docs_exact_idx on embedding_docs(workspace_id, project_id, source_id, scope_path, semantic_path);
create index embedding_chats_tsv_idx on embedding_chats using gin(search_tsv);
create index embedding_receipts_tsv_idx on embedding_receipts using gin(search_tsv);
create index embedding_receipts_vector_idx on embedding_receipts using ivfflat (embedding vector_cosine_ops);
create index embedding_repo_chunks_tsv_idx on embedding_repo_chunks using gin(search_tsv);
create index embedding_repo_chunks_vector_idx on embedding_repo_chunks using ivfflat (embedding vector_cosine_ops);
create index embedding_repo_chunks_exact_idx on embedding_repo_chunks(workspace_id, project_id, source_id, scope_path, semantic_path);
create index skills_embeddings_vector_idx on skills_embeddings using ivfflat (embedding vector_cosine_ops);
create index tools_embeddings_vector_idx on tools_embeddings using ivfflat (embedding vector_cosine_ops);
create index retrieval_receipts_scope_created_idx on retrieval_receipts(workspace_id, project_id, created_at desc);

create or replace view embedding_all as
  select id, workspace_id, project_id, source_id, 'docs'::text as source_kind, title, content, scope_path, semantic_path, embedding, search_tsv, created_at from embedding_docs
  union all
  select id, workspace_id, project_id, source_id, 'chats'::text as source_kind, title, content, scope_path, semantic_path, embedding, search_tsv, created_at from embedding_chats
  union all
  select id, workspace_id, project_id, source_id, 'receipts'::text as source_kind, title, content, scope_path, semantic_path, embedding, search_tsv, created_at from embedding_receipts
  union all
  select id, workspace_id, project_id, source_id, 'repo_code'::text as source_kind, title, content, scope_path, semantic_path, embedding, search_tsv, created_at from embedding_repo_chunks
  union all
  select id, workspace_id, project_id, source_id, 'skills'::text as source_kind, title, content, scope_path, semantic_path, embedding, search_tsv, created_at from skills_embeddings
  union all
  select id, workspace_id, project_id, source_id, 'tools'::text as source_kind, title, content, scope_path, semantic_path, embedding, search_tsv, created_at from tools_embeddings;

alter table embedding_docs enable row level security;
alter table embedding_chats enable row level security;
alter table embedding_receipts enable row level security;
alter table embedding_repo_chunks enable row level security;
alter table skills_embeddings enable row level security;
alter table tools_embeddings enable row level security;
alter table retrieval_receipts enable row level security;

create policy "read embedding docs" on embedding_docs for select using (can_read_workspace(workspace_id));
create policy "write embedding docs" on embedding_docs for all using (can_write_workspace(workspace_id)) with check (can_write_workspace(workspace_id));
create policy "read embedding chats" on embedding_chats for select using (can_read_workspace(workspace_id));
create policy "write embedding chats" on embedding_chats for all using (can_write_workspace(workspace_id)) with check (can_write_workspace(workspace_id));
create policy "read embedding receipts" on embedding_receipts for select using (can_read_workspace(workspace_id));
create policy "write embedding receipts" on embedding_receipts for all using (can_write_workspace(workspace_id)) with check (can_write_workspace(workspace_id));
create policy "read embedding repo chunks" on embedding_repo_chunks for select using (can_read_workspace(workspace_id));
create policy "write embedding repo chunks" on embedding_repo_chunks for all using (can_write_workspace(workspace_id)) with check (can_write_workspace(workspace_id));
create policy "read skills embeddings" on skills_embeddings for select using (can_read_workspace(workspace_id));
create policy "write skills embeddings" on skills_embeddings for all using (can_write_workspace(workspace_id)) with check (can_write_workspace(workspace_id));
create policy "read tools embeddings" on tools_embeddings for select using (can_read_workspace(workspace_id));
create policy "write tools embeddings" on tools_embeddings for all using (can_write_workspace(workspace_id)) with check (can_write_workspace(workspace_id));
create policy "read retrieval receipts" on retrieval_receipts for select using (can_read_workspace(workspace_id));
create policy "write retrieval receipts" on retrieval_receipts for all using (can_write_workspace(workspace_id)) with check (can_write_workspace(workspace_id));
