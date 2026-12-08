-- Agent-authored document context lifecycle.
-- Extends the early documents/document_chunks stub into revisioned, receipt-backed
-- context artifacts that can be created, edited, indexed, shared, and retrieved.

alter table resource_scope_bindings drop constraint if exists resource_scope_bindings_resource_kind_check;
alter table resource_scope_bindings
  add constraint resource_scope_bindings_resource_kind_check check (
    resource_kind in ('memory', 'skill', 'receipt', 'tool', 'context-source', 'document', 'fact', 'integration', 'mcp-connection')
  );

alter table resource_share_grants drop constraint if exists resource_share_grants_resource_kind_check;
alter table resource_share_grants
  add constraint resource_share_grants_resource_kind_check check (
    resource_kind in ('memory', 'skill', 'receipt', 'tool', 'context-source', 'document', 'fact', 'integration', 'mcp-connection')
  );

alter table resource_promotions drop constraint if exists resource_promotions_resource_kind_check;
alter table resource_promotions
  add constraint resource_promotions_resource_kind_check check (
    resource_kind in ('memory', 'skill', 'receipt', 'tool', 'context-source', 'document', 'fact', 'integration', 'mcp-connection')
  );

alter table resource_contributors drop constraint if exists resource_contributors_resource_kind_check;
alter table resource_contributors
  add constraint resource_contributors_resource_kind_check check (
    resource_kind in ('memory', 'skill', 'receipt', 'tool', 'context-source', 'document', 'fact', 'integration', 'mcp-connection')
  );

alter table policy_rules drop constraint if exists policy_rules_resource_kind_check;
alter table policy_rules
  add constraint policy_rules_resource_kind_check check (
    resource_kind in ('Tool', 'Memory', 'Skill', 'Receipt', 'ContextSource', 'Document', '*')
  );

alter table policy_decision_events drop constraint if exists policy_decision_events_resource_kind_check;
alter table policy_decision_events
  add constraint policy_decision_events_resource_kind_check check (
    resource_kind in ('Tool', 'Memory', 'Skill', 'Receipt', 'ContextSource', 'Document')
  );

alter table documents add column if not exists path text;
alter table documents add column if not exists mime_type text not null default 'text/markdown';
alter table documents add column if not exists kind text not null default 'markdown';
alter table documents add column if not exists status text not null default 'active';
alter table documents add column if not exists current_revision_id uuid;
alter table documents add column if not exists current_version integer not null default 1;
alter table documents add column if not exists created_by uuid references agent_identities(id) on delete set null;
alter table documents add column if not exists updated_by uuid references agent_identities(id) on delete set null;
alter table documents add column if not exists updated_at timestamptz not null default now();
alter table documents add column if not exists last_indexed_at timestamptz;

update documents
set
  path = coalesce(path, nullif(reverse(split_part(reverse(source_uri), '/', 1)), ''), title),
  updated_at = coalesce(updated_at, created_at),
  last_indexed_at = coalesce(last_indexed_at, created_at)
where path is null or last_indexed_at is null;

alter table documents alter column path set not null;

alter table documents drop constraint if exists documents_kind_check;
alter table documents
  add constraint documents_kind_check check (
    kind in ('markdown', 'text', 'html', 'json', 'csv', 'code', 'image', 'pdf', 'docx', 'binary')
  );

alter table documents drop constraint if exists documents_status_check;
alter table documents
  add constraint documents_status_check check (status in ('active', 'archived'));

alter table documents drop constraint if exists documents_current_version_check;
alter table documents
  add constraint documents_current_version_check check (current_version >= 1);

create table if not exists document_revisions (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references workspaces(id) on delete cascade,
  project_id uuid references projects(id) on delete cascade,
  owner_id uuid not null,
  scope resource_scope not null default 'project',
  document_id uuid not null references documents(id) on delete cascade,
  version integer not null,
  operation text not null check (operation in ('create', 'update', 'reindex', 'archive', 'restore')),
  parent_revision_id uuid references document_revisions(id) on delete set null,
  actor_id uuid references agent_identities(id) on delete set null,
  source_uri text not null,
  path text not null,
  title text not null,
  mime_type text not null,
  kind text not null check (kind in ('markdown', 'text', 'html', 'json', 'csv', 'code', 'image', 'pdf', 'docx', 'binary')),
  extraction_mode text not null check (
    extraction_mode in ('plain-text', 'markdown', 'html-stripped', 'json-stringified', 'csv-text', 'svg-text', 'agent-provided', 'metadata')
  ),
  content text not null,
  content_hash text not null,
  byte_length integer not null check (byte_length >= 0),
  raw_content_hash text,
  raw_content_ref text,
  source_receipt_id uuid references tool_call_receipts(id) on delete set null,
  metadata jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now(),
  constraint document_revisions_scope_check check (
    (scope = 'global' and project_id is null)
    or (scope = 'project' and project_id is not null)
  ),
  constraint document_revisions_version_unique unique (document_id, version)
);

with legacy_revision_source as (
  select
    d.id as document_id,
    d.workspace_id,
    d.project_id,
    d.owner_id,
    d.scope,
    coalesce(d.current_version, 1) as version,
    coalesce(d.source_uri, 'serai://legacy-document/' || d.id::text) as source_uri,
    coalesce(d.path, d.title, d.id::text) as path,
    d.title,
    coalesce(d.mime_type, 'text/markdown') as mime_type,
    coalesce(d.kind, 'markdown') as kind,
    coalesce(
      (
        select string_agg(c.content, E'\n\n' order by c.chunk_index)
        from document_chunks c
        where c.document_id = d.id
      ),
      ''
    ) as content,
    d.content_hash,
    d.metadata,
    d.created_at
  from documents d
  where d.current_revision_id is null
),
inserted_revisions as (
  insert into document_revisions (
    workspace_id,
    project_id,
    owner_id,
    scope,
    document_id,
    version,
    operation,
    actor_id,
    source_uri,
    path,
    title,
    mime_type,
    kind,
    extraction_mode,
    content,
    content_hash,
    byte_length,
    metadata,
    created_at
  )
  select
    workspace_id,
    project_id,
    owner_id,
    scope,
    document_id,
    version,
    'create',
    null,
    source_uri,
    path,
    title,
    mime_type,
    kind,
    'plain-text',
    content,
    content_hash,
    octet_length(content),
    metadata,
    created_at
  from legacy_revision_source
  on conflict (document_id, version) do nothing
  returning id, document_id, version
)
update documents d
set current_revision_id = r.id
from document_revisions r
where r.document_id = d.id
  and r.version = d.current_version
  and d.current_revision_id is null;

alter table document_chunks drop constraint if exists document_chunks_document_id_chunk_index_key;
alter table document_chunks add column if not exists revision_id uuid;
alter table document_chunks add column if not exists token_count integer not null default 0;
alter table document_chunks add column if not exists tokenizer_name text not null default 'serai-tokenizer';
alter table document_chunks add column if not exists tokenizer_library text not null default 'serai';
alter table document_chunks add column if not exists tokenizer_library_version text not null default '0.0.0';
alter table document_chunks add column if not exists chunker_version text not null default 'legacy';
alter table document_chunks add column if not exists embedding_model text not null default 'deterministic-local';
alter table document_chunks add column if not exists embedding_dimensions integer not null default 1536;
alter table document_chunks add column if not exists scope_path text not null default '';
alter table document_chunks add column if not exists semantic_path text not null default '';
alter table document_chunks add column if not exists metadata jsonb not null default '{}'::jsonb;
alter table document_chunks add column if not exists updated_at timestamptz not null default now();

update document_chunks c
set revision_id = d.current_revision_id
from documents d
where c.document_id = d.id
  and c.revision_id is null;

do $$
begin
  if not exists (
    select 1 from pg_constraint where conname = 'document_chunks_revision_id_fkey'
  ) then
    alter table document_chunks
      add constraint document_chunks_revision_id_fkey foreign key (revision_id) references document_revisions(id) on delete cascade;
  end if;
end $$;

alter table document_chunks alter column revision_id set not null;

create unique index if not exists document_chunks_document_revision_chunk_idx
  on document_chunks(document_id, revision_id, chunk_index);

create table if not exists document_index_jobs (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references workspaces(id) on delete cascade,
  project_id uuid references projects(id) on delete cascade,
  owner_id uuid not null,
  scope resource_scope not null default 'project',
  document_id uuid not null references documents(id) on delete cascade,
  revision_id uuid not null references document_revisions(id) on delete cascade,
  actor_id uuid references agent_identities(id) on delete set null,
  status text not null check (status in ('queued', 'running', 'succeeded', 'failed', 'skipped')),
  reason text not null,
  chunk_count integer not null default 0 check (chunk_count >= 0),
  error text,
  metadata jsonb not null default '{}'::jsonb,
  queued_at timestamptz not null default now(),
  started_at timestamptz,
  finished_at timestamptz,
  constraint document_index_jobs_scope_check check (
    (scope = 'global' and project_id is null)
    or (scope = 'project' and project_id is not null)
  )
);

alter table document_revisions enable row level security;
alter table document_index_jobs enable row level security;

drop policy if exists "read document revisions" on document_revisions;
create policy "read document revisions" on document_revisions for select using (can_read_workspace(workspace_id));
drop policy if exists "write document revisions" on document_revisions;
create policy "write document revisions" on document_revisions for all using (can_write_workspace(workspace_id)) with check (can_write_workspace(workspace_id));

drop policy if exists "read document index jobs" on document_index_jobs;
create policy "read document index jobs" on document_index_jobs for select using (can_read_workspace(workspace_id));
drop policy if exists "write document index jobs" on document_index_jobs;
create policy "write document index jobs" on document_index_jobs for all using (can_write_workspace(workspace_id)) with check (can_write_workspace(workspace_id));

create index if not exists documents_workspace_updated_idx
  on documents(workspace_id, project_id, updated_at desc);
create index if not exists documents_context_source_path_idx
  on documents(context_source_id, path);
create unique index if not exists documents_global_source_uri_active_idx
  on documents(workspace_id, source_uri)
  where project_id is null and status = 'active';
create unique index if not exists documents_project_source_uri_active_idx
  on documents(workspace_id, project_id, source_uri)
  where project_id is not null and status = 'active';
create index if not exists document_revisions_document_created_idx
  on document_revisions(document_id, created_at desc);
create index if not exists document_index_jobs_document_idx
  on document_index_jobs(document_id, revision_id, queued_at desc);

insert into resource_scope_bindings (workspace_id, resource_kind, resource_id, audience, project_id, created_at, updated_at)
select
  workspace_id,
  'document',
  id::text,
  case when scope = 'global' then 'workspace-shared' else 'project-shared' end,
  project_id,
  now(),
  now()
from documents
on conflict (workspace_id, resource_kind, resource_id) do nothing;
