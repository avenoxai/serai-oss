#!/usr/bin/env node
// Operations Layer v1 perf acceptance gate (ADR amendment v1.1 #11).
//
// Seeds a synthetic 100k-row dataset, runs a group-by + sum query through the `dataset_query`
// SECURITY DEFINER RPC N times, and reports p50/p95/max latency. Target: p95 < 1500ms on the dev
// box. If it fails, the documented escape hatch (generated columns / rollup cache) becomes a v1
// work item — measured, not assumed.
//
// Requires migration 20260706180000 applied and env: SUPABASE_URL (or NEXT_PUBLIC_SUPABASE_URL) +
// SUPABASE_SERVICE_ROLE_KEY. Run: `node --env-file=.env scripts/ops-dataset-query-perf.mjs`.
import { randomUUID } from "node:crypto";
import { createClient } from "@supabase/supabase-js";

const url = process.env.SUPABASE_URL ?? process.env.NEXT_PUBLIC_SUPABASE_URL;
const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
if (!url || !key) {
  console.error("Missing SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY — cannot run the perf gate.");
  process.exit(2);
}

const ROW_COUNT = Number(process.env.OPS_PERF_ROWS ?? 100_000);
const ITERATIONS = Number(process.env.OPS_PERF_ITERATIONS ?? 20);
const P95_TARGET_MS = Number(process.env.OPS_PERF_P95_MS ?? 1500);
const CHANNELS = ["x", "email", "farcaster", "telegram", "youtube"];

const client = createClient(url, key, { auth: { persistSession: false, autoRefreshToken: false } });

function percentile(sorted, p) {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1);
  return sorted[idx];
}

async function main() {
  const ownerRes = await client.auth.admin.createUser({ email: `ops-perf-${randomUUID()}@example.com`, email_confirm: true });
  if (ownerRes.error) throw new Error(`createUser: ${ownerRes.error.message}`);
  const ownerId = ownerRes.data.user.id;
  const workspaceId = randomUUID();
  const projectId = randomUUID();
  const datasetId = randomUUID();
  const ingestId = randomUUID();

  const cleanup = async () => {
    await client.from("workspaces").delete().eq("id", workspaceId).then(() => {}, () => {});
    await client.auth.admin.deleteUser(ownerId).then(() => {}, () => {});
  };

  try {
    await client.from("workspaces").insert({ id: workspaceId, owner_id: ownerId, slug: `ops-perf-${workspaceId.slice(0, 8)}`, name: "ops-perf" }).throwOnError();
    await client.from("projects").insert({ id: projectId, workspace_id: workspaceId, owner_id: ownerId, slug: "perf", name: "perf" }).throwOnError();
    await client.from("datasets").insert({
      id: datasetId, workspace_id: workspaceId, project_id: projectId, owner_id: ownerId, scope: "project",
      name: "perf", slug: "perf", row_schema: { type: "object", properties: { impressions: { type: "integer" } }, required: ["impressions"] }, dims: ["channel"]
    }).throwOnError();
    await client.from("dataset_ingests").insert({
      id: ingestId, dataset_id: datasetId, workspace_id: workspaceId, project_id: projectId, scope: "project",
      status: "succeeded", row_count: ROW_COUNT, actor_id: ownerId
    }).throwOnError();

    console.log(`Seeding ${ROW_COUNT} rows…`);
    const base = Date.parse("2026-01-01T00:00:00.000Z");
    const CHUNK = 5000;
    for (let i = 0; i < ROW_COUNT; i += CHUNK) {
      const rows = [];
      for (let j = i; j < Math.min(i + CHUNK, ROW_COUNT); j += 1) {
        rows.push({
          id: randomUUID(), dataset_id: datasetId, ingest_id: ingestId, workspace_id: workspaceId, project_id: projectId, scope: "project",
          observed_at: new Date(base + j * 60_000).toISOString(),
          dims: { channel: CHANNELS[j % CHANNELS.length] },
          values: { impressions: (j % 1000) + 1 }
        });
      }
      await client.from("dataset_rows").insert(rows).throwOnError();
    }

    const request = { where: [{ field: "observed_at", op: "gte", value: "2026-01-01T00:00:00.000Z" }], groupBy: ["dims.channel"], aggregates: [{ fn: "sum", field: "values.impressions", as: "imp" }, { fn: "count" }], orderBy: [{ field: "imp", dir: "desc" }] };
    const timings = [];
    for (let n = 0; n < ITERATIONS; n += 1) {
      const started = performance.now();
      const { error } = await client.rpc("dataset_query", { p_dataset_id: datasetId, p_workspace_id: workspaceId, p_project_id: projectId, p_query: request });
      if (error) throw new Error(`dataset_query: ${error.message}`);
      timings.push(performance.now() - started);
    }
    timings.sort((a, b) => a - b);
    const p50 = percentile(timings, 50);
    const p95 = percentile(timings, 95);
    console.log(`dataset_query over ${ROW_COUNT} rows × ${ITERATIONS} runs: p50=${p50.toFixed(1)}ms p95=${p95.toFixed(1)}ms max=${timings[timings.length - 1].toFixed(1)}ms`);
    console.log("Tip: run `explain analyze select * from dataset_query(...)` in a SQL console for the plan.");
    if (p95 >= P95_TARGET_MS) {
      console.error(`FAIL: p95 ${p95.toFixed(1)}ms >= target ${P95_TARGET_MS}ms — escalate to generated columns / rollup cache (v1).`);
      process.exitCode = 1;
    } else {
      console.log(`PASS: p95 under ${P95_TARGET_MS}ms.`);
    }
  } finally {
    await cleanup();
  }
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
