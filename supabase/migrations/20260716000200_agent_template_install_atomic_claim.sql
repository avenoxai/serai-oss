-- Serialize one active template install per workspace/project/template before
-- any dependent resources are materialized. Split indexes make NULL project
-- scope explicit and work on every supported PostgreSQL version.
create unique index if not exists agent_template_installs_active_global_idx
  on agent_template_installs(workspace_id, template_id)
  where project_id is null and status <> 'uninstalled';

create unique index if not exists agent_template_installs_active_project_idx
  on agent_template_installs(workspace_id, project_id, template_id)
  where project_id is not null and status <> 'uninstalled';

create or replace function public.claim_agent_template_install(
  p_install_id uuid,
  p_workspace_id uuid,
  p_project_id uuid,
  p_template_id uuid,
  p_template_version_id uuid,
  p_actor_id uuid,
  p_surface agent_surface,
  p_claim_token uuid
) returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_install agent_template_installs%rowtype;
  v_acquired boolean := false;
begin
  if not exists (
    select 1 from agent_templates t
    where t.id = p_template_id
      and t.workspace_id = p_workspace_id
      and t.project_id is not distinct from p_project_id
  ) then
    raise exception 'agent template is outside the requested scope';
  end if;

  select * into v_install
  from agent_template_installs i
  where i.workspace_id = p_workspace_id
    and i.project_id is not distinct from p_project_id
    and i.template_id = p_template_id
    and i.status <> 'uninstalled'
  for update;

  if found then
    if v_install.status = 'installed' and v_install.template_version_id = p_template_version_id then
      return jsonb_build_object('acquired', false, 'install', to_jsonb(v_install));
    end if;
    if v_install.status = 'installing' and v_install.updated_at > now() - interval '15 minutes' then
      return jsonb_build_object('acquired', false, 'install', to_jsonb(v_install));
    end if;
    update agent_template_installs
    set template_version_id = p_template_version_id,
        actor_id = p_actor_id,
        surface = p_surface,
        status = 'installing',
        metadata = coalesce(metadata, '{}'::jsonb) || jsonb_build_object('claimToken', p_claim_token, 'claimedAt', now()),
        updated_at = now()
    where id = v_install.id
    returning * into v_install;
    v_acquired := true;
  else
    begin
      insert into agent_template_installs (
        id, workspace_id, project_id, owner_id, scope, template_id,
        template_version_id, status, actor_id, surface, resolved_resources,
        pending_credentials, metadata
      )
      select p_install_id, p_workspace_id, p_project_id, w.owner_id,
        case when p_project_id is null then 'global'::resource_scope else 'project'::resource_scope end,
        p_template_id, p_template_version_id, 'installing', p_actor_id, p_surface,
        '{}'::jsonb, '[]'::jsonb,
        jsonb_build_object('claimToken', p_claim_token, 'claimedAt', now())
      from workspaces w where w.id = p_workspace_id
      returning * into v_install;
      if not found then raise exception 'workspace not found'; end if;
      v_acquired := true;
    exception when unique_violation then
      select * into v_install
      from agent_template_installs i
      where i.workspace_id = p_workspace_id
        and i.project_id is not distinct from p_project_id
        and i.template_id = p_template_id
        and i.status <> 'uninstalled';
      v_acquired := false;
    end;
  end if;

  return jsonb_build_object('acquired', v_acquired, 'install', to_jsonb(v_install));
end;
$$;

revoke execute on function public.claim_agent_template_install(uuid, uuid, uuid, uuid, uuid, uuid, agent_surface, uuid)
  from public, anon, authenticated;
grant execute on function public.claim_agent_template_install(uuid, uuid, uuid, uuid, uuid, uuid, agent_surface, uuid)
  to service_role;
