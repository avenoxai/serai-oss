import type { SupabaseClient } from "@supabase/supabase-js";
import { describe, expect, it } from "vitest";

import { createDemoDataset } from "../src/fixtures.js";
import { SupabaseHubStore } from "../src/supabase-store.js";
import { createWorkspaceTuningOverrideRecord } from "../src/tuning/index.js";
import type { HubDataset } from "../src/types.js";

const WORKSPACE_ID = "ws_demo";
const TARGET_WORKSPACE_ID = "ws_bench_l2_candidate";
const PROJECT_ID = "proj_serai";
const ACTOR_ID = "agent_codex";
const VALUES = { "embedding.defaultBatchConcurrency": 3 };

interface RevisionQueryCall {
  table: string;
  columns?: string;
  filters: Array<[column: string, value: unknown]>;
  orders: Array<[column: string, ascending: boolean | undefined]>;
  limit?: number;
}

function revisionClient(options: { liveRevision?: number; errorMessage?: string }) {
  const calls: RevisionQueryCall[] = [];

  function builderFor(table: string) {
    const call: RevisionQueryCall = { table, filters: [], orders: [] };
    calls.push(call);
    const terminal = () => ({
      data: options.errorMessage
        ? null
        : table !== "workspace_tuning_overrides" || options.liveRevision === undefined
          ? []
          : [{ revision: options.liveRevision }],
      error: options.errorMessage ? { message: options.errorMessage } : null
    });
    const base: Record<string, unknown> = {
      select: (columns: string) => {
        call.columns = columns;
        return proxy;
      },
      eq: (column: string, value: unknown) => {
        call.filters.push([column, value]);
        return proxy;
      },
      order: (column: string, orderOptions?: { ascending?: boolean }) => {
        call.orders.push([column, orderOptions?.ascending]);
        return proxy;
      },
      limit: (count: number) => {
        call.limit = count;
        return proxy;
      },
      then: (onFulfilled: (value: unknown) => unknown, onRejected?: (reason: unknown) => unknown) =>
        Promise.resolve(terminal()).then(onFulfilled, onRejected)
    };
    const proxy = new Proxy(base, {
      get(target, property, receiver) {
        if (property in target) return Reflect.get(target, property, receiver);
        return () => proxy;
      }
    });
    return proxy;
  }

  return {
    client: { from: (table: string) => builderFor(table) } as unknown as SupabaseClient,
    calls
  };
}

function makeStore(seed: HubDataset, options: { liveRevision?: number; errorMessage?: string }) {
  const harness = revisionClient(options);
  return {
    store: new SupabaseHubStore(seed, {
      url: "http://127.0.0.1:1",
      serviceRoleKey: "sk-FAKE_TEST_SERVICE_ROLE_xxxxxxxxxxxxxxxxxxxxx",
      client: harness.client
    }),
    calls: harness.calls
  };
}

function propose(store: SupabaseHubStore, workspaceId: string) {
  return store.proposeWorkspaceTuningOverride({
    workspaceId,
    actorId: ACTOR_ID,
    surface: "codex",
    values: VALUES,
    reason: "bench candidate"
  });
}

describe("Supabase tuning override revision allocation", () => {
  it("increments the live maximum when the hydrated dataset has no target-workspace rows", async () => {
    const liveRevision = 5;
    const { store, calls } = makeStore(createDemoDataset(), { liveRevision });

    const proposed = await propose(store, TARGET_WORKSPACE_ID);

    expect(proposed.override.revision).toBe(liveRevision + 1);
    expect(calls.find((call) => call.table === "workspace_tuning_overrides")).toEqual({
      table: "workspace_tuning_overrides",
      columns: "revision",
      filters: [["workspace_id", TARGET_WORKSPACE_ID]],
      orders: [["revision", false]],
      limit: 1
    });
  });

  it("increments hydrated state when it is ahead of the live maximum", async () => {
    const hydratedRevision = 7;
    const seed = createDemoDataset();
    seed.workspaceTuningOverrides.push(createWorkspaceTuningOverrideRecord({
      workspaceId: WORKSPACE_ID,
      projectId: PROJECT_ID,
      actorId: ACTOR_ID,
      surface: "codex",
      values: VALUES,
      approvalId: "approval_hydrated",
      proposalReceiptId: "receipt_hydrated",
      revision: hydratedRevision,
      now: "2026-07-30T00:00:00.000Z"
    }));
    const { store } = makeStore(seed, { liveRevision: hydratedRevision - 2 });

    const proposed = await propose(store, WORKSPACE_ID);

    expect(proposed.override.revision).toBe(hydratedRevision + 1);
  });

  it("propagates a live revision query failure without creating revision one", async () => {
    const seed = createDemoDataset();
    const before = {
      approvals: seed.approvals.length,
      receipts: seed.receipts.length,
      overrides: seed.workspaceTuningOverrides.length
    };
    const { store } = makeStore(seed, { errorMessage: "revision lookup unavailable" });

    await expect(propose(store, TARGET_WORKSPACE_ID)).rejects.toThrow(
      "workspace_tuning_overrides select failed: revision lookup unavailable"
    );
    expect(store.snapshot()).toMatchObject({
      approvals: { length: before.approvals },
      receipts: { length: before.receipts },
      workspaceTuningOverrides: { length: before.overrides }
    });
  });
});
