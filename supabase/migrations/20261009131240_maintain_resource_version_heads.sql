-- DBPERF current heads: keep one small pointer per immutable resource lineage.
-- The ledger remains authoritative. An AFTER statement trigger maintains this
-- projection in the ledger transaction; readers never refresh a materialized view.
--
-- Installation blocks ledger writers for one bounded backfill, not ordinary
-- ledger reads. Taking the lock before backfill/trigger installation closes the
-- otherwise-lost concurrent-insert interval. Failure rolls the entire file back.
set local lock_timeout = '3s';
set local statement_timeout = '2min';
do $guards$
begin
  if current_setting('server_version_num')::integer >= 170000 then
    perform pg_catalog.set_config('transaction_timeout', '3min', true);
  end if;
end;
$guards$;

-- The CLI sends an implicit pipeline transaction, not an explicit BEGIN block.
-- LOCK at top level fails with 25P01; inside DO it is accepted and the relation
-- lock remains held until the whole file (including backfill/triggers) commits.
do $installation_lock$
begin
  lock table public.resource_versions in share row exclusive mode;
end;
$installation_lock$;

create schema if not exists serai_projection;
revoke all on schema serai_projection from public, anon, authenticated, service_role;
grant usage on schema serai_projection to authenticated, service_role;

create table serai_projection.resource_version_heads (
  workspace_id uuid not null,
  resource_kind public.resource_version_kind not null,
  resource_id uuid not null,
  id uuid not null,
  version integer not null,
  project_id uuid,
  created_at timestamptz not null,
  primary key (workspace_id, resource_kind, resource_id)
);

-- This private table has no payload, foreign-key cascade or application write
-- path. Avoid an FK to the head id: it would race the ledger's guarded DELETE
-- and claim re-home triggers. The AFTER statement triggers repair all affected
-- lineages before the transaction commits, including cascading ledger deletes.
alter table serai_projection.resource_version_heads enable row level security;
revoke all on table serai_projection.resource_version_heads
  from public, anon, authenticated, service_role;
grant select on table serai_projection.resource_version_heads
  to authenticated, service_role;
create policy "read authorized resource version heads"
  on serai_projection.resource_version_heads
  for select to authenticated
  using (authz.can_read_resource_version(workspace_id, resource_kind::text, resource_id, project_id));

create function serai_projection.sync_resource_version_heads()
returns trigger
language plpgsql
security definer
set search_path = ''
as $function$
declare
  lineage record;
  head public.resource_versions%rowtype;
  affected text;
begin
  if tg_op = 'TRUNCATE' then
    -- The existing BEFORE TRUNCATE WORM guard must already have admitted this
    -- operation. The ledger's AccessExclusiveLock serializes it with writers.
    truncate table serai_projection.resource_version_heads;
    return null;
  end if;

  -- Transition relations contain the real rows changed by this statement; this
  -- also covers imports/direct INSERTs, idempotent UPDATEs and sanctioned re-home.
  -- Recompute once per lineage, never once per historical row in a bulk move.
  affected := case tg_op
    when 'INSERT' then
      'select distinct workspace_id, resource_kind, resource_id from new_versions'
    when 'DELETE' then
      'select distinct workspace_id, resource_kind, resource_id from old_versions'
    when 'UPDATE' then
      'select workspace_id, resource_kind, resource_id from old_versions '
      || 'union select workspace_id, resource_kind, resource_id from new_versions'
  end;

  for lineage in execute affected || ' order by workspace_id, resource_kind, resource_id'
  loop
    -- The exact append_resource_version_atomic advisory key, including its seed.
    -- Lock BEFORE the head query, not just the pointer write: after waiting, the
    -- next volatile-function SQL command sees the committed ledger state. This
    -- prevents a delayed delete/re-home recompute from overwriting a newer append.
    -- The common append RPC already owns this lock; direct writes acquire it here.
    perform pg_catalog.pg_advisory_xact_lock(
      pg_catalog.hashtextextended(
        lineage.workspace_id::text || ':' || lineage.resource_kind::text || ':' || lineage.resource_id::text,
        0
      )
    );

    select version_row.* into head
      from public.resource_versions version_row
     where version_row.workspace_id = lineage.workspace_id
       and version_row.resource_kind = lineage.resource_kind
       and version_row.resource_id = lineage.resource_id
     order by version_row.version desc
     limit 1;

    if found then
      insert into serai_projection.resource_version_heads as stored (
        workspace_id, resource_kind, resource_id, id, version, project_id, created_at
      ) values (
        head.workspace_id, head.resource_kind, head.resource_id, head.id, head.version, head.project_id, head.created_at
      ) on conflict (workspace_id, resource_kind, resource_id) do update
        set id = excluded.id,
            version = excluded.version,
            project_id = excluded.project_id,
            created_at = excluded.created_at
        where (stored.id, stored.version, stored.project_id, stored.created_at)
          is distinct from (excluded.id, excluded.version, excluded.project_id, excluded.created_at);
    else
      delete from serai_projection.resource_version_heads stored
       where stored.workspace_id = lineage.workspace_id
         and stored.resource_kind = lineage.resource_kind
         and stored.resource_id = lineage.resource_id;
    end if;
  end loop;
  return null;
end;
$function$;

-- Trigger-only privileged code: the Data API and every application role have
-- no EXECUTE privilege. A trigger invocation still runs when its writer cannot
-- invoke the function directly or mutate the private table.
revoke all on function serai_projection.sync_resource_version_heads()
  from public, anon, authenticated, service_role;

create trigger resource_versions_heads_insert
  after insert on public.resource_versions
  referencing new table as new_versions
  for each statement execute function serai_projection.sync_resource_version_heads();
create trigger resource_versions_heads_update
  after update on public.resource_versions
  referencing old table as old_versions new table as new_versions
  for each statement execute function serai_projection.sync_resource_version_heads();
create trigger resource_versions_heads_delete
  after delete on public.resource_versions
  referencing old table as old_versions
  for each statement execute function serai_projection.sync_resource_version_heads();
create trigger resource_versions_heads_truncate
  after truncate on public.resource_versions
  for each statement execute function serai_projection.sync_resource_version_heads();

insert into serai_projection.resource_version_heads (
  workspace_id, resource_kind, resource_id, id, version, project_id, created_at
)
select distinct on (workspace_id, resource_kind, resource_id)
  workspace_id, resource_kind, resource_id, id, version, project_id, created_at
from public.resource_versions
order by workspace_id, resource_kind, resource_id, version desc;

-- All existing columns retain their names, types and order. Scope/order columns
-- come from the pointer so workspace and continuation predicates constrain it.
-- LATERAL LIMIT 1 is intentional: the planner must perform one indexed ledger
-- PK probe per candidate head, rather than choose a hash join over all history.
-- Both relations retain invoker RLS. Since 20260912021243, version authorization
-- resolves the CURRENT resource and is uniform within a (workspace,kind,id)
-- lineage; selecting the head before that check preserves the old DISTINCT ON
-- view's visible membership, including missing/ambiguous current targets.
create or replace view public.resource_version_heads
with (security_invoker = true) as
select
  head.id,
  head.workspace_id,
  head.project_id,
  version_row.owner_id,
  version_row.scope,
  head.resource_kind,
  head.resource_id,
  version_row.resource_name,
  head.version,
  version_row.operation,
  version_row.status,
  version_row.actor_id,
  version_row.parent_version_id,
  version_row.source_receipt_ids,
  version_row.content_hash,
  version_row.snapshot,
  version_row.change_summary,
  head.created_at,
  version_row.previous_content_hash
from serai_projection.resource_version_heads head
join lateral (
  select version_row.*
    from public.resource_versions version_row
   where version_row.id = head.id
   limit 1
) version_row on true;

comment on table serai_projection.resource_version_heads is
  'Transactionally maintained current resource-version pointers; the WORM ledger is authoritative. No application DML grants.';
comment on view public.resource_version_heads is
  'Complete current resource-version heads, independent of historical depth. Invoker RLS on pointer and ledger; same public projection columns.';

revoke all on public.resource_version_heads from public, anon;
grant select on public.resource_version_heads to authenticated, service_role;
