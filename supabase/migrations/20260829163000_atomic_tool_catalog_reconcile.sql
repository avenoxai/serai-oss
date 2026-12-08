-- Compare the operator-reviewed native tool projection and apply its canonical changes in one
-- transaction. The table lock closes both row-update and phantom-insert races; updates deliberately
-- touch only fixture-owned columns so extension-owned connection/provider fields survive.
--
-- Keep this migration as one top-level statement. The linked project's migration transport can
-- reject multi-command prepared statements, so the DO block executes definition and ACL commands
-- separately while preserving one transaction and no PUBLIC-execute gap.
do $migration$
begin
  execute $definition$
create or replace function public.compare_and_apply_tool_catalog_reconcile(
  p_workspace_id uuid,
  p_project_id uuid,
  p_owner_id uuid,
  p_expected_plan_hash text,
  p_expected_projection jsonb,
  p_changes jsonb
)
returns jsonb
language plpgsql
security invoker
set search_path = ''
as $$
declare
  v_current_projection jsonb;
  v_change jsonb;
  v_after jsonb;
  v_action text;
  v_change_project_id uuid;
  v_allowed_surfaces text[];
  v_row public.tool_catalog_entries%rowtype;
  v_tools jsonb := '[]'::jsonb;
begin
  if p_project_id is null
     or nullif(pg_catalog.btrim(p_expected_plan_hash), '') is null
     or pg_catalog.jsonb_typeof(p_expected_projection) <> 'array'
     or pg_catalog.jsonb_typeof(p_changes) <> 'array'
     or pg_catalog.jsonb_array_length(p_changes) = 0 then
    raise exception 'compare_and_apply_tool_catalog_reconcile received a malformed request'
      using errcode = '22023';
  end if;

  perform 1
  from public.workspaces workspace
  where workspace.id = p_workspace_id
    and workspace.owner_id = p_owner_id;
  if not found then
    raise exception 'compare_and_apply_tool_catalog_reconcile workspace owner mismatch'
      using errcode = '22023';
  end if;

  perform 1
  from public.projects project
  where project.id = p_project_id
    and project.workspace_id = p_workspace_id
    and project.owner_id = p_owner_id;
  if not found then
    raise exception 'compare_and_apply_tool_catalog_reconcile project scope mismatch'
      using errcode = '22023';
  end if;

  if exists (
    select 1
    from pg_catalog.jsonb_array_elements(p_changes) change
    where pg_catalog.jsonb_typeof(change.value) <> 'object'
       or pg_catalog.jsonb_typeof(change.value -> 'after') <> 'object'
       or change.value ->> 'action' not in ('add', 'update')
       or nullif(change.value ->> 'name', '') is null
       or change.value ->> 'name' is distinct from change.value -> 'after' ->> 'name'
  ) or exists (
    select 1
    from pg_catalog.jsonb_array_elements(p_changes) change
    group by change.value -> 'after' ->> 'id'
    having count(*) > 1
  ) then
    raise exception 'compare_and_apply_tool_catalog_reconcile received malformed or duplicate changes'
      using errcode = '22023';
  end if;

  -- SHARE ROW EXCLUSIVE conflicts with ordinary INSERT/UPDATE/DELETE RowExclusive locks. Once
  -- acquired, the projection comparison and every managed row change below are one durable CAS.
  lock table public.tool_catalog_entries in share row exclusive mode;

  select coalesce(
    pg_catalog.jsonb_agg(projected.value order by projected.name collate "C", projected.id),
    '[]'::jsonb
  )
    into v_current_projection
  from (
    select
      tool.name,
      tool.id,
      pg_catalog.jsonb_build_object(
        'id', tool.id,
        'projectId', tool.project_id,
        'scope', tool.scope,
        'provider', tool.provider,
        'namespace', tool.namespace,
        'name', tool.name,
        'description', nullif(tool.description, ''),
        'riskLevel', tool.risk,
        'requiresApproval', tool.requires_approval,
        'inputSchema', case
          when tool.input_schema = '{}'::jsonb then 'null'::jsonb
          else tool.input_schema
        end,
        'executorBackend', nullif(tool.executor_backend, ''),
        'allowedSurfaces', case
          when coalesce(pg_catalog.cardinality(tool.allowed_surfaces), 0) = 0 then 'null'::jsonb
          else pg_catalog.to_jsonb(tool.allowed_surfaces)
        end,
        'status', coalesce(tool.status, 'active'),
        'metadata', coalesce(tool.metadata, '{}'::jsonb)
      ) as value
    from public.tool_catalog_entries tool
    where tool.workspace_id = p_workspace_id
      and tool.provider = 'native'
      and (tool.project_id is null or tool.project_id = p_project_id)
  ) projected;

  if v_current_projection is distinct from p_expected_projection then
    return pg_catalog.jsonb_build_object(
      'applied', false,
      'reason', 'projection_changed',
      'expectedPlanHash', p_expected_plan_hash
    );
  end if;

  for v_change in
    select change.value
    from pg_catalog.jsonb_array_elements(p_changes) with ordinality change(value, ordinal)
    order by change.ordinal
  loop
    v_action := v_change ->> 'action';
    v_after := v_change -> 'after';
    v_change_project_id := nullif(v_after ->> 'project_id', '')::uuid;

    if (v_after ->> 'workspace_id')::uuid is distinct from p_workspace_id
       or (v_after ->> 'owner_id')::uuid is distinct from p_owner_id
       or v_after ->> 'provider' <> 'native'
       or (
         v_after ->> 'scope' = 'project'
         and v_change_project_id is distinct from p_project_id
       )
       or (
         v_after ->> 'scope' = 'global'
         and v_change_project_id is not null
       )
       or v_after ->> 'scope' not in ('global', 'project')
       or pg_catalog.jsonb_typeof(v_after -> 'input_schema') <> 'object'
       or pg_catalog.jsonb_typeof(v_after -> 'metadata') <> 'object'
       or (
         v_after -> 'allowed_surfaces' is not null
         and pg_catalog.jsonb_typeof(v_after -> 'allowed_surfaces') not in ('array', 'null')
       ) then
      raise exception 'compare_and_apply_tool_catalog_reconcile change scope or shape mismatch'
        using errcode = '22023';
    end if;

    if pg_catalog.jsonb_typeof(v_after -> 'allowed_surfaces') = 'array' then
      select pg_catalog.array_agg(surface.value order by surface.ordinal)
        into v_allowed_surfaces
      from pg_catalog.jsonb_array_elements_text(v_after -> 'allowed_surfaces')
        with ordinality surface(value, ordinal);
    else
      v_allowed_surfaces := null;
    end if;

    if v_action = 'update' then
      if not exists (
        select 1
        from pg_catalog.jsonb_array_elements(p_expected_projection) expected
        where expected.value ->> 'id' = v_after ->> 'id'
      ) then
        raise exception 'compare_and_apply_tool_catalog_reconcile update is outside the reviewed projection'
          using errcode = '22023';
      end if;

      update public.tool_catalog_entries tool
      set
        project_id = v_change_project_id,
        scope = (v_after ->> 'scope')::public.resource_scope,
        provider = (v_after ->> 'provider')::public.integration_provider,
        namespace = v_after ->> 'namespace',
        name = v_after ->> 'name',
        description = coalesce(v_after ->> 'description', ''),
        risk = (v_after ->> 'risk')::public.risk_level,
        requires_approval = (v_after ->> 'requires_approval')::boolean,
        input_schema = v_after -> 'input_schema',
        executor_backend = nullif(v_after ->> 'executor_backend', ''),
        allowed_surfaces = v_allowed_surfaces,
        status = coalesce(nullif(v_after ->> 'status', ''), 'active'),
        metadata = v_after -> 'metadata'
      where tool.id = (v_after ->> 'id')::uuid
        and tool.workspace_id = p_workspace_id
      returning tool.* into v_row;

      if not found then
        raise exception 'compare_and_apply_tool_catalog_reconcile reviewed update row disappeared'
          using errcode = '40001';
      end if;
    else
      if exists (
        select 1
        from pg_catalog.jsonb_array_elements(p_expected_projection) expected
        where expected.value ->> 'id' = v_after ->> 'id'
      ) then
        raise exception 'compare_and_apply_tool_catalog_reconcile add already exists in the reviewed projection'
          using errcode = '22023';
      end if;

      insert into public.tool_catalog_entries (
        id,
        workspace_id,
        project_id,
        owner_id,
        scope,
        connection_id,
        integration_connection_id,
        provider,
        provider_tool_slug,
        namespace,
        name,
        description,
        risk,
        requires_approval,
        input_schema,
        executor_backend,
        allowed_surfaces,
        status,
        metadata
      ) values (
        (v_after ->> 'id')::uuid,
        p_workspace_id,
        v_change_project_id,
        p_owner_id,
        (v_after ->> 'scope')::public.resource_scope,
        nullif(v_after ->> 'connection_id', '')::uuid,
        nullif(v_after ->> 'integration_connection_id', '')::uuid,
        (v_after ->> 'provider')::public.integration_provider,
        nullif(v_after ->> 'provider_tool_slug', ''),
        v_after ->> 'namespace',
        v_after ->> 'name',
        coalesce(v_after ->> 'description', ''),
        (v_after ->> 'risk')::public.risk_level,
        (v_after ->> 'requires_approval')::boolean,
        v_after -> 'input_schema',
        nullif(v_after ->> 'executor_backend', ''),
        v_allowed_surfaces,
        coalesce(nullif(v_after ->> 'status', ''), 'active'),
        v_after -> 'metadata'
      )
      returning * into v_row;
    end if;

    v_tools := v_tools || pg_catalog.jsonb_build_array(pg_catalog.to_jsonb(v_row));
  end loop;

  return pg_catalog.jsonb_build_object(
    'applied', true,
    'reason', 'applied',
    'expectedPlanHash', p_expected_plan_hash,
    'tools', v_tools
  );
end;
$$;
$definition$;

  execute $revoke$
revoke execute on function public.compare_and_apply_tool_catalog_reconcile(
  uuid, uuid, uuid, text, jsonb, jsonb
) from public, anon, authenticated;
$revoke$;

  execute $grant$
grant execute on function public.compare_and_apply_tool_catalog_reconcile(
  uuid, uuid, uuid, text, jsonb, jsonb
) to service_role;
$grant$;

  execute $comment$
comment on function public.compare_and_apply_tool_catalog_reconcile(
  uuid, uuid, uuid, text, jsonb, jsonb
) is
  'Service-role native tool reconcile CAS. Locks the catalog, compares the reviewed projection, and updates fixture-owned fields atomically.';
$comment$;
end;
$migration$;
