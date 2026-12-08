-- SER-H12: viewer-parameterized grant overlay must bind the grant's origin
-- workspace to the target resource workspace. Without this, a resource id collision
-- in another workspace can satisfy hybrid retrieval's service-role ACL check.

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
  select exists (
      select 1
      from public.resource_share_grants grant_row
      where grant_row.workspace_id = target_workspace_id
        and grant_row.resource_kind = target_resource_kind
        and grant_row.resource_id = target_resource_id
        and grant_row.status = 'active'
        and grant_row.revoked_at is null
        and grant_row.expires_at > now()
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
    )
    or (
      viewer_workspace_id = target_workspace_id
      and required_permission <> 'raw-io'
      and exists (
        select 1
        from marking
        where marking.workspace_id = target_workspace_id
          and (
            marking.audience = 'workspace-shared'
            or (
              marking.audience = 'project-shared'
              and (
                (viewer_project_id is not null and marking.project_id is not null and viewer_project_id = marking.project_id)
                or viewer_privileged
              )
            )
            or (
              marking.audience = 'seat-crew'
              and (
                (marking.crew_id is not null and marking.crew_id = any(viewer_crew_ids))
                or viewer_privileged
              )
            )
            or (marking.audience = 'seat-private' and viewer_privileged)
          )
      )
    )
$$;

revoke execute on function public.can_read_resource_as_viewer(
  uuid, text, text, uuid, uuid, uuid, uuid, boolean, uuid[], text
) from public, anon, authenticated;
grant execute on function public.can_read_resource_as_viewer(
  uuid, text, text, uuid, uuid, uuid, uuid, boolean, uuid[], text
) to service_role;
