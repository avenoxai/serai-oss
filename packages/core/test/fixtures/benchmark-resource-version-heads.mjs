// Optional disposable SQL verification; no runtime or test dependency is added.
// Install @electric-sql/pglite in an isolated tooling directory, then run:
// node packages/core/test/fixtures/benchmark-resource-version-heads.mjs \
//   --pglite-module /absolute/tooling/node_modules/@electric-sql/pglite/dist/index.js \
//   --output /tmp/resource-version-heads-evidence.json
// --plans-output additionally retains every full EXPLAIN JSON plan.
// Native concurrency/lock tests live in resource-version-head-projection-sql.test.ts.
import { writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { parseArgs } from "node:util";
import { pathToFileURL } from "node:url";
import {
  projectionContractSql, projectionFixtureSchema, projectionMigration,
  seedLongLineages, seedProjectionContract, WS, PROJECT
} from "./resource-version-head-projection.mjs";

const { values } = parseArgs({ options: {
  "pglite-module": { type: "string" },
  output: { type: "string" },
  "plans-output": { type: "string" },
  lineages: { type: "string", default: "2500" },
  depths: { type: "string", default: "8,80" }
} });
const lineages = Number(values.lineages);
const depths = values.depths.split(",").map(Number);
if (!Number.isSafeInteger(lineages) || lineages < 2001 || depths.some((depth) => !Number.isSafeInteger(depth) || depth < 1)) {
  throw new Error("Use at least 2,001 lineages and positive integer depths to exercise three continuation pages.");
}
const { PGlite } = await import(values["pglite-module"]
  ? pathToFileURL(resolve(values["pglite-module"])).href : "@electric-sql/pglite");
const nodes = (plan) => [plan, ...(plan.Plans ?? []).flatMap(nodes)];
function scannedRows(plan, relation) {
  return nodes(plan).filter((node) => node["Relation Name"] === relation).reduce((sum, node) =>
    sum + ((node["Actual Rows"] ?? 0) + (node["Rows Removed by Filter"] ?? 0)) * (node["Actual Loops"] ?? 0), 0);
}

async function explain(db, shape, cursor) {
  const timestampOrder = shape === "timestamp-first";
  const continuation = cursor !== undefined;
  const order = timestampOrder ? "created_at,id" : "resource_kind,resource_id";
  // The continuation is the actual PostgREST expanded predicate used by the
  // reader, including its leading enum bound, not a friendlier tuple substitute.
  const seek = continuation ? "and resource_kind >= $4 and(resource_kind > $4 or(resource_kind=$4 and resource_id>$5))" : "";
  const args = continuation ? `,'document'::public.resource_version_kind,'${cursor}'::uuid` : "";
  await db.exec(`begin;set local role service_role;set local plan_cache_mode=force_generic_plan;
    prepare fixture_head_read(uuid,uuid,integer${continuation ? ",public.resource_version_kind,uuid" : ""}) as
    select * from public.resource_version_heads where workspace_id=$1
      and(project_id is null or project_id=$2) ${seek} order by ${order} limit $3;`);
  const plan = (await db.query(`explain(analyze,buffers,format json)
    execute fixture_head_read('${WS}','${PROJECT}',1000${args})`)).rows[0]["QUERY PLAN"][0];
  await db.exec("deallocate fixture_head_read;commit;");
  return {
    summary: {
      executionMs: plan["Execution Time"],
      buffers: (plan.Plan["Shared Hit Blocks"] ?? 0) + (plan.Plan["Shared Read Blocks"] ?? 0),
      returned: plan.Plan["Actual Rows"],
      ledgerRowsVisited: scannedRows(plan.Plan, "resource_versions"),
      pointerRowsVisited: scannedRows(plan.Plan, "resource_version_heads")
    },
    plan
  };
}

const evidence = {
  generatedAt: new Date().toISOString(),
  engine: "", node: process.version,
  method: "Disposable PGlite; actual PostgreSQL EXPLAIN ANALYZE BUFFERS; service_role; force_generic_plan; LIMIT 1000; exact expanded continuation predicate.",
  contract: "not run",
  lineages, cases: [],
  limitations: [
    "Single-backend engine: native concurrent sessions, migration lock waits and deadlock behavior are not executed by this runner.",
    "Fixture authentication uses auth.uid from a session claim and actual repository authorization functions; this is not a whole Supabase stack or full migration-chain run.",
    "Fixture bulk loading bypasses only the old WORM trigger before migration installation; it is not a write-throughput benchmark.",
    "Times and buffers are local fixture measurements, not production latency or deployment forecasts."
  ]
};
const allPlans = [];

async function checkContract() {
  const db = new PGlite();
  try {
    await db.exec(projectionFixtureSchema);
    evidence.engine = (await db.query("select version() as version")).rows[0].version;
    await db.exec(seedProjectionContract);
    await db.exec(`begin;${projectionMigration}commit;`);
    await db.exec(projectionContractSql);
    evidence.contract = "passed";
    console.log(JSON.stringify({ step: "shared SQL contract", status: "passed", engine: evidence.engine }));
  } finally { await db.close(); }
}

try {
  await checkContract();
  for (const depth of depths) {
    let db = new PGlite();
    try {
      await db.exec(projectionFixtureSchema);
      await db.exec(seedLongLineages(lineages, depth));
      const cursors = await Promise.all([999, 1999].map(async (offset) =>
        (await db.query(`select id::text as id from public.documents order by id offset ${offset} limit 1`)).rows[0].id));
      const shapes = [["timestamp-first"], ["lineage-first"], ["lineage-second", cursors[0]], ["lineage-third", cursors[1]]];
      const before = {}, after = {};
      for (const [shape, cursor] of shapes) before[shape] = await explain(db, shape, cursor);
      const started = performance.now();
      await db.exec(`begin;${projectionMigration}commit;analyze serai_projection.resource_version_heads;`);
      const migrationMs = Math.round(performance.now() - started);
      for (const [shape, cursor] of shapes) after[shape] = await explain(db, shape, cursor);
      const counts = (await db.query(`select(select count(*) from public.resource_versions) as history,
        (select count(*) from public.resource_version_heads) as heads`)).rows[0];
      if (counts.history !== lineages * depth || counts.heads !== lineages) throw new Error("Incomplete projection in benchmark");
      for (const [shape] of shapes) {
        if (before[shape].summary.returned !== after[shape].summary.returned) throw new Error(`Changed cardinality for ${shape}`);
      }
      const record = {
        depth, counts, migrationMs,
        before: Object.fromEntries(Object.entries(before).map(([shape, result]) => [shape, result.summary])),
        after: Object.fromEntries(Object.entries(after).map(([shape, result]) => [shape, result.summary]))
      };
      evidence.cases.push(record);
      allPlans.push({ depth, before, after });
      if (values.output) writeFileSync(resolve(values.output), `${JSON.stringify(evidence, null, 2)}\n`);
      if (values["plans-output"]) writeFileSync(resolve(values["plans-output"]), `${JSON.stringify(allPlans, null, 2)}\n`);
      console.log(JSON.stringify(record));
    } finally { await db.close(); db = null; globalThis.gc?.(); }
  }
} catch (error) {
  console.error(JSON.stringify({ error: error.message, code: error.code, where: error.where }));
  process.exitCode = 1;
}
