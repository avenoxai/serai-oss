import { execFileSync, spawn, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  appendVersion,
  headReadQuery,
  projectionContractSql,
  projectionFixtureSchema,
  projectionMigration,
  projectionParitySql,
  seedLongLineages,
  seedProjectionContract,
  seedProjectionScope,
  U, WS, PROJECT
} from "./fixtures/resource-version-head-projection.mjs";

const baseEnv = { PATH: process.env.PATH, LANG: "C", LC_ALL: "C", TZ: "UTC" };
const available = ["initdb", "pg_ctl", "psql"].every((binary) =>
  spawnSync(binary, ["--version"], { env: baseEnv, stdio: "ignore" }).status === 0
) && (process.getuid?.() ?? 1) !== 0;
let root = "";
let connection: string[] = [];
let database = "";
let databaseNumber = 0;

function run(binary: string, args: string[], input?: string): string {
  try {
    return execFileSync(binary, args, { input, env: baseEnv, encoding: "utf8", timeout: 90_000, stdio: ["pipe", "pipe", "pipe"] }).trim();
  } catch (error) {
    throw new Error(String((error as { stderr?: unknown }).stderr ?? error));
  }
}
const sql = (query: string, db = database) => run("psql", [...connection, "-d", db], query);
async function sqlAsync(query: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn("psql", [...connection, "-d", database], { env: baseEnv, stdio: ["pipe", "pipe", "pipe"] });
    let stdout = ""; let stderr = "";
    const timer = setTimeout(() => { child.kill("SIGTERM"); reject(new Error("Version-head SQL fixture timed out")); }, 90_000);
    child.stdout.setEncoding("utf8"); child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => { stdout += chunk; });
    child.stderr.on("data", (chunk: string) => { stderr += chunk; });
    child.once("error", (error) => { clearTimeout(timer); reject(error); });
    child.once("exit", (code) => { clearTimeout(timer); code === 0 ? resolve(stdout.trim()) : reject(new Error(stderr)); });
    child.stdin.end(query);
  });
}
const install = () => sql(`begin; ${projectionMigration} commit; analyze serai_projection.resource_version_heads;`);
type Plan = { [key: string]: unknown; Plans?: Plan[] };
const nodes = (plan: Plan): Plan[] => [plan, ...(plan.Plans ?? []).flatMap(nodes)];
function ledgerRows(plan: Plan): number {
  return nodes(plan).filter((node) => node["Relation Name"] === "resource_versions").reduce((sum, node) =>
    sum + (Number(node["Actual Rows"] ?? 0) + Number(node["Rows Removed by Filter"] ?? 0)) * Number(node["Actual Loops"] ?? 0), 0);
}

describe.skipIf(!available)("maintained current heads on disposable PostgreSQL", () => {
  beforeAll(() => {
    root = mkdtempSync("/tmp/serai-head-projection-pg-");
    run("initdb", ["-D", join(root, "data"), "-A", "trust", "-U", "postgres", "--no-locale", "-E", "UTF8"]);
    run("pg_ctl", ["-D", join(root, "data"), "-l", join(root, "postgres.log"), "-o", `-F -p 55459 -k ${root} -c listen_addresses=''`, "-w", "start"]);
    connection = ["-X", "-qAt", "-v", "ON_ERROR_STOP=1", "-h", root, "-p", "55459", "-U", "postgres"];
    sql("create database head_projection_template;", "postgres");
    sql(projectionFixtureSchema, "head_projection_template");
  }, 90_000);
  beforeEach(() => {
    database = `head_projection_${++databaseNumber}`;
    sql(`create database ${database} template head_projection_template;`, "postgres");
  });
  afterEach(() => {
    if (database) sql(`drop database ${database} with (force);`, "postgres");
    database = "";
  });
  afterAll(() => {
    if (!root) return;
    try { run("pg_ctl", ["-D", join(root, "data"), "-m", "immediate", "-w", "stop"]); }
    finally { rmSync(root, { recursive: true, force: true }); }
  });

  it("preserves backfill, invoker authorization, WORM, re-home, guarded cleanup and rollback", () => {
    sql(seedProjectionContract);
    install();
    expect(sql(projectionContractSql)).toContain("resource-version-head projection SQL contract passed");
  });

  it("serializes two independent appends without a stale or duplicate head", async () => {
    sql(seedProjectionScope);
    install();
    await Promise.all([
      sqlAsync(`begin; ${appendVersion(600)} select pg_sleep(0.15); commit;`),
      sqlAsync(`begin; ${appendVersion(601)} commit;`)
    ]);
    sql(projectionParitySql);
    expect(sql(`select count(*),max(version) from public.resource_version_heads where resource_id='${U(100)}'`)).toBe("1|2");
  });

  it("keeps append-versus-cleanup races atomic even when a ledger lock forces one writer to abort", async () => {
    sql(seedProjectionScope);
    sql(appendVersion(610));
    install();
    const key = `pg_catalog.hashtextextended('${WS}:document:${U(100)}',0)`;
    const results = await Promise.allSettled([
      sqlAsync(`begin; set local lock_timeout='3s';
        select pg_advisory_xact_lock(${key}); select pg_sleep(0.15);
        ${appendVersion(611)} commit;`),
      sqlAsync(`begin; set local lock_timeout='3s'; set local serai.allow_version_ledger_delete='on';
        delete from public.resource_versions where id='${U(610)}'; commit;`)
    ]);
    expect(results.some((result) => result.status === "fulfilled")).toBe(true);
    // A predecessor FK/chain failure, serialization failure, lock timeout or
    // deadlock is a transaction failure, never permission to commit stale state.
    for (const result of results) if (result.status === "rejected") {
      expect(String(result.reason)).toMatch(/deadlock|foreign key|predecessor|serializ|lock timeout/i);
    }
    sql(projectionParitySql);
    expect(sql("select count(*) from serai_projection.resource_version_heads")).toBe(
      sql("select count(distinct (workspace_id,resource_kind,resource_id)) from public.resource_versions")
    );
  });

  it("walks 2,501 old heads across repeated continuations with timestamp ties", () => {
    sql(seedLongLineages(2501, 2));
    install();
    let cursor: string | undefined;
    const ids: string[] = [];
    let pages = 0;
    do {
      const page: Array<{ resource_id: string; id: string }> = JSON.parse(sql(`select coalesce(jsonb_agg(to_jsonb(page)),'[]') from (
        select resource_id,id from public.resource_version_heads
        where workspace_id='${WS}' and (project_id is null or project_id='${PROJECT}')
        ${cursor ? `and(resource_kind,resource_id)>('document'::public.resource_version_kind,'${cursor}'::uuid)` : ""}
        order by resource_kind,resource_id limit 1000) page`));
      pages++;
      ids.push(...page.map((row) => row.id));
      if (page.length < 1000) break;
      cursor = page.at(-1)!.resource_id;
    } while (pages < 4);
    expect(pages).toBe(3);
    expect(ids).toHaveLength(2501);
    expect(new Set(ids).size).toBe(2501);
  });

  it("bounds ledger work by returned heads on 200,000 historical rows", () => {
    sql(seedLongLineages(2500, 80));
    const explain = () => JSON.parse(sql(`begin; set local role service_role;
      set local plan_cache_mode=force_generic_plan;
      prepare fixture_head_read(uuid,uuid,integer) as select * from public.resource_version_heads
        where workspace_id=$1 and(project_id is null or project_id=$2)
        order by resource_kind,resource_id limit $3;
      explain(analyze,buffers,format json) execute fixture_head_read('${WS}','${PROJECT}',1000);
      deallocate fixture_head_read; commit;`))[0] as { Plan: Plan };
    const before = explain();
    install();
    const after = explain();
    expect(ledgerRows(before.Plan)).toBeGreaterThan(50_000);
    expect(ledgerRows(after.Plan)).toBeLessThanOrEqual(1000);
    expect(nodes(after.Plan).some((node) => node["Node Type"] === "Index Scan" && node["Relation Name"] === "resource_versions")).toBe(true);
    expect(sql("select count(*) from public.resource_version_heads")).toBe("2500");
    expect(sql(`select count(*) from (${headReadQuery()}) page`)).toBe("1000");
    sql(projectionParitySql);
  }, 90_000);
});
