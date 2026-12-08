create or replace function public.agent_enrollment_rehome_tables()
returns text[]
language sql
stable
security definer
set search_path = public
as $$
  select array[
    'resource_permissions',
    'sessions',
    'runs',
    'run_events',
    'trigger_registrations',
    'inbound_events',
    'mcp_connections',
    'integration_connections',
    'extension_catalog_entries',
    'workspace_extension_installs',
    'project_tool_bindings',
    'session_extension_activations',
    'context_sources',
    'documents',
    'document_revisions',
    'document_chunks',
    'document_index_jobs',
    'tool_catalog_entries',
    'capability_recipes',
    'capability_recipe_versions',
    'recipe_run_plans',
    'workflow_schedules',
    'workflow_tasks',
    'delegation_records',
    'compaction_artifacts',
    'acp_sessions',
    'acp_capability_snapshots',
    'approval_requests',
    'approval_consumptions',
    'tool_invocation_attempts',
    'tool_trust_presets',
    'tool_call_receipts',
    'memories',
    'memory_provider_connections',
    'memory_offload_candidates',
    'goal_profiles',
    'goal_resource_links',
    'facts',
    'skill_candidates',
    'skill_packages',
    'skill_usage_records',
    'skill_forge_reviews',
    'skill_support_files',
    'skill_curation_runs',
    'skill_forge_observations',
    'skill_forge_clusters',
    'skill_forge_feedback',
    'tool_enrichment_feedback',
    'soul_profiles',
    'soul_events',
    'seat_profiles',
    'seat_profile_events',
    'agent_registrations',
    'agent_harness_profiles',
    'hook_events',
    'agent_heartbeats',
    'policy_bundles',
    'policy_rules',
    'policy_decision_events',
    'policy_test_cases',
    'policy_simulation_runs',
    'retrieval_receipts',
    'embedding_docs',
    'embedding_chats',
    'embedding_receipts',
    'embedding_repo_chunks',
    'skills_embeddings',
    'tools_embeddings',
    'encryption_key_records',
    'encrypted_payloads',
    'resource_versions',
    'checkpoints',
    'checkpoint_items',
    'audit_events',
    'agent_handoffs',
    'resource_crews',
    'resource_crew_members',
    'resource_scope_bindings',
    'resource_share_grants',
    'resource_promotions',
    'resource_contributors',
    'workflow_live_items',
    'war_room_events'
  ]::text[];
$$;

revoke execute on function public.agent_enrollment_rehome_tables() from public, anon;
grant execute on function public.agent_enrollment_rehome_tables() to authenticated, service_role;

-- The prior claim_agent returned TABLE(..., rehomed jsonb); this revision renames the
-- output column to rehomed_counts. A renamed OUT column changes the function's return
-- type, which CREATE OR REPLACE cannot do, so drop the prior definition first. Verified
-- to have no DB-level dependents before dropping.
drop function if exists public.claim_agent(text, uuid, uuid);

create or replace function public.claim_agent(
  p_claim_code_hash text,
  p_target_workspace_id uuid,
  p_caller_id uuid default null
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

revoke execute on function public.claim_agent(text, uuid, uuid) from public, anon;
grant execute on function public.claim_agent(text, uuid, uuid) to authenticated, service_role;

create or replace function public.preview_agent_enrollment(p_claim_code_hash text)
returns table(
  enrollment_id uuid,
  agent_id uuid,
  agent_display_name text,
  surface agent_surface,
  runtime_family agent_runtime_family,
  connection_mode agent_connection_mode,
  holding_pen_workspace_id uuid,
  provisional_since timestamptz,
  claim_expires_at timestamptz,
  summary jsonb
)
language plpgsql
security definer
set search_path = public
as $$
declare
  v_enroll agent_enrollments%rowtype;
  v_agent agent_identities%rowtype;
  v_counts jsonb := '{}'::jsonb;
  v_table text;
  v_n integer;
  v_tables text[] := public.agent_enrollment_rehome_tables();
begin
  if p_claim_code_hash is null or p_claim_code_hash !~ '^[0-9a-f]{64}$' then
    return;
  end if;

  select * into v_enroll
  from agent_enrollments
  where claim_code_hash = p_claim_code_hash and status = 'pending'
  limit 1;

  if v_enroll.id is null then
    return;
  end if;

  if v_enroll.claim_expires_at < now() then
    return;
  end if;

  select * into v_agent from agent_identities where id = v_enroll.agent_id;
  if v_agent.id is null then
    return;
  end if;

  if v_enroll.provisional_workspace_id is not null then
    foreach v_table in array v_tables loop
      if not exists (
        select 1 from information_schema.columns
        where table_schema = 'public'
          and table_name = v_table
          and column_name = 'workspace_id'
      ) then
        continue;
      end if;

      execute format(
        'select count(*)::integer from public.%I where workspace_id = %L::uuid',
        v_table,
        v_enroll.provisional_workspace_id
      ) into v_n;
      v_counts := v_counts || jsonb_build_object(v_table, coalesce(v_n, 0));
    end loop;
  end if;

  return query select
    v_enroll.id,
    v_agent.id,
    v_agent.display_name,
    v_agent.surface,
    v_agent.runtime_family,
    v_agent.connection_mode,
    v_enroll.provisional_workspace_id,
    v_enroll.created_at,
    v_enroll.claim_expires_at,
    v_counts;
end;
$$;

revoke execute on function public.preview_agent_enrollment(text) from public, anon;
grant execute on function public.preview_agent_enrollment(text) to authenticated, service_role;
