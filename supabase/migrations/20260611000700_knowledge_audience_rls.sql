-- Audience-aware RLS for the remaining knowledge surfaces, and a structural fix to the
-- write policies that were silently bypassing every audience SELECT policy.
--
-- Two gaps:
--
-- 1. memories, facts, skill_packages, and context_sources still read at workspace
--    level (can_read_workspace) while documents / skill_candidates / resource_versions
--    got can_read_resource audience policies (20260528001500, 20260529000100). A direct
--    authenticated select could read another seat's seat-private rows even though the
--    context compiler and retrieval RPC both enforce the audience. The embedding tables
--    carry the same content (embedding_memories.content is the memory text) behind the
--    same workspace-level read.
--
-- 2. Every knowledge table also had a `for all using (can_write_workspace)` policy.
--    Permissive policies OR together and FOR ALL includes SELECT, so any editor+
--    member could select every row through the write policy — including on documents,
--    whose audience read policy this defeated. Writes are split into per-command
--    policies so SELECT is governed by the audience policy alone.
--
-- Mutation backstop: can_mutate_resource mirrors packages/core/src/sharing/
-- visibility.ts canMutateResource — workspace admin/owner, the owning seat, or an
-- active write-capable share grant. Rows with no binding keep their TS semantics
-- (no seat owner -> admin or grant only). INSERT stays at can_write_workspace; the
-- hub store (service role) is the primary writer and bypasses RLS entirely.

create or replace function public.can_mutate_resource(
  target_workspace_id uuid,
  target_resource_kind text,
  target_resource_id text,
  target_project_id uuid default null
)
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select public.can_admin_workspace(target_workspace_id)
    or exists (
      select 1
      from public.resource_scope_bindings binding
      where binding.workspace_id = target_workspace_id
        and binding.resource_kind = target_resource_kind
        and binding.resource_id = target_resource_id
        and binding.seat_owner_id = auth.uid()
    )
    or exists (
      select 1
      from public.resource_share_grants grant_row
      where grant_row.workspace_id = target_workspace_id
        and grant_row.resource_kind = target_resource_kind
        and grant_row.resource_id = target_resource_id
        and grant_row.status = 'active'
        and grant_row.revoked_at is null
        and grant_row.expires_at > now()
        and public.can_read_workspace(grant_row.grantee_workspace_id)
        and (grant_row.grantee_owner_id is null or grant_row.grantee_owner_id = auth.uid())
        and public.share_permission_covers(grant_row.permission, 'write')
    )
$$;

revoke execute on function public.can_mutate_resource(uuid, text, text, uuid) from public, anon;
grant execute on function public.can_mutate_resource(uuid, text, text, uuid) to authenticated, service_role;

-- ---------------------------------------------------------------------------
-- Top-level knowledge tables: audience SELECT + mutation-gated UPDATE/DELETE.
-- Rows with no binding fall back inside can_read_resource to their legacy scope
-- (project-/workspace-shared), so pre-Batch-3 and backfilled rows keep their
-- current visibility.
-- ---------------------------------------------------------------------------

drop policy if exists "read memories" on memories;
create policy "read memories" on memories for select
  using (public.can_read_resource(workspace_id, 'memory', id::text, project_id, 'read'));
drop policy if exists "write memories" on memories;
create policy "insert memories" on memories for insert
  with check (can_write_workspace(workspace_id));
create policy "update memories" on memories for update
  using (public.can_mutate_resource(workspace_id, 'memory', id::text, project_id))
  with check (public.can_mutate_resource(workspace_id, 'memory', id::text, project_id));
create policy "delete memories" on memories for delete
  using (public.can_mutate_resource(workspace_id, 'memory', id::text, project_id));

drop policy if exists "read facts" on facts;
create policy "read facts" on facts for select
  using (public.can_read_resource(workspace_id, 'fact', id::text, project_id, 'read'));
drop policy if exists "write facts" on facts;
create policy "insert facts" on facts for insert
  with check (can_write_workspace(workspace_id));
create policy "update facts" on facts for update
  using (public.can_mutate_resource(workspace_id, 'fact', id::text, project_id))
  with check (public.can_mutate_resource(workspace_id, 'fact', id::text, project_id));
create policy "delete facts" on facts for delete
  using (public.can_mutate_resource(workspace_id, 'fact', id::text, project_id));

drop policy if exists "read skills" on skill_packages;
create policy "read skills" on skill_packages for select
  using (public.can_read_resource(workspace_id, 'skill', id::text, project_id, 'read'));
drop policy if exists "write skills" on skill_packages;
create policy "insert skills" on skill_packages for insert
  with check (can_write_workspace(workspace_id));
create policy "update skills" on skill_packages for update
  using (public.can_mutate_resource(workspace_id, 'skill', id::text, project_id))
  with check (public.can_mutate_resource(workspace_id, 'skill', id::text, project_id));
create policy "delete skills" on skill_packages for delete
  using (public.can_mutate_resource(workspace_id, 'skill', id::text, project_id));

drop policy if exists "read context sources" on context_sources;
create policy "read context sources" on context_sources for select
  using (public.can_read_resource(workspace_id, 'context-source', id::text, project_id, 'read'));
drop policy if exists "write context sources" on context_sources;
create policy "insert context sources" on context_sources for insert
  with check (can_write_workspace(workspace_id));
create policy "update context sources" on context_sources for update
  using (public.can_mutate_resource(workspace_id, 'context-source', id::text, project_id))
  with check (public.can_mutate_resource(workspace_id, 'context-source', id::text, project_id));
create policy "delete context sources" on context_sources for delete
  using (public.can_mutate_resource(workspace_id, 'context-source', id::text, project_id));

-- documents got its audience SELECT in 20260528001500; only the write split is new.
drop policy if exists "write documents" on documents;
create policy "insert documents" on documents for insert
  with check (can_write_workspace(workspace_id));
create policy "update documents" on documents for update
  using (public.can_mutate_resource(workspace_id, 'document', id::text, project_id))
  with check (public.can_mutate_resource(workspace_id, 'document', id::text, project_id));
create policy "delete documents" on documents for delete
  using (public.can_mutate_resource(workspace_id, 'document', id::text, project_id));

-- ---------------------------------------------------------------------------
-- Child / secondary tables: their SELECT policies are already audience-aware
-- (via the parent document or can_read_resource_version); the FOR ALL write
-- policy was the only SELECT leak. Modify commands stay at workspace-write.
-- ---------------------------------------------------------------------------

drop policy if exists "write chunks" on document_chunks;
create policy "insert chunks" on document_chunks for insert
  with check (can_write_workspace(workspace_id));
create policy "update chunks" on document_chunks for update
  using (can_write_workspace(workspace_id)) with check (can_write_workspace(workspace_id));
create policy "delete chunks" on document_chunks for delete
  using (can_write_workspace(workspace_id));

drop policy if exists "write document revisions" on document_revisions;
create policy "insert document revisions" on document_revisions for insert
  with check (can_write_workspace(workspace_id));
create policy "update document revisions" on document_revisions for update
  using (can_write_workspace(workspace_id)) with check (can_write_workspace(workspace_id));
create policy "delete document revisions" on document_revisions for delete
  using (can_write_workspace(workspace_id));

drop policy if exists "write document index jobs" on document_index_jobs;
create policy "insert document index jobs" on document_index_jobs for insert
  with check (can_write_workspace(workspace_id));
create policy "update document index jobs" on document_index_jobs for update
  using (can_write_workspace(workspace_id)) with check (can_write_workspace(workspace_id));
create policy "delete document index jobs" on document_index_jobs for delete
  using (can_write_workspace(workspace_id));

drop policy if exists "write skill candidates" on skill_candidates;
create policy "insert skill candidates" on skill_candidates for insert
  with check (can_write_workspace(workspace_id));
create policy "update skill candidates" on skill_candidates for update
  using (can_write_workspace(workspace_id)) with check (can_write_workspace(workspace_id));
create policy "delete skill candidates" on skill_candidates for delete
  using (can_write_workspace(workspace_id));

drop policy if exists "write resource versions" on resource_versions;
create policy "insert resource versions" on resource_versions for insert
  with check (can_write_workspace(workspace_id));
create policy "update resource versions" on resource_versions for update
  using (can_write_workspace(workspace_id)) with check (can_write_workspace(workspace_id));
create policy "delete resource versions" on resource_versions for delete
  using (can_write_workspace(workspace_id));

-- ---------------------------------------------------------------------------
-- Embedding tables: the row content IS the knowledge (embedding_memories.content
-- is the memory text), so SELECT mirrors the hybrid-retrieval viewer ACL
-- (20260531000400): rows without an aclResourceKind stamp are workspace/project
-- scoped material and pass; stamped rows go through can_read_resource. Writes
-- split the same way (the store's service-role maintenance is the only writer).
-- ---------------------------------------------------------------------------

drop policy if exists "read embedding memories" on embedding_memories;
create policy "read embedding memories" on embedding_memories for select
  using (
    coalesce(source_metadata ->> 'aclResourceKind', '') = ''
    or public.can_read_resource(workspace_id, source_metadata ->> 'aclResourceKind', source_metadata ->> 'aclResourceId', project_id, 'read')
  );
drop policy if exists "write embedding memories" on embedding_memories;
create policy "insert embedding memories" on embedding_memories for insert
  with check (can_write_workspace(workspace_id));
create policy "update embedding memories" on embedding_memories for update
  using (can_write_workspace(workspace_id)) with check (can_write_workspace(workspace_id));
create policy "delete embedding memories" on embedding_memories for delete
  using (can_write_workspace(workspace_id));

drop policy if exists "read embedding docs" on embedding_docs;
create policy "read embedding docs" on embedding_docs for select
  using (
    coalesce(source_metadata ->> 'aclResourceKind', '') = ''
    or public.can_read_resource(workspace_id, source_metadata ->> 'aclResourceKind', source_metadata ->> 'aclResourceId', project_id, 'read')
  );
drop policy if exists "write embedding docs" on embedding_docs;
create policy "insert embedding docs" on embedding_docs for insert
  with check (can_write_workspace(workspace_id));
create policy "update embedding docs" on embedding_docs for update
  using (can_write_workspace(workspace_id)) with check (can_write_workspace(workspace_id));
create policy "delete embedding docs" on embedding_docs for delete
  using (can_write_workspace(workspace_id));

drop policy if exists "read embedding chats" on embedding_chats;
create policy "read embedding chats" on embedding_chats for select
  using (
    coalesce(source_metadata ->> 'aclResourceKind', '') = ''
    or public.can_read_resource(workspace_id, source_metadata ->> 'aclResourceKind', source_metadata ->> 'aclResourceId', project_id, 'read')
  );
drop policy if exists "write embedding chats" on embedding_chats;
create policy "insert embedding chats" on embedding_chats for insert
  with check (can_write_workspace(workspace_id));
create policy "update embedding chats" on embedding_chats for update
  using (can_write_workspace(workspace_id)) with check (can_write_workspace(workspace_id));
create policy "delete embedding chats" on embedding_chats for delete
  using (can_write_workspace(workspace_id));

drop policy if exists "read embedding receipts" on embedding_receipts;
create policy "read embedding receipts" on embedding_receipts for select
  using (
    coalesce(source_metadata ->> 'aclResourceKind', '') = ''
    or public.can_read_resource(workspace_id, source_metadata ->> 'aclResourceKind', source_metadata ->> 'aclResourceId', project_id, 'read')
  );
drop policy if exists "write embedding receipts" on embedding_receipts;
create policy "insert embedding receipts" on embedding_receipts for insert
  with check (can_write_workspace(workspace_id));
create policy "update embedding receipts" on embedding_receipts for update
  using (can_write_workspace(workspace_id)) with check (can_write_workspace(workspace_id));
create policy "delete embedding receipts" on embedding_receipts for delete
  using (can_write_workspace(workspace_id));

drop policy if exists "read embedding repo chunks" on embedding_repo_chunks;
create policy "read embedding repo chunks" on embedding_repo_chunks for select
  using (
    coalesce(source_metadata ->> 'aclResourceKind', '') = ''
    or public.can_read_resource(workspace_id, source_metadata ->> 'aclResourceKind', source_metadata ->> 'aclResourceId', project_id, 'read')
  );
drop policy if exists "write embedding repo chunks" on embedding_repo_chunks;
create policy "insert embedding repo chunks" on embedding_repo_chunks for insert
  with check (can_write_workspace(workspace_id));
create policy "update embedding repo chunks" on embedding_repo_chunks for update
  using (can_write_workspace(workspace_id)) with check (can_write_workspace(workspace_id));
create policy "delete embedding repo chunks" on embedding_repo_chunks for delete
  using (can_write_workspace(workspace_id));
