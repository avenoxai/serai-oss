#!/usr/bin/env node
/**
 * Disposable PostgreSQL proof for the optional Supabase scoped window RPCs.
 *
 * No network, credentials, environment files, existing database, or live data.
 * Requires an already installed @electric-sql/pglite (tested with 0.3.14):
 *   node scripts/bench-scoped-read-windows.mjs --pglite-module /path/to/pglite/dist/index.js --out /tmp/scoped-windows.json
 * Without --pglite-module, normal package resolution is used. --rows defaults
 * to 60000 per relation plus a separate 12000-row all-tied workspace.
 *
 * The engine is real PostgreSQL compiled to WASM; timings are NOT native/server
 * throughput. Canonical CREATE TABLE/TYPE and existing CREATE INDEX statements
 * are read from migrations. Foreign-key targets and workspace authorization are
 * disposable fixtures. This does not apply the entire historical migration chain
 * or run HTTP/PostgREST. Authorization is proven against actual PostgreSQL RLS,
 * with member/nonmember/anon/service roles, rather than a mocked database.
 *
 * FunctionScan hides a PL/pgSQL function's internal plan. Correctness runs the
 * installed RPC itself. Plan measurement prepares its EXACT RETURN QUERY body
 * (extracted from the migration), with force_generic_plan and force_custom_plan.
 * The baseline is the prior project/global OR, or literal IS NULL for no
 * project, with the same unique ORDER BY on each side. The middle
 * phase isolates the split query with existing prefix indexes; the final phase
 * applies the complete migration and quantifies each candidate index's benefit.
 */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const value = (flag) => {
  const index = args.indexOf(flag);
  return index < 0 ? undefined : args[index + 1];
};
const rows = Number(value('--rows') ?? 60000);
assert(Number.isSafeInteger(rows) && rows >= 12000 && rows <= 1000000, '--rows must be 12000..1000000');
const modulePath = value('--pglite-module');
const { PGlite } = await import(modulePath ? pathToFileURL(resolve(modulePath)).href : '@electric-sql/pglite');
const db = new PGlite();
const migrationName = '20261009131445_scoped_read_windows.sql';
const migration = await readFile(resolve(root, 'supabase/migrations', migrationName), 'utf8');
const migrationSources = new Map();
for (const name of (await readdir(resolve(root, 'supabase/migrations'))).filter((name) => name.endsWith('.sql') && name < migrationName).sort()) {
  migrationSources.set(name, await readFile(resolve(root, 'supabase/migrations', name), 'utf8'));
}
const source = (name) => {
  const result = migrationSources.get(name);
  assert(result, `canonical migration missing: ${name}`);
  return result;
};
const initial = source('20260516000100_initial_hub_schema.sql');
const retrieval = source('20260520000400_federated_retrieval.sql');
const attribution = source('20260708000100_skill_attribution_events.sql');
const war = source('20260521000200_war_room.sql');
const relationDefinitions = [
  { table: 'retrieval_receipts', rpc: 'read_retrieval_receipt_window', key: 'created_at', type: 'timestamptz', source: retrieval },
  { table: 'skill_attribution_events', rpc: 'read_skill_attribution_event_window', key: 'occurred_at', type: 'timestamptz', source: attribution },
  { table: 'war_room_events', rpc: 'read_war_room_event_window', key: 'sequence', type: 'bigint', source: war },
];
const uuid = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const W = uuid(1), TIES = uuid(2), OTHER_W = uuid(3);
const DOM = uuid(11), RARE = uuid(12), OTHER_P = uuid(13), EMPTY = uuid(14);
const MEMBER = uuid(21), OUTSIDER = uuid(22), SKILL = uuid(31);
const checks = [];
const check = (description) => checks.push(description);
const evidence = {
  migration: migrationName,
  migrationSha256: createHash('sha256').update(migration).digest('hex'),
  runnerSha256: createHash('sha256').update(await readFile(fileURLToPath(import.meta.url))).digest('hex'),
  runner: 'PGlite / actual PostgreSQL WASM; no network or external database',
  limitations: [
    'WASM execution times are not native PostgreSQL or hosted Supabase throughput.',
    'Focused canonical relation fixture, not the full historical schema chain or an HTTP/PostgREST integration test.',
    'RLS uses a fixture workspace-membership policy; the migration changes no production policy.',
    'Internal EXPLAIN prepares the exact migration RETURN QUERY statements because FunctionScan hides inner PL/pgSQL plans.',
    'Interleaved committed inserts model separate request snapshots; PGlite does not run overlapping server transactions.',
    'LIMIT bounds branch candidates, not arbitrary residual RLS evaluation, dead tuples, or physical pages.',
  ],
  distribution: { rowsPerRelation: rows, tiedWorkspaceRowsPerRelation: 12000, rareRule: 'i % 997 = 0', globalRule: 'i % 101 = 0 (not war_room_events)', otherProjectRule: 'i % 11 = 0', ordinaryTimeTies: 2500 },
  checks,
  measurements: [],
  selectedPlans: [],
};

function enumSql(text, name) {
  const match = text.match(new RegExp(`create type ${name} as enum \\([\\s\\S]*?\\);`, 'i'));
  assert(match, `canonical enum missing: ${name}`);
  return match[0];
}
function tableSql(definition) {
  const match = definition.source.match(new RegExp(`create table (?:if not exists )?(?:public\\.)?${definition.table} \\([\\s\\S]*?\\n\\);`, 'i'));
  assert(match, `canonical table missing: ${definition.table}`);
  return match[0];
}
function indexSql(table) {
  const result = [];
  for (const [name, text] of migrationSources) {
    for (const match of text.matchAll(/create (?:unique )?index (?:if not exists )?\w+\s+on\s+(?:public\.)?\w+\s*\([^;]+;/gi)) {
      if (new RegExp(`\\bon\\s+(?:public\\.)?${table}\\s*\\(`, 'i').test(match[0])) result.push({ name, sql: match[0] });
    }
  }
  return result;
}
const existingIndexes = relationDefinitions.flatMap(({ table }) => indexSql(table));
evidence.existingIndexSources = existingIndexes;

function bodySql(definition, continuation) {
  const marker = `-- scoped-read: ${definition.table} ${continuation ? 'continuation' : 'initial'}`;
  const start = migration.indexOf(marker);
  assert(start >= 0, `missing measured query marker: ${marker}`);
  const match = migration.slice(start + marker.length).match(/^\s*return query\s+([\s\S]*?);/i);
  assert(match, `missing measured RETURN QUERY: ${marker}`);
  return match[1]
    .replaceAll('p_workspace_id', '$1').replaceAll('p_project_id', '$2').replaceAll('p_limit', '$3')
    .replaceAll('p_before_at', '$4').replaceAll('p_before_sequence', '$4').replaceAll('p_before_id', '$5');
}
function baselineSql(definition, continuation, globalOnly = false) {
  const cursor = continuation
    ? `and r.${definition.key} <= $4 and (r.${definition.key} < $4 or (r.${definition.key} = $4 and r.id < $5))`
    : '';
  const visibility = globalOnly ? 'r.project_id is null' : '(r.project_id is null or r.project_id=$2)';
  return `select r.* from public.${definition.table} r
    where r.workspace_id=$1 and ${visibility} ${cursor}
    order by r.${definition.key} desc,r.id desc limit $3`;
}
const literal = (value, type) => value === null ? `null::${type}` : `'${String(value).replaceAll("'", "''")}'::${type}`;
const params = (definition, scenario) => [scenario.workspace, scenario.project, 1000, scenario.cursor?.key ?? null, scenario.cursor?.id ?? null];

async function asRole(role, user, action) {
  await db.exec(`set role ${role}; select set_config('request.jwt.claim.sub','${user}',false);`);
  try { return await action(); } finally { await db.exec('reset role;'); }
}
async function ids(definition, scenario, useRpc = true, limit = 1000) {
  const values = params(definition, scenario);
  values[2] = limit;
  const sql = useRpc
    ? `select id::text,${definition.key}::text as key from public.${definition.rpc}($1,$2,$3,$4,$5)`
    : `select id::text,${definition.key}::text as key from (${baselineSql(definition, !!scenario.cursor, scenario.project === null)}) expected${scenario.project === null ? ' where $2::uuid is null' : ''}`;
  return (await db.query(sql, useRpc || scenario.cursor ? values : values.slice(0, 3))).rows;
}
function summarize(plan) {
  const summary = { executionMs: plan['Execution Time'], returnedRows: plan.Plan['Actual Rows'], scanRows: 0, filterRows: 0, indexRows: 0, heapFetches: 0, sharedHitBlocks: plan.Plan['Shared Hit Blocks'] ?? 0, sharedReadBlocks: plan.Plan['Shared Read Blocks'] ?? 0, indexes: [], sorts: [] };
  const visit = (node) => {
    const loops = node['Actual Loops'] ?? 1;
    if (['Seq Scan', 'Index Scan', 'Index Only Scan', 'Bitmap Heap Scan'].includes(node['Node Type'])) {
      const emitted = (node['Actual Rows'] ?? 0) * loops;
      const removed = (node['Rows Removed by Filter'] ?? 0) * loops;
      summary.scanRows += emitted + removed;
      summary.filterRows += removed;
      summary.heapFetches += (node['Heap Fetches'] ?? 0) * loops;
      if (node['Index Name']) {
        summary.indexRows += emitted + removed;
        summary.indexes.push({ name: node['Index Name'], indexCondition: node['Index Cond'] ?? null, rows: emitted + removed, loops });
      }
    }
    if (node['Node Type'].includes('Sort')) summary.sorts.push({ type: node['Node Type'], rows: node['Actual Rows'], inputRows: node.Plans?.[0]?.['Actual Rows'] ?? null, method: node['Sort Method'] ?? null });
    for (const child of node.Plans ?? []) visit(child);
  };
  visit(plan.Plan);
  return summary;
}

async function explain(definition, scenario, phase, planMode) {
  const query = phase === 'prior_scope_or' ? baselineSql(definition, !!scenario.cursor, scenario.project === null) : bodySql(definition, !!scenario.cursor);
  await db.exec(`deallocate all; set plan_cache_mode=${planMode};
    prepare scoped_read_probe(uuid,uuid,integer,${definition.type},uuid) as ${query};`);
  const values = params(definition, scenario);
  const rendered = values.map((value, index) => literal(value, ['uuid', 'uuid', 'integer', definition.type, 'uuid'][index])).join(',');
  const result = await db.query(`explain (analyze,buffers,format json) execute scoped_read_probe(${rendered})`);
  const plan = result.rows[0]['QUERY PLAN'][0];
  const measurement = { table: definition.table, scenario: scenario.name, phase, planMode, ...summarize(plan) };
  evidence.measurements.push(measurement);
  if (planMode === 'force_generic_plan' && ['rare_first', 'tied_deep'].includes(scenario.name)) {
    evidence.selectedPlans.push({ table: definition.table, scenario: scenario.name, phase, planMode, plan });
  }
  return measurement;
}

try {
  await db.waitReady;
  evidence.postgresql = (await db.query('select version() as version')).rows[0].version;
  await db.exec(`
    create role authenticated nologin noinherit;
    create role anon nologin noinherit;
    create role service_role nologin noinherit bypassrls;
    create schema auth;
    create schema authz;
    create table public.workspaces(id uuid primary key, owner_id uuid not null);
    create table public.workspace_members(workspace_id uuid not null, user_id uuid not null, status text not null, primary key(workspace_id,user_id));
    create function auth.uid() returns uuid language sql stable as $$ select nullif(current_setting('request.jwt.claim.sub',true),'')::uuid $$;
    create function authz.can_read_workspace(w uuid) returns boolean language sql stable security definer set search_path=pg_catalog as $$
      select exists(select 1 from public.workspaces x where x.id=w and x.owner_id=auth.uid())
        or exists(select 1 from public.workspace_members m where m.workspace_id=w and m.user_id=auth.uid() and m.status='active') $$;
    grant usage on schema public,auth,authz to authenticated,anon,service_role;
    revoke all on function authz.can_read_workspace(uuid) from public;
    grant execute on function authz.can_read_workspace(uuid) to authenticated,service_role;
    insert into public.workspaces values('${W}','${MEMBER}'),('${TIES}','${MEMBER}'),('${OTHER_W}','${OUTSIDER}');
  `);
  for (const table of ['projects', 'agent_identities', 'sessions', 'runs', 'skill_candidates', 'run_events', 'seat_profiles', 'workflow_live_items', 'encrypted_payloads', 'approval_requests', 'tool_call_receipts', 'agent_handoffs']) {
    await db.exec(`create table public.${table}(id uuid primary key);`);
  }
  await db.exec(`insert into public.projects values('${DOM}'),('${RARE}'),('${OTHER_P}'),('${EMPTY}'); insert into public.skill_candidates values('${SKILL}');`);
  for (const type of ['agent_surface', 'hook_event_name', 'resource_scope', 'risk_level', 'sensitivity_level']) await db.exec(enumSql(initial, type));
  for (const type of ['skill_attribution_event_kind', 'skill_attribution_evidence_class', 'skill_attribution_source_kind', 'skill_attribution_polarity']) await db.exec(enumSql(attribution, type));
  await db.exec(enumSql(war, 'war_room_event_type'));
  await db.exec('create sequence public.war_room_event_sequence;');
  for (const definition of relationDefinitions) {
    await db.exec(tableSql(definition));
    await db.exec(`alter table public.${definition.table} enable row level security;
      create policy fixture_workspace_read on public.${definition.table} for select using (authz.can_read_workspace(workspace_id));
      grant select on public.${definition.table} to authenticated,service_role;`);
    for (const index of indexSql(definition.table)) await db.exec(index.sql);
  }

  for (const definition of relationDefinitions) {
    const project = definition.table === 'war_room_events'
      ? `case when i%997=0 then '${RARE}'::uuid when i%11=0 then '${OTHER_P}'::uuid else '${DOM}'::uuid end`
      : `case when i%997=0 then '${RARE}'::uuid when i%101=0 then null::uuid when i%11=0 then '${OTHER_P}'::uuid else '${DOM}'::uuid end`;
    const insertPrefix = definition.table === 'retrieval_receipts'
      ? `insert into public.retrieval_receipts(id,workspace_id,project_id,owner_id,scope,surface,query,budget,cache_status,metadata,created_at)
         select id,w,p,'${MEMBER}',case when p is null then 'global'::resource_scope else 'project'::resource_scope end,'codex',repeat('query ',30),'{}','miss',jsonb_build_object('fixture',repeat('x',300)),t from fixture_rows`
      : definition.table === 'skill_attribution_events'
        ? `insert into public.skill_attribution_events(id,workspace_id,project_id,owner_id,scope,skill_id,event_kind,evidence_class,source_kind,polarity,source_hash,metadata,occurred_at,created_at)
           select id,w,p,'${MEMBER}',case when p is null then 'global'::resource_scope else 'project'::resource_scope end,'${SKILL}','attribution','environment_receipt','manual','positive',id::text,jsonb_build_object('fixture',repeat('x',300)),t,t from fixture_rows`
        : `insert into public.war_room_events(id,sequence,workspace_id,project_id,surface,event_type,safe_title,safe_payload,occurred_at)
           select id,s,w,p,'codex','workflow_state_changed','fixture',jsonb_build_object('fixture',repeat('x',300)),t from fixture_rows`;
    await db.exec(`with fixture_rows as (
      select md5('${definition.table}:'||i::text)::uuid id,'${W}'::uuid w,${project} p,
        timestamptz '2026-01-01 00:00:00.000001+00'+(i/2500)*interval '1 second' t,i::bigint s from generate_series(1,${rows})i
      union all
      select md5('${definition.table}:tie:'||i::text)::uuid,'${TIES}'::uuid,${project},
        timestamptz '2020-01-01 00:00:00.123456+00',777::bigint from generate_series(1,12000)i
      union all
      select md5('${definition.table}:other:'||i::text)::uuid,'${OTHER_W}'::uuid,${project},
        timestamptz '2027-01-01 00:00:00+00',${rows}+i::bigint from generate_series(1,50)i
    ) ${insertPrefix}; analyze public.${definition.table};`);
    console.log(`Seeded ${definition.table}: ${rows + 12050} rows with canonical column types and RLS.`);
  }

  const marker = migration.indexOf('-- scoped-read: candidate indexes');
  assert(marker > 0, 'missing candidate index boundary');
  await db.exec(`begin; ${migration.slice(0, marker)} commit;`);
  const scenariosByTable = new Map();
  for (const definition of relationDefinitions) {
    const scenarios = [
      { name: 'dominant_first', workspace: W, project: DOM },
      { name: 'rare_first', workspace: W, project: RARE },
      { name: 'global_only', workspace: W, project: null },
      { name: 'empty_project', workspace: W, project: EMPTY },
      { name: 'dominant_deep', workspace: W, project: DOM, deep: true },
      { name: 'rare_deep', workspace: W, project: RARE, deep: true },
      { name: 'tied_first', workspace: TIES, project: DOM },
      { name: 'tied_deep', workspace: TIES, project: DOM, deep: true },
    ];
    for (const scenario of scenarios.filter((scenario) => scenario.deep)) {
      const result = await db.query(`select id::text,${definition.key}::text as key from public.${definition.table}
        where workspace_id=$1 and (project_id is null or project_id=$2) order by ${definition.key} desc,id desc
        offset (select (count(*)*0.83)::integer from public.${definition.table} where workspace_id=$1 and (project_id is null or project_id=$2)) limit 1`, [scenario.workspace, scenario.project]);
      assert.equal(result.rows.length, 1, `${definition.table}/${scenario.name} must have a deep cursor`);
      scenario.cursor = result.rows[0];
    }
    scenariosByTable.set(definition.table, scenarios);
  }
  for (const phase of ['prior_scope_or', 'split_existing_indexes', 'split_complete_indexes']) {
    if (phase === 'split_complete_indexes') {
      await db.exec(`begin; ${migration} commit;`);
      for (const { table } of relationDefinitions) await db.exec(`analyze public.${table};`);
    }
    for (const definition of relationDefinitions) {
      await asRole('authenticated', MEMBER, async () => {
        for (const planMode of ['force_generic_plan', 'force_custom_plan']) {
          for (const scenario of scenariosByTable.get(definition.table)) {
            const measured = await explain(definition, scenario, phase, planMode);
            if (phase === 'split_complete_indexes') {
              assert.deepEqual(await ids(definition, scenario), await ids(definition, scenario, false), `${definition.table}/${scenario.name}/${planMode}: combined order and membership`);
              assert(measured.scanRows <= (definition.table === 'war_room_events' ? 1000 : 2000), `${definition.table}/${scenario.name}/${planMode}: physical scan escaped the fixture's branch-candidate bound (${measured.scanRows})`);
              assert.equal(measured.filterRows, 0, `${definition.table}/${scenario.name}/${planMode}: scope/cursor remained a residual row filter`);
            }
          }
        }
      });
      console.log(`Measured ${phase}: ${definition.table} (8 scenarios, generic/custom plans).`);
    }
  }
  check('All 48 installed-RPC pages exactly match the independent scope-OR reference under generic/custom plans, including dominant, rare, global-only, empty, ties and deep continuation.');
  check('All 48 complete-index plans scan at most 1000 war-room / 2000 project-plus-global fixture rows, with no rows removed by scope/cursor filters.');

  for (const definition of relationDefinitions) {
    const scenario = { workspace: W, project: DOM };
    await asRole('authenticated', MEMBER, async () => {
      const first = await ids(definition, scenario, true, 37);
      assert.equal(first.length, 37);
      const next = { ...scenario, cursor: first.at(-1) };
      const continuation = await ids(definition, next, true, 37);
      assert.deepEqual(continuation, await ids(definition, next, true, 37));
      assert.equal(new Set([...first, ...continuation].map((row) => row.id)).size, 74);
      assert.deepEqual(await ids(definition, { workspace: W, project: null }), await ids(definition, { workspace: W, project: null }, false));
      assert.equal((await ids(definition, { workspace: OTHER_W, project: DOM })).length, 0);
    });
    await asRole('authenticated', OUTSIDER, async () => assert.equal((await ids(definition, scenario)).length, 0));
    await asRole('anon', MEMBER, async () => await assert.rejects(() => ids(definition, scenario), (error) => error.code === '42501'));
    await asRole('service_role', MEMBER, async () => {
      const actual = await ids(definition, { workspace: OTHER_W, project: DOM });
      assert(actual.length > 0);
      assert.deepEqual(actual, await ids(definition, { workspace: OTHER_W, project: DOM }, false));
    });
    await asRole('authenticated', MEMBER, async () => {
      for (const limit of [0, -1, 1001, null]) await assert.rejects(() => ids(definition, scenario, true, limit), (error) => error.code === '22023');
      for (const cursor of [{ key: definition.type === 'bigint' ? '1' : '2026-01-01', id: null }, { key: null, id: uuid(99) }]) {
        await assert.rejects(() => ids(definition, { ...scenario, cursor }), (error) => error.code === '22023');
      }
      await assert.rejects(() => ids(definition, { workspace: null, project: DOM }), (error) => error.code === '22023');
      assert.equal((await ids(definition, scenario, true, 1000)).length, 1000);
    });
    check(`${definition.table}: paired cursor validation, 1..1000 cap, small pages, repeated continuation, no duplicate IDs, null-project semantics, workspace RLS, anon denial, service-role parity.`);
  }

  // A restrictive base-table policy also applies inside the invoker function.
  for (const definition of relationDefinitions) {
    const scenario = { workspace: W, project: DOM };
    const first = (await ids(definition, scenario))[0];
    await db.exec(`create policy fixture_hidden_row on public.${definition.table} as restrictive for select using(id <> '${first.id}'::uuid);`);
    await asRole('authenticated', MEMBER, async () => {
      const actual = await ids(definition, scenario);
      assert(!actual.some((row) => row.id === first.id));
      assert.deepEqual(actual, await ids(definition, scenario, false));
    });
    await db.exec(`drop policy fixture_hidden_row on public.${definition.table};`);
  }
  check('Extra restrictive base-table RLS filters are applied before each branch LIMIT; the installed RPC remains identical to the authorized reference.');

  for (const definition of relationDefinitions) {
    await asRole('authenticated', MEMBER, async () => {
      const expected = (await db.query(`select id::text,${definition.key}::text as key from public.${definition.table}
        where workspace_id=$1 and (project_id is null or project_id=$2)
        order by ${definition.key} desc,id desc`, [TIES, DOM])).rows;
      const actual = [];
      let cursor;
      let pageCount = 0;
      for (; pageCount < 100; pageCount += 1) {
        const page = await ids(definition, { workspace: TIES, project: DOM, cursor }, true, 257);
        actual.push(...page);
        if (page.length < 257) break;
        cursor = page.at(-1);
      }
      assert(pageCount < 100, `${definition.table}: continuation did not terminate`);
      assert(expected.length > 10000, `${definition.table}: all-tied traversal fixture is too small`);
      assert.deepEqual(actual, expected, `${definition.table}: complete all-tied traversal`);
      assert.equal(new Set(actual.map((row) => row.id)).size, actual.length);
    });
    check(`${definition.table}: complete traversal of more than 10000 all-tied rows in 257-row pages matches one authorized SQL query, without missing or duplicate rows.`);
  }

  // Actual committed inserts between request snapshots. An insert before a
  // consumed cursor must not shift the next page as it would with OFFSET.
  for (const definition of relationDefinitions) {
    const scenario = { workspace: TIES, project: DOM };
    let next, expected;
    await asRole('authenticated', MEMBER, async () => {
      const first = await ids(definition, scenario, true, 37);
      next = { ...scenario, cursor: first.at(-1) };
      expected = await ids(definition, next, true, 37);
    });
    // Copy a full canonical row without assuming its wide column list. The
    // controlled INSERT uses jsonb_populate_record with a new unique id/hash.
    const newId = 'ffffffff-ffff-4fff-afff-ffffffffffff';
    await db.exec(`insert into public.${definition.table}
      select (jsonb_populate_record(null::public.${definition.table},to_jsonb(r)||jsonb_build_object('id','${newId}','source_hash','fixture-interleaved'))).*
      from public.${definition.table} r where workspace_id='${TIES}' and project_id='${DOM}' limit 1;`);
    await asRole('authenticated', MEMBER, async () => {
      assert.deepEqual(await ids(definition, next, true, 37), expected);
      assert.deepEqual(await ids(definition, next, true, 37), expected);
    });
    // A later, eligible insert after a consumed cursor CAN alter that next
    // live page: assert the honest contract rather than claiming a snapshot.
    const afterValue = (BigInt('0x' + next.cursor.id.replaceAll('-', '')) + BigInt('0x' + expected[0].id.replaceAll('-', ''))) / 2n;
    const afterHex = afterValue.toString(16).padStart(32, '0');
    const afterId = `${afterHex.slice(0, 8)}-${afterHex.slice(8, 12)}-${afterHex.slice(12, 16)}-${afterHex.slice(16, 20)}-${afterHex.slice(20)}`;
    await db.exec(`insert into public.${definition.table}
      select (jsonb_populate_record(null::public.${definition.table},to_jsonb(r)||jsonb_build_object('id','${afterId}','source_hash','fixture-interleaved-after'))).*
      from public.${definition.table} r where workspace_id='${TIES}' and project_id='${DOM}' limit 1;`);
    await asRole('authenticated', MEMBER, async () => {
      const actual = await ids(definition, next, true, 37);
      assert(actual.some((row) => row.id === afterId));
      assert.deepEqual(actual, await ids(definition, next, false, 37));
      assert.notDeepEqual(actual, expected);
    });
    check(`${definition.table}: interleaved tied insert before cursor leaves repeated continuation unchanged; eligible insert after cursor changes the live page and matches the reference.`);
  }

  const catalog = (await db.query(`select p.proname,p.prosecdef,p.provolatile,p.proretset,t.typname as return_type,
    has_function_privilege('anon',p.oid,'execute') as anon_execute,
    has_function_privilege('authenticated',p.oid,'execute') as authenticated_execute,
    has_function_privilege('service_role',p.oid,'execute') as service_execute
    from pg_proc p join pg_namespace n on n.oid=p.pronamespace join pg_type t on t.oid=p.prorettype
    where n.nspname='public' and p.proname in ('read_retrieval_receipt_window','read_skill_attribution_event_window','read_war_room_event_window') order by p.proname`)).rows;
  assert.equal(catalog.length, 3);
  for (const row of catalog) assert.deepEqual([row.prosecdef, row.provolatile, row.proretset, row.anon_execute, row.authenticated_execute, row.service_execute], [false, 's', true, false, true, true]);
  for (const definition of relationDefinitions) assert.equal(catalog.find((row) => row.proname === definition.rpc).return_type, definition.table);
  evidence.functionCatalog = catalog;
  check('Catalog confirms STABLE SECURITY INVOKER SETOF actual relation, authenticated/service-role execution, and no anon execution.');
  evidence.indexCatalog = (await db.query(`select c.relname,pg_relation_size(c.oid)::text as bytes,i.indisvalid,i.indisready,pg_get_indexdef(c.oid) as definition
    from pg_index i join pg_class c on c.oid=i.indexrelid where c.relname like '%scoped_window_idx' or c.relname like '%global_window_idx' order by c.relname`)).rows;
  assert.equal(evidence.indexCatalog.length, 5);
  assert(evidence.indexCatalog.every((index) => index.indisvalid && index.indisready));
  check('All five candidate indexes are valid, ready, and their exact definitions/sizes are recorded; partial project/global keys are disjoint.');
  // A prebuilt name is not evidence that the intended access path exists.
  // Deliberately replace the final index with a wrong key in this disposable DB;
  // IF NOT EXISTS must not silently bless it when the real migration runs.
  await db.exec(`drop index public.war_room_events_scoped_window_idx;
    create index war_room_events_scoped_window_idx on public.war_room_events(workspace_id,sequence desc);`);
  await assert.rejects(async () => {
    try { await db.exec(`begin; ${migration} commit;`); }
    finally { await db.exec('rollback;'); }
  }, (error) => error.code === '55000' && error.message.includes('war_room_events_scoped_window_idx'));
  await db.exec(`drop index public.war_room_events_scoped_window_idx; begin; ${migration} commit;`);
  check('The actual migration rejects a prebuilt index with the expected name but the wrong definition, rolls back, and succeeds after the bad fixture index is removed.');
  const output = value('--out');
  if (output) {
    await mkdir(dirname(resolve(output)), { recursive: true });
    await writeFile(resolve(output), JSON.stringify(evidence, null, 2) + '\n');
  }
  console.log(JSON.stringify({ checks: checks.length, measuredPlans: evidence.measurements.length, postgresql: evidence.postgresql, output: output ?? null }));
} catch (error) {
  console.error(JSON.stringify({ error: error.message, code: error.code ?? null, stack: error.stack?.split('\n').slice(0, 6).join('\n') }));
  process.exitCode = 1;
} finally {
  await db.close();
}
