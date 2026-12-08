import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

// W-37-10. `recordContextCitationUse` used to stamp `outcome = 'unknown'` as its "this item was
// used" marker, and `outcome` is write-once at the DATABASE boundary too — the guard trigger from
// 20260716124500 raises 23514 on any rewrite. The TypeScript half of this fix is covered offline
// in context-exposure.test.ts; the half that decides whether the deployed ledger actually accepts
// a verdict after the citation sensor fired lives in PL/pgSQL, so this suite executes the real
// migration pair against a disposable PostgreSQL instance and exercises the guard directly.
const EXPOSURE_MIGRATION = "20260716124500_context_exposures.sql";
const USE_MIGRATION = "20260921000200_context_exposure_citation_use.sql";
const PORT = "55461";
const MAX_SOCKET_PATH_BYTES = 103;
const REQUIRED_BINARIES = ["postgres", "initdb", "pg_ctl", "psql"] as const;

const migrationSql = (name: string): string => readFileSync(
  join(import.meta.dirname, "..", "..", "..", "supabase", "migrations", name),
  "utf8"
);

function fixtureEnvironment(home: string): NodeJS.ProcessEnv {
  return {
    PATH: process.env.PATH ?? "",
    HOME: home,
    USERPROFILE: home,
    TMPDIR: home,
    LANG: "C",
    LC_ALL: "C",
    TZ: "UTC",
    PGTZ: "UTC",
    PGOPTIONS: "-c client_min_messages=warning"
  };
}

function postgresAvailable(): boolean {
  if (process.platform === "win32" || (process.getuid?.() ?? 1) === 0) return false;
  const probeHome = mkdtempSync(join(tmpdir(), "serai-exposure-pg-probe-"));
  try {
    const env = fixtureEnvironment(probeHome);
    return REQUIRED_BINARIES.every((binary) =>
      spawnSync(binary, ["--version"], { env, stdio: "ignore" }).status === 0
    );
  } finally {
    rmSync(probeHome, { recursive: true, force: true });
  }
}

function runExecutable(command: string, args: string[], home: string, input?: string): string {
  try {
    return execFileSync(command, args, {
      encoding: "utf8",
      env: fixtureEnvironment(home),
      input,
      maxBuffer: 10 * 1024 * 1024,
      timeout: 60_000
    });
  } catch (error) {
    const failure = error as Error & { stderr?: Buffer | string };
    throw new Error(String(failure.stderr ?? "").trim() || failure.message);
  }
}

interface DisposablePostgres {
  sql(statement: string): string;
  stop(): void;
}

function startPostgres(): DisposablePostgres {
  const root = mkdtempSync(join(tmpdir(), "serai-exposure-pg-"));
  const home = join(root, "home");
  const data = join(root, "data");
  const log = join(root, "postgres.log");
  const socket = mkdtempSync(join("/tmp", "serai-exposure-pg-s-"));
  const socketFile = join(socket, `.s.PGSQL.${PORT}`);
  if (Buffer.byteLength(socketFile, "utf8") > MAX_SOCKET_PATH_BYTES) {
    rmSync(root, { recursive: true, force: true });
    rmSync(socket, { recursive: true, force: true });
    throw new Error(`Disposable PostgreSQL socket exceeds ${MAX_SOCKET_PATH_BYTES} bytes`);
  }
  mkdirSync(home, { recursive: true });
  let started = false;
  try {
    runExecutable("initdb", [
      "--pgdata", data,
      "--auth", "trust",
      "--username", "postgres",
      "--encoding", "UTF8",
      "--no-locale"
    ], home);
    runExecutable("pg_ctl", [
      "-D", data,
      "-l", log,
      "-o", `-F -p ${PORT} -k ${socket} -c listen_addresses=''`,
      "-w",
      "start"
    ], home);
    started = true;
    const psqlArgs = [
      "-X",
      "-qAt",
      "-v", "ON_ERROR_STOP=1",
      "-v", "VERBOSITY=verbose",
      "-h", socket,
      "-p", PORT,
      "-U", "postgres",
      "-d", "postgres"
    ];
    return {
      sql: (statement: string): string => runExecutable("psql", psqlArgs, home, statement).trim(),
      stop: () => {
        try {
          if (started) {
            runExecutable("pg_ctl", ["-D", data, "-m", "fast", "-w", "stop"], home);
            started = false;
          }
        } finally {
          rmSync(root, { recursive: true, force: true });
          rmSync(socket, { recursive: true, force: true });
        }
      }
    };
  } catch (error) {
    if (started) {
      try {
        runExecutable("pg_ctl", ["-D", data, "-m", "immediate", "-w", "stop"], home);
      } catch {
        // Preserve the setup failure from the isolated fixture.
      }
    }
    rmSync(root, { recursive: true, force: true });
    rmSync(socket, { recursive: true, force: true });
    throw error;
  }
}

const U = (suffix: number): string => `00000000-0000-4000-8000-${String(suffix).padStart(12, "0")}`;
const WS = U(1);
const PROJECT = U(2);
const RECEIPT = U(3);

// Only the objects 20260716124500 actually dereferences: the two scope parents, the enum, the two
// RLS helpers its policies name, and the enrollment table its rehome branch reads.
const FIXTURE_SCHEMA = `
create role anon nologin;
create role authenticated nologin;
create role service_role nologin;

create type resource_scope as enum ('global', 'project');

create table public.workspaces (id uuid primary key);
create table public.projects (
  id uuid primary key,
  workspace_id uuid not null references public.workspaces(id) on delete cascade
);
create table public.agent_enrollments (
  id uuid primary key,
  provisional_workspace_id uuid,
  status text not null
);

create function public.can_read_workspace(p_workspace_id uuid) returns boolean
language sql stable as $fixture$ select true $fixture$;
create function public.can_write_workspace(p_workspace_id uuid) returns boolean
language sql stable as $fixture$ select true $fixture$;

grant usage on schema public to anon, authenticated, service_role;
`;

const seed = `
insert into public.workspaces values ('${WS}');
insert into public.projects values ('${PROJECT}', '${WS}');
`;

function exposureInsert(
  id: string,
  sourceId: string,
  overrides: { rendered?: boolean; selected?: boolean; usedAt?: string | null; outcome?: string | null } = {}
): string {
  const { rendered = false, selected = true, usedAt = null, outcome = null } = overrides;
  return `insert into public.context_exposures(
    id, workspace_id, project_id, scope, retrieval_receipt_id, source_kind, source_id,
    rank, score, selected, rendered, used_at, outcome, recorded_at, created_at
  ) values (
    '${id}', '${WS}', '${PROJECT}', 'project', '${RECEIPT}', 'memories', '${sourceId}',
    1, 0.9, ${selected}, ${rendered},
    ${usedAt === null ? "null" : `'${usedAt}'`},
    ${outcome === null ? "null" : `'${outcome}'`},
    '2026-09-16T12:00:00Z', '2026-09-16T12:00:00Z'
  )`;
}

const FIRST_USE = "2026-09-16 12:05:00+00";
const SECOND_USE = "2026-09-16 12:09:00+00";

const describePostgres = postgresAvailable() ? describe : describe.skip;

describePostgres("context-exposure citation-use migration on disposable PostgreSQL", () => {
  let pg: DisposablePostgres;
  let sql: DisposablePostgres["sql"];

  beforeAll(() => {
    pg = startPostgres();
    sql = pg.sql;
    sql(FIXTURE_SCHEMA);
    sql(migrationSql(EXPOSURE_MIGRATION));
    // Forward-only migrations are replayed by the exact-apply wrapper on retry, so the whole file
    // must be a no-op the second time: add-column/index if-not-exists, drop-then-add for the
    // CHECK, create-or-replace for the guard.
    sql(migrationSql(USE_MIGRATION));
    sql(migrationSql(USE_MIGRATION));
    sql(seed);
  }, 120_000);

  afterAll(() => pg?.stop());

  it("adds a nullable used_at column, its rendered CHECK, and its partial index", () => {
    expect(sql(`select data_type || '|' || is_nullable from information_schema.columns
      where table_schema='public' and table_name='context_exposures' and column_name='used_at'`))
      .toBe("timestamp with time zone|YES");
    expect(sql(`select pg_get_constraintdef(oid) from pg_constraint
      where conrelid='public.context_exposures'::regclass
        and conname='context_exposures_used_rendered_check'`))
      .toContain("used_at IS NULL");
    expect(sql(`select indexdef from pg_indexes
      where schemaname='public' and indexname='context_exposures_used_idx'`))
      .toContain("used_at IS NOT NULL");
    // Exactly one copy survives the double apply.
    expect(sql(`select count(*) from pg_constraint where conrelid='public.context_exposures'::regclass
      and conname='context_exposures_used_rendered_check'`)).toBe("1");
  });

  it("refuses an inserted use marker that has no rendered evidence", () => {
    expect(() => sql(exposureInsert(U(10), "memory_unrendered", { rendered: false, usedAt: FIRST_USE })))
      .toThrow(/context_exposures_used_rendered_check/);
    expect(() => sql(exposureInsert(U(11), "memory_unrendered_update", { rendered: false }) +
      `; update public.context_exposures set used_at='${FIRST_USE}' where id='${U(11)}'`))
      .toThrow(/23514:.*context exposure citation use requires rendered evidence/s);
  });

  it("accepts a verified verdict AFTER the citation sensor already fired", () => {
    const id = U(20);
    sql(exposureInsert(id, "memory_verdict", { rendered: true }));
    sql(`update public.context_exposures set used_at='${FIRST_USE}' where id='${id}'`);
    // This is the regression: with `outcome='unknown'` as the use marker, the next statement
    // raised 'context exposure outcome cannot be rewritten' and the real verdict was lost.
    sql(`update public.context_exposures set outcome='helped' where id='${id}'`);
    expect(sql(`select used_at || '|' || outcome from public.context_exposures where id='${id}'`))
      .toBe(`${FIRST_USE}|helped`);
    expect(() => sql(`update public.context_exposures set outcome='misled' where id='${id}'`))
      .toThrow(/23514:.*context exposure outcome cannot be rewritten/s);
    expect(sql(`select outcome from public.context_exposures where id='${id}'`)).toBe("helped");
  });

  it("keeps the first use timestamp and never lets use be erased", () => {
    const id = U(21);
    sql(exposureInsert(id, "memory_replay", { rendered: true }));
    sql(`update public.context_exposures set used_at='${FIRST_USE}' where id='${id}'`);
    // First-write-wins by coercion, not refusal: a concurrent second use claim must not fail a
    // statement that also carries rendered/outcome evidence.
    sql(`update public.context_exposures set used_at='${SECOND_USE}' where id='${id}'`);
    expect(sql(`select used_at from public.context_exposures where id='${id}'`)).toBe(FIRST_USE);
    sql(`update public.context_exposures set used_at=null, outcome='ignored' where id='${id}'`);
    expect(sql(`select used_at || '|' || outcome from public.context_exposures where id='${id}'`))
      .toBe(`${FIRST_USE}|ignored`);
  });

  it("keeps every guard the original ledger shipped", () => {
    const id = U(22);
    sql(exposureInsert(id, "memory_guards", { rendered: true }));
    sql(`update public.context_exposures set used_at='${FIRST_USE}' where id='${id}'`);
    // Decision evidence stays immutable even inside a statement that carries a legal use stamp.
    expect(() => sql(`update public.context_exposures set rank=7, used_at='${SECOND_USE}' where id='${id}'`))
      .toThrow(/23514:.*context exposure decision evidence is immutable/s);
    expect(() => sql(`update public.context_exposures set rendered=false where id='${id}'`))
      .toThrow(/23514:.*context exposure rendered state cannot be reverted/s);
    expect(() => sql(`delete from public.context_exposures where id='${id}'`))
      .toThrow(/23514:.*context exposures cannot be deleted/s);
    expect(sql(`select rank || '|' || rendered || '|' || used_at from public.context_exposures where id='${id}'`))
      .toBe(`1|true|${FIRST_USE}`);
  });
});
