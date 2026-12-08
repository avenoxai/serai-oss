import type { SupabaseClient } from "@supabase/supabase-js";
import { describe, expect, it, vi } from "vitest";

import { buildContextBundle, buildContextFrameFromBundle } from "../src/context.js";
import { buildHostContextBundle, type HostContextEnvironment, type HostContextInput } from "../src/context/host-context.js";
import { createDemoDataset } from "../src/fixtures.js";
import { setDatasetHydrationDiagnostics } from "../src/store.js";
import { SupabaseHubStore } from "../src/supabase-store.js";

const frameInput: HostContextInput = {
  workspaceId: "ws_demo",
  projectId: "proj_serai",
  actorId: "agent_codex",
  surface: "codex",
  task: "build a truthful context frame",
  framePurpose: "boot",
  externalMemory: true
};

function makeHardFailureClient(): SupabaseClient {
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
      abortSignal: () => builder,
      maybeSingle: () => {
        single = true;
        return builder;
      },
      then: (onFulfilled: (value: unknown) => unknown, onRejected?: (reason: unknown) => unknown) => {
        const result = table === "hook_events"
          ? { data: null, error: { message: "permission denied" } }
          : {
              data: single && table === "workspaces"
                ? { id: "ws_demo", owner_id: "owner_demo", slug: "northwind" }
                : single
                  ? null
                  : [],
              error: null
            };
        return Promise.resolve(result).then(onFulfilled, onRejected);
      }
    };
    return builder;
  }

  return { from: (table: string) => makeBuilder(table) } as unknown as SupabaseClient;
}

describe("truthful context-frame hydration degradation", () => {
  it("stamps a hard refresh failure before propagating it to the host", async () => {
    const store = new SupabaseHubStore(createDemoDataset(), {
      url: "http://127.0.0.1:1",
      serviceRoleKey: ["sk", "FAKE_TEST_SERVICE_ROLE_xxxxxxxxxxxxxxxxxxxxx"].join("-"),
      client: makeHardFailureClient()
    });

    await expect(store.refresh(
      { workspaceId: "ws_demo" },
      { sections: ["host"], requiredSections: ["host"], degradeOnError: true }
    )).rejects.toMatchObject({
      name: "StoreHydrationError",
      facet: "host",
      table: "hook_events"
    });

    const bundle = buildContextBundle(store.snapshot(), frameInput);
    expect(bundle.diagnostics.hydration).toMatchObject({
      source: "supabase",
      degraded: true,
      degradedFrom: "StoreHydrationError",
      reason: "hydration-failure",
      degradedFacets: ["host"],
      tables: expect.arrayContaining([expect.objectContaining({
        table: "hook_events",
        status: "degraded",
        facet: "host"
      })])
    });
    expect(buildContextFrameFromBundle(bundle).diagnostics.hydration).toEqual(bundle.diagnostics.hydration);
  });

  it("refuses an unclassified host hydration exception instead of compiling a stale snapshot", async () => {
    const dataset = createDemoDataset();
    const hydrate = vi.fn(async () => {
      throw new TypeError("hydration backend unavailable");
    });
    const host: HostContextEnvironment = {
      snapshot: () => dataset,
      hydrate,
      fallback: (input) => buildContextBundle(dataset, input),
      fetchHits: async () => [],
      resolveCredential: () => "test-credential",
      env: {}
    };

    await expect(buildHostContextBundle(host, frameInput)).rejects.toThrow("hydration backend unavailable");

    expect(hydrate).toHaveBeenCalledTimes(1);
  });

  it("compiles explicitly degraded optional context when the host completed authority hydration", async () => {
    const dataset = createDemoDataset();
    const host: HostContextEnvironment = {
      snapshot: () => dataset,
      hydrate: async () => setDatasetHydrationDiagnostics(dataset, {
        source: "supabase", generatedAt: "2026-10-09T00:00:00.000Z", degraded: true,
        degradedFacets: ["memory"], reason: "optional-hydration-budget",
        tables: [{ table: "memories", status: "degraded", facet: "memory", returned: 0 }]
      }),
      fallback: input => buildContextBundle(dataset, input),
      fetchHits: async () => [],
      env: {}
    };
    const bundle = await buildHostContextBundle(host, frameInput);
    expect(bundle.diagnostics.hydration).toMatchObject({
      degraded: true, degradedFacets: ["memory"], reason: "optional-hydration-budget"
    });
  });

  it("keeps a non-hydrating dataset healthy on absent runtime diagnostics and passes stamped ones through", () => {
    const dataset = createDemoDataset();
    const absent = buildContextBundle(dataset, frameInput).diagnostics.hydration;

    expect(absent).toMatchObject({ source: "derived", degraded: false });
    expect(absent.degradedFrom).toBeUndefined();
    expect(absent.reason).toBeUndefined();
    expect(absent.collections.documents?.status).not.toBe("degraded");

    setDatasetHydrationDiagnostics(dataset, {
      source: "derived",
      generatedAt: "2026-07-17T12:00:00.000Z",
      degraded: false,
      tables: []
    });
    const healthy = buildContextBundle(dataset, frameInput).diagnostics.hydration;

    expect(healthy).toMatchObject({
      source: "derived",
      generatedAt: "2026-07-17T12:00:00.000Z",
      degraded: false
    });
    expect(Object.keys(healthy).sort()).toEqual(["collections", "degraded", "generatedAt", "source"]);
  });
  it("carries complete and retention-bounded receipt coverage through bundle state", () => {
    const completeDataset = createDemoDataset();
    const complete = buildContextBundle(completeDataset, frameInput);
    expect(complete.receiptCoverage).toMatchObject({
      basis: "retained-records",
      complete: true
    });
    expect(complete.state.receiptCoverage).toEqual(complete.receiptCoverage);
    expect(complete.retrieval.receiptCoverage).toEqual(complete.receiptCoverage);

    const truncatedDataset = createDemoDataset();
    setDatasetHydrationDiagnostics(truncatedDataset, {
      source: "supabase",
      generatedAt: "2026-07-17T12:00:00.000Z",
      degraded: false,
      tables: [{
        table: "tool_call_receipts",
        collection: "receipts",
        status: "windowed",
        returned: truncatedDataset.receipts.length,
        window: truncatedDataset.receipts.length
      }]
    });
    const truncated = buildContextBundle(truncatedDataset, frameInput);

    expect(truncated.receiptCoverage).toMatchObject({
      basis: "retained-records",
      complete: false
    });
    expect(truncated.state.receiptCoverage).toEqual(truncated.receiptCoverage);
    expect(truncated.retrieval.receiptCoverage).toEqual(truncated.receiptCoverage);
    expect(truncated.diagnostics.hydration.collections.receipts?.status).toBe("windowed");
  });
});
