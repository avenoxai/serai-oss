-- Disposable-only SQL proof for the reader orders pinned by dbperf-index-contract.test.ts.
-- Run with psql -X -v ON_ERROR_STOP=1 -f this-file.sql on a disposable database, or execute
-- each -- next-request block separately with PGlite. There are no production schema changes.
-- Requests intentionally have distinct statement snapshots: keyset continuation is stable,
-- but concurrent inserts behind its cursor can appear and inserts ahead wait for a new read.
create temporary table stable_windows_fixture (
  id uuid primary key,
  workspace_id uuid not null,
  project_id uuid,
  created_at timestamptz not null
);
create function pg_temp.stable_uuid(n integer) returns uuid language sql immutable as $$
  select ('10000000-0000-4000-8000-' || lpad(n::text, 12, '0'))::uuid
$$;
create function pg_temp.require_stable_window(ok boolean, message text) returns void
language plpgsql as $$ begin
  if ok is distinct from true then raise exception '%', message; end if;
end $$;
create index stable_windows_heap_asc on stable_windows_fixture(id asc);
create index stable_windows_heap_desc on stable_windows_fixture(id desc);
-- Force the counterexample through its physical tie order; production chooses its own plan.
set enable_indexscan = off;
set enable_bitmapscan = off;
insert into stable_windows_fixture
select pg_temp.stable_uuid(n), pg_temp.stable_uuid(101),
  case when n % 2 = 0 then pg_temp.stable_uuid(102) end,
  '2026-09-28T00:00:00.000123Z'::timestamptz
from generate_series(1, 8) n;
insert into stable_windows_fixture values
  (pg_temp.stable_uuid(99), pg_temp.stable_uuid(101), pg_temp.stable_uuid(104), '2026-09-28T00:00:00.000123Z'),
  (pg_temp.stable_uuid(100), pg_temp.stable_uuid(103), pg_temp.stable_uuid(102), '2026-09-28T00:00:00.000123Z');
create temporary table stable_membership_capture(label text primary key, ids uuid[]);
cluster stable_windows_fixture using stable_windows_heap_asc;
insert into stable_membership_capture values
  ('time_before', array(select id from stable_windows_fixture
    where workspace_id = pg_temp.stable_uuid(101)
      and (project_id is null or project_id = pg_temp.stable_uuid(102))
    order by created_at desc limit 3)),
  ('stable_before', array(select id from stable_windows_fixture
    where workspace_id = pg_temp.stable_uuid(101)
      and (project_id is null or project_id = pg_temp.stable_uuid(102))
    order by created_at desc, id desc limit 3));

-- next-request
cluster stable_windows_fixture using stable_windows_heap_desc;
insert into stable_membership_capture values
  ('time_after', array(select id from stable_windows_fixture
    where workspace_id = pg_temp.stable_uuid(101)
      and (project_id is null or project_id = pg_temp.stable_uuid(102))
    order by created_at desc limit 3)),
  ('stable_after', array(select id from stable_windows_fixture
    where workspace_id = pg_temp.stable_uuid(101)
      and (project_id is null or project_id = pg_temp.stable_uuid(102))
    order by created_at desc, id desc limit 3)),
  ('global', array(select id from stable_windows_fixture
    where workspace_id = pg_temp.stable_uuid(101) and project_id is null
    order by created_at desc, id desc limit 3));
do $$ begin
  perform pg_temp.require_stable_window(
    (select ids from stable_membership_capture where label = 'time_before') <>
    (select ids from stable_membership_capture where label = 'time_after'),
    'fixture must reproduce changing time-only LIMIT membership at identical timestamps');
  perform pg_temp.require_stable_window(
    (select ids from stable_membership_capture where label = 'stable_before') =
    (select ids from stable_membership_capture where label = 'stable_after'),
    'id tie-breaker must preserve repeated window membership');
  perform pg_temp.require_stable_window(
    (select ids from stable_membership_capture where label = 'stable_before') =
    array[pg_temp.stable_uuid(8), pg_temp.stable_uuid(7), pg_temp.stable_uuid(6)],
    'combined project/global window must preserve SQL ordering, workspace scope and three-row cap');
  perform pg_temp.require_stable_window(
    (select ids from stable_membership_capture where label = 'global') =
    array[pg_temp.stable_uuid(7), pg_temp.stable_uuid(5), pg_temp.stable_uuid(3)],
    'no project means global-only, never every project in the workspace');
end $$;

-- next-request
truncate stable_windows_fixture;
insert into stable_windows_fixture
select pg_temp.stable_uuid(n), pg_temp.stable_uuid(101), pg_temp.stable_uuid(102),
  '2026-09-28T00:00:00.000123Z'::timestamptz
from unnest(array[2, 4, 6, 8, 10, 12]) n;
-- This is the exact expanded PostgREST descending keyset shape, including the leading range.
create function pg_temp.stable_window_page(cursor_at timestamptz, cursor_id uuid, page_limit integer)
returns setof stable_windows_fixture language sql stable as $$
  select * from stable_windows_fixture
  where workspace_id = pg_temp.stable_uuid(101)
    and (project_id is null or project_id = pg_temp.stable_uuid(102))
    and (cursor_at is null or (created_at <= cursor_at
      and (created_at < cursor_at or (created_at = cursor_at and id < cursor_id))))
  order by created_at desc, id desc limit page_limit
$$;
create temporary table stable_page_one as
select page.*, (select count(*) from stable_windows_fixture
  where workspace_id = pg_temp.stable_uuid(101)
    and (project_id is null or project_id = pg_temp.stable_uuid(102))) as first_count
from pg_temp.stable_window_page(null, null, 3) page;

-- next-request
-- A second writer's committed insert between requests has these same visibility effects.
-- 14 sorts ahead of the cursor (8); 7 sorts behind. Its alternate zone is the same instant.
insert into stable_windows_fixture values
  (pg_temp.stable_uuid(14), pg_temp.stable_uuid(101), pg_temp.stable_uuid(102), '2026-09-28T03:00:00.000123+03:00'),
  (pg_temp.stable_uuid(7), pg_temp.stable_uuid(101), pg_temp.stable_uuid(102), '2026-09-28T03:00:00.000123+03:00');

-- next-request
create temporary table stable_page_two as
select * from pg_temp.stable_window_page('2026-09-28T00:00:00.000123Z', pg_temp.stable_uuid(8), 3);
create temporary table stable_page_two_repeat as
select * from pg_temp.stable_window_page('2026-09-28T00:00:00.000123Z', pg_temp.stable_uuid(8), 3);

-- next-request
create temporary table stable_page_three as
select * from pg_temp.stable_window_page('2026-09-28T00:00:00.000123Z', pg_temp.stable_uuid(4), 1);

-- next-request
create temporary table stable_page_tail as
select * from pg_temp.stable_window_page('2026-09-28T00:00:00.000123Z', pg_temp.stable_uuid(2), 3);
do $$ begin
  perform pg_temp.require_stable_window(
    array(select id from stable_page_one order by created_at desc, id desc) =
    array[pg_temp.stable_uuid(12), pg_temp.stable_uuid(10), pg_temp.stable_uuid(8)], 'first tied page');
  perform pg_temp.require_stable_window(
    array(select id from stable_page_two order by created_at desc, id desc) =
    array[pg_temp.stable_uuid(7), pg_temp.stable_uuid(6), pg_temp.stable_uuid(4)],
    'continuation must include insert behind cursor without repeating ahead-of-cursor members');
  perform pg_temp.require_stable_window(
    array(select id from stable_page_two order by created_at desc, id desc) =
    array(select id from stable_page_two_repeat order by created_at desc, id desc),
    'repeated unchanged continuation must select identical members');
  perform pg_temp.require_stable_window(
    (select count(*) from stable_page_one) + (select count(*) from stable_page_two) =
    (select first_count from stable_page_one limit 1),
    'counterexample must reach the stale first count while an original row remains');
  perform pg_temp.require_stable_window(
    array(select id from stable_page_three) = array[pg_temp.stable_uuid(2)],
    'count-based exhaustion would silently omit original row 2');
  perform pg_temp.require_stable_window(not exists(select 1 from stable_page_tail), 'empty tail proves traversed range exhausted');
  perform pg_temp.require_stable_window(
    (select count(*) from stable_page_one) + (select count(*) from stable_page_two) +
    (select count(*) from stable_page_three) = 7, 'configured seven-row ceiling must hold');
  perform pg_temp.require_stable_window(
    (select count(distinct id) from (
      select id from stable_page_one union all select id from stable_page_two union all select id from stable_page_three
    ) collected) = 7, 'no duplicate accepted membership');
  perform pg_temp.require_stable_window(
    not exists(select 1 from stable_page_two where created_at <> '2026-09-28T00:00:00.000123Z'::timestamptz),
    'microseconds and offset equality must survive the cursor');
end $$;
reset enable_indexscan;
reset enable_bitmapscan;
select 'supabase-stable-windows:passed' as result;
