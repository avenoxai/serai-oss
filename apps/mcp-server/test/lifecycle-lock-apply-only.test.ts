import { createReceipt, type RefreshHandle, type SupabaseRefreshOptions } from "@serai/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { DeferredToolEntry, ToolHandlerContext } from "../src/tool-loader.js";

const INPUT = {
  workspaceId: "ws_demo",
  projectId: "proj_serai",
  actorId: "agent_codex",
  surface: "mcp"
};

type ServerContext = typeof import("../src/server-context.js");

function entry(handler: DeferredToolEntry["handler"]): DeferredToolEntry {
  return { description: "prepare/apply lifecycle probe", inputSchema: {}, handler, options: {} };
}

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function handleFor(
  scope: { workspaceId?: string; projectId?: string },
  options: SupabaseRefreshOptions,
  payload: unknown = {}
): RefreshHandle {
  const sections = options.sections ?? [];
  const scopeKey = JSON.stringify(scope);
  const fetchedAt = new Date().toISOString();
  return {
    scopeKey,
    sections,
    plannedFacets: sections,
    freshnessPolicyGeneration: 0,
    freshnessInvalidationGenerations: [],
    fetchedAt,
    prepared: { scopeKey, sections, fetchedAt, payload }
  };
}

async function loadContext(): Promise<ServerContext> {
  vi.resetModules();
  vi.stubEnv("SERAI_MCP_NO_AUTOSTART", "1");
  vi.stubEnv("SERAI_RUNTIME_MODE", "demo");
  vi.stubEnv("SERAI_MCP_SURFACE", "mcp");
  vi.stubEnv("SERAI_STORE_PATH", "");
  vi.stubEnv("SUPABASE_URL", "");
  vi.stubEnv("NEXT_PUBLIC_SUPABASE_URL", "");
  vi.stubEnv("SUPABASE_SERVICE_ROLE_KEY", "");
  vi.stubEnv("SUPABASE_JWT_SECRET", "");
  vi.stubEnv("SERAI_HUB_TOKEN", "");
  vi.stubEnv("SERAI_HUB_TOKEN_SECRET", "");
  const context = await import("../src/server-context.js");
  context.getRuntimeStoreExtras().refresh = vi.fn(async () => undefined);
  context.getRuntimeStoreExtras().flush = vi.fn(async () => undefined);
  context.getRuntimeStoreExtras().drainStatus = vi.fn(() => ({ pending: 0 }));
  context.getRuntimeStoreExtras().settleDeferred = vi.fn(() => ({ pendingCount: 0 }));
  return context;
}

function installNoopPreparedSeam(context: ServerContext): void {
  context.getRuntimeStoreExtras().prepareRefresh = vi.fn(async (scope = {}, options = {}) =>
    handleFor(scope, options)
  );
  context.getRuntimeStoreExtras().commitRefresh = vi.fn();
}

async function waitUntil(predicate: () => boolean): Promise<void> {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    if (predicate()) return;
    await Promise.resolve();
  }
  throw new Error("condition was not reached within 100 microtasks");
}

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  vi.resetModules();
});

describe("executeToolEntry prepare/apply lifecycle", () => {
  it("preserves the receipt chain when a stale cross-scope prepare overlaps a mutation", async () => {
    const context = await loadContext();
    const dataset = context.getRuntimeStore().snapshot();
    dataset.projects.push({ ...dataset.projects[0]!, id: "proj_second", name: "Second project" });
    const facetBarrier = deferred();
    let waitingFacets = 0;
    context.getRuntimeStoreExtras().prepareRefresh = vi.fn(async (scope = {}, options = {}) => {
      const capturedReceipts = [...context.getRuntimeStore().snapshot().receipts];
      if (!(options.sections ?? []).every((section: string) => section === "kernel")) {
        waitingFacets += 1;
        if (waitingFacets === 2) facetBarrier.resolve();
        await facetBarrier.promise;
      }
      return handleFor(scope, options, { capturedReceipts });
    });
    context.getRuntimeStoreExtras().commitRefresh = vi.fn((handle) => {
      const payload = handle.prepared.payload as { capturedReceipts?: typeof dataset.receipts };
      if (payload.capturedReceipts) {
        context.getRuntimeStore().snapshot().receipts = [...payload.capturedReceipts];
      }
    });

    const receiptIds = [
      "00000000-0000-4000-8000-000000000091",
      "00000000-0000-4000-8000-000000000092"
    ];
    const invoke = (projectId: string, receiptId: string) => context.executeToolEntry(
      "hub_invoke_tool",
      entry(async (_scopedInput, handlerContext) => {
        if (!handlerContext) throw new Error("missing handler context");
        const receipt = handlerContext.store.appendReceipt(createReceipt({
          id: receiptId,
          workspaceId: INPUT.workspaceId,
          actorId: INPUT.actorId,
          toolName: "hub.lifecycle_overlap_probe",
          riskLevel: "write",
          status: "executed",
          input: { projectId }
        }));
        return context.jsonResponse({ receiptId: receipt.id });
      }),
      { ...INPUT, projectId }
    );

    await Promise.all([
      invoke(INPUT.projectId, receiptIds[0]!),
      invoke("proj_second", receiptIds[1]!)
    ]);

    const appended = context.getRuntimeStore().snapshot().receipts
      .filter((receipt) => receiptIds.includes(receipt.id))
      .sort((left, right) => Number(left.sequence) - Number(right.sequence));
    expect(appended).toHaveLength(2);
    expect(appended[1]!.sequence).toBe(Number(appended[0]!.sequence) + 1);
    expect(appended[1]!.previousReceiptHash).toBe(appended[0]!.receiptHash);
  });

  it("collapses identical concurrent option bags to one prepared read set", async () => {
    const context = await loadContext();
    const releaseRead = deferred();
    const sharedHandle = handleFor(
      { workspaceId: INPUT.workspaceId, projectId: INPUT.projectId },
      { sections: ["kernel"] }
    );
    let callers = 0;
    let readSets = 0;
    let flight: Promise<RefreshHandle> | undefined;
    context.getRuntimeStoreExtras().prepareRefresh = vi.fn(async () => {
      callers += 1;
      if (!flight) {
        readSets += 1;
        flight = releaseRead.promise.then(() => sharedHandle);
      }
      return flight;
    });
    context.getRuntimeStoreExtras().commitRefresh = vi.fn();
    const handler = vi.fn(async () => context.jsonResponse({ agents: [] }));

    const calls = Array.from({ length: 3 }, () => context.executeToolEntry(
      "hub_list_agents",
      entry(handler),
      INPUT
    ));
    await waitUntil(() => callers === 3);
    releaseRead.resolve();
    await Promise.all(calls);

    expect(readSets).toBe(1);
    expect(context.getRuntimeStoreExtras().commitRefresh).toHaveBeenCalledOnce();
    expect(handler).toHaveBeenCalledTimes(3);
  });

  it("lets scope B finish while scope A is still preparing", async () => {
    const context = await loadContext();
    const dataset = context.getRuntimeStore().snapshot();
    dataset.projects.push({ ...dataset.projects[0]!, id: "proj_second", name: "Second project" });
    const releaseA = deferred();
    const aStarted = deferred();
    installNoopPreparedSeam(context);
    context.getRuntimeStoreExtras().prepareRefresh = vi.fn(async (scope = {}, options = {}) => {
      if (scope.projectId === INPUT.projectId) {
        aStarted.resolve();
        await releaseA.promise;
      }
      return handleFor(scope, options);
    });
    const order: string[] = [];

    const callA = context.executeToolEntry(
      "hub_list_agents",
      entry(async () => {
        order.push("A:handler");
        return context.jsonResponse({ scope: "A" });
      }),
      INPUT
    );
    await aStarted.promise;
    const callB = context.executeToolEntry(
      "hub_list_agents",
      entry(async () => {
        order.push("B:handler");
        return context.jsonResponse({ scope: "B" });
      }),
      { ...INPUT, projectId: "proj_second" }
    );
    await callB;
    expect(order).toEqual(["B:handler"]);

    releaseA.resolve();
    await callA;
    expect(order).toEqual(["B:handler", "A:handler"]);
  });

  it("keeps discovery identity hydration to exactly one prepare", async () => {
    const context = await loadContext();
    installNoopPreparedSeam(context);

    await context.executeToolEntry(
      "hub_find_tools",
      entry(async () => context.jsonResponse({ hits: [] })),
      { ...INPUT, query: "context", scope: "catalog", hubToken: "" }
    );

    expect(context.getRuntimeStoreExtras().prepareRefresh).toHaveBeenCalledOnce();
    expect(context.getRuntimeStoreExtras().prepareRefresh).toHaveBeenCalledWith(
      { workspaceId: INPUT.workspaceId, projectId: INPUT.projectId },
      expect.objectContaining({ sections: ["kernel", "capabilities"] })
    );
  });

  it("retains the in-lock refresh fallback when prepareRefresh is absent", async () => {
    const context = await loadContext();
    delete context.getRuntimeStoreExtras().prepareRefresh;
    delete context.getRuntimeStoreExtras().commitRefresh;
    const refresh = vi.fn(async () => undefined);
    context.getRuntimeStoreExtras().refresh = refresh;
    const handler = vi.fn(async () => context.jsonResponse({ activeMode: null }));

    await context.executeToolEntry("hub_get_active_mode", entry(handler), INPUT);

    expect(refresh).toHaveBeenCalledTimes(2);
    expect(handler).toHaveBeenCalledOnce();
  });

  it("fails loudly when a store exposes prepareRefresh without commitRefresh", async () => {
    const context = await loadContext();
    context.getRuntimeStoreExtras().prepareRefresh = vi.fn(async (scope = {}, options = {}) =>
      handleFor(scope, options)
    );
    delete context.getRuntimeStoreExtras().commitRefresh;

    await expect(context.executeToolEntry(
      "hub_get_active_mode",
      entry(async (_input, _handlerContext?: ToolHandlerContext) => context.jsonResponse({})),
      INPUT
    )).rejects.toThrow(/^Runtime store prepareRefresh requires commitRefresh\.$/);
  });
});
