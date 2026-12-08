import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { RefreshHandle, SupabaseRefreshOptions } from "@serai/core";
import type { DeferredToolEntry } from "../src/tool-loader.js";

const INPUT = {
  workspaceId: "ws_demo",
  projectId: "proj_serai",
  actorId: "agent_codex",
  surface: "mcp"
};

function entry(handler: DeferredToolEntry["handler"]): DeferredToolEntry {
  return { description: "lifecycle settlement probe", inputSchema: {}, handler, options: {} };
}

async function loadContext() {
  vi.resetModules();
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
  return context;
}

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  vi.resetModules();
});

describe("executeToolEntry settlement lifecycle", () => {
  it("defers a pending read settlement without flushing beyond the refresh contract", async () => {
    const context = await loadContext();
    const order: string[] = [];
    const flush = vi.fn(async () => { order.push("flush"); });
    const settleDeferred = vi.fn(() => ({ pendingCount: 1 }));
    context.getRuntimeStoreExtras().flush = flush;
    context.getRuntimeStoreExtras().drainStatus = vi.fn(() => ({ pending: 1 }));
    context.getRuntimeStoreExtras().settleDeferred = settleDeferred;
    context.getRuntimeStoreExtras().prepareRefresh = vi.fn(async (
      scope = {},
      options: SupabaseRefreshOptions = {}
    ): Promise<RefreshHandle> => {
      order.push("prepare");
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
        prepared: { scopeKey, sections, fetchedAt, payload: {} }
      };
    });
    context.getRuntimeStoreExtras().commitRefresh = vi.fn(() => { order.push("apply"); });

    await context.executeToolEntry(
      "hub_get_active_mode",
      entry(async () => {
        order.push("handler");
        return context.jsonResponse({ activeMode: null });
      }),
      INPUT
    );

    expect(settleDeferred).toHaveBeenCalledOnce();
    // SupabaseHubStore.refresh has always flushed once before every fetch. The
    // prepare/apply seam restores that real contract; deferred settlement adds no
    // post-handler flush of its own.
    expect(order).toEqual([
      "flush", "prepare", "apply",
      "flush", "prepare", "apply",
      "handler"
    ]);
    expect(flush).toHaveBeenCalledTimes(2);
  });

  it.each(["hub_invoke_tool", "hub_request_approval", "hub_record_receipt", "hub_hook_event"])(
    "keeps %s synchronous on success",
    async (toolName) => {
      const context = await loadContext();
      const flush = vi.fn(async () => undefined);
      const settleDeferred = vi.fn(() => ({ pendingCount: 1 }));
      context.getRuntimeStoreExtras().flush = flush;
      context.getRuntimeStoreExtras().drainStatus = vi.fn(() => ({ pending: 1 }));
      context.getRuntimeStoreExtras().settleDeferred = settleDeferred;

      await context.executeToolEntry(
        toolName,
        entry(async () => context.jsonResponse({ ok: true })),
        INPUT
      );

      expect(flush).toHaveBeenCalledOnce();
      expect(settleDeferred).not.toHaveBeenCalled();
    }
  );

  it("keeps the error leg synchronous for a normally deferred mutation", async () => {
    const context = await loadContext();
    const flush = vi.fn(async () => undefined);
    const settleDeferred = vi.fn(() => ({ pendingCount: 1 }));
    context.getRuntimeStoreExtras().flush = flush;
    context.getRuntimeStoreExtras().drainStatus = vi.fn(() => ({ pending: 1 }));
    context.getRuntimeStoreExtras().settleDeferred = settleDeferred;

    await expect(context.executeToolEntry(
      "hub_create_document",
      entry(async () => { throw new Error("handler failed"); }),
      INPUT
    )).rejects.toThrow("handler failed");

    expect(flush).toHaveBeenCalledOnce();
    expect(settleDeferred).not.toHaveBeenCalled();
  });

  it("allows an independent read while the prior read's deferred persistence is still pending", async () => {
    const context = await loadContext();
    let finishSettlement!: () => void;
    let settlementFinished = false;
    const settlement = new Promise<void>((resolve) => { finishSettlement = resolve; });
    context.getRuntimeStoreExtras().flush = vi.fn(async () => undefined);
    context.getRuntimeStoreExtras().drainStatus = vi.fn(() => ({ pending: 1 }));
    context.getRuntimeStoreExtras().settleDeferred = vi.fn(() => {
      void settlement.then(() => { settlementFinished = true; });
      return { pendingCount: 1 };
    });

    await context.executeToolEntry(
      "hub_get_active_mode",
      entry(async () => context.jsonResponse({ call: "first" })),
      INPUT
    );

    let secondReadRan = false;
    await context.executeToolEntry(
      "hub_list_modes",
      entry(async () => {
        secondReadRan = true;
        return context.jsonResponse({ call: "second" });
      }),
      INPUT
    );

    expect(secondReadRan).toBe(true);
    expect(settlementFinished).toBe(false);
    finishSettlement();
    await settlement;
  });
});

describe("MCP process exit drain wiring", () => {
  it("installs the core exit drain exactly once on the autostart path", () => {
    const source = readFileSync(new URL("../src/index.ts", import.meta.url), "utf8");

    expect(source.match(/installProcessExitDrain\(/g)).toHaveLength(1);
    expect(source).toContain('if (process.env.SERAI_MCP_NO_AUTOSTART !== "1")');
    // W-36-20: the store is reached through the memoized accessor inside the autostart guard.
    expect(source).toContain("const store = getRuntimeStore();");
    expect(source).toContain("installProcessExitDrain({ flush: store.flush.bind(store) });");
  });
});
