-- Hub sync bus (forward-only extension): broadcast triggers for the health + outcome +
-- positions/setup tables that back dashboard surfaces but were missing from the original
-- trigger set in 20260612000300_hub_sync_bus.sql.
--
-- The original migration installed public.hub_sync_broadcast() and wired it to 46 tables. The
-- self-improvement v2 tables (skill_usage_records, skill_outcome_events, health_score_snapshots)
-- and the positions/setup tables (seat_templates, workspace_setup_progress) were added to the
-- FE table->domain invalidation map (apps/web/lib/sync/sync-map.ts) but never got a broadcast
-- trigger, so their changes never reached the sync channel and the skills / health / positions /
-- command-center surfaces went stale until a full refetch.
--
-- This migration only ADDS triggers; it reuses the existing public.hub_sync_broadcast() function
-- unchanged. Every table below carries a not-null workspace_id column, so the generic
-- workspace-id resolution in the function applies without a special case. Forward-only: the prior
-- migration is left untouched.

do $do$
declare
  v_table text;
  v_tables constant text[] := array[
    'skill_usage_records',
    'skill_outcome_events',
    'health_score_snapshots',
    'seat_templates',
    'workspace_setup_progress'
  ];
begin
  foreach v_table in array v_tables loop
    -- Skip cleanly if a table is absent on this project (parity with the base migration's
    -- defensive posture); the FE simply never receives a broadcast it can't act on.
    if to_regclass('public.' || v_table) is null then
      raise notice 'hub sync broadcast: table public.% not present; skipping trigger', v_table;
      continue;
    end if;
    execute format('drop trigger if exists hub_sync_broadcast on public.%I', v_table);
    execute format(
      'create trigger hub_sync_broadcast after insert or update or delete on public.%I for each row execute function public.hub_sync_broadcast()',
      v_table
    );
  end loop;
end
$do$;
