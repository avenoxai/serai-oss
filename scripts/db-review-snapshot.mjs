// Read-only live-DB introspection snapshot for schema review.
// Uses Supabase Management API (SUPABASE_ACCESS_TOKEN). NEVER mutates.
import { writeFileSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const ref = process.env.SUPABASE_PROJECT_REF;
const tok = process.env.SUPABASE_ACCESS_TOKEN;
if (!ref || !tok) { console.error("missing SUPABASE_PROJECT_REF / SUPABASE_ACCESS_TOKEN"); process.exit(1); }
const base = `https://api.supabase.com/v1/projects/${ref}`;
// Each run owns its output: a fresh directory only this user can read, named on the last line of
// a successful run. A caller that collects the snapshot itself names a directory it already keeps
// private in SERAI_DB_REVIEW_OUTPUT_DIR; a fixed shared path could be prepared by another account.
const OUT = process.env.SERAI_DB_REVIEW_OUTPUT_DIR || mkdtempSync(join(tmpdir(), "serai-db-review-"));
mkdirSync(OUT, { recursive: true, mode: 0o700 });

async function q(sql) {
  const r = await fetch(`${base}/database/query`, {
    method: "POST",
    headers: { Authorization: `Bearer ${tok}`, "Content-Type": "application/json" },
    body: JSON.stringify({ query: sql, read_only: true }),
  });
  const text = await r.text();
  if (r.status >= 300) throw new Error(`query ${r.status}: ${text.slice(0, 300)}`);
  const rows = JSON.parse(text);
  // A 200 is not a result: the API can answer one with an error object. Only a row list is a read.
  if (!Array.isArray(rows)) throw new Error(`query returned no row list: ${text.slice(0, 300)}`);
  return rows;
}
async function advisor(kind) {
  const r = await fetch(`${base}/advisors/${kind}`, { headers: { Authorization: `Bearer ${tok}` } });
  if (r.status >= 300) throw new Error(`advisor ${kind} ${r.status}`);
  const data = JSON.parse(await r.text());
  // Reading a missing list as "no lints" would report a failed advisor as a clean one.
  const lints = data?.lints;
  if (!Array.isArray(lints) || lints.some((lint) => lint === null || typeof lint !== "object")) {
    throw new Error(`advisor ${kind} returned no lint list`);
  }
  return data;
}
// A section that could not be read must not keep the file an earlier run wrote for it: the
// directory is read as one snapshot, and that file would pass for this run's result.
function failSection(name, error) {
  summary[name] = `ERROR ${error.message}`;
  failed.push(name);
  rmSync(`${OUT}/${name}.json`, { force: true });
  console.error(`ERR ${name}: ${error.message}`);
}

const QUERIES = {
  tables: `select c.relname as table_name, c.relrowsecurity as rls_enabled, c.relforcerowsecurity as rls_forced,
      c.reltuples::bigint as approx_rows, pg_total_relation_size(c.oid) as total_bytes,
      obj_description(c.oid) as comment
    from pg_class c join pg_namespace n on n.oid=c.relnamespace
    where n.nspname='public' and c.relkind='r' order by c.relname`,
  columns: `select table_name, ordinal_position, column_name, data_type, udt_name, is_nullable,
      column_default, character_maximum_length
    from information_schema.columns where table_schema='public'
    order by table_name, ordinal_position`,
  constraints: `select rel.relname as table_name, con.conname as constraint_name, con.contype as type,
      pg_get_constraintdef(con.oid) as definition,
      con.confdeltype as fk_delete_action, con.confupdtype as fk_update_action
    from pg_constraint con join pg_class rel on rel.oid=con.conrelid
    join pg_namespace n on n.oid=rel.relnamespace
    where n.nspname='public' order by rel.relname, con.contype, con.conname`,
  indexes: `select tablename, indexname, indexdef,
      pg_relation_size((schemaname||'.'||indexname)::regclass) as index_bytes
    from pg_indexes where schemaname='public' order by tablename, indexname`,
  policies: `select tablename, policyname, permissive, roles, cmd, qual, with_check
    from pg_policies where schemaname='public' order by tablename, policyname`,
  functions: `select p.proname as name, pg_get_function_identity_arguments(p.oid) as args,
      p.prosecdef as security_definer, p.proconfig as config, l.lanname as language,
      coalesce(p.proacl::text,'NULL_DEFAULT_PUBLIC') as acl, p.provolatile as volatility
    from pg_proc p join pg_namespace n on n.oid=p.pronamespace
    join pg_language l on l.oid=p.prolang
    where n.nspname='public' order by p.proname`,
  triggers: `select event_object_table as table_name, trigger_name, event_manipulation,
      action_timing, action_orientation, action_statement
    from information_schema.triggers where trigger_schema='public'
    order by event_object_table, trigger_name`,
  enums: `select t.typname as enum_name, array_agg(e.enumlabel order by e.enumsortorder) as values
    from pg_type t join pg_enum e on e.enumtypid=t.oid
    join pg_namespace n on n.oid=t.typnamespace where n.nspname='public'
    group by t.typname order by t.typname`,
  extensions: `select extname, extversion, n.nspname as schema
    from pg_extension e join pg_namespace n on n.oid=e.extnamespace order by extname`,
  tables_without_pk: `select c.relname as table_name from pg_class c
    join pg_namespace n on n.oid=c.relnamespace
    where n.nspname='public' and c.relkind='r'
      and not exists (select 1 from pg_constraint con where con.conrelid=c.oid and con.contype='p')
    order by c.relname`,
  rls_disabled_tables: `select c.relname as table_name from pg_class c
    join pg_namespace n on n.oid=c.relnamespace
    where n.nspname='public' and c.relkind='r' and c.relrowsecurity=false
    order by c.relname`,
  secdef_no_revoke: `select p.proname as name, pg_get_function_identity_arguments(p.oid) as args,
      coalesce(p.proacl::text,'NULL_DEFAULT_PUBLIC') as acl, p.proconfig as config
    from pg_proc p join pg_namespace n on n.oid=p.pronamespace
    where n.nspname='public' and p.prosecdef=true
    order by p.proname`,
  applied_migrations: `select version, name from supabase_migrations.schema_migrations order by version`,
  fk_columns: `select rel.relname as table_name, att.attname as column_name,
      frel.relname as ref_table, con.conname
    from pg_constraint con
    join pg_class rel on rel.oid=con.conrelid
    join pg_class frel on frel.oid=con.confrelid
    join pg_namespace n on n.oid=rel.relnamespace
    join lateral unnest(con.conkey) as ck(attnum) on true
    join pg_attribute att on att.attrelid=rel.oid and att.attnum=ck.attnum
    where n.nspname='public' and con.contype='f'
    order by rel.relname, con.conname`,
  table_comments_missing: `select c.relname as table_name from pg_class c
    join pg_namespace n on n.oid=c.relnamespace
    where n.nspname='public' and c.relkind='r' and obj_description(c.oid) is null
    order by c.relname`,
};

const summary = {};
// Sections that could not be read. A summary made only of ERROR strings is not a snapshot, and a
// caller that trusts exit 0 must not be handed one.
const failed = [];
let queriesOk = 0;
for (const [name, sql] of Object.entries(QUERIES)) {
  try {
    const rows = await q(sql);
    writeFileSync(`${OUT}/${name}.json`, JSON.stringify(rows, null, 2));
    summary[name] = rows.length;
    queriesOk += 1;
    console.log(`ok  ${name}: ${summary[name]}`);
  } catch (e) {
    failSection(name, e);
  }
}
for (const kind of ["security", "performance"]) {
  try {
    const data = await advisor(kind);
    writeFileSync(`${OUT}/advisor_${kind}.json`, JSON.stringify(data, null, 2));
    const lints = data.lints;
    const byLevel = lints.reduce((a, l) => ((a[l.level] = (a[l.level] || 0) + 1), a), {});
    const byName = lints.reduce((a, l) => ((a[l.name] = (a[l.name] || 0) + 1), a), {});
    summary[`advisor_${kind}`] = { total: lints.length, byLevel, byName };
    console.log(`ok  advisor_${kind}: ${lints.length} lints`, JSON.stringify(byLevel));
  } catch (e) {
    failSection(`advisor_${kind}`, e);
  }
}
const sectionCount = Object.keys(summary).length;
if (failed.length > 0) summary._failed = failed;
writeFileSync(`${OUT}/_summary.json`, JSON.stringify(summary, null, 2));
if (queriesOk === 0) {
  // Nothing was read from the catalog (bad token, wrong project, no network): fail loudly instead
  // of reporting a written snapshot. The advisors alone do not describe the schema.
  console.error(`\nSNAPSHOT FAILED: none of the ${Object.keys(QUERIES).length} catalog queries succeeded; ${OUT}/_summary.json holds only the errors.`);
  process.exitCode = 1;
} else {
  if (failed.length > 0) {
    console.error(`\nPARTIAL SNAPSHOT: ${failed.length} of ${sectionCount} sections failed: ${failed.join(", ")}`);
  }
  console.log("\nSNAPSHOT WRITTEN TO", OUT);
  console.log(JSON.stringify(summary, null, 2));
}
