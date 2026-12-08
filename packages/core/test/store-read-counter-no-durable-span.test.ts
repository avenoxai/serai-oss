import type { SupabaseClient } from "@supabase/supabase-js";
import { describe, expect, it } from "vitest";
import { createDemoDataset } from "../src/fixtures.js";
import { createBufferingLatencyTracer, runWithLatencyTracer } from "../src/latency/collector.js";
import type { LatencySpanRecord } from "../src/latency/types.js";
import { SupabaseHubStore } from "../src/supabase-store.js";
import { createSupabaseStoreContext } from "../src/supabase/context.js";

/**
 * `bench_latency_spans` is 274 MB / 445k rows live, and `recordStoreRead` was the multiplier:
 * one durable `store`-kind span per physical PostgREST read/RPC, on every sampled request root,
 * on every durable runtime, by default. The span is gone. The counter it lived next to is NOT —
 * `storeReadCount` was always a standalone integer bump, and the bench `context` collector reads
 * it as `context.mcp.hydration_reads`. These pin both halves of that claim.
 */

const FAKE_SERVICE_ROLE_KEY = "FAKE_TEST_SERVICE_ROLE_VALUE_NOT_A_CREDENTIAL";

/** Minimal PostgREST double: every chained builder step returns itself, awaiting yields no rows. */
function chainableQuery(): Record<string, unknown> {
  const query: Record<string, unknown> = {};
  for (const method of ["select", "eq", "gte", "lt", "is", "order", "range", "limit", "abortSignal"]) {
    query[method] = () => query;
  }
  query.then = (resolve: (value: { data: unknown[]; error: null }) => unknown) =>
    Promise.resolve({ data: [], error: null }).then(resolve);
  return query;
}

function stubStore(): SupabaseHubStore {
  const client = {
    from: () => chainableQuery(),
    rpc: () => Promise.resolve({ data: [], error: null })
  } as unknown as SupabaseClient;
  return new SupabaseHubStore(createDemoDataset(), {
    url: "http://127.0.0.1:1",
    serviceRoleKey: FAKE_SERVICE_ROLE_KEY,
    client
  });
}

function tracer() {
  let tick = 0;
  return createBufferingLatencyTracer({
    workspaceId: "ws_demo",
    sampleRate: 1,
    idFactory: () => `span_${tick++}`,
    clock: { now: () => tick, isoNow: () => "2026-08-24T00:00:00.000Z" }
  });
}

function storeSpans(spans: readonly LatencySpanRecord[]): LatencySpanRecord[] {
  return spans.filter((span) => span.unitKind === "store");
}

describe("store read accounting emits no durable latency span", () => {
  it("still counts every read through the central accounting seam", () => {
    const store = stubStore();
    const ctx = createSupabaseStoreContext(store);

    expect(store.readCount).toBe(0);
    ctx.recordStoreRead("memories", "select");
    ctx.recordStoreRead("skills", "select");
    ctx.recordStoreRead("resolve_agent_enrollment", "rpc");

    expect(store.readCount).toBe(3);
    expect(store.drainStoreReadCount()).toBe(3);
    expect(store.readCount).toBe(0);
    expect(store.drainStoreReadCount()).toBe(0);
  });

  it("writes no span even with a tracer on the async-local stack", () => {
    const store = stubStore();
    const ctx = createSupabaseStoreContext(store);
    const collector = tracer();

    runWithLatencyTracer(collector, () => {
      for (let read = 0; read < 50; read += 1) ctx.recordStoreRead("tool_call_receipts", "select");
    });

    expect(store.readCount).toBe(50);
    const drained = collector.drain();
    expect(storeSpans(drained)).toEqual([]);
    expect(drained.every((span) => !span.unitName.startsWith("supabase."))).toBe(true);
  });

  it("counts reads issued by a real public read path without emitting a span for them", async () => {
    const store = stubStore();
    const collector = tracer();

    const result = await runWithLatencyTracer(collector, () => store.readColdEvidencePartition({
      workspaceId: "ws_demo",
      registryId: "table:tool_call_receipts",
      partitionKey: "2026-06"
    }));

    expect(result.rows).toEqual([]);
    expect(store.readCount).toBeGreaterThan(0);
    expect(storeSpans(collector.drain())).toEqual([]);
  });

  it("keeps the read counter working when no tracer is active at all", () => {
    const store = stubStore();
    const ctx = createSupabaseStoreContext(store);
    ctx.recordStoreRead("workspaces", "select");
    ctx.recordStoreRead("list_join_invitations", "rpc");
    expect(store.drainStoreReadCount()).toBe(2);
  });
});
