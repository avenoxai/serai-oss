import type { SupabaseClient } from "@supabase/supabase-js";
import { describe, expect, it, vi } from "vitest";
import { createDemoDataset } from "../src/fixtures.js";
import {
  installProcessExitDrain,
  SupabaseHubStore,
  type ProcessExitDrainOptions
} from "../src/supabase-store.js";
import type { MetricSnapshot } from "../src/metric-snapshots.js";

interface WriteGate {
  resolve(result?: { error: { message: string } | null }): void;
}

function createControlledClient() {
  const writeGates: WriteGate[] = [];
  const reads = new Map<string, number>();

  function makeBuilder(table: string) {
    let single = false;
    const builder: Record<string, unknown> = {
      select: () => {
        reads.set(table, (reads.get(table) ?? 0) + 1);
        return builder;
      },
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
        if (table !== "metric_snapshots") return Promise.resolve({ error: null });
        return new Promise<{ error: { message: string } | null }>((resolve) => {
          writeGates.push({ resolve: (result = { error: null }) => resolve(result) });
        });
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
  return { client, writeGates, reads };
}

function metric(id: string): MetricSnapshot {
  return {
    id,
    workspaceId: "ws_demo",
    projectId: "proj_serai",
    metricKey: "test.deferred-flush",
    dims: {},
    value: 1,
    window: "instant",
    source: "manual",
    recordedAt: "2026-07-12T00:00:00.000Z"
  };
}

function createStore() {
  const controlled = createControlledClient();
  const store = new SupabaseHubStore(createDemoDataset(), {
    url: "http://127.0.0.1:1",
    serviceRoleKey: "sk-FAKE_TEST_SERVICE_ROLE_xxxxxxxxxxxxxxxxxxxxx",
    client: controlled.client
  });
  return { store, ...controlled };
}

async function waitForWriteGates(gates: WriteGate[], count: number): Promise<void> {
  await vi.waitFor(() => expect(gates).toHaveLength(count));
}

async function waitForDrain(store: SupabaseHubStore): Promise<void> {
  await vi.waitFor(() => expect(store.drainStatus().pending).toBe(0));
  await Promise.resolve();
}

describe("SupabaseHubStore deferred settling", () => {
  it("settles every pending write and invalidates freshness for written tables", async () => {
    const { store, writeGates, reads } = createStore();
    store.setFreshnessPolicy({ ttlMs: 60_000, alwaysFresh: [] });
    const refreshOptions = { sections: ["metrics"] as ["metrics"] };
    await store.refresh({ workspaceId: "ws_demo", projectId: "proj_serai" }, refreshOptions);
    const initialMetricReads = reads.get("metric_snapshots") ?? 0;

    store.appendMetricSnapshot(metric("metric_deferred_one"));
    store.appendMetricSnapshot(metric("metric_deferred_two"));
    expect(store.drainStatus()).toEqual({ pending: 2 });
    expect(store.settleDeferred()).toEqual({ pendingCount: 2 });
    expect(store.settleDeferred()).toEqual({ pendingCount: 2 });

    await waitForWriteGates(writeGates, 1);
    writeGates[0]!.resolve();
    await waitForWriteGates(writeGates, 2);
    writeGates[1]!.resolve();
    await waitForDrain(store);

    await store.refresh({ workspaceId: "ws_demo", projectId: "proj_serai" }, refreshOptions);
    expect(reads.get("metric_snapshots")).toBe(initialMetricReads + 1);
    expect(store.drainStatus()).toEqual({ pending: 0 });
  });

  it("retains a deferred failure and surfaces it exactly once from flush", async () => {
    const { store, writeGates } = createStore();
    store.appendMetricSnapshot(metric("metric_deferred_failure"));

    store.settleDeferred();
    await waitForWriteGates(writeGates, 1);
    writeGates[0]!.resolve({ error: { message: "deferred write exploded" } });
    await waitForDrain(store);
    await vi.waitFor(() => expect(store.drainStatus().lastFailure).toMatchObject({
      message: "metric_snapshots insert failed: deferred write exploded",
      at: expect.any(String)
    }));

    await expect(store.flush()).rejects.toThrow("metric_snapshots insert failed: deferred write exploded");
    await expect(store.flush()).resolves.toEqual({ writtenTables: [] });
    expect(store.drainStatus()).toEqual({ pending: 0 });
  });

  it("drains pending writes through the bounded process-exit handle", async () => {
    const { store, writeGates } = createStore();
    store.appendMetricSnapshot(metric("metric_exit_drain"));
    const target = process as ProcessExitDrainOptions["process"];
    const handle = installProcessExitDrain(store, { timeoutMs: 1_000, process: target });

    const draining = handle.drain();
    await waitForWriteGates(writeGates, 1);
    writeGates[0]!.resolve();
    await draining;

    expect(store.drainStatus()).toEqual({ pending: 0 });
    handle.uninstall();
  });

  it("bounds process-exit draining when persistence does not settle", async () => {
    const { store } = createStore();
    store.appendMetricSnapshot(metric("metric_exit_timeout"));
    const handle = installProcessExitDrain(store, { timeoutMs: 5, process });

    await expect(handle.drain()).resolves.toBeUndefined();
    expect(store.drainStatus().pending).toBe(1);
    handle.uninstall();
  });

  it("keeps refresh read-your-writes after deferred settlement", async () => {
    const { store, writeGates, reads } = createStore();
    store.setFreshnessPolicy({ ttlMs: 60_000, alwaysFresh: [] });
    const refreshOptions = { sections: ["metrics"] as ["metrics"] };
    await store.refresh({ workspaceId: "ws_demo", projectId: "proj_serai" }, refreshOptions);
    await store.refresh({ workspaceId: "ws_demo", projectId: "proj_serai" }, refreshOptions);
    const freshReadCount = reads.get("metric_snapshots") ?? 0;

    store.appendMetricSnapshot(metric("metric_refresh_pin"));
    store.settleDeferred();
    await waitForWriteGates(writeGates, 1);
    writeGates[0]!.resolve();
    await waitForDrain(store);

    await store.refresh({ workspaceId: "ws_demo", projectId: "proj_serai" }, refreshOptions);
    expect(reads.get("metric_snapshots")).toBe(freshReadCount + 1);
  });
});
