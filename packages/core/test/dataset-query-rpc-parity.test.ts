import { describe, expect, it } from "vitest";
import { createEmptyDataset } from "../src/store.js";
import { evaluateDatasetQuery, resolveDataset } from "../src/datasets.js";
import { SupabaseHubStore } from "../src/supabase-store.js";
import type { DatasetQueryRequest } from "../src/types.js";
import {
  createIsolatedLiveScope,
  createSupabaseTestClient,
  hasDisposableSupabaseEnv,
  type LiveSupabaseScope
} from "./helpers/live-supabase.js";

// TS-evaluator ↔ dataset_query RPC parity (ADR acceptance #1). Activates ONLY when a disposable
// live Supabase with migration 20260706180000 applied is configured; skips cleanly otherwise. The
// TS evaluator in datasets.ts is the semantics oracle; the RPC must match it byte-for-byte.
const describeSupabase = hasDisposableSupabaseEnv() ? describe : describe.skip;

function makeStore() {
  return new SupabaseHubStore(createEmptyDataset(), { client: createSupabaseTestClient() });
}

async function withLiveScope<T>(run: (scope: LiveSupabaseScope) => Promise<T>): Promise<T> {
  const scope = await createIsolatedLiveScope();
  try {
    return await run(scope);
  } finally {
    await scope.cleanup();
  }
}

const schema = { type: "object", properties: { impressions: { type: "integer" }, spend: { type: "number" } }, required: ["impressions"] };

describeSupabase("dataset_query RPC ↔ TS evaluator parity", () => {
  const queries: Array<{ label: string; request: DatasetQueryRequest }> = [
    { label: "plain select (order + truncation)", request: { dataset: "growth", limit: 3 } },
    { label: "filter + group + sum + count, order desc", request: { dataset: "growth", where: [{ field: "observed_at", op: "gte", value: "2026-06-01T00:00:00.000Z" }], groupBy: ["dims.channel"], aggregates: [{ fn: "sum", field: "values.impressions", as: "imp" }, { fn: "count" }], orderBy: [{ field: "imp", dir: "desc" }] } },
    { label: "avg/min/max single group", request: { dataset: "growth", where: [{ field: "dims.channel", op: "eq", value: "x" }], aggregates: [{ fn: "avg", field: "values.spend", as: "a" }, { fn: "min", field: "values.impressions", as: "mn" }, { fn: "max", field: "values.impressions", as: "mx" }] } },
    { label: "in filter + values range", request: { dataset: "growth", where: [{ field: "dims.channel", op: "in", value: ["x", "email"] }, { field: "values.impressions", op: "gte", value: 40 }] } },
    { label: "empty aggregate group", request: { dataset: "growth", where: [{ field: "dims.channel", op: "eq", value: "ghost" }], aggregates: [{ fn: "sum", field: "values.impressions", as: "s" }, { fn: "count" }] } }
  ];

  it("matches for every query shape", async () => {
    await withLiveScope(async (scope) => {
      const store = makeStore();
      const dataset = store.createDataset({ workspaceId: scope.workspaceId, projectId: scope.projectId, actorId: scope.actorId, name: "Growth", slug: "growth", rowSchema: schema, dims: ["channel"] }).record;
      store.ingestDatasetRows({
        workspaceId: scope.workspaceId, projectId: scope.projectId, actorId: scope.actorId, datasetRef: "growth",
        rows: [
          { observedAt: "2026-06-01T00:00:00.000Z", dims: { channel: "x" }, values: { impressions: 100, spend: 2 } },
          { observedAt: "2026-06-02T00:00:00.000Z", dims: { channel: "x" }, values: { impressions: 50, spend: 1 } },
          { observedAt: "2026-06-03T00:00:00.000Z", dims: { channel: "email" }, values: { impressions: 20, spend: 4 } },
          { observedAt: "2026-06-04T00:00:00.000Z", dims: { channel: "email" }, values: { impressions: 30, spend: 3 } }
        ]
      });
      // Drain the async write tail to Postgres before the RPC reads.
      await store.flush();

      const def = resolveDataset(store.snapshot(), { workspaceId: scope.workspaceId, projectId: scope.projectId, datasetRef: "growth" })!;
      const rows = store.snapshot().datasetRows.filter((r) => r.datasetId === dataset.id);

      for (const { label, request } of queries) {
        const rpc = await store.queryDataset({ workspaceId: scope.workspaceId, projectId: scope.projectId, request });
        const ts = evaluateDatasetQuery(def, rows, request);
        expect(rpc.mode, label).toBe(ts.mode);
        expect(rpc.truncated, label).toBe(ts.truncated);
        expect(rpc.returned, label).toBe(ts.returned);
        if (ts.mode === "aggregate") expect(rpc.groups, label).toEqual(ts.groups);
        if (ts.mode === "rows") expect(rpc.rows?.map((r) => r.id), label).toEqual(ts.rows?.map((r) => r.id));
      }
    });
  });
});
