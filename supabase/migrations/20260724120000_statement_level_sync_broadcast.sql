-- Hub sync bus (forward-only): coalesce row-change broadcasts at statement/workspace scope.
--
-- The prior trigger fired once per changed row. Bulk writes therefore inserted N copies of the
-- same table-level invalidation into realtime.messages even though both consumers (the web query
-- invalidator and the sync daemon) reconcile by table, not by row id.
--
-- PostgreSQL transition relations expose every row touched by one DML event. INSERT, UPDATE, and
-- DELETE need separate triggers because PostgreSQL forbids transition relations on a trigger with
-- multiple events. INSERT ... ON CONFLICT DO UPDATE can fire both the UPDATE and INSERT statement
-- triggers, so a transaction-local statement marker suppresses the second table/workspace copy.
--
-- UPDATE diffs the old/new transition-row JSON sets before resolving workspaces. This preserves
-- the 20260704000100 no-op UPDATE suppression and also emits for both workspaces when a row moves
-- across workspace_id. The three tables shed by 20260721210000 are intentionally absent.
--
-- Function DDL uses the SR-2026-011 DO-wrapper shape required by the linked migration transport.

do $migration$
begin
  execute $definition$
create or replace function public.hub_sync_broadcast()
returns trigger
security definer
set search_path = public
language plpgsql
as $$
declare
  v_workspace_texts text[] := '{}'::text[];
  v_workspace_text text;
  v_workspace_id uuid;
  v_statement_token text := statement_timestamp()::text;
  v_dedupe_state jsonb;
  v_dedupe_key text;
begin
  -- This function is valid only with the transition relations declared by the statement-level
  -- triggers below. Keep accidental row-level wiring fail-soft so invalidation cannot break DML.
  if TG_LEVEL <> 'STATEMENT' then
    return null;
  end if;

  if TG_OP = 'INSERT' then
    select coalesce(array_agg(distinct workspace_text order by workspace_text), '{}'::text[])
    into v_workspace_texts
    from (
      select case
        when TG_TABLE_NAME = 'workspaces' then row_json ->> 'id'
        else row_json ->> 'workspace_id'
      end as workspace_text
      from (
        select to_jsonb(inserted_row) as row_json
        from hub_sync_new_rows as inserted_row
      ) inserted_rows
    ) touched_workspaces
    where nullif(workspace_text, '') is not null;
  elsif TG_OP = 'DELETE' then
    select coalesce(array_agg(distinct workspace_text order by workspace_text), '{}'::text[])
    into v_workspace_texts
    from (
      select case
        when TG_TABLE_NAME = 'workspaces' then row_json ->> 'id'
        else row_json ->> 'workspace_id'
      end as workspace_text
      from (
        select to_jsonb(deleted_row) as row_json
        from hub_sync_old_rows as deleted_row
      ) deleted_rows
    ) touched_workspaces
    where nullif(workspace_text, '') is not null;
  elsif TG_OP = 'UPDATE' then
    -- Symmetric set difference keeps byte-identical updates silent and retains both the old and
    -- new workspace when an UPDATE moves a row across workspace_id.
    with changed_rows as (
      (
        select to_jsonb(updated_row) as row_json
        from hub_sync_new_rows as updated_row
        except
        select to_jsonb(previous_row) as row_json
        from hub_sync_old_rows as previous_row
      )
      union
      (
        select to_jsonb(previous_row) as row_json
        from hub_sync_old_rows as previous_row
        except
        select to_jsonb(updated_row) as row_json
        from hub_sync_new_rows as updated_row
      )
    ),
    touched_workspaces as (
      select case
        when TG_TABLE_NAME = 'workspaces' then row_json ->> 'id'
        else row_json ->> 'workspace_id'
      end as workspace_text
      from changed_rows
    )
    select coalesce(array_agg(distinct workspace_text order by workspace_text), '{}'::text[])
    into v_workspace_texts
    from touched_workspaces
    where nullif(workspace_text, '') is not null;
  else
    return null;
  end if;

  -- One INSERT ... ON CONFLICT DO UPDATE statement fires AFTER UPDATE before AFTER INSERT.
  -- Remember successful sends for this top-level statement so the later event cannot duplicate a
  -- table/workspace invalidation. The fixed GUC name avoids per-statement placeholder growth.
  begin
    v_dedupe_state := nullif(
      current_setting('serai.hub_sync_statement_dedupe', true),
      ''
    )::jsonb;
  exception
    when others then
      v_dedupe_state := null;
  end;

  if v_dedupe_state is null
     or jsonb_typeof(v_dedupe_state) is distinct from 'object'
     or v_dedupe_state ->> 'statement' is distinct from v_statement_token
     or jsonb_typeof(v_dedupe_state -> 'keys') is distinct from 'object' then
    v_dedupe_state := jsonb_build_object(
      'statement', v_statement_token,
      'keys', jsonb_build_object()
    );
  end if;

  foreach v_workspace_text in array v_workspace_texts loop
    begin
      v_workspace_id := v_workspace_text::uuid;
    exception
      when invalid_text_representation then
        continue;
    end;

    v_dedupe_key := TG_TABLE_NAME || ':' || v_workspace_id::text;
    if v_dedupe_state #>> array['keys', v_dedupe_key] = 'true' then
      continue;
    end if;

    begin
      perform realtime.send(
        jsonb_build_object(
          'table', TG_TABLE_NAME,
          'op', TG_OP,
          'id', null::text,
          'workspace_id', v_workspace_id::text
        ),
        'hub_change',
        'hub:workspace:' || v_workspace_id::text,
        true
      );

      v_dedupe_state := jsonb_set(
        v_dedupe_state,
        array['keys', v_dedupe_key],
        'true'::jsonb,
        true
      );
      perform set_config(
        'serai.hub_sync_statement_dedupe',
        v_dedupe_state::text,
        true
      );
    exception
      when undefined_function or undefined_table or insufficient_privilege then
        null;
      when others then
        null;
    end;
  end loop;

  return null;
end;
$$;
$definition$;

  execute $revoke$
revoke execute on function public.hub_sync_broadcast()
  from public, anon, authenticated;
$revoke$;
end;
$migration$;

do $migration$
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
    'health_score_snapshots',
    'resource_versions',
    'checkpoints',
    'agent_identities',
    'agent_registrations',
    'soul_profiles',
    'soul_events',
    'seat_profiles',
    'seat_profile_events',
    'seat_templates',
    'workspaces',
    'workspace_setup_progress',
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
    if to_regclass('public.' || v_table) is null then
      raise notice 'hub sync statement broadcast: table public.% not present; skipping triggers', v_table;
      continue;
    end if;

    execute format('drop trigger if exists hub_sync_broadcast on public.%I', v_table);
    execute format('drop trigger if exists hub_sync_broadcast_insert on public.%I', v_table);
    execute format('drop trigger if exists hub_sync_broadcast_update on public.%I', v_table);
    execute format('drop trigger if exists hub_sync_broadcast_delete on public.%I', v_table);

    execute format(
      'create trigger hub_sync_broadcast_insert after insert on public.%I referencing new table as hub_sync_new_rows for each statement execute function public.hub_sync_broadcast()',
      v_table
    );
    execute format(
      'create trigger hub_sync_broadcast_update after update on public.%I referencing old table as hub_sync_old_rows new table as hub_sync_new_rows for each statement execute function public.hub_sync_broadcast()',
      v_table
    );
    execute format(
      'create trigger hub_sync_broadcast_delete after delete on public.%I referencing old table as hub_sync_old_rows for each statement execute function public.hub_sync_broadcast()',
      v_table
    );
  end loop;
end;
$migration$;
