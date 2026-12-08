-- Dogfood F3: claim_agent always re-homed the agent into the target workspace's
-- DEFAULT project (slug = 'default', else oldest), with no way for the claimer to
-- choose. A repo bound to a different project then hard-conflicted with the freshly
-- claimed token ("Repo binding project ... conflicts with resolved agent token
-- project ..."), forcing a manual service-role repoint. Add an optional
-- p_target_project_id: when provided it must belong to the target workspace; when
-- omitted the previous default selection is preserved verbatim.
--
-- Adding a parameter changes the function signature, which CREATE OR REPLACE cannot
-- do without creating an overload — drop the prior 3-arg definition first so RPC
-- dispatch stays unambiguous. Verified to have no DB-level dependents.

drop function if exists public.claim_agent(text, uuid, uuid);

create or replace function public.claim_agent(
  p_claim_code_hash text,
  p_target_workspace_id uuid,
  p_caller_id uuid default null,
  p_target_project_id uuid default null
)
returns table(
  agent_id uuid,
  target_workspace_id uuid,
  rehomed_counts jsonb
)
language plpgsql
security definer
set search_path = public
as $$
declare
  v_caller uuid := coalesce(auth.uid(), p_caller_id);
  v_enroll agent_enrollments%rowtype;
  v_target_proj uuid;
  v_provisional uuid;
  v_counts jsonb := '{}'::jsonb;
  v_table text;
  v_n integer;
  v_has_owner boolean;
  v_has_project boolean;
  v_has_grantee_workspace boolean;
  v_set text;
  v_tables text[] := public.agent_enrollment_rehome_tables();
begin
  if v_caller is null then
    raise exception 'authentication required to claim an agent' using errcode = '28000';
  end if;

  select * into v_enroll
  from agent_enrollments
  where claim_code_hash = p_claim_code_hash and status = 'pending'
  for update;

  if v_enroll.id is null then
    raise exception 'invalid or already-used claim code' using errcode = 'P0002';
  end if;

  if v_enroll.claim_expires_at < now() then
    update agent_enrollments set status = 'expired' where id = v_enroll.id;
    raise exception 'claim code expired' using errcode = 'P0003';
  end if;

  if not exists (
    select 1 from workspaces w where w.id = p_target_workspace_id and w.owner_id = v_caller
  ) and not exists (
    select 1 from workspace_members m
    where m.workspace_id = p_target_workspace_id and m.user_id = v_caller
      and m.status = 'active' and m.role in ('owner', 'admin')
  ) then
    raise exception 'not authorized for target workspace' using errcode = '42501';
  end if;

  v_provisional := v_enroll.provisional_workspace_id;

  -- Dogfood F3: explicit project choice. Validation is scoped to the target
  -- workspace so a caller cannot re-home an agent into a project they merely
  -- know the id of in some other workspace.
  if p_target_project_id is not null then
    select id into v_target_proj
    from projects
    where id = p_target_project_id and workspace_id = p_target_workspace_id;

    if v_target_proj is null then
      raise exception 'target project does not belong to the target workspace' using errcode = 'P0005';
    end if;
  else
    select id into v_target_proj
    from projects
    where workspace_id = p_target_workspace_id
    order by (slug = 'default') desc, created_at asc
    limit 1;
  end if;

  if v_target_proj is null then
    raise exception 'target workspace has no project to re-home into' using errcode = 'P0004';
  end if;

  update agent_identities
  set workspace_id = p_target_workspace_id,
      owner_id = v_caller,
      project_id = case when project_id is not null then v_target_proj else null end,
      metadata = coalesce(metadata, '{}'::jsonb) - 'provisional'
  where id = v_enroll.agent_id;

  if v_provisional is not null then
    foreach v_table in array v_tables loop
      if not exists (
        select 1 from information_schema.columns
        where table_schema = 'public' and table_name = v_table and column_name = 'workspace_id'
      ) then
        continue;
      end if;

      select exists (
        select 1 from information_schema.columns
        where table_schema = 'public' and table_name = v_table and column_name = 'owner_id'
      ) into v_has_owner;
      select exists (
        select 1 from information_schema.columns
        where table_schema = 'public' and table_name = v_table and column_name = 'project_id'
      ) into v_has_project;
      select exists (
        select 1 from information_schema.columns
        where table_schema = 'public' and table_name = v_table and column_name = 'grantee_workspace_id'
      ) into v_has_grantee_workspace;

      v_set := format('workspace_id = %L::uuid', p_target_workspace_id);
      if v_has_owner then
        v_set := v_set || format(', owner_id = %L::uuid', v_caller);
      end if;
      if v_has_project then
        v_set := v_set || format(
          ', project_id = case when project_id is not null then %L::uuid else null end', v_target_proj);
      end if;
      if v_has_grantee_workspace then
        v_set := v_set || format(
          ', grantee_workspace_id = case when grantee_workspace_id = %L::uuid then %L::uuid else grantee_workspace_id end',
          v_provisional,
          p_target_workspace_id
        );
      end if;

      execute format('update public.%I set %s where workspace_id = %L::uuid', v_table, v_set, v_provisional);
      get diagnostics v_n = row_count;
      if v_n > 0 then
        v_counts := v_counts || jsonb_build_object(v_table, v_n);
      end if;
    end loop;

    delete from workspaces where id = v_provisional;
  end if;

  update agent_enrollments
  set status = 'claimed',
      claimed_by = v_caller,
      claimed_workspace_id = p_target_workspace_id,
      claimed_at = now(),
      token_hash = token_hash,
      claim_code_hash = null,
      provisional_workspace_id = null
  where id = v_enroll.id;

  return query select v_enroll.agent_id, p_target_workspace_id, v_counts;
end;
$$;

revoke execute on function public.claim_agent(text, uuid, uuid, uuid) from public, anon, authenticated;
grant execute on function public.claim_agent(text, uuid, uuid, uuid) to authenticated, service_role;
