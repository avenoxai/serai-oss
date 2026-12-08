import type { SupabaseClient } from "@supabase/supabase-js";
import { describe, expect, it, vi } from "vitest";

import { createDemoDataset } from "../src/fixtures.js";
import type { MetricSnapshot } from "../src/metric-snapshots.js";
import { SupabaseHubStore } from "../src/supabase-store.js";
import { createSupabaseStoreContext } from "../src/supabase/context.js";

function createImmediateClient() {
  const failures: { nextInsertError: string | undefined } = { nextInsertError: undefined };

  function makeBuilder(table: string) {
    let single = false;
    const builder: Record<string, unknown> = {
      select: () => builder,
      eq: () => builder,
      is: () => builder,
      or: () => builder,
      gt: () => builder,
      in: () => builder,
      order: () => builder,
      limit: () => builder,
      range: () => builder,
      maybeSingle: () => {
        single = true;
        return builder;
      },
      single: () => {
        single = true;
        return builder;
      },
      insert: () => {
        if (table === "metric_snapshots" && failures.nextInsertError) {
          const message = failures.nextInsertError;
          failures.nextInsertError = undefined;
          return Promise.resolve({ error: { message } });
        }
        return Promise.resolve({ error: null });
      },
      upsert: () => Promise.resolve({ error: null }),
      update: () => builder,
      delete: () => builder,
      then: (onFulfilled: (value: unknown) => unknown, onRejected?: (reason: unknown) => unknown) => {
        const data = single
          ? table === "projects"
            ? { id: "proj_serai", workspace_id: "ws_demo", owner_id: "owner_demo", slug: "serai" }
            : { id: "ws_demo", owner_id: "owner_demo", slug: "northwind" }
          : [];
        return Promise.resolve({ data, error: null }).then(onFulfilled, onRejected);
      }
    };
    return builder;
  }

  const client = {
    from: (table: string) => makeBuilder(table),
    rpc: () => Promise.resolve({ data: [], error: null })
  } as unknown as SupabaseClient;
  return { client, failures };
}

function metric(id: string): MetricSnapshot {
  return {
    id,
    workspaceId: "ws_demo",
    projectId: "proj_serai",
    metricKey: "test.tracked-write-batch",
    dims: {},
    value: 1,
    window: "instant",
    source: "manual",
    recordedAt: "2026-07-26T00:00:00.000Z"
  };
}

function createStore() {
  const controlled = createImmediateClient();
  const store = new SupabaseHubStore(createDemoDataset(), {
    url: "http://127.0.0.1:1",
    serviceRoleKey: "sk-FAKE_TEST_SERVICE_ROLE_xxxxxxxxxxxxxxxxxxxxx",
    client: controlled.client
  });
  return { store, ...controlled };
}

async function waitForDrain(store: SupabaseHubStore): Promise<void> {
  await vi.waitFor(() => expect(store.drainStatus().pending).toBe(0));
  await Promise.resolve();
}

describe("SupabaseHubStore tracked-write batches", () => {
  it("retains owned outcomes after sealing without capturing later enqueues", async () => {
    const { store } = createStore();
    store.appendMetricSnapshot(metric("metric_before_batch"));
    await waitForDrain(store);

    const token = store.beginTrackedWriteBatch();
    store.appendMetricSnapshot(metric("metric_in_batch_one"));
    store.appendMetricSnapshot(metric("metric_in_batch_two"));
    expect(store.sealTrackedWriteBatch(token)).toBe(true);
    store.appendMetricSnapshot(metric("metric_after_seal"));
    await waitForDrain(store);

    const snapshot = store.consumeTrackedWriteBatch(token);
    expect(snapshot).toBeDefined();
    expect(snapshot!.outcomes).toHaveLength(2);
    expect(snapshot!.outcomes.every((entry) => entry.outcome === "succeeded")).toBe(true);
    const sequences = snapshot!.outcomes.map((entry) => entry.sequence);
    expect([...sequences].sort((left, right) => left - right)).toEqual(sequences);
  });

  it("returns undefined for foreign tokens and on double consumption", () => {
    const { store } = createStore();
    const token = store.beginTrackedWriteBatch();
    expect(store.sealTrackedWriteBatch("not-a-symbol")).toBe(false);
    expect(store.sealTrackedWriteBatch(Symbol("unregistered"))).toBe(false);
    expect(store.sealTrackedWriteBatch(token)).toBe(true);
    expect(store.sealTrackedWriteBatch(token)).toBe(true);
    expect(store.consumeTrackedWriteBatch("not-a-symbol")).toBeUndefined();
    expect(store.consumeTrackedWriteBatch(Symbol("unregistered"))).toBeUndefined();
    expect(store.consumeTrackedWriteBatch(token)).toBeDefined();
    expect(store.consumeTrackedWriteBatch(token)).toBeUndefined();
    expect(store.sealTrackedWriteBatch(token)).toBe(false);
  });

  it("settles a rejected write as failed in the batch snapshot", async () => {
    const { store, failures } = createStore();
    const token = store.beginTrackedWriteBatch();
    failures.nextInsertError = "row violates check constraint";
    store.appendMetricSnapshot(metric("metric_failing"));
    await vi.waitFor(() => {
      const drained = store.drainStatus();
      expect(drained.pending).toBe(0);
    });
    await Promise.resolve();

    const snapshot = store.consumeTrackedWriteBatch(token);
    expect(snapshot).toBeDefined();
    expect(snapshot!.outcomes).toHaveLength(1);
    expect(snapshot!.outcomes[0]!.outcome).toBe("failed");
    await store.flush().catch(() => undefined);
  });

  it("keeps a concurrently retained outcome alive after the batch consumes it", async () => {
    // Regression: the pre-refcount ledger was single-owner — consuming a batch (or a
    // tuning activation clearing its attempt) evicted the other consumer's outcome.
    const { store } = createStore();
    const ctx = createSupabaseStoreContext(store);
    const token = store.beginTrackedWriteBatch();
    store.appendMetricSnapshot(metric("metric_shared"));
    await waitForDrain(store);

    const trackedSequences = [...ctx.trackedWriteOutcomes.keys()];
    expect(trackedSequences).toHaveLength(1);
    const sequence = trackedSequences[0]!;
    ctx.retainTrackedWriteOutcome(sequence);

    const snapshot = store.consumeTrackedWriteBatch(token);
    expect(snapshot!.outcomes).toEqual([{ sequence, outcome: "succeeded" }]);
    expect(ctx.trackedWriteOutcomes.has(sequence)).toBe(true);

    ctx.releaseTrackedWriteOutcome(sequence);
    expect(ctx.trackedWriteOutcomes.has(sequence)).toBe(false);
  });

  it("does not accumulate ledger entries when no batch or retainer is active", async () => {
    const { store } = createStore();
    const ctx = createSupabaseStoreContext(store);
    store.appendMetricSnapshot(metric("metric_untracked"));
    await waitForDrain(store);
    expect(ctx.trackedWriteOutcomes.size).toBe(0);
  });

  it("keeps two overlapping batches independent", async () => {
    const { store } = createStore();
    const first = store.beginTrackedWriteBatch();
    const second = store.beginTrackedWriteBatch();
    store.appendMetricSnapshot(metric("metric_overlapping"));
    await waitForDrain(store);

    const firstSnapshot = store.consumeTrackedWriteBatch(first);
    expect(firstSnapshot!.outcomes).toHaveLength(1);
    expect(firstSnapshot!.outcomes[0]!.outcome).toBe("succeeded");

    // The second batch still reads the settled outcome — consuming the first batch
    // must not evict the shared ledger entry out from under the second.
    const secondSnapshot = store.consumeTrackedWriteBatch(second);
    expect(secondSnapshot!.outcomes).toHaveLength(1);
    expect(secondSnapshot!.outcomes[0]!.outcome).toBe("succeeded");
  });

  it.each([
    ["configured", true],
    ["absent", false]
  ] as const)("stales a prepared metrics handle after a settled write when the tracker is %s", async (
    _label,
    withTracker
  ) => {
    const { store } = createStore();
    if (withTracker) store.setFreshnessPolicy({ ttlMs: 60_000, alwaysFresh: [] });
    const handle = await store.prepareRefresh({}, { sections: ["metrics"] });

    store.appendMetricSnapshot(metric("metric_after_prepare"));
    await store.flush();
    const beforeCommit = structuredClone(store.snapshot());

    expect(() => store.commitRefresh(handle)).toThrow(
      /^Supabase refresh handle became stale before commit/
    );
    expect(store.snapshot()).toEqual(beforeCommit);
  });
});
