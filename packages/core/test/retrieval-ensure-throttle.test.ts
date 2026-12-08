import type { SupabaseClient } from "@supabase/supabase-js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createDemoDataset } from "../src/fixtures.js";
import { SupabaseHubStore } from "../src/supabase-store.js";
import { createSupabaseStoreContext } from "../src/supabase/context.js";
import { resetRetrievalMaintenanceState } from "../src/supabase/retrieval-maintenance.js";
import { runRetrievalEmbeddingMaintenance } from "../src/supabase/retrieval-runtime.js";
import { applyTuningOverrides, DEFAULT_TUNING } from "../src/tuning/index.js";
import type { ContextBundleInput } from "../src/types.js";

// Background maintenance has a durable 15-minute window. Pin first run, warm skip,
// exact expiry, overrides and scope independence.
// The context read contract lives in retrieval-maintenance-offload.test.ts.

function throttledStore() {
  const from: string[] = [];
  function makeBuilder(table: string): Record<string, unknown> {
    let single = false;
    const builder: Record<string, unknown> = {};
    const chain = () => builder;
    for (const method of [
      "select", "in", "eq", "is", "not", "delete", "upsert", "insert", "update", "order", "limit"
    ]) {
      builder[method] = chain;
    }
    builder.single = () => {
      single = true;
      return builder;
    };
    builder.maybeSingle = builder.single;
    builder.then = (onFulfilled: (value: unknown) => unknown, onRejected?: (reason: unknown) => unknown) => {
      // Scope resolution must return REAL rows: a null workspace row would poison the store's id
      // alias map and silently give each call a different scope key, which would fake a throttle.
      const result = table === "workspaces"
        ? { data: single ? { id: "ws_demo", owner_id: "owner_demo", slug: "serai" } : [], error: null }
        : table === "projects"
          ? { data: single ? { id: "proj_serai", owner_id: "owner_demo", slug: "serai" } : [], error: null }
          : { data: single ? null : [], error: null };
      return Promise.resolve(result).then(onFulfilled, onRejected);
    };
    return builder;
  }
  const store = new SupabaseHubStore(createDemoDataset(), {
    url: "http://127.0.0.1:1",
    serviceRoleKey: "service_role_test_key_not_a_real_secret",
    client: {
      from: (table: string) => {
        from.push(table);
        return makeBuilder(table);
      }
    } as unknown as SupabaseClient
  });
  const ctx = createSupabaseStoreContext(store);
  const maintain = (input: ContextBundleInput) => runRetrievalEmbeddingMaintenance(ctx, input);
  return { store, log: { from }, maintain };
}

const INPUT: ContextBundleInput = {
  workspaceId: "ws_demo",
  projectId: "proj_serai",
  actorId: "agent_codex",
  surface: "codex",
  task: "throttle pinning"
};

describe("retrieval-index maintenance job throttle", () => {
  beforeEach(() => {
    resetRetrievalMaintenanceState();
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-07-02T12:00:00.000Z"));
  });
  afterEach(() => {
    vi.useRealTimers();
    resetRetrievalMaintenanceState();
  });

  it("runs the maintenance pass on the first cycle for a scope", async () => {
    const { log, maintain } = throttledStore();
    const result = await maintain(INPUT);
    expect(result.ran).toBe(true);
    expect(log.from.length).toBeGreaterThan(0);
  });

  it("skips the pass entirely for cycles inside the cooldown window", async () => {
    const { log, maintain } = throttledStore();
    await maintain(INPUT);
    const afterFirst = log.from.length;
    vi.setSystemTime(new Date("2026-07-02T12:14:59.999Z"));
    expect(await maintain(INPUT)).toMatchObject({ ran: false, reason: "fresh" });
    expect(await maintain(INPUT)).toMatchObject({ ran: false, reason: "fresh" });
    expect(log.from.length).toBe(afterFirst);
  });

  it("re-runs the pass once the window has elapsed", async () => {
    const { log, maintain } = throttledStore();
    await maintain(INPUT);
    const afterFirst = log.from.length;
    vi.setSystemTime(new Date("2026-07-02T12:15:00.000Z"));
    expect(await maintain(INPUT)).toMatchObject({ ran: true });
    expect(log.from.length).toBeGreaterThan(afterFirst);
  });

  it("honors the background interval override", async () => {
    const { maintain } = throttledStore();
    const input = { ...INPUT, tuning: applyTuningOverrides(DEFAULT_TUNING, {
      "embedding.maintenanceIntervalMs": 120_000
    }, 1) };
    await maintain(input);
    vi.setSystemTime(new Date("2026-07-02T12:01:59.999Z"));
    expect(await maintain(input)).toMatchObject({ ran: false, reason: "fresh" });
    vi.setSystemTime(new Date("2026-07-02T12:02:00.000Z"));
    expect(await maintain(input)).toMatchObject({ ran: true });
  });

  it("throttles per scope — a different project is not blocked by ws-global stamps", async () => {
    const { log, maintain } = throttledStore();
    await maintain(INPUT);
    const afterFirst = log.from.length;
    expect(await maintain({ ...INPUT, projectId: undefined })).toMatchObject({ ran: true });
    expect(log.from.length).toBeGreaterThan(afterFirst);
  });
});
