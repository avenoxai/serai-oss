-- Exact overview rollups for the Agents surface in one round-trip per panel.

-- The old web DAO paid five independent PostgREST reads for the Memory / Docs /
-- Skills / Soul / Tool Catalog tiles and a separate integration-tool-count fan-out.
-- These RPCs keep displayed totals exact while collapsing those reads into grouped
-- service-role projections.
create or replace function public.context_bundle_tile_summary(
  p_workspace_id uuid,
  p_project_id uuid default null
)
returns table (
  tile_id text,
  total bigint,
  soul_name text,
  latest_at timestamptz
)
language sql
stable
set search_path = public
as $$
  with active_soul as (
    select name, updated_at
    from public.soul_profiles
    where workspace_id = p_workspace_id
      and status = 'active'
    order by updated_at desc nulls last
    limit 1
  )
  select 'memory'::text, count(*)::bigint, null::text, null::timestamptz
  from public.memories
  where workspace_id = p_workspace_id
    and (p_project_id is null or project_id = p_project_id or project_id is null)
  union all
  select 'docs'::text, count(*)::bigint, null::text, null::timestamptz
  from public.documents
  where workspace_id = p_workspace_id
    and (p_project_id is null or project_id = p_project_id or project_id is null)
  union all
  select 'skills'::text, count(*)::bigint, null::text, null::timestamptz
  from public.skill_packages
  where workspace_id = p_workspace_id
    and (p_project_id is null or project_id = p_project_id or project_id is null)
  union all
  select
    'soul'::text,
    (select count(*)::bigint from active_soul),
    (select name from active_soul),
    (select updated_at from active_soul)
  union all
  select 'tools'::text, count(*)::bigint, null::text, null::timestamptz
  from public.tool_catalog_entries
  where workspace_id = p_workspace_id
    and (p_project_id is null or project_id = p_project_id or project_id is null);
$$;

revoke execute on function public.context_bundle_tile_summary(uuid, uuid) from public, anon, authenticated;
grant execute on function public.context_bundle_tile_summary(uuid, uuid) to service_role;

create or replace function public.integration_router_summary(
  p_workspace_id uuid,
  p_project_id uuid default null,
  p_limit integer default 6
)
returns table (
  id uuid,
  display_name text,
  app_slug text,
  status text,
  provider text,
  updated_at timestamptz,
  imported_tool_count bigint
)
language sql
stable
set search_path = public
as $$
  select
    connection.id,
    connection.display_name,
    connection.app_slug,
    connection.status::text,
    connection.provider,
    connection.updated_at,
    count(tool.id)::bigint as imported_tool_count
  from public.integration_connections connection
  left join public.tool_catalog_entries tool
    on tool.integration_connection_id = connection.id
   and tool.workspace_id = p_workspace_id
   and (p_project_id is null or tool.project_id = p_project_id or tool.project_id is null)
  where connection.workspace_id = p_workspace_id
    and (p_project_id is null or connection.project_id = p_project_id or connection.project_id is null)
  group by
    connection.id,
    connection.display_name,
    connection.app_slug,
    connection.status,
    connection.provider,
    connection.updated_at
  order by connection.updated_at desc nulls last
  limit greatest(1, least(coalesce(p_limit, 6), 100));
$$;

revoke execute on function public.integration_router_summary(uuid, uuid, integer) from public, anon, authenticated;
grant execute on function public.integration_router_summary(uuid, uuid, integer) to service_role;
