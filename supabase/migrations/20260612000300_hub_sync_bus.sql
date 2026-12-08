-- Hub sync bus: workspace-scoped Realtime invalidation for dashboard-backed tables.
--
-- This generalizes the war-room Broadcast pattern from per-project war-room events to
-- one private channel per workspace:
--   topic: hub:workspace:<workspace_id>
--   event: hub_change
--
-- The browser only uses the payload table name for query invalidation. The trigger keeps
-- the Supabase broadcast_changes shape so Realtime supplies table/schema/operation fields.

create or replace function public.hub_sync_broadcast()
returns trigger
security definer
set search_path = public
language plpgsql
as $$
declare
  v_new jsonb;
  v_old jsonb;
  v_workspace_text text;
  v_workspace_id uuid;
begin
  if TG_OP <> 'DELETE' then
    v_new := to_jsonb(NEW);
  end if;

  if TG_OP <> 'INSERT' then
    v_old := to_jsonb(OLD);
  end if;

  if TG_TABLE_NAME = 'workspaces' then
    v_workspace_text := coalesce(v_new ->> 'id', v_old ->> 'id');
  elsif TG_TABLE_NAME = 'agent_enrollments' then
    v_workspace_text := coalesce(
      v_new ->> 'claimed_workspace_id',
      v_new ->> 'provisional_workspace_id',
      v_old ->> 'claimed_workspace_id',
      v_old ->> 'provisional_workspace_id'
    );
  else
    v_workspace_text := coalesce(v_new ->> 'workspace_id', v_old ->> 'workspace_id');
  end if;

  if v_workspace_text is null or v_workspace_text = '' then
    if TG_OP = 'DELETE' then
      return OLD;
    end if;
    return NEW;
  end if;

  begin
    v_workspace_id := v_workspace_text::uuid;
  exception
    when invalid_text_representation then
      if TG_OP = 'DELETE' then
        return OLD;
      end if;
      return NEW;
  end;

  begin
    if TG_OP = 'INSERT' then
      perform realtime.broadcast_changes(
        'hub:workspace:' || v_workspace_id::text,
        'hub_change',
        TG_OP,
        TG_TABLE_NAME,
        TG_TABLE_SCHEMA,
        NEW,
        null
      );
    elsif TG_OP = 'UPDATE' then
      perform realtime.broadcast_changes(
        'hub:workspace:' || v_workspace_id::text,
        'hub_change',
        TG_OP,
        TG_TABLE_NAME,
        TG_TABLE_SCHEMA,
        NEW,
        OLD
      );
    elsif TG_OP = 'DELETE' then
      perform realtime.broadcast_changes(
        'hub:workspace:' || v_workspace_id::text,
        'hub_change',
        TG_OP,
        TG_TABLE_NAME,
        TG_TABLE_SCHEMA,
        null,
        OLD
      );
    end if;
  exception
    when undefined_function or undefined_table or insufficient_privilege then
      null;
    when others then
      null;
  end;

  if TG_OP = 'DELETE' then
    return OLD;
  end if;
  return NEW;
end;
$$;

revoke execute on function public.hub_sync_broadcast() from public, anon, authenticated;

do $do$
declare
  v_table text;
  v_tables constant text[] := array[
    'tool_call_receipts',
    'tool_invocation_attempts',
    'approval_requests',
    'approval_consumptions',
    'workflow_tasks',
    'workflow_live_items',
    'workflow_schedules',
    'runs',
    'run_events',
    'delegation_messages',
    'sessions',
    'documents',
    'document_revisions',
    'memories',
    'facts',
    'context_sources',
    'goal_profiles',
    'goal_resource_links',
    'skill_candidates',
    'skill_packages',
    'skill_forge_reviews',
    'skill_improvements',
    'resource_versions',
    'checkpoints',
    'agent_identities',
    'agent_enrollments',
    'agent_registrations',
    'soul_profiles',
    'soul_events',
    'seat_profiles',
    'seat_profile_events',
    'workspaces',
    'projects',
    'workspace_members',
    'owner_elevation_grants',
    'integration_connections',
    'mcp_connections',
    'extension_catalog_entries',
    'workspace_extension_installs',
    'tool_catalog_entries',
    'tool_trust_presets',
    'capability_recipes',
    'capability_recipe_versions',
    'recipe_run_plans',
    'trigger_registrations',
    'inbound_events'
  ];
begin
  foreach v_table in array v_tables loop
    execute format('drop trigger if exists hub_sync_broadcast on public.%I', v_table);
    execute format(
      'create trigger hub_sync_broadcast after insert or update or delete on public.%I for each row execute function public.hub_sync_broadcast()',
      v_table
    );
  end loop;
end
$do$;

do $do$
begin
  if to_regclass('realtime.messages') is null then
    raise notice 'realtime.messages not present; skipping hub sync broadcast RLS policy (Realtime broadcast not provisioned on this project).';
    return;
  end if;

  execute 'drop policy if exists "hub sync members read workspace broadcast" on realtime.messages';
  execute $pol$
    create policy "hub sync members read workspace broadcast"
    on realtime.messages
    for select
    to authenticated
    using (
      realtime.messages.extension = 'broadcast'
      and exists (
        select 1
        from public.workspaces w
        where 'hub:workspace:' || w.id::text = realtime.topic()
          and public.can_read_workspace(w.id)
      )
    )
  $pol$;
end
$do$;
