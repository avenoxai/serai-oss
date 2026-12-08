-- G01 continuation: a read-only, caller-RLS-visible version-head page.
--
-- The migration transport prepares one top-level statement. Keep function definitions and ACL
-- changes inside this wrapper so the complete migration remains prepared-statement safe.
do $migration$
begin
  execute $definition$
create or replace function authz.can_read_resource_version(
  target_workspace_id uuid,
  target_resource_kind text,
  target_resource_id uuid,
  target_project_id uuid default null::uuid
)
returns boolean
language sql
stable
security definer
set search_path = public
as $function$
  with current_target_candidates as materialized (
    select 'memory'::text as resource_kind, target.id, target.workspace_id, target.project_id, target.scope::text
      from public.memories target
     where target_resource_kind = 'memory' and target.id = target_resource_id and target.workspace_id = target_workspace_id
    union all
    select 'skill', target.id, target.workspace_id, target.project_id, target.scope::text
      from public.skill_candidates target
     where target_resource_kind = 'skill' and target.id = target_resource_id and target.workspace_id = target_workspace_id
    union all
    select 'skill', target.id, target.workspace_id, target.project_id, target.scope::text
      from public.skill_packages target
     where target_resource_kind = 'skill' and target.id = target_resource_id and target.workspace_id = target_workspace_id
    union all
    select 'tool', target.id, target.workspace_id, target.project_id, target.scope::text
      from public.tool_catalog_entries target
     where target_resource_kind = 'tool' and target.id = target_resource_id and target.workspace_id = target_workspace_id
    union all
    select 'context-source', target.id, target.workspace_id, target.project_id, target.scope::text
      from public.context_sources target
     where target_resource_kind = 'context-source' and target.id = target_resource_id and target.workspace_id = target_workspace_id
    union all
    select 'document', target.id, target.workspace_id, target.project_id, target.scope::text
      from public.documents target
     where target_resource_kind = 'document' and target.id = target_resource_id and target.workspace_id = target_workspace_id
    union all
    select 'fact', target.id, target.workspace_id, target.project_id, target.scope::text
      from public.facts target
     where target_resource_kind = 'fact' and target.id = target_resource_id and target.workspace_id = target_workspace_id
    union all
    select 'integration', target.id, target.workspace_id, target.project_id, target.scope::text
      from public.integration_connections target
     where target_resource_kind = 'integration' and target.id = target_resource_id and target.workspace_id = target_workspace_id
    union all
    select 'mcp-connection', target.id, target.workspace_id, target.project_id, target.scope::text
      from public.mcp_connections target
     where target_resource_kind = 'mcp-connection' and target.id = target_resource_id and target.workspace_id = target_workspace_id
  ),
  target_resolution as (
    select
      count(*)::integer as candidate_count,
      min(project_id::text)::uuid as project_id,
      min(scope) as scope,
      bool_and(
        (scope = 'global' and project_id is null)
        or (
          scope = 'project'
          and project_id is not null
          and exists (
            select 1 from public.projects project_row
             where project_row.id = current_target_candidates.project_id
               and project_row.workspace_id = target_workspace_id
          )
        )
      ) as metadata_valid
    from current_target_candidates
  ),
  explicit_binding as (
    select binding.*
      from public.resource_scope_bindings binding
     where binding.workspace_id = target_workspace_id
       and binding.resource_kind = target_resource_kind
       and binding.resource_id = target_resource_id::text
     limit 1
  )
  select case
    when target_resource_kind not in (
      'memory', 'skill', 'tool', 'context-source', 'document', 'fact', 'integration', 'mcp-connection'
    ) then authz.can_admin_workspace(target_workspace_id)
    when (select candidate_count from target_resolution) = 1
      and coalesce((select metadata_valid from target_resolution), false)
      then authz.can_read_resource(
        target_workspace_id,
        target_resource_kind,
        target_resource_id::text,
        (select project_id from target_resolution),
        'read'
      )
    -- Two physical skill rows with one UUID are ambiguous authority, so fail closed even for an
    -- administrator. A truly absent target remains legitimate immutable history only through an
    -- administrator or an explicit binding/grant that names this exact historical lineage.
    when (select candidate_count from target_resolution) > 1 then false
    else
      authz.can_admin_workspace(target_workspace_id)
      or (
        exists (select 1 from explicit_binding)
        and authz.can_read_resource(
          target_workspace_id,
          target_resource_kind,
          target_resource_id::text,
          (select project_id from explicit_binding),
          'read'
        )
      )
      or exists (
        select 1
          from public.resource_share_grants grant_row
         where grant_row.workspace_id = target_workspace_id
           and grant_row.resource_kind = target_resource_kind
           and grant_row.resource_id = target_resource_id::text
           and grant_row.status = 'active'
           and grant_row.revoked_at is null
           and grant_row.expires_at > now()
           and not exists (
             select 1 from explicit_binding binding where binding.max_audience is not null
           )
           and authz.can_read_workspace(grant_row.grantee_workspace_id)
           and (grant_row.grantee_owner_id is null or grant_row.grantee_owner_id = auth.uid())
           and public.share_permission_covers(grant_row.permission, 'read')
      )
  end
$function$
$definition$;

  execute 'revoke execute on function authz.can_read_resource_version(uuid, text, uuid, uuid) from public, anon';
  execute 'grant execute on function authz.can_read_resource_version(uuid, text, uuid, uuid) to authenticated, service_role';

  execute $definition$
create or replace function authz.graph_version_head_page_authorized(
  p_workspace_id uuid,
  p_project_id uuid,
  p_offset integer default 0,
  p_limit integer default 300,
  p_expected_digest text default null
)
returns jsonb
language plpgsql
stable
security definer
set search_path = pg_catalog, public, authz, extensions
set statement_timeout = '1250ms'
as $function$
declare
  v_result jsonb;
begin
  if p_workspace_id is null or p_project_id is null then
    raise exception 'Graph workspace and project are required.' using errcode = '22023';
  end if;
  if p_limit is null or p_limit < 1 or p_limit > 300 then
    raise exception 'Graph page limit is outside the supported range.' using errcode = '22023';
  end if;
  if p_offset is null or p_offset < 0 or p_offset > 100000 then
    raise exception 'Graph page offset is outside the supported range.' using errcode = '22023';
  end if;
  if p_expected_digest is not null and p_expected_digest !~ '^[0-9a-f]{64}$' then
    raise exception 'Graph expected digest is invalid.' using errcode = '22023';
  end if;
  if not authz.can_read_workspace(p_workspace_id)
     or not exists (
       select 1 from public.projects project_row
        where project_row.id = p_project_id
          and project_row.workspace_id = p_workspace_id
     ) then
    raise exception 'Graph scope is not authorized.' using errcode = '42501';
  end if;

  perform pg_catalog.set_config('serai.viewer_project_id', p_project_id::text, true);

  with viewer_context as materialized (
    select
      auth.uid() as owner_id,
      (
        exists (
          select 1 from public.workspaces workspace_row
           where workspace_row.id = p_workspace_id and workspace_row.owner_id = auth.uid()
        )
        or exists (
          select 1 from public.workspace_members member
           where member.workspace_id = p_workspace_id
             and member.user_id = auth.uid()
             and member.status = 'active'
        )
      ) as is_member,
      exists (
        select 1 from public.projects project_row
         where project_row.id = p_project_id and project_row.workspace_id = p_workspace_id
      ) as project_valid,
      exists (
        select 1 from public.workspaces workspace_row
         where workspace_row.id = p_workspace_id and workspace_row.owner_id = auth.uid()
      ) as is_owner,
      exists (
        select 1 from public.workspace_members member
         where member.workspace_id = p_workspace_id
           and member.user_id = auth.uid()
           and member.status = 'active'
           and member.role in ('owner', 'admin')
      ) as is_admin
  ),
  current_targets as materialized (
    select 'memory'::text as resource_kind, target.id, target.workspace_id, target.project_id, target.scope::text
      from public.memories target
     where target.workspace_id = p_workspace_id
       and ((target.scope = 'global' and target.project_id is null) or (target.scope = 'project' and target.project_id = p_project_id))
    union all
    select 'skill', target.id, target.workspace_id, target.project_id, target.scope::text
      from public.skill_candidates target
     where target.workspace_id = p_workspace_id
       and ((target.scope = 'global' and target.project_id is null) or (target.scope = 'project' and target.project_id = p_project_id))
       and not exists (
         select 1 from public.skill_packages collision
          where collision.id = target.id and collision.workspace_id = target.workspace_id
       )
    union all
    select 'skill', target.id, target.workspace_id, target.project_id, target.scope::text
      from public.skill_packages target
     where target.workspace_id = p_workspace_id
       and ((target.scope = 'global' and target.project_id is null) or (target.scope = 'project' and target.project_id = p_project_id))
       and not exists (
         select 1 from public.skill_candidates collision
          where collision.id = target.id and collision.workspace_id = target.workspace_id
       )
    union all
    select 'tool', target.id, target.workspace_id, target.project_id, target.scope::text
      from public.tool_catalog_entries target
     where target.workspace_id = p_workspace_id
       and ((target.scope = 'global' and target.project_id is null) or (target.scope = 'project' and target.project_id = p_project_id))
    union all
    select 'context-source', target.id, target.workspace_id, target.project_id, target.scope::text
      from public.context_sources target
     where target.workspace_id = p_workspace_id
       and ((target.scope = 'global' and target.project_id is null) or (target.scope = 'project' and target.project_id = p_project_id))
    union all
    select 'document', target.id, target.workspace_id, target.project_id, target.scope::text
      from public.documents target
     where target.workspace_id = p_workspace_id
       and ((target.scope = 'global' and target.project_id is null) or (target.scope = 'project' and target.project_id = p_project_id))
    union all
    select 'fact', target.id, target.workspace_id, target.project_id, target.scope::text
      from public.facts target
     where target.workspace_id = p_workspace_id
       and ((target.scope = 'global' and target.project_id is null) or (target.scope = 'project' and target.project_id = p_project_id))
    union all
    select 'integration', target.id, target.workspace_id, target.project_id, target.scope::text
      from public.integration_connections target
     where target.workspace_id = p_workspace_id
       and ((target.scope = 'global' and target.project_id is null) or (target.scope = 'project' and target.project_id = p_project_id))
    union all
    select 'mcp-connection', target.id, target.workspace_id, target.project_id, target.scope::text
      from public.mcp_connections target
     where target.workspace_id = p_workspace_id
       and ((target.scope = 'global' and target.project_id is null) or (target.scope = 'project' and target.project_id = p_project_id))
  ),
  authorized_targets as materialized (
    select target.*
      from current_targets target
      cross join viewer_context viewer
     left join public.resource_scope_bindings binding
        on binding.workspace_id = target.workspace_id
       and binding.resource_kind = target.resource_kind
       and binding.resource_id = target.id::text
     where viewer.is_member
       and viewer.project_valid
       and (
       viewer.is_owner
        or (
          viewer.is_admin
          and (binding.id is null or binding.max_audience is null or binding.max_audience = 'workspace-shared')
        )
        or (binding.seat_owner_id = viewer.owner_id)
        or (
          (
            (binding.id is null and target.project_id is null)
            or (
              binding.audience = 'workspace-shared'
              and (binding.max_audience is null or binding.max_audience = 'workspace-shared')
            )
          )
        )
        or (
          (binding.id is null and target.project_id = p_project_id)
          or (binding.audience = 'project-shared' and binding.project_id = p_project_id)
        )
        or (
          binding.audience = 'seat-crew'
          and exists (
            select 1 from public.resource_crew_members crew_member
             where crew_member.workspace_id = target.workspace_id
               and crew_member.crew_id = binding.crew_id
               and crew_member.owner_id = viewer.owner_id
          )
        )
        or (
          binding.max_audience is null
          and exists (
            select 1
              from public.resource_share_grants grant_row
             where grant_row.workspace_id = target.workspace_id
               and grant_row.resource_kind = target.resource_kind
               and grant_row.resource_id = target.id::text
               and grant_row.status = 'active'
               and grant_row.revoked_at is null
               and grant_row.expires_at > now()
               and (grant_row.grantee_owner_id is null or grant_row.grantee_owner_id = viewer.owner_id)
               and public.share_permission_covers(grant_row.permission, 'read')
               and (
                 exists (
                   select 1 from public.workspaces grantee_workspace
                    where grantee_workspace.id = grant_row.grantee_workspace_id
                      and grantee_workspace.owner_id = viewer.owner_id
                 )
                 or exists (
                   select 1 from public.workspace_members grantee_member
                    where grantee_member.workspace_id = grant_row.grantee_workspace_id
                      and grantee_member.user_id = viewer.owner_id
                      and grantee_member.status = 'active'
                 )
               )
          )
        )
       )
  ),
  visible_heads as materialized (
    select
      head.resource_kind::text as resource_kind,
      head.resource_id,
      head.id as version_id,
      head.version
      from public.resource_version_heads head
      join authorized_targets target
        on target.workspace_id = head.workspace_id
       and target.resource_kind = head.resource_kind::text
       and target.id = head.resource_id
     where target.workspace_id = p_workspace_id
       and (target.scope = 'global' or target.project_id = p_project_id)
  ),
  fingerprint as (
    select pg_catalog.encode(
      extensions.digest(
        pg_catalog.convert_to(
          coalesce(
            pg_catalog.jsonb_agg(
              pg_catalog.jsonb_build_array(resource_kind, resource_id, version_id, version)
              order by resource_kind, resource_id
            ),
            '[]'::jsonb
          )::text,
          'UTF8'
        ),
        'sha256'
      ),
      'hex'
    ) as digest
    from visible_heads
  ),
  page_window as materialized (
    select resource_kind, resource_id, version_id
      from visible_heads
     order by resource_kind, resource_id
     offset p_offset
     limit (p_limit + 1)
  ),
  page_rows as (
    select resource_kind, resource_id, version_id
      from page_window
     order by resource_kind, resource_id
     limit p_limit
  )
  select case
    when p_expected_digest is not null and p_expected_digest <> fingerprint.digest then
      pg_catalog.jsonb_build_object(
        'status', 'stale',
        'digest', null,
        'heads', '{}'::jsonb,
        'hasMore', false,
        'nextOffset', null
      )
    else
      pg_catalog.jsonb_build_object(
        'status', 'ok',
        'digest', fingerprint.digest,
        'heads', coalesce((
          select pg_catalog.jsonb_object_agg(
            pg_catalog.format('%s:%s', resource_kind, resource_id),
            version_id::text
            order by resource_kind, resource_id
          ) from page_rows
        ), '{}'::jsonb),
        'hasMore', (select count(*) > p_limit from page_window),
        'nextOffset', case
          when (select count(*) > p_limit from page_window) then p_offset + p_limit
          else null
        end
      )
  end
    into v_result
    from fingerprint;

  return v_result;
end
$function$
$definition$;

  execute 'revoke all on function authz.graph_version_head_page_authorized(uuid, uuid, integer, integer, text) from public';
  execute 'revoke all on function authz.graph_version_head_page_authorized(uuid, uuid, integer, integer, text) from anon';
  execute 'grant execute on function authz.graph_version_head_page_authorized(uuid, uuid, integer, integer, text) to authenticated, service_role';

  execute $definition$
create or replace function public.graph_version_head_page(
  p_workspace_id uuid,
  p_project_id uuid,
  p_offset integer default 0,
  p_limit integer default 300,
  p_expected_digest text default null
)
returns jsonb
language plpgsql
stable
security invoker
set search_path = pg_catalog, public, authz
set statement_timeout = '1250ms'
as $function$
begin
  if p_workspace_id is null or p_project_id is null then
    raise exception 'Graph workspace and project are required.' using errcode = '22023';
  end if;
  if p_limit is null or p_limit < 1 or p_limit > 300 then
    raise exception 'Graph page limit is outside the supported range.' using errcode = '22023';
  end if;
  if p_offset is null or p_offset < 0 or p_offset > 100000 then
    raise exception 'Graph page offset is outside the supported range.' using errcode = '22023';
  end if;
  if p_expected_digest is not null and p_expected_digest !~ '^[0-9a-f]{64}$' then
    raise exception 'Graph expected digest is invalid.' using errcode = '22023';
  end if;
  if not authz.can_read_workspace(p_workspace_id)
     or not exists (
       select 1 from public.projects project_row
        where project_row.id = p_project_id
          and project_row.workspace_id = p_workspace_id
     ) then
    raise exception 'Graph scope is not authorized.' using errcode = '42501';
  end if;
  perform pg_catalog.set_config('serai.viewer_project_id', p_project_id::text, true);
  return authz.graph_version_head_page_authorized(
    p_workspace_id,
    p_project_id,
    p_offset,
    p_limit,
    p_expected_digest
  );
end
$function$
$definition$;

  execute 'revoke all on function public.graph_version_head_page(uuid, uuid, integer, integer, text) from public';
  execute 'revoke all on function public.graph_version_head_page(uuid, uuid, integer, integer, text) from anon';
  execute 'grant execute on function public.graph_version_head_page(uuid, uuid, integer, integer, text) to authenticated, service_role';
end
$migration$;
