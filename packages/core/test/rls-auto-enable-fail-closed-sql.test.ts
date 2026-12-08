import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { postgresAvailable, startDisposablePostgres } from "./helpers/disposable-postgres.js";
import type { DisposablePostgres } from "./helpers/disposable-postgres.js";

// wave2-0924 W2-DB, ported from gptpro-finish-0922 W-40-10. `public.rls_auto_enable()` is the
// function behind the `ensure_rls` event trigger (ddl_command_end on CREATE TABLE / CREATE TABLE AS /
// SELECT INTO): for every new table in `public` it runs `alter table … enable row level security` as
// its owner. The live body (captured into canon by 20260619000300) LOGGED a failure and let the DDL
// commit, leaving a public table without RLS. 20260924020000_fail_closed_rls_auto_enable.sql re-raises
// instead, aborting the DDL.
//
// The replay below arms the chain's EFFECTIVE net before the first migration (production has had
// `ensure_rls` since project creation) and re-arms it right after 20260619000300, the only file that
// rewrites the function. So the whole chain applies under the fail-closed net: if any tracked
// migration did DDL the net would now abort, the replay itself would fail. Without the ported file
// the effective net is the fail-open body, and every case below fails.
const PORT = "55489";
const migrationsDir = join(import.meta.dirname, "..", "..", "..", "supabase", "migrations");
const RLS_CANON_MIGRATION = "20260619000300_function_search_path_and_rls_autoenable_canon.sql";
const FAIL_CLOSED_MIGRATION = "20260924020000_fail_closed_rls_auto_enable.sql";
const RERAISE = /when others then[\s\S]*?SQLSTATE[\s\S]*?SQLERRM;\s*raise;/;

const describePostgres = postgresAvailable() ? describe : describe.skip;

/** The newest tracked file that defines rls_auto_enable(): the net the chain leaves in force. */
function effectiveNetMigration(): string {
  const files = readdirSync(migrationsDir).filter((name) => /^\d{14}_.*\.sql$/.test(name)).sort();
  const defining = files.filter((name) =>
    /create or replace function public\.rls_auto_enable\(\)/i.test(readFileSync(join(migrationsDir, name), "utf8"))
  );
  const newest = defining.at(-1);
  if (!newest) throw new Error("no migration defines public.rls_auto_enable()");
  return newest;
}

describePostgres("fail-closed RLS auto-enable (disposable PostgreSQL)", () => {
  let pg: DisposablePostgres;
  let sql: DisposablePostgres["sql"];
  let applied = 0;
  let totalFiles = 0;
  const unarmedAfter: string[] = [];

  const body = (): string => sql("select prosrc from pg_proc where oid = 'public.rls_auto_enable()'::regprocedure");

  beforeAll(() => {
    pg = startDisposablePostgres(PORT);
    sql = pg.sql;
    sql(`
      alter default privileges in schema public grant all on tables to anon, authenticated, service_role;
      alter default privileges in schema public grant all on sequences to anon, authenticated, service_role;
      alter default privileges in schema public grant all on functions to anon, authenticated, service_role;
    `);
    // Only the function definition is replayed: the canon file also alters functions that do not
    // exist before the chain, and the ported file wraps its definition in a DO block.
    const netSource = readFileSync(join(migrationsDir, effectiveNetMigration()), "utf8");
    const definition = /create or replace function public\.rls_auto_enable\(\)[\s\S]*?\$function\$;/i.exec(netSource)?.[0];
    if (!definition) throw new Error("the effective net migration has no rls_auto_enable() definition");
    const armNet = (): void => {
      sql(`${definition}
        revoke execute on function public.rls_auto_enable() from public, anon, authenticated;`);
    };
    // Arm before the first migration, with the trigger shape 20260619000300 captured from live.
    armNet();
    sql(`
      create event trigger ensure_rls
        on ddl_command_end
        when tag in ('CREATE TABLE', 'CREATE TABLE AS', 'SELECT INTO')
        execute function public.rls_auto_enable();
    `);
    totalFiles = readdirSync(migrationsDir).filter((name) => /^\d{14}_.*\.sql$/.test(name)).length;
    applied = pg.applyMigrationChain(migrationsDir, {
      afterFile: (file) => {
        // 20260619000300 replaces the function with the fail-open canon body; re-arm at once. It
        // creates no table itself, so no CREATE TABLE ever runs under the fail-open body here.
        if (file === RLS_CANON_MIGRATION) armNet();
        if (!RERAISE.test(body())) unarmedAfter.push(file);
      }
    });
  }, 240_000);

  afterAll(() => pg?.stop());

  it("replays the whole tracked chain with the fail-closed net armed from the first migration to the last", () => {
    expect(effectiveNetMigration()).toBe(FAIL_CLOSED_MIGRATION);
    expect(applied).toBe(totalFiles);
    expect(unarmedAfter).toEqual([]);
    // Every public base table the chain created carries RLS; the net never had to abort one.
    expect(sql(`
      select count(*) from pg_class
      where relnamespace = 'public'::regnamespace and relkind in ('r', 'p') and not relrowsecurity
    `)).toBe("0");
    expect(Number(sql(`select count(*) from pg_class where relnamespace = 'public'::regnamespace and relkind in ('r', 'p')`)))
      .toBeGreaterThan(100);
    // The fixture's `postgres` is a superuser, so an ownership failure could not show in the replay.
    // What makes the production ALTER succeed is this invariant (live 2026-09-24: all 128 public
    // tables owned by the non-superuser `postgres`, which also owns the function): the role that
    // creates each public table owns it and owns the net.
    expect(sql(`
      select count(*) from pg_class c
      where c.relnamespace = 'public'::regnamespace and c.relkind in ('r', 'p', 'f', 'm')
        and c.relowner <> (select proowner from pg_proc where oid = 'public.rls_auto_enable()'::regprocedure)
    `)).toBe("0");
    // No runtime function creates a persistent table (temp tables live in pg_temp, which the net
    // skips), so no request path can trip the net either.
    expect(sql(`
      select coalesce(string_agg(p.oid::regprocedure::text, ',' order by 1), '')
      from pg_proc p
      where p.pronamespace in ('public'::regnamespace, 'authz'::regnamespace)
        and p.oid <> 'public.rls_auto_enable()'::regprocedure
        and p.prosrc ~* 'create\\s+(unlogged\\s+)?table'
    `)).toBe("");
  });

  it("the effective function re-raises and keeps its definer boundary, owner and trigger shape", () => {
    expect(body()).toMatch(RERAISE);
    expect(sql(`
      select format('%s|%s|%s|%s', prosecdef, array_to_string(proconfig, ';'), pg_get_userbyid(proowner),
        pg_get_function_result(oid))
      from pg_proc where oid = 'public.rls_auto_enable()'::regprocedure
    `)).toBe("t|search_path=pg_catalog|postgres|event_trigger");
    for (const role of ["anon", "authenticated"]) {
      expect(sql(`select has_function_privilege('${role}', 'public.rls_auto_enable()', 'execute')`), role).toBe("f");
    }
    expect(sql(`
      select format('%s|%s|%s|%s', evtevent, evtenabled, evtfoid::regproc, array_to_string(evttags, ';'))
      from pg_event_trigger where evtname = 'ensure_rls'
    `)).toBe("ddl_command_end|O|rls_auto_enable|CREATE TABLE;CREATE TABLE AS;SELECT INTO");
  });

  // Production shape: on Supabase the function owner `postgres` is NOT a superuser, so it cannot
  // enable RLS on a public table another role owns (for example one a superuser such as
  // supabase_admin creates). Here the owner is swapped to a non-superuser inside a rolled-back
  // transaction to reproduce exactly that.
  const productionShape = `
    create role rls_net_owner nologin;
    create role rls_foreign_creator nologin;
    grant create on schema public to rls_net_owner, rls_foreign_creator;
    create schema rls_probe_other authorization rls_foreign_creator;
    alter function public.rls_auto_enable() owner to rls_net_owner;`;

  it("aborts a public CREATE TABLE whose RLS it cannot enable, and still protects every table it can", () => {
    for (const statement of [
      "create table public.rls_probe_foreign(id integer)",
      "create table public.rls_probe_foreign_as as select 1 as id",
      "select 1 as id into public.rls_probe_foreign_into"
    ]) {
      expect(pg.sqlExpectingFailure(`
        begin;
        ${productionShape}
        set local role rls_foreign_creator;
        ${statement};
        rollback;`), statement).toMatch(/must be owner of table rls_probe_foreign/);
    }
    // Nothing leaked out of the aborted transactions: no probe table, no probe role, owner restored.
    expect(sql("select count(*) from pg_class where relname like 'rls_probe_%'")).toBe("0");
    expect(sql("select count(*) from pg_roles where rolname like 'rls_%'")).toBe("0");
    expect(sql("select pg_get_userbyid(proowner) from pg_proc where oid = 'public.rls_auto_enable()'::regprocedure"))
      .toBe("postgres");

    // In the same production shape, what the net can protect it protects, and what it must skip it skips.
    expect(sql(`
      begin;
      ${productionShape}
      set local role rls_net_owner;
      create table public.rls_probe_owned(id integer);
      set local role rls_foreign_creator;
      create table rls_probe_other.rls_probe_elsewhere(id integer);
      create temp table rls_probe_temp(id integer);
      reset role;
      select string_agg(format('%s:%s', case when n.nspname like 'pg_temp%' then 'pg_temp' else n.nspname end,
          c.relname) || ':' || c.relrowsecurity, ',' order by c.relname)
      from pg_class c join pg_namespace n on n.oid = c.relnamespace
      where c.relname like 'rls_probe_%' and c.relkind = 'r';
      rollback;
    `)).toBe("rls_probe_other:rls_probe_elsewhere:false,public:rls_probe_owned:true,pg_temp:rls_probe_temp:false");
  });
});
