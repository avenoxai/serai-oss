-- Enforce resource audience bindings for document-bearing tables. Workspace
-- membership alone is not enough to read seat-private document content.

create or replace function public.share_permission_covers(
  granted_permission text,
  required_permission text
)
returns boolean
language sql
immutable
set search_path = public
as $$
  select case granted_permission
    when 'read' then required_permission = 'read'
    when 'use' then required_permission in ('read', 'use')
    when 'write' then required_permission in ('read', 'use', 'write')
    when 'raw-io' then required_permission in ('read', 'use', 'raw-io')
    else false
  end
$$;

create or replace function public.can_read_resource(
  target_workspace_id uuid,
  target_resource_kind text,
  target_resource_id text,
  target_project_id uuid default null,
  required_permission text default 'read'
)
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  with marking as (
    select
      binding.workspace_id,
      binding.resource_kind,
      binding.resource_id,
      binding.audience,
      binding.seat_owner_id,
      binding.crew_id,
      binding.project_id
    from public.resource_scope_bindings binding
    where binding.workspace_id = target_workspace_id
      and binding.resource_kind = target_resource_kind
      and binding.resource_id = target_resource_id
    union all
    select
      target_workspace_id,
      target_resource_kind,
      target_resource_id,
      case when target_project_id is null then 'workspace-shared' else 'project-shared' end,
      null::uuid,
      null::uuid,
      target_project_id
    where not exists (
      select 1
      from public.resource_scope_bindings existing
      where existing.workspace_id = target_workspace_id
        and existing.resource_kind = target_resource_kind
        and existing.resource_id = target_resource_id
    )
    limit 1
  )
  select public.can_admin_workspace(target_workspace_id)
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
        and public.share_permission_covers(grant_row.permission, required_permission)
    )
    or exists (
      select 1
      from marking
      where marking.workspace_id = target_workspace_id
        and (
          (marking.seat_owner_id is not null and marking.seat_owner_id = auth.uid())
          or (
            required_permission <> 'raw-io'
            and marking.audience = 'workspace-shared'
            and public.can_read_workspace(target_workspace_id)
          )
          or (
            required_permission <> 'raw-io'
            and marking.audience = 'project-shared'
            and marking.project_id is not null
            and public.can_read_workspace(target_workspace_id)
          )
          or (
            required_permission <> 'raw-io'
            and marking.audience = 'seat-crew'
            and exists (
              select 1
              from public.resource_crew_members member
              where member.workspace_id = target_workspace_id
                and member.crew_id = marking.crew_id
                and member.owner_id = auth.uid()
            )
          )
        )
    )
$$;

create or replace function public.can_read_resource_version(
  target_workspace_id uuid,
  target_resource_kind text,
  target_resource_id uuid,
  target_project_id uuid default null
)
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select case
    when target_resource_kind in (
      'memory',
      'fact',
      'skill',
      'context-source',
      'mcp-connection',
      'integration',
      'tool',
      'document'
    )
      then public.can_read_resource(
        target_workspace_id,
        target_resource_kind,
        target_resource_id::text,
        target_project_id,
        'read'
      )
    else public.can_admin_workspace(target_workspace_id)
  end
$$;

drop policy if exists "read documents" on documents;
create policy "read documents"
on documents
for select
using (public.can_read_resource(workspace_id, 'document', id::text, project_id, 'read'));

drop policy if exists "read chunks" on document_chunks;
create policy "read chunks"
on document_chunks
for select
using (
  exists (
    select 1
    from documents document_row
    where document_row.id = document_chunks.document_id
      and public.can_read_resource(document_row.workspace_id, 'document', document_row.id::text, document_row.project_id, 'read')
  )
);

drop policy if exists "read document revisions" on document_revisions;
create policy "read document revisions"
on document_revisions
for select
using (
  exists (
    select 1
    from documents document_row
    where document_row.id = document_revisions.document_id
      and public.can_read_resource(document_row.workspace_id, 'document', document_row.id::text, document_row.project_id, 'read')
  )
);

drop policy if exists "read document index jobs" on document_index_jobs;
create policy "read document index jobs"
on document_index_jobs
for select
using (
  exists (
    select 1
    from documents document_row
    where document_row.id = document_index_jobs.document_id
      and public.can_read_resource(document_row.workspace_id, 'document', document_row.id::text, document_row.project_id, 'read')
  )
);

drop policy if exists "read resource versions" on resource_versions;
create policy "read resource versions"
on resource_versions
for select
using (public.can_read_resource_version(workspace_id, resource_kind::text, resource_id, project_id));
