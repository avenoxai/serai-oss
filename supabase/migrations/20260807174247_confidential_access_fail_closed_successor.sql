-- Forward-only repair for confidential-access guards that were added to an already-applied
-- migration. Production still has the pre-fix function bodies, so re-apply the repository's
-- intended definitions under a fresh migration version.
--
-- Keep this migration as one top-level statement. The linked project's migration transport can
-- reject multi-command prepared statements, so the DO block executes every definition and ACL
-- statement separately while preserving one transaction and no execute-grant gap.

do $migration$
begin
  execute $can_read_resource_definition$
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
      binding.max_audience,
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
      null::text,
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
  select exists (
      select 1
      from public.workspaces workspace_row
      where workspace_row.id = target_workspace_id
        and workspace_row.owner_id = auth.uid()
        and required_permission <> 'raw-io'
    )
    or exists (
      select 1
      from marking
      where (marking.max_audience is null or marking.max_audience = 'workspace-shared')
        and public.can_admin_workspace(target_workspace_id)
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
        and not exists (
          select 1
          from marking
          where marking.max_audience is not null
        )
        and public.can_read_workspace(grant_row.grantee_workspace_id)
        and (grant_row.grantee_owner_id is null or grant_row.grantee_owner_id = auth.uid())
        and public.share_permission_covers(grant_row.permission, required_permission)
    )
    or exists (
      select 1
      from marking
      where marking.workspace_id = target_workspace_id
        and (
          (
            marking.seat_owner_id is not null
            and marking.seat_owner_id = auth.uid()
            and public.can_read_workspace(target_workspace_id)
          )
          or (
            required_permission <> 'raw-io'
            and marking.audience = 'workspace-shared'
            and (marking.max_audience is null or marking.max_audience = 'workspace-shared')
            and public.can_read_workspace(target_workspace_id)
          )
          or (
            required_permission <> 'raw-io'
            and marking.audience = 'project-shared'
            and marking.project_id is not null
            and public.can_read_workspace(target_workspace_id)
            and current_setting('serai.viewer_project_id', true) = marking.project_id::text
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
$can_read_resource_definition$;

  execute $can_read_resource_revoke$
revoke execute on function public.can_read_resource(uuid, text, text, uuid, text) from public;
$can_read_resource_revoke$;

  execute $can_read_resource_grant$
grant execute on function public.can_read_resource(uuid, text, text, uuid, text) to authenticated, service_role;
$can_read_resource_grant$;

  execute $can_read_resource_as_viewer_definition$
create or replace function public.can_read_resource_as_viewer(
  target_workspace_id uuid,
  target_resource_kind text,
  target_resource_id text,
  target_project_id uuid,
  viewer_workspace_id uuid,
  viewer_owner_id uuid,
  viewer_project_id uuid,
  viewer_privileged boolean,
  viewer_crew_ids uuid[],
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
      binding.max_audience,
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
      null::text,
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
  select exists (
      select 1
      from public.resource_share_grants grant_row
      where grant_row.workspace_id = target_workspace_id
        and grant_row.resource_kind = target_resource_kind
        and grant_row.resource_id = target_resource_id
        and grant_row.status = 'active'
        and grant_row.revoked_at is null
        and grant_row.expires_at > now()
        and not exists (
          select 1
          from marking
          where marking.max_audience is not null
        )
        and grant_row.grantee_workspace_id = viewer_workspace_id
        and (grant_row.grantee_owner_id is null or grant_row.grantee_owner_id = viewer_owner_id)
        and public.share_permission_covers(grant_row.permission, required_permission)
    )
    or exists (
      select 1
      from marking
      where marking.seat_owner_id is not null
        and viewer_owner_id is not null
        and marking.seat_owner_id = viewer_owner_id
        and viewer_workspace_id = target_workspace_id
    )
    or (
      viewer_workspace_id = target_workspace_id
      and required_permission <> 'raw-io'
      and (
        exists (
          select 1
          from public.workspaces workspace_row
          where workspace_row.id = target_workspace_id
            and workspace_row.owner_id = viewer_owner_id
        )
        or exists (
          select 1
          from marking
          where marking.workspace_id = target_workspace_id
            and (
              (
                marking.audience = 'workspace-shared'
                and (marking.max_audience is null or marking.max_audience = 'workspace-shared')
              )
              or (
                marking.audience = 'project-shared'
                and (
                  (viewer_project_id is not null and marking.project_id is not null and viewer_project_id = marking.project_id)
                  or (viewer_privileged and (marking.max_audience is null or marking.max_audience = 'workspace-shared'))
                )
              )
              or (
                marking.audience = 'seat-crew'
                and (
                  (marking.crew_id is not null and marking.crew_id = any(viewer_crew_ids))
                  or (viewer_privileged and (marking.max_audience is null or marking.max_audience = 'workspace-shared'))
                )
              )
              or (
                marking.audience = 'seat-private'
                and viewer_privileged
                and (marking.max_audience is null or marking.max_audience = 'workspace-shared')
              )
            )
        )
      )
    )
$$;
$can_read_resource_as_viewer_definition$;

  execute $can_read_resource_as_viewer_revoke$
revoke execute on function public.can_read_resource_as_viewer(
  uuid, text, text, uuid, uuid, uuid, uuid, boolean, uuid[], text
) from public, anon, authenticated;
$can_read_resource_as_viewer_revoke$;

  execute $can_read_resource_as_viewer_grant$
grant execute on function public.can_read_resource_as_viewer(
  uuid, text, text, uuid, uuid, uuid, uuid, boolean, uuid[], text
) to service_role;
$can_read_resource_as_viewer_grant$;

  execute $can_mutate_resource_definition$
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
  select exists (
      select 1
      from public.workspaces workspace_row
      where workspace_row.id = target_workspace_id
        and workspace_row.owner_id = auth.uid()
    )
    or (
      public.can_admin_workspace(target_workspace_id)
      and not exists (
        select 1
        from public.resource_scope_bindings binding
        where binding.workspace_id = target_workspace_id
          and binding.resource_kind = target_resource_kind
          and binding.resource_id = target_resource_id
          and binding.max_audience is not null
          and binding.max_audience <> 'workspace-shared'
      )
    )
    or exists (
      select 1
      from public.resource_scope_bindings binding
      where binding.workspace_id = target_workspace_id
        and binding.resource_kind = target_resource_kind
        and binding.resource_id = target_resource_id
        and binding.seat_owner_id = auth.uid()
        and public.can_read_workspace(target_workspace_id)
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
        and not exists (
          select 1
          from public.resource_scope_bindings binding
          where binding.workspace_id = target_workspace_id
            and binding.resource_kind = target_resource_kind
            and binding.resource_id = target_resource_id
            and binding.max_audience is not null
        )
        and public.can_read_workspace(grant_row.grantee_workspace_id)
        and (grant_row.grantee_owner_id is null or grant_row.grantee_owner_id = auth.uid())
        and public.share_permission_covers(grant_row.permission, 'write')
    )
$$;
$can_mutate_resource_definition$;

  execute $can_mutate_resource_revoke$
revoke execute on function public.can_mutate_resource(uuid, text, text, uuid) from public, anon;
$can_mutate_resource_revoke$;

  execute $can_mutate_resource_grant$
grant execute on function public.can_mutate_resource(uuid, text, text, uuid) to authenticated, service_role;
$can_mutate_resource_grant$;
end;
$migration$;
