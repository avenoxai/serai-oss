-- Hub sync bus (forward-only): suppress broadcasts for no-op UPDATEs (2026-07-04 burst, D2).
--
-- public.hub_sync_broadcast() is the after-INSERT/UPDATE/DELETE trigger wired to ~47 hub tables;
-- it calls realtime.send() with a slim {table, op, id, workspace_id} envelope on every row change.
-- On 2026-07-04 client code re-persisted byte-identical rows at scale — skill_usage_records took
-- 579,763 UPDATEs against 69 distinct rows and agent_identities 273,044 UPDATEs against 8 rows —
-- so the trigger fired on every one of those no-op writes and wrote ~851k rows / ~424 MB into
-- realtime.messages in a single day, degrading the whole Supabase instance.
--
-- A client-side fix (no-op write guards that skip re-persisting an unchanged row) is landing in
-- parallel. THIS migration is the DB-side defense-in-depth behind those guards: when an UPDATE
-- leaves the row byte-identical to its prior version (jsonb equality of the full NEW/OLD rows),
-- the trigger returns without broadcasting, so a no-op write can never reach realtime.messages
-- even if some future/ungated client path re-persists identical rows again.
--
-- This is the ONLY behavior change. Everything else is byte-identical to the current body, which
-- was last defined by 20260613000100_hub_sync_bus_envelope_only.sql (the invalidation-only
-- envelope; 20260703000300_hub_sync_broadcast_health_outcome.sql only ADDED triggers and left the
-- function body unchanged). Every invariant is preserved: security definer, set search_path =
-- public, the exception swallowing around realtime.send, the same workspace-id resolution rules
-- (workspaces -> id; agent_enrollments -> claimed/provisional; else workspace_id), and the revoke.
-- Replacing the function body re-points every existing trigger by name. Forward-only migration; no
-- db:push is run from here — the orchestrator applies it.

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
  v_row_id text;
begin
  if TG_OP <> 'DELETE' then
    v_new := to_jsonb(NEW);
  end if;

  if TG_OP <> 'INSERT' then
    v_old := to_jsonb(OLD);
  end if;

  -- No-op UPDATE suppression (2026-07-04 realtime.messages burst, defense-in-depth behind the
  -- client-side no-op write guards): if an UPDATE leaves the row byte-identical to its prior
  -- version, do not broadcast — a re-persist of an unchanged row must never write to
  -- realtime.messages.
  if TG_OP = 'UPDATE' and v_new = v_old then
    return NEW;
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

  -- Best-effort row id for client-side debugging only; never the row body.
  v_row_id := coalesce(v_new ->> 'id', v_old ->> 'id');

  begin
    perform realtime.send(
      jsonb_build_object(
        'table', TG_TABLE_NAME,
        'op', TG_OP,
        'id', v_row_id,
        'workspace_id', v_workspace_id::text
      ),
      'hub_change',
      'hub:workspace:' || v_workspace_id::text,
      true
    );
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
