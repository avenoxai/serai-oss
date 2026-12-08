import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { appendOutboxRecord, createReceipt, loadMirrorSnapshot, readOutboxRecords, SupabaseHubStore } from "@serai/core";
import { runSyncCycleForScopes } from "../src/sync-daemon.js";
import { createBudgetStore, DB_FIXTURE_KEY, DB_FIXTURE_URL, DB_NOW, DB_SCOPE, pinDbBudgetEnv } from "../../../packages/core/test/helpers/db-request-recorder.js";

let restore: () => void;
let cacheDir: string;
beforeEach(() => {
  restore = pinDbBudgetEnv("schema-v2-off");
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date(DB_NOW));
  cacheDir = mkdtempSync(join(tmpdir(), "delta-mirror-"));
});
afterEach(() => { vi.useRealTimers(); restore(); rmSync(cacheDir, { recursive: true, force: true }); });

it("daemon publication and a new CLI store seeded from that mirror retain the reconciliation clock", async () => {
  const rows = Array.from({ length: 100 }, (_, i) => ({
    id: `metric-${i}`, workspace_id: DB_SCOPE.workspaceId, project_id: DB_SCOPE.projectId,
    occurred_at: new Date(Date.parse(DB_NOW) - i * 11 * 60_000).toISOString(),
    created_at: DB_NOW, receipt_ids: [], metadata: {}, event_kind: "used", evidence_class: "direct", source_kind: "tool", polarity: "positive", confidence: 1
  }));
  const f = createBudgetStore((request, url) => {
    if (request.table !== "skill_attribution_events") return undefined;
    const lower = url.searchParams.get("occurred_at")?.slice(4);
    const result = lower ? rows.filter((row) => row.occurred_at >= lower) : rows;
    return { body: result, headers: { "content-range": `0-${result.length - 1}/${result.length}` } };
  });
  const scopes = [{ ...DB_SCOPE, cacheDir }];
  const first = await runSyncCycleForScopes(f.store, scopes);
  expect(first.errors).toEqual([]);
  expect(f.requests.filter((r) => r.table === "skill_attribution_events").map((r) => r.rows)).toEqual([100]);
  f.reset();
  vi.setSystemTime(Date.parse(DB_NOW) + 2 * 60_000);
  const next = await runSyncCycleForScopes(f.store, scopes);
  expect(next.errors).toEqual([]);
  expect(f.requests.filter((r) => r.table === "skill_attribution_events").map((r) => r.rows)).toEqual([1]);
  const mirror = loadMirrorSnapshot(cacheDir);
  expect(mirror?.dataset.skillAttributionEvents).toHaveLength(100);
  const reloaded = new SupabaseHubStore(mirror!.dataset, { url: DB_FIXTURE_URL, serviceRoleKey: DB_FIXTURE_KEY, client: f.client });
  f.reset();
  vi.setSystemTime(Date.parse(DB_NOW) + 4 * 60_000);
  await reloaded.refresh(DB_SCOPE, { sections: ["skillUsage"] });
  expect(f.requests.filter((r) => r.table === "skill_attribution_events").map((r) => r.rows)).toEqual([1]);
  expect(reloaded.snapshot().skillAttributionEvents).toEqual(mirror!.dataset.skillAttributionEvents);
  f.reset();
  vi.setSystemTime(Date.parse(DB_NOW) + 30 * 60_000);
  await reloaded.refresh(DB_SCOPE, { sections: ["skillUsage"] });
  const reconciled = f.requests.filter((r) => r.table === "skill_attribution_events");
  expect(reconciled.map((r) => r.rows)).toEqual([100]);
  expect(reconciled[0]!.filters.some(([key]) => key === "occurred_at")).toBe(false);
});

// The daemon must publish only the DB refresh result, even after an earlier push left
// an optimistic row in its long-lived store. Each facet needs independent provenance.
describe.each([
  { table: "tool_call_receipts", collection: "receipts", column: "started_at" },
  { table: "skill_attribution_events", collection: "skillAttributionEvents", column: "occurred_at" },
  { table: "war_room_events", collection: "warRoomEvents", column: "occurred_at" }
] as const)("$table mirror publication", (def) => {
  it("never publishes an unflushed local row as durable, including after a process restart", async () => {
    const durable = {
      id: "10000000-0000-4000-8000-000000000050", workspace_id: DB_SCOPE.workspaceId,
      project_id: DB_SCOPE.projectId, scope: "project", started_at: DB_NOW, occurred_at: DB_NOW,
      created_at: DB_NOW, sequence: 1, receipt_ids: [], metadata: {}, safe_payload: {}
    };
    const f = createBudgetStore((request) => request.table === def.table
      ? { body: [durable], headers: { "content-range": "0-0/1" } } : undefined);
    const scopes = [{ ...DB_SCOPE, cacheDir }];
    expect((await runSyncCycleForScopes(f.store, scopes)).errors).toEqual([]);
    for (const restart of [false, true]) {
      const store = restart
        ? new SupabaseHubStore(loadMirrorSnapshot(cacheDir)!.dataset, { url: DB_FIXTURE_URL, serviceRoleKey: DB_FIXTURE_KEY, client: f.client })
        : f.store;
      const rows = store.snapshot()[def.collection] as { id: string }[];
      rows.push({ ...rows[0]!, id: "local-never-flushed" });
      f.reset();
      expect((await runSyncCycleForScopes(store, scopes)).errors).toEqual([]);
      expect(f.requests.filter((r) => r.table === def.table)[0]!.filters).toContainEqual([def.column, "gte.2026-09-27T23:50:00.000Z"]);
      expect(loadMirrorSnapshot(cacheDir)!.dataset[def.collection].map((r) => r.id)).toEqual([durable.id]);
    }
  });
});

it("keeps a failed receipt pending in the outbox while publishing only its DB window", async () => {
  const durableId = "10000000-0000-4000-8000-000000000050";
  const f = createBudgetStore((request, url) => {
    if (request.method !== "GET") return { status: 400, body: { code: "XX000", message: "fixture write interrupted" } };
    if (request.table !== "tool_call_receipts") return undefined;
    if (url.searchParams.has("actor_id") || url.searchParams.has("id")) return { body: [] };
    return { body: [{ id: durableId, workspace_id: DB_SCOPE.workspaceId, project_id: DB_SCOPE.projectId, started_at: DB_NOW, metadata: {} }], headers: { "content-range": "0-0/1" } };
  });
  const scopes = [{ ...DB_SCOPE, cacheDir }];
  expect((await runSyncCycleForScopes(f.store, scopes)).errors).toEqual([]);
  const receipt = createReceipt({
    id: "10000000-0000-4000-8000-000000000051", ...DB_SCOPE,
    actorId: "10000000-0000-4000-8000-000000000004", toolName: "fixture.pending",
    riskLevel: "read", status: "executed", input: {}, idempotencyKey: "pending-delta"
  });
  appendOutboxRecord(cacheDir, "appendReceipt", [receipt]);
  for (let attempt = 0; attempt < 2; attempt += 1) {
    f.reset();
    const cycle = await runSyncCycleForScopes(f.store, scopes);
    expect(cycle.results[0]!.drained).toMatchObject({ deferred: true, pushed: 0 });
    expect(cycle.results[0]!.persisted).toBe(true);
    expect(readOutboxRecords(cacheDir)).toHaveLength(1);
    expect(f.requests.some((r) => r.method === "POST")).toBe(true);
    expect(f.requests.some((r) => r.filters.some(([key, value]) => key === "started_at" && value.startsWith("gte.")))).toBe(true);
    expect(loadMirrorSnapshot(cacheDir)!.dataset.receipts.map((r) => r.id)).toEqual([durableId]);
  }
});
