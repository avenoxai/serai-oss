-- WS-B S6: flag-guard the project-shared narrowing without introducing a
-- project_members table. Default/off preserves today's direct RLS behavior;
-- callers that can bind an active viewer project may opt in with:
--   set local serai.strict_project_shared_reads = 'on';
--   set local serai.viewer_project_id = '<project uuid>';

create or replace function public.serai_strict_project_shared_reads_enabled()
returns boolean
language sql
stable
set search_path = public
as $$
  select lower(coalesce(current_setting('serai.strict_project_shared_reads', true), '')) in ('1', 'true', 't', 'on', 'yes')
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
            and (
              (
                not public.serai_strict_project_shared_reads_enabled()
                and public.can_read_workspace(target_workspace_id)
              )
              or (
                public.serai_strict_project_shared_reads_enabled()
                and public.can_read_workspace(target_workspace_id)
                and current_setting('serai.viewer_project_id', true) = marking.project_id::text
              )
            )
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

revoke execute on function public.can_read_resource(uuid, text, text, uuid, text) from public;
grant execute on function public.can_read_resource(uuid, text, text, uuid, text) to authenticated, service_role;
