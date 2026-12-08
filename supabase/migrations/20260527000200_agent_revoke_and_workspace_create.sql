-- Agent self-revoke + atomic workspace creation.
--
-- `hub disconnect --purge` and `hub connect --force` can happen before an enrollment is
-- claimed by a human, so owner/admin revocation is not enough. The agent proves ownership by
-- the durable token hash and the function retires the abandoned holding pen in the same
-- transaction. Workspace creation is likewise one RPC so the workspace row, owner seat, and
-- default project cannot be left half-provisioned.

create or replace function public.revoke_agent_enrollment_by_token(p_token_hash text)
returns table (enrollment_id uuid, status agent_enrollment_status)
language plpgsql
security definer
set search_path = public
as $$
declare
  v_enroll agent_enrollments%rowtype;
  v_provisional uuid;
begin
  if p_token_hash is null or p_token_hash !~ '^[0-9a-f]{64}$' then
    raise exception 'invalid token hash' using errcode = '22023';
  end if;

  select * into v_enroll
  from agent_enrollments
  where token_hash = p_token_hash
  for update;

  if not found then
    raise exception 'enrollment not found' using errcode = 'P0002';
  end if;

  v_provisional := v_enroll.provisional_workspace_id;

  update agent_enrollments
  set status = 'revoked',
      revoked_at = now(),
      claim_code_hash = null,
      claim_code_preview = null
  where id = v_enroll.id;

  if v_provisional is not null then
    delete from workspaces where id = v_provisional;
  end if;

  return query select e.id, e.status
  from agent_enrollments e
  where e.id = v_enroll.id;
end;
$$;

create or replace function public.create_workspace_with_default_project(
  p_name text,
  p_slug text default null
)
returns table (
  workspace_id uuid,
  workspace_slug text,
  workspace_name text,
  owner_id uuid,
  workspace_created_at timestamptz,
  project_id uuid,
  project_slug text,
  project_name text
)
language plpgsql
security definer
set search_path = public
as $$
declare
  v_owner uuid := auth.uid();
  v_name text := nullif(btrim(p_name), '');
  v_seed text;
  v_base_slug text;
  v_slug text;
  v_workspace workspaces%rowtype;
  v_project projects%rowtype;
begin
  if v_owner is null then
    raise exception 'authentication required' using errcode = '28000';
  end if;
  if v_name is null then
    raise exception 'workspace name is required' using errcode = '22023';
  end if;

  v_seed := coalesce(nullif(btrim(p_slug), ''), v_name);
  v_base_slug := lower(v_seed);
  v_base_slug := regexp_replace(v_base_slug, '[^a-z0-9]+', '-', 'g');
  v_base_slug := regexp_replace(v_base_slug, '(^-+)|(-+$)', '', 'g');
  v_base_slug := left(v_base_slug, 48);
  if v_base_slug = '' then
    v_base_slug := 'workspace';
  end if;

  for i in 0..4 loop
    v_slug := case when i = 0 then v_base_slug else left(v_base_slug, 45) || '-' || (i + 1)::text end;
    begin
      insert into workspaces (owner_id, slug, name)
      values (v_owner, v_slug, v_name)
      returning * into v_workspace;
      exit;
    exception
      when unique_violation then
        if i = 4 then
          raise exception 'could not pick a unique slug' using errcode = '23505';
        end if;
    end;
  end loop;

  insert into workspace_members (workspace_id, user_id, role, status, invited_by)
  values (v_workspace.id, v_owner, 'owner', 'active', v_owner);

  insert into projects (workspace_id, owner_id, slug, name)
  values (v_workspace.id, v_owner, 'default', 'Default Project')
  returning * into v_project;

  return query select
    v_workspace.id,
    v_workspace.slug,
    v_workspace.name,
    v_workspace.owner_id,
    v_workspace.created_at,
    v_project.id,
    v_project.slug,
    v_project.name;
end;
$$;

grant execute on function public.revoke_agent_enrollment_by_token(text) to service_role;
grant execute on function public.create_workspace_with_default_project(text, text) to authenticated, service_role;
