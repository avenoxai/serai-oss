-- ---------------------------------------------------------------------------------------------
-- Fix: claim_agent dynamic SQL inferred a text-typed expression for the project_id assignment
-- inside a CASE WHEN, then failed to coerce text → uuid at execution time:
--   "column \"project_id\" is of type uuid but expression is of type text"
--
-- The %L format specifier produces a quoted SQL string literal, which postgres types as text.
-- A direct column assignment (`workspace_id = %L`) coerces because the target column's type is
-- in scope — but a CASE expression resolves its own result type FIRST (text), then assigns the
-- already-typed text to the uuid column, which fails.
--
-- Fix: explicit ::uuid casts on every dynamic %L that targets a uuid column. Cast at the literal
-- (not at the column) so the CASE branches are uuid-typed before the CASE is evaluated.
--
-- Discovered during live dogfood: the auto-claim flow reached the claim_agent RPC and threw on
-- the very first re-homed table that had a project_id column.
-- ---------------------------------------------------------------------------------------------
create or replace function public.claim_agent(
  p_claim_code_hash text,
  p_target_workspace_id uuid,
  p_caller_id uuid default null
)
returns table (
  agent_id uuid,
  target_workspace_id uuid,
  rehomed jsonb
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
  v_n integer;
  v_has_owner boolean;
  v_has_project boolean;
  v_set text;
  v_table text;
  v_tables constant text[] := array[
    'sessions', 'memories', 'facts', 'tool_call_receipts', 'approval_requests',
    'skill_candidates', 'skill_usage_records', 'soul_profiles', 'soul_events',
    'seat_profiles', 'seat_profile_events', 'resource_versions', 'checkpoints',
    'agent_handoffs', 'documents', 'document_revisions', 'document_chunks',
    'context_sources', 'goal_profiles', 'goal_resource_links',
    'mcp_connections', 'integration_connections', 'memory_provider_connections',
    'hook_events', 'agent_heartbeats'
  ];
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

  select id into v_target_proj
  from projects
  where workspace_id = p_target_workspace_id
  order by (slug = 'default') desc, created_at asc
  limit 1;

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

      -- %L produces a text literal; explicit ::uuid keeps every CASE branch uuid-typed so
      -- assignment to a uuid column does not fail at execute time. All values are uuid
      -- locals, so the cast is safe and injection-free.
      v_set := format('workspace_id = %L::uuid', p_target_workspace_id);
      if v_has_owner then
        v_set := v_set || format(', owner_id = %L::uuid', v_caller);
      end if;
      if v_has_project then
        v_set := v_set || format(
          ', project_id = case when project_id is not null then %L::uuid else null end', v_target_proj);
      end if;

      execute format('update public.%I set %s where workspace_id = %L::uuid', v_table, v_set, v_provisional);
      get diagnostics v_n = row_count;
      if v_n > 0 then
        v_counts := v_counts || jsonb_build_object(v_table, v_n);
      end if;
    end loop;
  end if;

  update agent_enrollments
  set status = 'claimed',
      claimed_by = v_caller,
      claimed_workspace_id = p_target_workspace_id,
      claimed_at = now(),
      claim_code_hash = null,
      claim_code_preview = null
  where id = v_enroll.id;

  if v_provisional is not null then
    delete from workspaces where id = v_provisional;
  end if;

  return query select v_enroll.agent_id, p_target_workspace_id, v_counts;
end;
$$;
