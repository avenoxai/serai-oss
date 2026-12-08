import { spawn, spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createServer } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { postgresAvailable, startDisposablePostgres, type DisposablePostgres } from "./helpers/disposable-postgres.js";

const migrationsDir = join(import.meta.dirname, "../../../supabase/migrations");
const heads = "20261009131240_maintain_resource_version_heads.sql";
const windows = "20261009131445_scoped_read_windows.sql";
const headsSql = readFileSync(join(migrationsDir, heads), "utf8");
const windowsSql = readFileSync(join(migrationsDir, windows), "utf8");
const baseEnv = { PATH: process.env.PATH, LANG: "C", LC_ALL: "C", TZ: "UTC" };
const cli = spawnSync("supabase", ["--version"], { env: baseEnv, encoding: "utf8" });
const available = postgresAvailable() && cli.status === 0;
let pg: DisposablePostgres;
let root = "";
const literal = (value: string) => `'${value.replaceAll("'", "''")}'`;
const sql = (database: string, query: string) => pg.sql(`\\connect ${database}\n${query}`);
const url = (database: string) => pg.connectionUrl.replace("/postgres?", `/${database}?`);
const children = new Set<ReturnType<typeof spawn>>();

function runAsync(binary: string, args: string[], input?: string) {
  const child = spawn(binary, args, { cwd: root, env: { ...baseEnv, HOME: root, PGSSLMODE: "disable" }, stdio: ["pipe", "pipe", "pipe"] });
  children.add(child);
  let output = "";
  child.stdout.setEncoding("utf8"); child.stderr.setEncoding("utf8");
  child.stdout.on("data", (chunk: string) => { output += chunk; });
  child.stderr.on("data", (chunk: string) => { output += chunk; });
  const done = new Promise<{ code: number | null; output: string }>((resolve, reject) => {
    const timer = setTimeout(() => { child.kill("SIGTERM"); reject(new Error(`Runner timed out: ${output}`)); }, 90_000);
    child.once("error", (error) => { clearTimeout(timer); children.delete(child); reject(error); });
    child.once("exit", (code) => { clearTimeout(timer); children.delete(child); resolve({ code, output }); });
  });
  // Always attach a handler, including while the runner waits behind the lock probe.
  void done.catch(() => {});
  child.stdin.end(input);
  return { child, done };
}
const push = (database: string) => runAsync("supabase", ["db", "push", "--db-url", url(database), "--yes"]);
async function waitFor(database: string, query: string) {
  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline) {
    if (sql(database, query) === "t") return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`PostgreSQL lock probe never became ready: ${query}`);
}
function clone(database: string) { pg.sql(`create database ${database} template postgres;`); }
function ledger(database: string) {
  return sql(database, "select count(*),max(version) from supabase_migrations.schema_migrations");
}

describe.skipIf(!available)("Supabase CLI implicit pipeline migration contract", () => {
  beforeAll(async () => {
    expect(cli.stdout.trim()).toBe("2.67.1");
    root = mkdtempSync("/tmp/serai-cli-pipeline-");
    const project = join(root, "supabase");
    const target = join(project, "migrations");
    mkdirSync(target, { recursive: true });
    writeFileSync(join(project, "config.toml"), 'project_id = "serai-pipeline-fixture"\n');
    const files = readdirSync(migrationsDir).filter((name) => /^\d{14}_.*\.sql$/.test(name)).sort();
    const applied = files.filter((name) => name < heads);
    expect(applied).toHaveLength(267);
    expect(applied.at(-1)?.slice(0, 14)).toBe("20261003143000");
    const baseline = join(root, "baseline");
    mkdirSync(baseline);
    for (const name of files.filter((name) => name <= windows)) copyFileSync(join(migrationsDir, name), join(target, name));
    for (const name of applied) copyFileSync(join(migrationsDir, name), join(baseline, name));
    const server = createServer();
    const port = await new Promise<number>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", () => {
        const address = server.address();
        if (!address || typeof address === "string") { server.close(); reject(new Error("No fixture TCP port")); return; }
        server.close((error) => error ? reject(error) : resolve(address.port));
      });
    });
    pg = startDisposablePostgres(String(port), { tcp: true });
    expect(pg.applyMigrationChain(baseline)).toBe(267);
    // Match the incident's already-valid prebuilds. The twelve older DBPERF keys
    // came from the 267-file chain; build the five still-pending window keys now.
    const indexes = [...windowsSql.matchAll(/create index if not exists [\s\S]*?;/gu)];
    expect(indexes).toHaveLength(5);
    for (const [index] of indexes) pg.sql(index.replace("create index if not exists", "create index concurrently if not exists"));
    expect(pg.sql(`select count(*),bool_and(i.indisvalid and i.indisready) from pg_index i
      join pg_class c on c.oid=i.indexrelid where c.relnamespace='public'::regnamespace
      and (c.relname like '%_dbperf_window_idx' or c.relname='tool_call_receipts_lifecycle_hold_idx'
        or c.relname in ('retrieval_receipts_scoped_window_idx','retrieval_receipts_global_window_idx',
          'skill_attribution_events_scoped_window_idx','skill_attribution_events_global_window_idx','war_room_events_scoped_window_idx'))`)).toBe("17|t");
    pg.sql(`create schema supabase_migrations;
      create table supabase_migrations.schema_migrations(version text primary key, statements text[], name text);
      insert into supabase_migrations.schema_migrations(version,name) values
      ${applied.map((name) => `(${literal(name.slice(0, 14))},${literal(name.slice(15, -4))})`).join(",")};`);
    expect(ledger("postgres")).toBe("267|20261003143000");
    expect(sql("postgres", "select to_regnamespace('serai_projection') is null")).toBe("t");
    console.info(`Disposable native PostgreSQL ${pg.sql("show server_version")}: 267 applied versions, 17 valid/ready prebuilt indexes`);
  }, 120_000);

  afterAll(() => {
    for (const child of children) child.kill("SIGTERM");
    try { pg?.stop(); } finally { if (root) rmSync(root, { recursive: true, force: true }); }
  });

  it("reproduces the old 25P01 failure and leaves schema and ledger untouched", async () => {
    clone("pipeline_old_lock");
    const original = headsSql.replace(/-- The CLI sends[\s\S]*?\$installation_lock\$;/u,
      "lock table public.resource_versions in share row exclusive mode;");
    expect(original).not.toBe(headsSql);
    writeFileSync(join(root, "supabase/migrations", heads), original);
    try {
      const result = await push("pipeline_old_lock").done;
      expect(result.code, result.output).not.toBe(0);
      expect(result.output).toContain("LOCK TABLE can only be used in transaction blocks");
      expect(result.output).toContain("25P01");
      expect(ledger("pipeline_old_lock")).toBe("267|20261003143000");
      expect(sql("pipeline_old_lock", "select to_regnamespace('serai_projection') is null")).toBe("t");
    } finally { writeFileSync(join(root, "supabase/migrations", heads), headsSql); }
  }, 90_000);

  it("applies both exact pending files from the 267-version ledger", async () => {
    clone("pipeline_exact");
    const result = await push("pipeline_exact").done;
    expect(result.code, result.output).toBe(0);
    expect(result.output).toContain(`Applying migration ${heads}`);
    expect(result.output).toContain(`Applying migration ${windows}`);
    expect(ledger("pipeline_exact")).toBe("269|20261009131445");
    expect(sql("pipeline_exact", `select count(*) from pg_proc where pronamespace='public'::regnamespace
      and proname in ('read_retrieval_receipt_window','read_skill_attribution_event_window','read_war_room_event_window')`)).toBe("3");
    expect(sql("pipeline_exact", `select count(*) from pg_trigger where tgrelid='public.resource_versions'::regclass
      and tgname like 'resource_versions_heads_%'`)).toBe("4");
    console.info("CLI 2.67.1: exact pending files committed, disposable ledger 267 -> 269");
  }, 90_000);

  it("holds the DO relation lock through the final statement and releases it only on file commit", async () => {
    clone("pipeline_lock_probe");
    const database = "pipeline_lock_probe";
    const key = 9131240;
    const blocker = runAsync("psql", [url(database), "-X", "-qAt", "-v", "ON_ERROR_STOP=1"],
      `select pg_advisory_lock(${key}); select pg_sleep(60);`);
    let runner: ReturnType<typeof push> | undefined;
    try {
      await waitFor(database, `select exists(select 1 from pg_locks where locktype='advisory' and objid=${key} and granted)`);
      // Instrument only a disposable copy, after ALL original statements. No BEGIN/COMMIT is
      // added: the CLI's own pipeline must keep the DO lock until its ledger insert commits.
      writeFileSync(join(root, "supabase/migrations", heads), `${headsSql}\nselect set_config('lock_timeout','15s',true);\nselect pg_advisory_xact_lock(${key});\n`);
      runner = push(database);
      await waitFor(database, `select exists(select 1 from pg_locks where locktype='advisory' and objid=${key} and not granted)`);
      expect(sql(database, `select exists(select 1 from pg_locks relation_lock join pg_locks gate using(pid)
        where relation_lock.relation='public.resource_versions'::regclass
        and relation_lock.mode='ShareRowExclusiveLock' and relation_lock.granted
        and gate.locktype='advisory' and gate.objid=${key} and not gate.granted)`)).toBe("t");
      expect(ledger(database)).toBe("267|20261003143000");
      expect(sql(database, "select to_regnamespace('serai_projection') is null")).toBe("t");
      // This is a real DML writer: even a zero-row UPDATE must acquire RowExclusiveLock.
      const refused = await runAsync("psql", [url(database), "-X", "-qAt", "-v", "ON_ERROR_STOP=1"],
        "set lock_timeout='250ms'; update public.resource_versions set owner_id=owner_id where false;").done;
      expect(refused.code).not.toBe(0);
      expect(refused.output).toContain("lock timeout");
      // Killing psql alone can leave its backend sleeping with the session lock.
      // Terminate this fixture backend explicitly so the gate is released now.
      sql(database, `select pg_terminate_backend(pid) from pg_locks
        where locktype='advisory' and objid=${key} and granted`);
      await blocker.done;
      const result = await runner.done;
      expect(result.code, result.output).toBe(0);
      expect(ledger(database)).toBe("269|20261009131445");
      expect(sql(database, `select exists(select 1 from pg_locks where relation='public.resource_versions'::regclass
        and mode='ShareRowExclusiveLock' and granted)`)).toBe("f");
      const admitted = await runAsync("psql", [url(database), "-X", "-qAt", "-v", "ON_ERROR_STOP=1"],
        "set lock_timeout='250ms'; update public.resource_versions set owner_id=owner_id where false;").done;
      expect(admitted.code, admitted.output).toBe(0);
      console.info("CLI pipeline: final-statement ShareRowExclusiveLock observed; DML blocked before commit, admitted after commit");
    } finally {
      sql(database, `select pg_terminate_backend(pid) from pg_locks
        where locktype='advisory' and objid=${key} and granted`);
      blocker.child.kill("SIGTERM");
      runner?.child.kill("SIGTERM");
      await Promise.allSettled([blocker.done, ...(runner ? [runner.done] : [])]);
      writeFileSync(join(root, "supabase/migrations", heads), headsSql);
    }
  }, 90_000);

  it("rolls back every installation statement if the file fails after backfill and triggers", async () => {
    clone("pipeline_abort");
    writeFileSync(join(root, "supabase/migrations", heads), `${headsSql}\nselect 1/0;\n`);
    try {
      const result = await push("pipeline_abort").done;
      expect(result.code).not.toBe(0);
      expect(result.output).toContain("division by zero");
      expect(ledger("pipeline_abort")).toBe("267|20261003143000");
      expect(sql("pipeline_abort", "select to_regnamespace('serai_projection') is null")).toBe("t");
      expect(sql("pipeline_abort", `select exists(select 1 from pg_locks where relation='public.resource_versions'::regclass
        and mode='ShareRowExclusiveLock' and granted)`)).toBe("f");
    } finally { writeFileSync(join(root, "supabase/migrations", heads), headsSql); }
  }, 90_000);
});
