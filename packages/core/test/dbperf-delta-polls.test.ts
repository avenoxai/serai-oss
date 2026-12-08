import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createReceipt } from "../src/receipt.js";
import { ReceiptDurabilityUnconfirmedError } from "../src/tool-router/idempotency.js";
import type { DbResponder } from "./helpers/db-request-recorder.js";
import { createSupabaseStoreContext } from "../src/supabase/context.js";
import { SupabaseHubStore } from "../src/supabase-store.js";
import { mapMetricSnapshotRow } from "../src/supabase/repositories/metric-snapshots.js";
import { getDatasetHydrationDiagnostics } from "../src/store/hydration.js";
import { HISTORY_WINDOW_RECONCILE_MS } from "../src/supabase/refresh.js";
import { createBudgetStore, DB_FIXTURE_KEY, DB_FIXTURE_URL, DB_NOW, DB_SCOPE, pinDbBudgetEnv } from "./helpers/db-request-recorder.js";

const now = Date.parse(DB_NOW);
const minute = 60_000;
const otherProject = "10000000-0000-4000-8000-000000000099";
type Row = Record<string, unknown> & { id: string };
const definitions = [
  { table: "tool_call_receipts", collection: "receipts", section: "receipts", column: "started_at" },
  { table: "skill_attribution_events", collection: "skillAttributionEvents", section: "skillUsage", column: "occurred_at" },
  { table: "war_room_events", collection: "warRoomEvents", section: "executionEvents", column: "occurred_at" }
] as const;
function row(id: string, at: number, sequence = 1): Row {
  return {
    id, workspace_id: DB_SCOPE.workspaceId, project_id: DB_SCOPE.projectId, scope: "project",
    created_at: new Date(at).toISOString(), started_at: new Date(at).toISOString(),
    occurred_at: new Date(at).toISOString(), recorded_at: new Date(at - 60 * minute).toISOString(),
    sequence, metric_key: "fixture.count", dims: {}, value: 1, window: "point", source: "manual",
    status: "executed", risk: "read", tool_name: "fixture.read", metadata: {}, safe_summary: {},
    receipt_ids: [], safe_payload: {}, event_kind: "used", event_type: "fixture", surface: "codex"
  };
}
function fixture(def: typeof definitions[number], initial: Row[], respond?: DbResponder) {
  let rows = initial;
  let deltaMode: "ok" | "fail" | "partial" | "schema" | "missing-count" = "ok";
  const harness = createBudgetStore((request, url) => {
    const reply = respond?.(request, url);
    if (reply) return reply;
    if (request.table === "workspaces") return { body: [{ id: url.searchParams.get("id")?.slice(3) ?? DB_SCOPE.workspaceId, owner_id: "fixture-owner", slug: "fixture", name: "Fixture", settings: {} }] };
    if (request.table === "projects") return { body: [{ id: url.searchParams.get("id")?.slice(3) ?? DB_SCOPE.projectId, workspace_id: DB_SCOPE.workspaceId, owner_id: "fixture-owner", slug: "fixture", name: "Fixture" }] };
    if (request.table !== def.table) return undefined;
    const delta = url.searchParams.get(def.column)?.startsWith("gte.");
    if (delta && deltaMode === "fail") return { status: 400, body: { code: "XX000", message: "fixture delta failed" } };
    if (delta && deltaMode === "schema") return { status: 400, body: { code: "42703", message: "column fixture does not exist" } };
    const workspace = url.searchParams.get("workspace_id")?.slice(3);
    const project = url.searchParams.getAll("or").join(",").match(/project_id.eq.([\w-]+)/)?.[1];
    let result = rows.filter((r) => r.workspace_id === workspace && (!project || r.project_id === null || r.project_id === project));
    if (delta) result = result.filter((r) => String(r[def.column]) >= url.searchParams.get(def.column)!.slice(4));
    const seek = url.searchParams.getAll("or").join(",").match(new RegExp(`${def.column}\\.lt\\.([^,]+),and\\(${def.column}\\.eq\\.[^,]+,id\\.lt\\.([^)]*)`));
    if (seek) result = result.filter((r) => String(r[def.column]) < seek[1]! || (r[def.column] === seek[1] && r.id < seek[2]!));
    const orders = url.searchParams.get("order")!.split(",");
    result.sort((a, b) => {
      for (const order of orders) {
        const [key, direction] = order.split(".");
        if (a[key!] !== b[key!]) return (a[key!]! < b[key!]! ? -1 : 1) * (direction === "desc" ? -1 : 1);
      }
      return 0;
    });
    const total = result.length;
    result = result.slice(0, delta && deltaMode === "partial" ? 1 : Number(url.searchParams.get("limit")));
    return { body: result, headers: { "content-range": `${result.length ? `0-${result.length - 1}` : "*"}/${deltaMode === "missing-count" && delta ? "*" : total}` } };
  });
  const poll = (projectId = DB_SCOPE.projectId, store = harness.store) => store.refresh({ ...DB_SCOPE, projectId }, { sections: [def.section], quietDegrade: true });
  return { ...harness, poll, rows: () => rows, replace: (next: Row[]) => { rows = next; }, mode: (next: typeof deltaMode) => { deltaMode = next; }, reads: () => harness.requests.filter((r) => r.table === def.table), ids: () => (harness.store.snapshot()[def.collection] as { id: string }[]).map((r) => r.id) };
}
let restore: () => void;
beforeEach(() => { restore = pinDbBudgetEnv("schema-v2-off"); vi.useFakeTimers({ toFake: ["Date"] }); vi.setSystemTime(now); });
afterEach(() => { vi.useRealTimers(); vi.unstubAllEnvs(); restore(); });

describe.each(definitions)("$table delta window", (def) => {
  it("transfers only the overlap on a quiet poll, preserving the full window", async () => {
    const f = fixture(def, Array.from({ length: 120 }, (_, i) => row(`row-${String(i).padStart(4, "0")}`, now - i * 11 * minute, 120 - i)));
    await f.poll();
    expect(f.reads().reduce((n, r) => n + r.rows, 0)).toBe(120);
    const initial = f.ids();
    f.reset();
    vi.setSystemTime(now + 2 * minute);
    await f.poll();
    expect(f.reads()).toHaveLength(1);
    expect(f.reads()[0]!.rows).toBe(1);
    expect(f.reads()[0]!.filters).toContainEqual([def.column, `gte.${new Date(now - 10 * minute).toISOString()}`]);
    expect(f.ids()).toEqual(initial);
    expect(getDatasetHydrationDiagnostics(f.store.snapshot())?.generatedAt).toBe(new Date(now + 2 * minute).toISOString());
  });

  it("delta-polls an old quiet window while its full reconciliation is recent", async () => {
    const f = fixture(def, [row("quiet", now - 24 * 60 * minute)]);
    await f.poll(); f.reset();
    vi.setSystemTime(now + 2 * minute);
    await f.poll();
    expect(f.reads()).toHaveLength(1);
    expect(f.reads()[0]!.filters).toContainEqual([def.column, `gte.${new Date(now - (24 * 60 + 10) * minute).toISOString()}`]);
    expect(f.ids()).toEqual(["quiet"]);
  });

  it("drops optimistic rows and derives the cursor only from the previous DB window", async () => {
    const f = fixture(def, [row("durable", now - 20 * minute)]);
    await f.poll();
    const rows = f.store.snapshot()[def.collection] as { id: string }[];
    rows.push({ ...rows[0]!, id: "never-persisted", startedAt: DB_NOW, occurredAt: DB_NOW } as typeof rows[number]);
    f.replace([...f.rows(), row("late-durable", now - 25 * minute, 2)]);
    f.reset(); await f.poll();
    expect(f.ids().sort()).toEqual(["durable", "late-durable"]);
    expect(f.reads()[0]!.filters).toContainEqual([def.column, `gte.${new Date(now - 30 * minute).toISOString()}`]);
  });

  it("does not retain a failed append or suppress its retry", async () => {
    const id = "10000000-0000-4000-8000-000000000050";
    const actorId = "10000000-0000-4000-8000-000000000004";
    let failing = true;
    let receipt: ReturnType<typeof createReceipt>;
    const f = fixture(def, [row("durable", now)], (request, url) => {
      if (request.method !== "GET") {
        if (failing) return { status: 400, body: { code: "23514", message: "fixture rejected write" } };
        if (request.rpc) {
          const body: Record<string, unknown> = Object.fromEntries(Object.entries(receipt).map(([key, value]) => [key.replace(/[A-Z]/g, (c) => `_${c.toLowerCase()}`), value]));
          return { body: { ...body, risk: receipt.riskLevel, metadata: receipt.metadata ?? {}, previous_receipt_hash: receipt.previousReceiptHash ?? null, owner_id: "fixture-owner", scope: "project", session_id: null, approval_id: null, output_hash: receipt.outputHash ?? null, request_hash: receipt.requestHash ?? null, completed_at: receipt.completedAt ?? null, safe_summary: receipt.safeSummary ?? null } };
        }
        return { body: [{ id, workspace_id: DB_SCOPE.workspaceId, project_id: DB_SCOPE.projectId, sequence: 2 }] };
      }
      if (request.table === "tool_call_receipts" && (url.searchParams.has("actor_id") || url.searchParams.has("id"))) return { body: [] };
      return undefined;
    });
    await f.poll();
    const receiptInput = createReceipt({ id, ...DB_SCOPE, actorId, toolName: "fixture.read", riskLevel: "read", status: "executed", input: {}, idempotencyKey: "failed-delta" });
    const event = { ...f.store.snapshot()[def.collection][0]!, id, sourceHash: "failed-delta", skillId: id };
    const append = () => {
      if (def.table === "tool_call_receipts") receipt = f.store.appendReceipt(receiptInput);
      else if (def.table === "war_room_events") f.store.appendWarRoomEvent(event as Parameters<typeof f.store.appendWarRoomEvent>[0]);
      else f.store.appendSkillAttributionEvent(event as Parameters<typeof f.store.appendSkillAttributionEvent>[0]);
    };
    append();
    // War-room writes are nonfatal, but still fail physically and stay optimistic locally.
    await f.store.flush().catch(() => undefined);
    expect(f.requests.some((r) => r.method === "POST" && r.status === 400)).toBe(true);
    expect(f.ids()).toContain(id);
    await f.poll();
    expect(f.ids()).not.toContain(id);
    f.reset();
    append();
    if (def.table === "tool_call_receipts") {
      await expect(f.store.ensureReceiptLoadedByIdempotencyKey({ ...DB_SCOPE, actorId, idempotencyKey: "failed-delta" })).rejects.toBeInstanceOf(ReceiptDurabilityUnconfirmedError);
      // Settle the deliberately failed retry before retrying successfully.
      await f.store.flush().catch(() => undefined);
      await f.poll(); f.reset();
    } else { await f.store.flush().catch(() => undefined); await f.poll(); }
    failing = false;
    f.reset(); append(); await f.store.flush();
    expect(f.requests.filter((r) => r.method === "POST")).toHaveLength(1);
    expect(f.requests.find((r) => r.method === "POST")!.status).toBe(200);
    if (def.table === "tool_call_receipts") {
      f.reset();
      await expect(f.store.ensureReceiptLoadedByIdempotencyKey({ ...DB_SCOPE, actorId, idempotencyKey: "failed-delta" })).resolves.toMatchObject({ id });
      expect(f.requests).toHaveLength(0);
    }
  });

  it("keeps a cancelled drain pending through a delta, then writes and confirms it exactly once", async () => {
    const id = "10000000-0000-4000-8000-000000000060";
    const actorId = "10000000-0000-4000-8000-000000000004";
    let receipt: ReturnType<typeof createReceipt>;
    const f = fixture(def, [row("durable", now)], (request, url) => {
      if (request.method === "POST") {
        const persisted: Row = request.rpc ? {
          ...Object.fromEntries(Object.entries(receipt).map(([key, value]) => [key.replace(/[A-Z]/g, (c) => `_${c.toLowerCase()}`), value])),
          id: receipt.id, risk: receipt.riskLevel, metadata: receipt.metadata ?? {}, owner_id: "fixture-owner", scope: "project",
          previous_receipt_hash: receipt.previousReceiptHash ?? null, session_id: null, approval_id: null,
          output_hash: receipt.outputHash ?? null, request_hash: receipt.requestHash ?? null,
          completed_at: receipt.completedAt ?? null, safe_summary: receipt.safeSummary ?? null
        } : row(id, now, 2);
        f.replace([...f.rows(), persisted]);
        return { body: request.rpc ? persisted : [persisted] };
      }
      if (request.table === "tool_call_receipts" && (url.searchParams.has("actor_id") || url.searchParams.has("id"))) {
        return { body: f.rows().filter((r) => r.id === id) };
      }
      return undefined;
    });
    await f.poll();
    f.reset();
    const controller = new AbortController();
    controller.abort(new Error("push budget expired"));
    f.store.beginWriteDrain(controller.signal);
    if (def.table === "tool_call_receipts") {
      receipt = f.store.appendReceipt(createReceipt({ id, ...DB_SCOPE, actorId,
        toolName: "fixture.cancelled", riskLevel: "read", status: "executed", input: {}, idempotencyKey: "cancelled-delta" }));
    } else {
      const event = { ...f.store.snapshot()[def.collection][0]!, id, sourceHash: "cancelled-delta", skillId: id };
      if (def.table === "war_room_events") f.store.appendWarRoomEvent(event as Parameters<typeof f.store.appendWarRoomEvent>[0]);
      else f.store.appendSkillAttributionEvent(event as Parameters<typeof f.store.appendSkillAttributionEvent>[0]);
    }
    await expect(f.store.flush({ signal: controller.signal })).rejects.toThrow("push budget expired");
    expect(f.store.drainStatus().pending).toBe(1);
    expect(f.requests).toHaveLength(0);
    expect(f.ids()).toContain(id);

    // refresh() flushes first. Prepare/commit is the public read-only seam for a poll
    // while the abandoned drain still owns its queued write (no mocked store methods).
    const pollWithoutDrain = async () => f.store.commitRefresh(await f.store.prepareRefresh(DB_SCOPE, { sections: [def.section] }));
    const confirmedIds = () => (f.store.snapshot() as unknown as {
      windowRefreshMetadata: { tables: Record<string, { dbRowIds: string[] }> }
    }).windowRefreshMetadata.tables[def.table]!.dbRowIds;
    const ctx = createSupabaseStoreContext(f.store);
    await pollWithoutDrain();
    expect(f.reads()).toHaveLength(1);
    expect(f.reads()[0]!.filters.some(([key, value]) => key === def.column && value.startsWith("gte."))).toBe(true);
    expect(f.ids()).not.toContain(id);
    expect(confirmedIds()).toEqual(["durable"]);
    expect(ctx.persistedReceiptIds.has(id)).toBe(false);
    expect(f.store.drainStatus().pending).toBe(1);
    expect(f.requests.filter((r) => r.method === "POST")).toHaveLength(0);

    f.reset();
    f.store.beginWriteDrain();
    await f.store.flush();
    expect(f.store.drainStatus().pending).toBe(0);
    expect(f.requests.filter((r) => r.method === "POST")).toHaveLength(1);
    expect(f.rows().filter((r) => r.id === id)).toHaveLength(1);
    // A successful write alone still does not make this a member of the last DB-read window.
    expect(confirmedIds()).not.toContain(id);
    f.reset();
    await pollWithoutDrain();
    expect(f.reads()).toHaveLength(1);
    expect(f.reads()[0]!.filters.some(([key, value]) => key === def.column && value.startsWith("gte."))).toBe(true);
    expect(f.ids()).toContain(id);
    expect(confirmedIds()).toContain(id);
    if (def.table === "tool_call_receipts") expect(ctx.persistedReceiptIds.has(id)).toBe(true);
    await f.store.flush();
    expect(f.requests.filter((r) => r.method === "POST")).toHaveLength(0);
  });

  it("reconciles when a confirmed cached row is missing", async () => {
    const f = fixture(def, [row("newest", now, 2), row("older", now - 20 * minute)]);
    await f.poll();
    f.store.snapshot()[def.collection].pop();
    f.reset(); await f.poll();
    expect(f.reads()[0]!.filters.some(([key]) => key === def.column)).toBe(false);
    expect(f.ids().sort()).toEqual(["newest", "older"]);
  });

  it("does a full read for a legacy snapshot without DB provenance", async () => {
    const f = fixture(def, [row("durable", now)]);
    await f.poll();
    const seed = structuredClone(f.store.snapshot());
    Object.assign(seed, { windowRefreshMetadata: { version: 1, scopeKey: `${DB_SCOPE.workspaceId}|${DB_SCOPE.projectId}`, tables: { [def.table]: { fullReadAt: now, window: def.table === "tool_call_receipts" ? 2000 : 1000 } } } });
    const store = new SupabaseHubStore(seed, { url: DB_FIXTURE_URL, serviceRoleKey: DB_FIXTURE_KEY, client: f.client });
    f.reset(); await f.poll(DB_SCOPE.projectId, store);
    expect(f.reads()[0]!.filters.some(([key]) => key === def.column)).toBe(false);
  });

  it("matches full reads across ties and skew, then reconciles late rows and deletion", async () => {
    const f = fixture(def, [row("initial", now, 10), row("older", now - 25 * minute, 1)]);
    await f.poll();
    for (const inserted of [row("tie-a", now, 11), row("tie-z", now, 12), row("skew", now - 9 * minute, 13)]) {
      f.replace([...f.rows(), inserted]);
      await f.poll();
      const oracle = fixture(def, f.rows());
      await oracle.poll();
      expect(f.store.snapshot()[def.collection]).toEqual(oracle.store.snapshot()[def.collection]);
    }
    f.replace([...f.rows().filter((r) => r.id !== "older"), row("very-late", now - 20 * minute, 14)]);
    await f.poll();
    expect(f.ids()).not.toContain("very-late");
    expect(f.ids()).toContain("older");
    vi.setSystemTime(now + HISTORY_WINDOW_RECONCILE_MS);
    await f.poll();
    const oracle = fixture(def, f.rows());
    await oracle.poll();
    expect(f.store.snapshot()[def.collection]).toEqual(oracle.store.snapshot()[def.collection]);
  });

  it("starts with a full read after a project scope switch and when switching back", async () => {
    const f = fixture(def, [row("a", now), { ...row("b", now), project_id: otherProject }, { ...row("global", now), project_id: null, scope: "global" }, { ...row("foreign", now), workspace_id: "foreign" }]);
    await f.poll();
    for (const project of [otherProject, DB_SCOPE.projectId]) {
      f.reset();
      await f.poll(project);
      expect(f.reads()[0]!.filters.some(([key]) => key === def.column)).toBe(false);
      expect(f.ids().sort()).toEqual([project === otherProject ? "b" : "a", "global"].sort());
    }
  });

  it("does not publish failed delta rows or advance freshness", async () => {
    const f = fixture(def, [row("initial", now)]);
    f.store.setFreshnessPolicy({ ttlMs: minute, alwaysFresh: [] });
    await f.poll();
    const before = structuredClone(f.store.snapshot());
    vi.setSystemTime(now + minute);
    f.mode("fail");
    await expect(f.poll()).rejects.toThrow(/fixture delta failed/);
    expect(f.store.snapshot()).toEqual(before);
    expect(getDatasetHydrationDiagnostics(f.store.snapshot())?.degraded).toBe(true);
    f.reset(); f.mode("ok");
    vi.setSystemTime(now + minute + 1);
    await f.poll();
    expect(f.reads()).toHaveLength(1);
    f.reset();
    vi.setSystemTime(now + minute + 2);
    await f.poll();
    expect(f.reads()).toHaveLength(0);
  });

  it.each(["partial", "schema", "missing-count"] as const)("falls back to a full read for %s delta evidence", async (mode) => {
    const f = fixture(def, [row("initial", now)]);
    await f.poll();
    f.replace([...f.rows(), row("new", now + minute, 2)]);
    f.reset(); f.mode(mode);
    await f.poll();
    expect(f.reads()).toHaveLength(2);
    expect(f.reads()[1]!.filters.some(([key]) => key === def.column)).toBe(false);
    expect(f.ids()).toContain("new");
  });

  it("uses a full read without snapshot metadata or with an expired reconciliation", async () => {
    const f = fixture(def, [row("old", now - HISTORY_WINDOW_RECONCILE_MS)]);
    await f.poll(); f.reset();
    vi.setSystemTime(now + HISTORY_WINDOW_RECONCILE_MS);
    await f.poll();
    expect(f.reads()[0]!.filters.some(([key]) => key === def.column)).toBe(false);
    const seed = structuredClone(f.store.snapshot()) as ReturnType<typeof f.store.snapshot> & { windowRefreshMetadata?: unknown };
    delete seed.windowRefreshMetadata;
    const fresh = new SupabaseHubStore(seed, { url: DB_FIXTURE_URL, serviceRoleKey: DB_FIXTURE_KEY, client: f.client });
    f.reset(); await f.poll(DB_SCOPE.projectId, fresh);
    expect(f.reads()[0]!.filters.some(([key]) => key === def.column)).toBe(false);
  });
});

it("trims a tied timestamp window deterministically and respects a changed window size", async () => {
  vi.stubEnv("SERAI_REFRESH_ROW_WINDOW", "3");
  const f = fixture(definitions[1], [row("a", now), row("b", now), row("c", now)]);
  await f.poll();
  f.replace([...f.rows(), row("d", now)]);
  await f.poll();
  expect(f.ids()).toEqual(["d", "c", "b"]);
  vi.stubEnv("SERAI_REFRESH_ROW_WINDOW", "4");
  f.reset(); await f.poll();
  expect(f.reads()[0]!.filters.some(([key]) => key === "occurred_at")).toBe(false);
  expect(f.ids()).toEqual(["d", "c", "b", "a"]);
});

it("reduces a paged receipt window from two physical reads and 1,200 rows to one read and one row", async () => {
  const f = fixture(definitions[0], Array.from({ length: 1200 }, (_, i) => row(`receipt-${String(i).padStart(4, "0")}`, now - i * 11 * minute)));
  await f.poll();
  expect(f.reads()).toHaveLength(2);
  expect(f.reads().reduce((sum, r) => sum + r.rows, 0)).toBe(1200);
  const initial = f.ids();
  f.reset(); await f.poll();
  expect(f.reads()).toHaveLength(1);
  expect(f.reads()[0]!.rows).toBe(1);
  expect(f.ids()).toEqual(initial);
});

it("keeps mutable retrieval receipts and replaceable document chunks on full reads", async () => {
  let revision = 1;
  const f = createBudgetStore((request) => {
    if (request.table === "retrieval_receipts") return { body: [{ ...row("retrieval", now - 60 * minute), metadata: { revision } }] };
    if (request.table === "document_chunks") return { body: [{ ...row("chunk", now - 60 * minute), content: `revision-${revision}`, metadata: {} }] };
    return undefined;
  });
  const poll = () => f.store.refresh(DB_SCOPE, { sections: ["retrieval", "documents"] });
  await poll();
  revision = 2;
  f.reset(); await poll();
  expect(f.store.snapshot().retrievalReceipts[0]!.metadata).toEqual({ revision: 2 });
  expect(f.store.snapshot().documentChunks[0]!.content).toBe("revision-2");
  for (const read of f.requests.filter((r) => ["retrieval_receipts", "document_chunks"].includes(r.table))) {
    expect(read.filters.some(([key]) => key === "created_at")).toBe(false);
  }
});

it.each(["bad", "-1", "Infinity"])("uses the default overlap for invalid control %s", async (control) => {
  vi.stubEnv("SERAI_REFRESH_HISTORY_OVERLAP_MS", control);
  const f = fixture(definitions[1], [row("initial", now)]);
  await f.poll(); f.reset(); await f.poll();
  expect(f.reads()[0]!.filters).toContainEqual(["occurred_at", `gte.${new Date(now - 10 * minute).toISOString()}`]);
});

it("supports disabling deltas and changing the overlap with named controls", async () => {
  vi.stubEnv("SERAI_REFRESH_HISTORY_OVERLAP_MS", "60000");
  const f = fixture(definitions[1], [row("initial", now)]);
  await f.poll(); f.reset(); await f.poll();
  expect(f.reads()[0]!.filters).toContainEqual(["occurred_at", `gte.${new Date(now - minute).toISOString()}`]);
  vi.stubEnv("SERAI_REFRESH_HISTORY_RECONCILE_MS", "0");
  f.reset(); await f.poll();
  expect(f.reads()[0]!.filters.some(([key]) => key === "occurred_at")).toBe(false);
});

it("does not trust malformed snapshot metadata or timestamps", async () => {
  const f = fixture(definitions[1], [row("initial", now)]);
  await f.poll();
  const snapshot = f.store.snapshot() as ReturnType<typeof f.store.snapshot> & { windowRefreshMetadata?: unknown };
  snapshot.windowRefreshMetadata = { version: 1, scopeKey: "irrelevant", tables: null };
  f.reset(); await f.poll();
  expect(f.reads()[0]!.filters.some(([key]) => key === "occurred_at")).toBe(false);
  Object.assign(snapshot.skillAttributionEvents[0]!, { occurredAt: "invalid" });
  f.reset(); await f.poll();
  expect(f.reads()[0]!.filters.some(([key]) => key === "occurred_at")).toBe(false);
});

it("falls back after an empty window and keeps a scoped global row when deltas arrive", async () => {
  const f = fixture(definitions[1], []);
  await f.poll(); f.reset(); await f.poll();
  expect(f.reads()[0]!.filters.some(([key]) => key === "occurred_at")).toBe(false);
  f.replace([{ ...row("global", now), project_id: null, scope: "global" }]);
  await f.poll();
  f.replace([...f.rows(), row("new", now + minute), { ...row("foreign", now + minute), workspace_id: "foreign" }]);
  f.reset(); await f.poll();
  expect(f.ids()).toEqual(["new", "global"]);
  expect(f.reads()[0]!.filters).toContainEqual(["workspace_id", `eq.${DB_SCOPE.workspaceId}`]);
  expect(f.reads()[0]!.filters).toContainEqual(["or", `(project_id.is.null,project_id.eq.${DB_SCOPE.projectId})`]);
});

it("drops the cursor across workspaces, including when returning to the old workspace", async () => {
  const f = fixture(definitions[1], [row("old-scope", now), { ...row("new-scope", now), workspace_id: otherProject, project_id: null, scope: "global" }]);
  await f.poll(); f.reset();
  await f.store.refresh({ workspaceId: otherProject }, { sections: ["skillUsage"] });
  expect(f.ids()).toEqual(["new-scope"]);
  expect(f.reads()[0]!.filters.some(([key]) => key === "occurred_at")).toBe(false);
  f.reset(); await f.poll();
  expect(f.ids()).toEqual(["old-scope"]);
  expect(f.reads()[0]!.filters.some(([key]) => key === "occurred_at")).toBe(false);
});


it("preserves metric creation-time windows and immutable replay without adding cache fields", async () => {
  const raw = row("metric", now);
  const f = createBudgetStore((request) => request.table === "metric_snapshots" ? { body: [raw] } : undefined);
  await f.store.refresh(DB_SCOPE, { sections: ["metrics"] });
  const original = mapMetricSnapshotRow(raw);
  expect(f.store.snapshot().metricSnapshots).toEqual([original]);
  expect(() => f.store.appendMetricSnapshot(original)).not.toThrow();
  f.reset();
  await f.store.refresh(DB_SCOPE, { sections: ["metrics"] });
  const reads = f.requests.filter((r) => r.table === "metric_snapshots");
  expect(reads).toHaveLength(1);
  expect(reads[0]!.filters.some(([key]) => key === "created_at")).toBe(false);
});
