create or replace function public.preview_agent_enrollment(p_claim_code_hash text)
returns table (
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
  v_n integer;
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

grant execute on function public.preview_agent_enrollment(text) to authenticated, service_role;
