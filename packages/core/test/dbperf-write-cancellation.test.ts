import { createHash } from "node:crypto";
import { createSkillForgeObservation } from "../src/skill-forge/evaluate.js";
import { createClient } from "@supabase/supabase-js";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setImmediate } from "node:timers/promises";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SupabaseHubStore } from "../src/supabase-store.js";
import { createSupabaseStoreContext } from "../src/supabase/context.js";
import { createEmptyDataset, InMemoryHubStore } from "../src/store.js";
import { appendOutboxRecord, drainOutbox, outboxPendingDepth, readOutboxRetryState, readSyncState } from "../src/store/mirror.js";
import { createReceipt } from "../src/receipt.js";
import { recomputeReceiptHash } from "../src/store/internal.js";
import { createDbRequestRecorder, DB_FIXTURE_KEY, DB_FIXTURE_URL, DB_NOW, DB_SCOPE } from "./helpers/db-request-recorder.js";

const actorId = "10000000-0000-4000-8000-000000000004";
const ownerId = "10000000-0000-4000-8000-000000000003";
const key = (id: number) => ({ id: `10000000-0000-4000-8000-${String(id).padStart(12, "0")}`, ownerId,
  label: "cancellation-test", keyHash: "FAKE_TEST_HASH", keyPreview: "FAKE", createdAt: DB_NOW });
const dirs: string[] = [];
beforeEach(() => { vi.useFakeTimers({ toFake: ["Date"] }); vi.setSystemTime(DB_NOW); });
afterEach(() => { vi.useRealTimers(); for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

function setup(fetch: typeof globalThis.fetch) {
  const client = createClient(DB_FIXTURE_URL, DB_FIXTURE_KEY, {
    auth: { persistSession: false, autoRefreshToken: false }, global: { fetch }
  });
  return new SupabaseHubStore(createEmptyDataset(), { url: DB_FIXTURE_URL, serviceRoleKey: DB_FIXTURE_KEY, client });
}

// Only the HTTP transport is simulated. The real client serializes requests, and the real
// store/repositories own queue ordering, reconciliation, receipt hashes and pending failures.
describe("drain-owned write cancellation", () => {
  it("sends nothing on pre-abort and retains every queued write until a later flush", async () => {
    const recorder = createDbRequestRecorder(() => ({ body: null }));
    const store = setup(recorder.fetch);
    const controller = new AbortController();
    controller.abort(new Error("push budget expired"));
    store.appendOwnerApiKey(key(10));
    store.appendOwnerApiKey(key(11));
    await expect(store.flush({ signal: controller.signal })).rejects.toThrow("push budget expired");
    expect(recorder.requests).toHaveLength(0);
    expect(store.drainStatus().pending).toBe(2);
    await store.flush();
    expect(recorder.requests).toHaveLength(2);
    expect(store.drainStatus().pending).toBe(0);
  });

  it("inherits the replay owner's cancellation in an internal no-options flush", async () => {
    const recorder = createDbRequestRecorder(() => ({ body: null }));
    const store = setup(recorder.fetch);
    const controller = new AbortController(); controller.abort(new Error("replay canceled"));
    await expect(store.runWithWriteDrain(controller.signal, async () => {
      store.appendOwnerApiKey(key(12));
      await store.flush();
    })).rejects.toThrow("replay canceled");
    expect(recorder.requests).toHaveLength(0);
    await store.flush();
    expect(recorder.requests).toHaveLength(1);
  });

  it("reconciles a committed unacknowledged receipt before its dependent and keeps the chain intact", async () => {
    const controller = new AbortController();
    const receipts = [0, 1].map((index) => createReceipt({ ...DB_SCOPE, actorId, toolName: `cancel_${index}`,
      riskLevel: "read", status: "executed", input: { index } }));
    const originals = structuredClone(receipts);
    const rows: Record<string, unknown>[] = [];
    let rpcBody: Record<string, unknown> = {};
    let first = true;
    let committed!: () => void;
    const firstCommitted = new Promise<void>((resolve) => { committed = resolve; });
    const recorder = createDbRequestRecorder((request, url) => {
      if (request.table === "agent_identities") return { body: { id: actorId, workspace_id: DB_SCOPE.workspaceId, surface: "codex" } };
      if (request.rpc) {
        const original = originals.find((r) => r.id === rpcBody.p_id)!;
        const signed = recomputeReceiptHash({ ...original, sequence: rows.length + 1,
          previousReceiptHash: rows.at(-1)?.receipt_hash as string | undefined });
        const row = Object.fromEntries(Object.entries(rpcBody).filter(([k]) => k !== "p_receipt_hash_fields")
          .map(([k, v]) => [k.slice(2), v]));
        Object.assign(row, { sequence: signed.sequence, previous_receipt_hash: signed.previousReceiptHash ?? null,
          receipt_hash: signed.receiptHash });
        rows.push(row);
        return { body: row };
      }
      if (request.table === "tool_call_receipts") {
        return { body: rows.find((row) => `eq.${row.id}` === url.searchParams.get("id")) ?? null };
      }
      if (request.method === "POST") return { body: null };
      return undefined;
    });
    const store = setup(async (input, init) => {
      const request = new Request(input, init);
      if (request.url.includes("/rpc/append_tool_call_receipt_atomic")) rpcBody = await request.clone().json();
      const response = await recorder.fetch(input, init);
      if (request.url.includes("/rpc/append_tool_call_receipt_atomic") && first) {
        first = false;
        committed();
        return new Promise<Response>((_resolve, reject) => {
          request.signal.addEventListener("abort", () => reject(request.signal.reason), { once: true });
        });
      }
      return response;
    });
    store.appendReceipt(receipts[0]!);
    const ctx = createSupabaseStoreContext(store);
    const parent = ctx.receiptWriteSequences.get(receipts[0]!.id)!;
    ctx.enqueue(() => ctx.upsert("hook_events", { id: key(20).id, receipt_id: receipts[0]!.id }), { dependsOn: [parent] });
    store.appendReceipt(receipts[1]!);
    const drain = store.flush({ signal: controller.signal });
    await firstCommitted;
    controller.abort(new Error("push budget expired"));
    await expect(drain).rejects.toThrow("push budget expired");
    expect(rows).toHaveLength(1);
    expect(recorder.requests.filter((r) => r.table === "hook_events")).toHaveLength(0);
    expect(store.drainStatus().pending).toBe(3);
    await store.flush();
    expect(rows).toHaveLength(2);
    expect(recorder.requests.filter((r) => r.rpc)).toHaveLength(2);
    const reconciliation = recorder.requests.findIndex((r) => r.table === "tool_call_receipts");
    const dependent = recorder.requests.findIndex((r) => r.table === "hook_events");
    expect(reconciliation).toBeGreaterThan(-1);
    expect(dependent).toBeGreaterThan(reconciliation);
    expect(rows[1]!.previous_receipt_hash).toBe(rows[0]!.receipt_hash);
    for (const receipt of receipts) expect(receipt.receiptHash).toBe(recomputeReceiptHash(receipt).receiptHash);
    expect(store.drainStatus().pending).toBe(0);
  });

  it("settles the abandoned receipt before replaying its journal on the same store", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ld-resume-")); dirs.push(dir);
    const receipt = createReceipt({ ...DB_SCOPE, actorId, toolName: "resume", idempotencyKey: "resume-receipt", riskLevel: "read", status: "executed", input: {} });
    appendOutboxRecord(dir, "appendReceipt", [receipt]);
    const controller = new AbortController();
    let committed!: () => void;
    const firstCommitted = new Promise<void>((resolve) => { committed = resolve; });
    let row: Record<string, unknown> | undefined;
    let payload: Record<string, unknown> = {};
    const recorder = createDbRequestRecorder((request) => {
      if (request.rpc) {
        const signed = recomputeReceiptHash({ ...receipt, sequence: 1 });
        row = Object.fromEntries(Object.entries(payload).filter(([name]) => name !== "p_receipt_hash_fields")
          .map(([name, value]) => [name.slice(2), value]));
        Object.assign(row, { sequence: 1, previous_receipt_hash: null, receipt_hash: signed.receiptHash });
        return { body: row };
      }
      return request.table === "tool_call_receipts" ? { body: row } : undefined;
    });
    const store = setup(async (input, init) => {
      const request = new Request(input, init);
      if (request.method === "POST") payload = await request.clone().json();
      const response = await recorder.fetch(input, init);
      if (request.url.includes("/rpc/append_tool_call_receipt_atomic")) {
        committed();
        return new Promise<Response>((_resolve, reject) => request.signal.addEventListener("abort", () => reject(request.signal.reason), { once: true }));
      }
      return response;
    });
    const first = drainOutbox(dir, store, (signal) => store.flush({ signal }), { signal: controller.signal });
    await firstCommitted;
    controller.abort(new Error("push budget expired"));
    expect(await first).toMatchObject({ deferred: true, pushed: 0, lastSeq: 0 });
    expect(outboxPendingDepth(dir)).toBe(1);
    expect(recorder.requests.filter((request) => request.rpc)).toHaveLength(1);
    const resumed = await drainOutbox(dir, store, (signal) => store.flush({ signal }));
    expect(resumed.errors).toEqual([]);
    expect(resumed).toMatchObject({ pushed: 1, lastSeq: 1 });
    expect(outboxPendingDepth(dir)).toBe(0);
    expect(store.drainStatus().pending).toBe(0);
    expect(recorder.requests.filter((request) => request.rpc)).toHaveLength(1);
    const reads = recorder.requests.filter((request) => request.table === "tool_call_receipts");
    expect(reads.map((request) => request.filters.find(([column]) => column === "id" || column === "idempotency_key")))
      .toEqual([["idempotency_key", "eq.resume-receipt"], ["id", `eq.${receipt.id}`], ["idempotency_key", "eq.resume-receipt"]]);
    expect(store.snapshot().receipts).toHaveLength(1);
  });

  it("cancels a direct replay request and never dispatches its next request", async () => {
    const controller = new AbortController();
    let dispatched!: () => void;
    const started = new Promise<void>((resolve) => { dispatched = resolve; });
    const recorder = createDbRequestRecorder(() => ({ body: [] }));
    const store = setup(async (input, init) => {
      const request = new Request(input, init);
      await recorder.fetch(input, init);
      dispatched();
      return new Promise<Response>((_resolve, reject) => request.signal.addEventListener("abort", () => reject(request.signal.reason), { once: true }));
    });
    const ctx = createSupabaseStoreContext(store);
    const replay = store.runWithWriteDrain(controller.signal, async () => {
      store.beginWriteDrain(controller.signal);
      await ctx.client.from("scratchpad_notes").select("id");
      await ctx.client.from("scratchpad_note_occurrences").select("id");
    });
    await started;
    controller.abort(new Error("replay canceled"));
    await expect(replay).rejects.toThrow("replay canceled");
    expect(recorder.requests).toHaveLength(1);
  });

  it("keeps the replay signal attached after an internal flush has completed", async () => {
    const recorder = createDbRequestRecorder(() => ({ body: null }));
    const store = setup(recorder.fetch);
    const controller = new AbortController();
    await store.runWithWriteDrain(controller.signal, async () => {
      store.beginWriteDrain(controller.signal);
      store.appendOwnerApiKey(key(13));
      await store.flush();
      controller.abort(new Error("replay budget expired"));
      store.appendOwnerApiKey(key(14));
      await setImmediate();
      expect(recorder.requests).toHaveLength(1);
      expect(store.drainStatus().pending).toBe(1);
    });
    await store.flush();
    expect(recorder.requests).toHaveLength(2);
  });

  it("reconciles an aborted observation with the exact original delivery and counts it once", async () => {
    const controller = new AbortController();
    const observation = createSkillForgeObservation({ ...DB_SCOPE, actorId, surface: "codex", eventName: "Stop", summary: "cancel test" });
    let payload: Record<string, any> = {};
    const payloads: string[] = [];
    const deliveries = new Set<string>();
    let committed!: () => void;
    const firstCommitted = new Promise<void>((resolve) => { committed = resolve; });
    const recorder = createDbRequestRecorder((request) => {
      if (!request.rpc) return undefined;
      const delivery = payload.p_request;
      const replayed = deliveries.has(delivery.source_observation_id);
      deliveries.add(delivery.source_observation_id);
      const { version, observed_at, ...row } = delivery;
      const canonical = JSON.stringify({ ...row, created_at: observed_at, metadata: { ...row.metadata, occurrenceCount: deliveries.size } });
      return { body: { version, replayed, source_observation_id: delivery.source_observation_id,
        canonical_id: row.id, occurrenceDelta: replayed ? 0 : 1, provenanceDelta: 0,
        projectionCodec: "postgres-jsonb-text.v1", projectionCanonical: canonical,
        projectionDigest: createHash("sha256").update(canonical).digest("hex"),
        projectionOrder: { scheme: "accepted-delivery-cardinality.v1", revision: String(deliveries.size) }
      } };
    });
    const store = setup(async (input, init) => {
      const request = new Request(input, init);
      const rpc = request.url.includes("/rpc/merge_skill_forge_observation_atomic");
      if (rpc) { payload = await request.clone().json(); payloads.push(JSON.stringify(payload)); }
      const response = await recorder.fetch(input, init);
      if (rpc && payloads.length === 1) {
        committed();
        return new Promise<Response>((_resolve, reject) => request.signal.addEventListener("abort", () => reject(request.signal.reason), { once: true }));
      }
      return response;
    });
    store.appendSkillForgeObservation(observation);
    const drain = store.flush({ signal: controller.signal });
    await firstCommitted;
    controller.abort(new Error("push budget expired"));
    await expect(drain).rejects.toThrow("push budget expired");
    expect(deliveries.size).toBe(1);
    expect(payloads).toHaveLength(1);
    expect(store.drainStatus().pending).toBe(1);
    await store.flush();
    expect(payloads).toHaveLength(2);
    expect(payloads[1]).toBe(payloads[0]);
    expect(deliveries.size).toBe(1);
    expect(store.snapshot().skillForgeObservations[0]?.metadata?.occurrenceCount).toBe(1);
    expect(recorder.requests.filter((r) => r.rpc)).toHaveLength(2);
  });

  it("retains the outcome of a dispatched insert without a reconciliation protocol", async () => {
    const controller = new AbortController();
    let dispatched!: () => void; let release!: () => void; let requestSignal: AbortSignal | undefined;
    const started = new Promise<void>((resolve) => { dispatched = resolve; });
    const recorder = createDbRequestRecorder((request) => request.method === "POST" ? { body: null } : undefined);
    const store = setup(async (input, init) => {
      const request = new Request(input, init);
      const response = await recorder.fetch(input, init);
      if (request.url.includes("/metric_snapshots")) {
        requestSignal = request.signal;
        dispatched();
        await new Promise<void>((resolve) => { release = resolve; });
      }
      return response;
    });
    store.appendMetricSnapshot({ ...DB_SCOPE, id: key(70).id, metricKey: "cancel.test", dims: {},
      value: 1, window: "test", source: "manual", recordedAt: DB_NOW });
    store.appendOwnerApiKey(key(71));
    const drain = store.flush({ signal: controller.signal });
    await started;
    controller.abort(new Error("push budget expired"));
    await expect(drain).rejects.toThrow("push budget expired");
    expect(requestSignal?.aborted).toBe(false);
    expect(store.drainStatus().pending).toBe(2);
    expect(recorder.requests.filter((request) => request.table === "owner_api_keys")).toHaveLength(0);
    release();
    await store.flush();
    expect(recorder.requests.filter((request) => request.table === "metric_snapshots")).toHaveLength(1);
    expect(recorder.requests.filter((request) => request.table === "owner_api_keys")).toHaveLength(1);
    expect(store.drainStatus().pending).toBe(0);
  });

  it("retains a real pending failure across cancellation and reports it only once after resumption", async () => {
    const controller = new AbortController();
    let first = true;
    let release!: () => void;
    let dispatched!: () => void;
    const started = new Promise<void>((resolve) => { dispatched = resolve; });
    const recorder = createDbRequestRecorder(() => {
      if (first) { first = false; return { status: 400, body: { code: "23514", message: "first write refused" } }; }
      return { body: null };
    });
    const store = setup(async (input, init) => {
      const response = await recorder.fetch(input, init);
      if (recorder.requests.length === 2) {
        dispatched();
        // An uncooperative transport may confirm after its owner abandons the drain.
        await new Promise<void>((resolve) => { release = resolve; });
      }
      return response;
    });
    store.appendOwnerApiKey(key(50)); store.appendOwnerApiKey(key(51));
    const drain = store.flush({ signal: controller.signal });
    await started;
    controller.abort(new Error("push budget expired"));
    await expect(drain).rejects.toThrow("push budget expired");
    store.appendOwnerApiKey(key(52));
    expect(recorder.requests).toHaveLength(2);
    release();
    await expect(store.flush()).rejects.toThrow("first write refused");
    await expect(store.flush()).resolves.toEqual({ writtenTables: [] });
    expect(recorder.requests).toHaveLength(3);
  });

  it("does not replay a pre-aborted outbox and leaves its journal pending", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ld-preabort-")); dirs.push(dir);
    appendOutboxRecord(dir, "appendReceipt", [createReceipt({ ...DB_SCOPE, actorId,
      toolName: "preabort", riskLevel: "read", status: "executed", input: {} })]);
    const recorder = createDbRequestRecorder(() => ({ body: null }));
    const store = setup(recorder.fetch);
    const controller = new AbortController(); controller.abort();
    const result = await drainOutbox(dir, store, (signal) => store.flush({ signal }), { signal: controller.signal });
    expect(result).toMatchObject({ pushed: 0, lastSeq: 0, deferred: true });
    expect(recorder.requests).toHaveLength(0);
    expect(store.snapshot().receipts).toHaveLength(0);
    expect(outboxPendingDepth(dir)).toBe(1);
  });

  it("reconciles an interrupted upsert with its original primary key", async () => {
    const controller = new AbortController();
    const rows = new Map<string, unknown>(); const bodies: string[] = [];
    let started!: () => void; const dispatched = new Promise<void>((resolve) => { started = resolve; });
    const recorder = createDbRequestRecorder(() => ({ body: null }));
    const store = setup(async (input, init) => {
      const request = new Request(input, init);
      const body = await request.clone().json(); bodies.push(JSON.stringify(body)); rows.set(body.id, body);
      const response = await recorder.fetch(input, init);
      if (bodies.length === 1) {
        started();
        return new Promise<Response>((_resolve, reject) => request.signal.addEventListener("abort", () => reject(request.signal.reason), { once: true }));
      }
      return response;
    });
    store.appendOwnerApiKey(key(60));
    const drain = store.flush({ signal: controller.signal }); await dispatched;
    controller.abort(new Error("push budget expired"));
    await expect(drain).rejects.toThrow("push budget expired");
    expect(store.drainStatus().pending).toBe(1);
    await store.flush();
    expect(rows.size).toBe(1); expect(bodies).toHaveLength(2); expect(bodies[1]).toBe(bodies[0]);
    expect(recorder.requests).toHaveLength(2);
  });

  it("defers a memory ADD canceled at its pre-replay settlement without spending retries", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ld-memory-")); dirs.push(dir);
    // The queued intent must not even reach validation until the preceding writes settle.
    appendOutboxRecord(dir, "invokeMemoryAdd", [{ ...DB_SCOPE, actorId, idempotencyKey: "FAKE_MEMORY_INTENT" }]);
    const cancellation = new Error("host push deadline");
    const store = new InMemoryHubStore(createEmptyDataset());
    const result = await drainOutbox(dir, store, async () => { throw cancellation; }, {
      isFlushCancellation: (error) => error === cancellation
    });
    expect(result).toMatchObject({ deferred: true, pushed: 0, skipped: 0, lastSeq: 0, errors: [] });
    expect(outboxPendingDepth(dir)).toBe(1);
    expect(readOutboxRetryState(dir).entries).toEqual([]);
    expect(readSyncState(dir).outboxDrain?.classification).toBe("budget-deferred");
    expect(store.snapshot().memories).toHaveLength(0);
  });

  it("keeps a normal flush unchanged and reports a real failure only once", async () => {
    let fail = false;
    const recorder = createDbRequestRecorder(() => fail
      ? { status: 400, body: { message: "intentional constraint failure", code: "23514" } } : { body: null });
    const store = setup(recorder.fetch);
    store.appendOwnerApiKey(key(30));
    await expect(store.flush()).resolves.toEqual({ writtenTables: ["owner_api_keys"] });
    await expect(store.flush()).resolves.toEqual({ writtenTables: [] });
    fail = true;
    store.appendOwnerApiKey(key(31));
    await expect(store.flush()).rejects.toThrow("intentional constraint failure");
    await expect(store.flush()).resolves.toEqual({ writtenTables: [] });
    expect(recorder.requests).toHaveLength(2);
  });

  it("does not spend retries, acknowledge records or halve the batch for a host budget cancellation", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ld-cancel-")); dirs.push(dir);
    for (const index of [40, 41]) appendOutboxRecord(dir, "appendReceipt", [createReceipt({
      ...DB_SCOPE, actorId, toolName: `budget_${index}`, riskLevel: "read", status: "executed", input: { index }
    })]);
    const cancellation = new Error("host push deadline");
    const result = await drainOutbox(dir, new InMemoryHubStore(createEmptyDataset()), async () => { throw cancellation; }, {
      maxRecordsPerFlush: 2, isFlushCancellation: (error) => error === cancellation
    });
    expect(result).toMatchObject({ pushed: 0, deferred: true, lastSeq: 0 });
    expect(outboxPendingDepth(dir)).toBe(2);
    expect(readOutboxRetryState(dir).entries).toEqual([]);
    expect(readSyncState(dir).outboxDrain).toMatchObject({ classification: "budget-deferred", flushBatchSize: 2 });
  });
});
