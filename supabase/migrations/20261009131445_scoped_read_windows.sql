-- Optional Supabase: stable, scoped top-N windows. This file is authored only;
-- applying it belongs to the operator's separately reviewed migration lane.
--
-- A project request includes that project's rows plus workspace-global rows.
-- A NULL project is GLOBAL-ONLY, matching projectScopedRows(); it never means
-- "all projects". Each disjoint branch seeks and limits independently, then
-- one statement merges at most 2 * p_limit candidates and returns p_limit rows.
-- This avoids the workspace/time scan with a residual project-visibility OR.
--
-- Initial and continuation statements are separate so a cached generic plan
-- cannot turn a nullable-cursor OR into a scan from the newest row. Native row
-- comparisons keep both the timestamp/sequence and unique id in the seek.
-- The project and global indexes are disjoint partial indexes: one new index
-- entry per row. A global-only key omits project_id, so both branches supply the
-- same chronological order and the outer Merge Append can stop lazily. A single
-- (workspace, project, time, id) key did not suffice: generic plans could scan
-- workspace/time and filter IS NULL; explicitly sorting that constant project
-- prefix fixed the seek but forced an unnecessary global-candidate re-sort.
-- All callers keep their existing total window budgets; each RPC page is 1..1000.
-- These are live statement snapshots, not a frozen multi-request export:
-- commits with keys behind an already consumed cursor await the next refresh.
--
-- SECURITY INVOKER leaves all base-table SELECT grants and RLS authoritative.
-- No table, policy, write path, public SDK capability, or row shape is changed.
-- No generic table-name or ORDER BY input is exposed.
--
-- The plain index builds share this migration transaction and hold their table
-- ShareLocks until commit. For large hosted tables, the operator should prebuild
-- these exact keys CONCURRENTLY in the separate apply lane, then verify validity
-- and definitions before applying this file. The final catalog check refuses
-- invalid/differently defined prebuilt names; IF NOT EXISTS alone is insufficient.
set local lock_timeout = '3s';
set local statement_timeout = '2min';
do $scoped_read_transaction_timeout$
begin
  if pg_catalog.current_setting('server_version_num')::integer >= 170000 then
    perform pg_catalog.set_config('transaction_timeout', '3min', true);
  end if;
end;
$scoped_read_transaction_timeout$;

create or replace function public.read_retrieval_receipt_window(
  p_workspace_id uuid,
  p_project_id uuid default null,
  p_limit integer default 1000,
  p_before_at timestamptz default null,
  p_before_id uuid default null
)
returns setof public.retrieval_receipts
language plpgsql stable security invoker
set search_path = pg_catalog
as $scoped_read$
begin
  if p_workspace_id is null or p_limit is null or p_limit < 1 or p_limit > 1000 then
    raise exception using errcode = '22023', message = 'A workspace and a page limit between 1 and 1000 are required';
  end if;
  if (p_before_at is null) <> (p_before_id is null) then
    raise exception using errcode = '22023', message = 'The continuation timestamp and id must both be present or absent';
  end if;

  if p_before_at is null then
    -- scoped-read: retrieval_receipts initial
    return query
    select candidate.* from (
      (select r.* from public.retrieval_receipts r
       where p_project_id is not null
         and r.project_id is not null
         and r.workspace_id = p_workspace_id and r.project_id = p_project_id
       order by r.created_at desc, r.id desc limit p_limit)
      union all
      (select r.* from public.retrieval_receipts r
       where r.workspace_id = p_workspace_id and r.project_id is null
       order by r.created_at desc, r.id desc limit p_limit)
    ) candidate
    order by candidate.created_at desc, candidate.id desc limit p_limit;
  else
    -- scoped-read: retrieval_receipts continuation
    return query
    select candidate.* from (
      (select r.* from public.retrieval_receipts r
       where p_project_id is not null
         and r.project_id is not null
         and r.workspace_id = p_workspace_id and r.project_id = p_project_id
         and (r.created_at, r.id) < (p_before_at, p_before_id)
       order by r.created_at desc, r.id desc limit p_limit)
      union all
      (select r.* from public.retrieval_receipts r
       where r.workspace_id = p_workspace_id and r.project_id is null
         and (r.created_at, r.id) < (p_before_at, p_before_id)
       order by r.created_at desc, r.id desc limit p_limit)
    ) candidate
    order by candidate.created_at desc, candidate.id desc limit p_limit;
  end if;
end;
$scoped_read$;

create or replace function public.read_skill_attribution_event_window(
  p_workspace_id uuid,
  p_project_id uuid default null,
  p_limit integer default 1000,
  p_before_at timestamptz default null,
  p_before_id uuid default null
)
returns setof public.skill_attribution_events
language plpgsql stable security invoker
set search_path = pg_catalog
as $scoped_read$
begin
  if p_workspace_id is null or p_limit is null or p_limit < 1 or p_limit > 1000 then
    raise exception using errcode = '22023', message = 'A workspace and a page limit between 1 and 1000 are required';
  end if;
  if (p_before_at is null) <> (p_before_id is null) then
    raise exception using errcode = '22023', message = 'The continuation timestamp and id must both be present or absent';
  end if;

  if p_before_at is null then
    -- scoped-read: skill_attribution_events initial
    return query
    select candidate.* from (
      (select r.* from public.skill_attribution_events r
       where p_project_id is not null
         and r.project_id is not null
         and r.workspace_id = p_workspace_id and r.project_id = p_project_id
       order by r.occurred_at desc, r.id desc limit p_limit)
      union all
      (select r.* from public.skill_attribution_events r
       where r.workspace_id = p_workspace_id and r.project_id is null
       order by r.occurred_at desc, r.id desc limit p_limit)
    ) candidate
    order by candidate.occurred_at desc, candidate.id desc limit p_limit;
  else
    -- scoped-read: skill_attribution_events continuation
    return query
    select candidate.* from (
      (select r.* from public.skill_attribution_events r
       where p_project_id is not null
         and r.project_id is not null
         and r.workspace_id = p_workspace_id and r.project_id = p_project_id
         and (r.occurred_at, r.id) < (p_before_at, p_before_id)
       order by r.occurred_at desc, r.id desc limit p_limit)
      union all
      (select r.* from public.skill_attribution_events r
       where r.workspace_id = p_workspace_id and r.project_id is null
         and (r.occurred_at, r.id) < (p_before_at, p_before_id)
       order by r.occurred_at desc, r.id desc limit p_limit)
    ) candidate
    order by candidate.occurred_at desc, candidate.id desc limit p_limit;
  end if;
end;
$scoped_read$;

create or replace function public.read_war_room_event_window(
  p_workspace_id uuid,
  p_project_id uuid default null,
  p_limit integer default 1000,
  p_before_sequence bigint default null,
  p_before_id uuid default null
)
returns setof public.war_room_events
language plpgsql stable security invoker
set search_path = pg_catalog
as $scoped_read$
begin
  if p_workspace_id is null or p_limit is null or p_limit < 1 or p_limit > 1000 then
    raise exception using errcode = '22023', message = 'A workspace and a page limit between 1 and 1000 are required';
  end if;
  if (p_before_sequence is null) <> (p_before_id is null) then
    raise exception using errcode = '22023', message = 'The continuation sequence and id must both be present or absent';
  end if;

  -- war_room_events.project_id is NOT NULL in the canonical schema. There is
  -- no global branch to scan, and the global-only contract therefore is empty.
  if p_project_id is null then
    return;
  end if;
  if p_before_sequence is null then
    -- scoped-read: war_room_events initial
    return query
    select r.* from public.war_room_events r
    where r.workspace_id = p_workspace_id and r.project_id = p_project_id
    order by r.sequence desc, r.id desc limit p_limit;
  else
    -- scoped-read: war_room_events continuation
    return query
    select r.* from public.war_room_events r
    where r.workspace_id = p_workspace_id and r.project_id = p_project_id
      and (r.sequence, r.id) < (p_before_sequence, p_before_id)
    order by r.sequence desc, r.id desc limit p_limit;
  end if;
end;
$scoped_read$;

revoke all on function public.read_retrieval_receipt_window(uuid, uuid, integer, timestamptz, uuid) from public, anon;
revoke all on function public.read_skill_attribution_event_window(uuid, uuid, integer, timestamptz, uuid) from public, anon;
revoke all on function public.read_war_room_event_window(uuid, uuid, integer, bigint, uuid) from public, anon;
grant execute on function public.read_retrieval_receipt_window(uuid, uuid, integer, timestamptz, uuid) to authenticated, service_role;
grant execute on function public.read_skill_attribution_event_window(uuid, uuid, integer, timestamptz, uuid) to authenticated, service_role;
grant execute on function public.read_war_room_event_window(uuid, uuid, integer, bigint, uuid) to authenticated, service_role;

comment on function public.read_retrieval_receipt_window(uuid, uuid, integer, timestamptz, uuid)
  is 'Invoker/RLS-preserving project-plus-global (NULL project means global-only) live keyset window, ordered created_at DESC/id DESC, with a 1000-row page maximum.';
comment on function public.read_skill_attribution_event_window(uuid, uuid, integer, timestamptz, uuid)
  is 'Invoker/RLS-preserving project-plus-global (NULL project means global-only) live keyset window, ordered occurred_at DESC/id DESC, with a 1000-row page maximum.';
comment on function public.read_war_room_event_window(uuid, uuid, integer, bigint, uuid)
  is 'Invoker/RLS-preserving project-only live keyset window, ordered sequence DESC/id DESC, with a 1000-row page maximum; NULL project returns no rows.';

-- scoped-read: candidate indexes
-- The disposable benchmark compares the unchanged visibility OR, the split
-- statements with all existing indexes, and then these complete scoped keys.
-- Existing prefixes cannot seek the unique id inside a large timestamp/sequence
-- tie. The paired partial indexes avoid adding duplicate entries for global rows.
-- No existing index is dropped; their other readers stay unchanged.
create index if not exists retrieval_receipts_scoped_window_idx
  on public.retrieval_receipts (workspace_id, project_id, created_at desc, id desc)
  where project_id is not null;
create index if not exists retrieval_receipts_global_window_idx
  on public.retrieval_receipts (workspace_id, created_at desc, id desc)
  where project_id is null;
create index if not exists skill_attribution_events_scoped_window_idx
  on public.skill_attribution_events (workspace_id, project_id, occurred_at desc, id desc)
  where project_id is not null;
create index if not exists skill_attribution_events_global_window_idx
  on public.skill_attribution_events (workspace_id, occurred_at desc, id desc)
  where project_id is null;
create index if not exists war_room_events_scoped_window_idx
  on public.war_room_events (workspace_id, project_id, sequence desc, id desc);

do $scoped_read_index_contract$
declare
  expected record;
begin
  for expected in
    select * from (values
      ('retrieval_receipts_scoped_window_idx', 'retrieval_receipts', 'workspace_id, project_id, created_at DESC, id DESC', ' WHERE (project_id IS NOT NULL)'),
      ('retrieval_receipts_global_window_idx', 'retrieval_receipts', 'workspace_id, created_at DESC, id DESC', ' WHERE (project_id IS NULL)'),
      ('skill_attribution_events_scoped_window_idx', 'skill_attribution_events', 'workspace_id, project_id, occurred_at DESC, id DESC', ' WHERE (project_id IS NOT NULL)'),
      ('skill_attribution_events_global_window_idx', 'skill_attribution_events', 'workspace_id, occurred_at DESC, id DESC', ' WHERE (project_id IS NULL)'),
      ('war_room_events_scoped_window_idx', 'war_room_events', 'workspace_id, project_id, sequence DESC, id DESC', '')
    ) as required(index_name, table_name, order_columns, predicate)
  loop
    if not exists (
      select 1 from pg_catalog.pg_index i
      join pg_catalog.pg_class c on c.oid = i.indexrelid
      join pg_catalog.pg_namespace n on n.oid = c.relnamespace
      where n.nspname = 'public' and c.relname = expected.index_name
        and i.indisvalid and i.indisready
        and pg_catalog.pg_get_indexdef(c.oid) = pg_catalog.format(
          'CREATE INDEX %s ON public.%s USING btree (%s)%s',
          expected.index_name, expected.table_name, expected.order_columns, expected.predicate
        )
    ) then
      raise exception using errcode = '55000', message = pg_catalog.format(
        'Scoped read index %s is missing, invalid, not ready, or differently defined', expected.index_name
      );
    end if;
  end loop;
end;
$scoped_read_index_contract$;
