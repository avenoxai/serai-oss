-- SER-C5 residual: narrow the version-ledger ownership re-home exception.
--
-- 20260615001000 made resource_versions, checkpoints, and checkpoint_items WORM
-- except for the claim_agent ownership/scope re-home shape. That shape was still
-- broad: any writer that changed only workspace_id/project_id/owner_id could pass
-- the trigger. Keep the append-only rows re-homeable during claim_agent, but bind
-- that allowance to an explicit transaction-local marker and a pending enrollment
-- holding-pen source workspace.

create or replace function public.assert_resource_version_chain()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  expected_parent_id uuid;
  expected_previous_hash text;
begin
  if tg_op = 'UPDATE' then
    if to_jsonb(new) = to_jsonb(old) then
      return new;
    end if;

    if (to_jsonb(new) - 'workspace_id' - 'project_id' - 'owner_id')
       = (to_jsonb(old) - 'workspace_id' - 'project_id' - 'owner_id')
       and current_setting('serai.allow_version_ledger_rehome', true) = 'on'
       and exists (
         select 1
         from public.agent_enrollments enrollment
         where enrollment.provisional_workspace_id = old.workspace_id
           and enrollment.status = 'pending'
       )
    then
      return new;
    end if;

    raise exception 'resource_versions rows are append-only (only claim_agent re-home may update)'
      using errcode = '23514';
  end if;

  if new.version = 1 then
    if new.parent_version_id is not null or new.previous_content_hash is not null then
      raise exception 'first resource version must not declare a predecessor'
        using errcode = '23514';
    end if;
    return new;
  end if;

  select prior.id, prior.content_hash
    into expected_parent_id, expected_previous_hash
  from public.resource_versions prior
  where prior.workspace_id = new.workspace_id
    and prior.resource_kind = new.resource_kind
    and prior.resource_id = new.resource_id
    and prior.version = new.version - 1
  for share;

  if expected_parent_id is null then
    raise exception 'resource version predecessor is missing for version %', new.version
      using errcode = '23514';
  end if;

  if new.parent_version_id is null or new.parent_version_id <> expected_parent_id then
    raise exception 'resource version parent does not match the immediate predecessor'
      using errcode = '23514';
  end if;

  if new.previous_content_hash is null or new.previous_content_hash <> expected_previous_hash then
    raise exception 'resource version predecessor content hash mismatch'
      using errcode = '23514';
  end if;

  return new;
end;
$$;

create or replace function public.assert_checkpoint_chain()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  expected_previous_hash text;
begin
  if tg_op = 'UPDATE' then
    if to_jsonb(new) = to_jsonb(old) then
      return new;
    end if;

    if (to_jsonb(new) - 'workspace_id' - 'project_id' - 'owner_id')
       = (to_jsonb(old) - 'workspace_id' - 'project_id' - 'owner_id')
       and current_setting('serai.allow_version_ledger_rehome', true) = 'on'
       and exists (
         select 1
         from public.agent_enrollments enrollment
         where enrollment.provisional_workspace_id = old.workspace_id
           and enrollment.status = 'pending'
       )
    then
      return new;
    end if;

    raise exception 'checkpoints rows are append-only (only claim_agent re-home may update)'
      using errcode = '23514';
  end if;

  select prior.checkpoint_hash
    into expected_previous_hash
  from public.checkpoints prior
  where prior.workspace_id = new.workspace_id
    and (
      (new.project_id is null and prior.project_id is null)
      or (new.project_id is not null and (prior.project_id is null or prior.project_id = new.project_id))
    )
  order by prior.created_at desc, prior.id desc
  limit 1
  for share;

  if expected_previous_hash is null then
    if new.previous_checkpoint_hash is not null then
      raise exception 'first checkpoint in scope must not declare a predecessor'
        using errcode = '23514';
    end if;
    return new;
  end if;

  if new.previous_checkpoint_hash is null or new.previous_checkpoint_hash <> expected_previous_hash then
    raise exception 'checkpoint predecessor hash mismatch'
      using errcode = '23514';
  end if;

  return new;
end;
$$;

create or replace function public.assert_checkpoint_item_worm()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  if tg_op = 'UPDATE' then
    if to_jsonb(new) = to_jsonb(old) then
      return new;
    end if;

    if (to_jsonb(new) - 'workspace_id' - 'project_id')
       = (to_jsonb(old) - 'workspace_id' - 'project_id')
       and current_setting('serai.allow_version_ledger_rehome', true) = 'on'
       and exists (
         select 1
         from public.agent_enrollments enrollment
         where enrollment.provisional_workspace_id = old.workspace_id
           and enrollment.status = 'pending'
       )
    then
      return new;
    end if;

    raise exception 'checkpoint_items rows are append-only (only claim_agent re-home may update)'
      using errcode = '23514';
  end if;

  return new;
end;
$$;

revoke execute on function public.assert_resource_version_chain() from public, anon, authenticated;
revoke execute on function public.assert_checkpoint_chain() from public, anon, authenticated;
revoke execute on function public.assert_checkpoint_item_worm() from public, anon, authenticated;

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
    perform set_config('serai.allow_version_ledger_rehome', 'on', true);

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

    perform set_config('serai.allow_version_ledger_rehome', 'off', true);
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
