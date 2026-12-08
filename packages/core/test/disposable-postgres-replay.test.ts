import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  postgresAvailable,
  startDisposablePostgres,
  type DisposablePostgres
} from "./helpers/disposable-postgres.js";

// applyMigrationChain replays the chain in ONE psql session unless the caller passes `afterFile`.
// These cases pin that the fast path is a faithful stand-in for a psql process per file: same
// schema, no session state carried from one migration into the next, and a failure still names
// the file that broke. Each case provisions its own throwaway cluster on a private unix socket.
const migrationsDir = resolve(import.meta.dirname, "../../../supabase/migrations");
const available = postgresAvailable();
const dumpAvailable = available && postgresAvailable(["pg_dump"]);
const CLUSTER_TIMEOUT_MS = 60_000;
const clusters: DisposablePostgres[] = [];
const fixtureDirs: string[] = [];
let nextPort = 56_200;
// pid alone could in principle be reused by a later backend; pid plus start time cannot.
const BACKEND_IDENTITY =
  "(select pid::text || '@' || backend_start::text from pg_stat_activity where pid = pg_backend_pid())";

function startCluster(): DisposablePostgres {
  const cluster = startDisposablePostgres(String(nextPort++));
  clusters.push(cluster);
  return cluster;
}

function migrationFixture(files: Record<string, string>): string {
  const directory = mkdtempSync(join(tmpdir(), "serai-pg-replay-fixture-"));
  fixtureDirs.push(directory);
  for (const [name, sql] of Object.entries(files)) {
    mkdirSync(directory, { recursive: true });
    writeFileSync(join(directory, name), sql);
  }
  return directory;
}

function normaliseDump(dump: string): string {
  return dump
    .split("\n")
    .filter((line) => !line.startsWith("\\restrict ") && !line.startsWith("\\unrestrict "))
    .join("\n");
}

afterEach(() => {
  for (const cluster of clusters.splice(0)) cluster.stop();
  for (const directory of fixtureDirs.splice(0)) rmSync(directory, { recursive: true, force: true });
});

describe.skipIf(!available)("single-session migration replay", () => {
  it.skipIf(!dumpAvailable)("produces the same schema as the per-file replay path", () => {
    const batched = startCluster();
    const perFile = startCluster();

    expect(batched.applyMigrationChain(migrationsDir)).toBeGreaterThan(0);
    expect(perFile.applyMigrationChain(migrationsDir, { afterFile: () => undefined })).toBeGreaterThan(0);

    const dump = normaliseDump(batched.dumpSchema());
    expect(dump).toContain("CREATE TABLE public.");
    expect(dump).toBe(normaliseDump(perFile.dumpSchema()));
  }, 180_000);

  it("resets check_function_bodies before the next migration", () => {
    const fixture = migrationFixture({
      "20260101000000_disable_body_checks.sql": [
        "set check_function_bodies = off;",
        "create function public.allowed_forward_reference() returns integer",
        "language sql as $$ select value from public.not_created_yet $$;"
      ].join("\n"),
      "20260101000001_require_body_checks.sql": [
        "create function public.rejected_forward_reference() returns integer",
        "language sql as $$ select value from public.still_missing $$;"
      ].join("\n")
    });

    expect(() => startCluster().applyMigrationChain(fixture))
      .toThrow(/^Migration .*\/20260101000001_require_body_checks\.sql failed: .*public\.still_missing/s);
  }, CLUSTER_TIMEOUT_MS);

  it("drops a session temp table before the next migration, as a new connection would", () => {
    const fixture = migrationFixture({
      "20260101000000_session_temp.sql": "create temporary table replay_session_scratch (id integer);",
      "20260101000001_reads_session_temp.sql": "insert into replay_session_scratch values (1);"
    });

    expect(() => startCluster().applyMigrationChain(fixture))
      .toThrow(/^Migration .*\/20260101000001_reads_session_temp\.sql failed: .*replay_session_scratch/s);
  }, CLUSTER_TIMEOUT_MS);

  it.each([
    ["set role", "set role serai_replay_probe;"],
    ["set session authorization", "set session authorization serai_replay_probe;"]
  ])("does not carry %s or search_path into the next migration", (_label, switchIdentity) => {
    const fixture = migrationFixture({
      "20260101000000_switch_identity.sql": [
        "create role serai_replay_probe nologin;",
        "grant usage, create on schema public, extensions to serai_replay_probe;",
        "set search_path = extensions;",
        switchIdentity
      ].join("\n"),
      "20260101000001_creates_table.sql": "create table replay_owner_probe (id integer);"
    });
    const cluster = startCluster();

    expect(cluster.applyMigrationChain(fixture)).toBe(2);
    expect(cluster.sql(
      "select schemaname || ':' || tableowner from pg_tables where tablename = 'replay_owner_probe'"
    )).toBe("public:postgres");
  }, CLUSTER_TIMEOUT_MS);

  it("names the migration whose SQL fails", () => {
    const fixture = migrationFixture({
      "20260101000000_valid.sql": "create table public.before_failure (id integer);",
      "20260101000001_broken.sql": "this is not valid sql;"
    });

    expect(() => startCluster().applyMigrationChain(fixture))
      .toThrow(/^Migration .*\/20260101000001_broken\.sql failed: /);
  }, CLUSTER_TIMEOUT_MS);

  it("keeps a psql process per file when afterFile is passed, and only then", () => {
    const fixture = migrationFixture({
      "20260101000000_probe.sql": [
        "create table public.replay_backend_probe (file text, backend text);",
        `insert into public.replay_backend_probe values ('0', ${BACKEND_IDENTITY});`
      ].join("\n"),
      "20260101000001_probe.sql": `insert into public.replay_backend_probe values ('1', ${BACKEND_IDENTITY});`,
      "20260101000002_probe.sql": `insert into public.replay_backend_probe values ('2', ${BACKEND_IDENTITY});`
    });
    const distinctBackends = "select count(distinct backend) from public.replay_backend_probe";

    const perFile = startCluster();
    const seen: Array<[string, string]> = [];
    expect(perFile.applyMigrationChain(fixture, {
      afterFile: (file) => seen.push([file, perFile.sql("select count(*) from public.replay_backend_probe")])
    })).toBe(3);
    // afterFile sees each file, in order, after that file committed.
    expect(seen).toEqual([
      ["20260101000000_probe.sql", "1"],
      ["20260101000001_probe.sql", "2"],
      ["20260101000002_probe.sql", "3"]
    ]);
    expect(perFile.sql(distinctBackends)).toBe("3");

    const batched = startCluster();
    expect(batched.applyMigrationChain(fixture)).toBe(3);
    expect(batched.sql(distinctBackends)).toBe("1");
  }, CLUSTER_TIMEOUT_MS);
});
