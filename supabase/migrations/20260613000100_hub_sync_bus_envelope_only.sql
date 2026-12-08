-- Hub sync bus: broadcast an invalidation-only envelope, never raw row bodies.
--
-- The original hub_sync_broadcast() (20260612000300) shipped the FULL NEW/OLD row to
-- realtime.broadcast_changes for all 47 hub tables. The only RLS gate on the workspace
-- broadcast topic is member-level (can_read_workspace), but several of those tables —
-- memories, facts, documents, document_revisions, context_sources, and any seat-scoped
-- resource_versions / skill rows — had their direct-SELECT RLS narrowed to audience-aware
-- seat-private reads (20260611000700, can_read_resource). Broadcasting the raw row over the
-- topic re-exposed that exact seat-private substance (memories.content, facts.value,
-- document titles/metadata, context_sources rows) to ANY workspace member, bypassing the
-- audience policy. Topic-level broadcast RLS is row-agnostic and cannot enforce per-row
-- audience, so the only correct fix is to stop shipping row bodies.
--
-- The war_room precedent (20260521000200) broadcast only a curated safe summary for exactly
-- this reason. The browser only reads payload.table for query invalidation
-- (apps/web/lib/sync/use-hub-sync.ts), so a slim {table, op, id} envelope sent via
-- realtime.send preserves invalidation behavior with zero client change and zero leak.
--
-- The 47 triggers created in 20260612000300 reference this function by name, so replacing the
-- function body re-points every existing trigger. The member-read RLS policy on
-- realtime.messages stays as defense-in-depth (only workspace members see the channel at all).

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
