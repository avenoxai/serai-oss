import { afterEach, describe, expect, it, vi } from "vitest";
import type { DeferredToolEntry } from "../src/tool-loader.js";

const INPUT = {
  workspaceId: "ws_demo",
  projectId: "proj_serai",
  actorId: "agent_codex",
  surface: "mcp"
};

function entry(handler: DeferredToolEntry["handler"]): DeferredToolEntry {
  return { description: "abort propagation probe", inputSchema: {}, handler, options: {} };
}

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

async function loadContext(phases: string[] = []) {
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
  await import("../src/index.js");
  const context = await import("../src/server-context.js");
  context.getRuntimeStoreExtras().prepareRefresh = vi.fn(async (scope = {}, options = {}) => {
    const sections = options.sections ?? [];
    const phase = sections.join(",");
    phases.push(`prepare:${phase}:start`);
    await context.getRuntimeStoreExtras().refresh?.(scope, options);
    phases.push(`prepare:${phase}:complete`);
    const fetchedAt = new Date().toISOString();
    return {
      scopeKey: JSON.stringify(scope),
      sections,
      plannedFacets: sections,
      freshnessPolicyGeneration: 0,
      freshnessInvalidationGenerations: [],
      fetchedAt,
      prepared: { scopeKey: JSON.stringify(scope), sections, fetchedAt, payload: {} }
    };
  });
  context.getRuntimeStoreExtras().commitRefresh = vi.fn(() => {
    phases.push("commit");
  });
  context.getRuntimeStoreExtras().flush = vi.fn(async () => {
    phases.push("flush");
  });
  context.getRuntimeStoreExtras().drainStatus = vi.fn(() => ({ pending: 0 }));
  context.getRuntimeStoreExtras().settleDeferred = vi.fn(() => ({ pendingCount: 0 }));
  return context;
}

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  vi.resetModules();
});

describe("MCP request AbortSignal propagation", () => {
  it("rejects a cancellation observed before lifecycle entry with no store side effects", async () => {
    const phases: string[] = [];
    const context = await loadContext(phases);
    const controller = new AbortController();
    const handler = vi.fn(async () => context.jsonResponse({ ok: true }));
    const receiptCountBefore = context.getRuntimeStore().snapshot().receipts.length;

    controller.abort("already-cancelled");
    phases.push("cancel:observed");

    await expect(context.executeToolEntry(
      "hub_get_active_mode",
      entry(handler),
      INPUT,
      { signal: controller.signal }
    )).rejects.toMatchObject({
      code: "REQUEST_CANCELLED",
      message: expect.stringMatching(/^MCP request was cancelled during hydration\.$/)
    });

    expect(phases).toEqual(["cancel:observed"]);
    expect(context.getRuntimeStoreExtras().flush).not.toHaveBeenCalled();
    expect(context.getRuntimeStoreExtras().prepareRefresh).not.toHaveBeenCalled();
    expect(context.getRuntimeStoreExtras().commitRefresh).not.toHaveBeenCalled();
    expect(handler).not.toHaveBeenCalled();
    expect(context.getRuntimeStore().snapshot().receipts).toHaveLength(receiptCountBefore);
  });

  it("rejects a mid-hydration cancellation after only the pre-prepare flush", async () => {
    const phases: string[] = [];
    const context = await loadContext(phases);
    const hydrationStarted = deferred();
    const controller = new AbortController();
    const handler = vi.fn(async () => context.jsonResponse({ ok: true }));
    const receiptCountBefore = context.getRuntimeStore().snapshot().receipts.length;
    context.getRuntimeStoreExtras().refresh = vi.fn(async (_scope, options) => {
      phases.push("hydrate:start");
      hydrationStarted.resolve();
      await new Promise<never>((_resolve, reject) => {
        options?.signal?.addEventListener("abort", () => {
          phases.push("cancel:observed");
          reject(Object.assign(new Error("core hydration abort"), {
            name: "AbortError",
            code: "hydration_aborted"
          }));
        }, { once: true });
      });
    });

    const call = context.executeToolEntry(
      "hub_get_active_mode",
      entry(handler),
      INPUT,
      { signal: controller.signal }
    );
    await hydrationStarted.promise;
    controller.abort("bare-string-reason-must-not-escape");

    await expect(call).rejects.toMatchObject({
      code: "REQUEST_CANCELLED",
      message: expect.stringMatching(/^MCP request was cancelled during hydration\.$/)
    });
    expect(handler).not.toHaveBeenCalled();
    expect(phases).toEqual([
      "flush",
      "prepare:kernel:start",
      "hydrate:start",
      "cancel:observed"
    ]);
    expect(context.getRuntimeStoreExtras().flush).toHaveBeenCalledOnce();
    expect(context.getRuntimeStoreExtras().prepareRefresh).toHaveBeenCalledOnce();
    expect(context.getRuntimeStoreExtras().commitRefresh).not.toHaveBeenCalled();
    expect(context.getRuntimeStore().snapshot().receipts).toHaveLength(receiptCountBefore);
  });

  it("releases the store lifecycle chain after cancellation so the next read starts immediately", async () => {
    const context = await loadContext();
    const hydrationStarted = deferred();
    const controller = new AbortController();
    const order: string[] = [];
    context.getRuntimeStoreExtras().refresh = vi.fn(async (_scope, options) => {
      order.push("cancelled:hydrate");
      hydrationStarted.resolve();
      await new Promise<never>((_resolve, reject) => {
        options?.signal?.addEventListener("abort", () => {
          reject(Object.assign(new Error("cancel"), { name: "AbortError", code: "hydration_aborted" }));
        }, { once: true });
      });
    });
    const cancelled = context.executeToolEntry(
      "hub_get_active_mode",
      entry(async () => context.jsonResponse({ call: "cancelled" })),
      INPUT,
      { signal: controller.signal }
    );
    await hydrationStarted.promise;
    controller.abort();
    await expect(cancelled).rejects.toMatchObject({ code: "REQUEST_CANCELLED" });

    context.getRuntimeStoreExtras().refresh = vi.fn(async () => {
      order.push("next:hydrate");
    });
    await context.executeToolEntry(
      "hub_get_active_mode",
      entry(async () => {
        order.push("next:handler");
        return context.jsonResponse({ call: "next" });
      }),
      INPUT
    );

    expect(order).toEqual(["cancelled:hydrate", "next:hydrate", "next:hydrate", "next:handler"]);
  });

  it("does not interrupt a handler that already started", async () => {
    const context = await loadContext();
    const controller = new AbortController();
    const handlerStarted = deferred();
    const releaseHandler = deferred();
    context.getRuntimeStoreExtras().refresh = vi.fn(async () => undefined);

    const call = context.executeToolEntry(
      "hub_get_active_mode",
      entry(async () => {
        handlerStarted.resolve();
        await releaseHandler.promise;
        return context.jsonResponse({ completed: true });
      }),
      INPUT,
      { signal: controller.signal }
    );
    await handlerStarted.promise;
    controller.abort();
    releaseHandler.resolve();

    await expect(call).resolves.toMatchObject({
      content: [{ type: "text", text: "{\"completed\":true}" }]
    });
  });

  it("passes the exact SDK signal through the hydration option bag", async () => {
    const context = await loadContext();
    const controller = new AbortController();
    const refresh = vi.fn(async () => undefined);
    context.getRuntimeStoreExtras().refresh = refresh;

    await context.executeToolEntry(
      "hub_get_active_mode",
      entry(async () => context.jsonResponse({ ok: true })),
      INPUT,
      { signal: controller.signal }
    );

    expect(refresh).toHaveBeenCalledWith(
      expect.any(Object),
      expect.objectContaining({ signal: controller.signal })
    );
  });

  it("forwards an aborted hub_call signal into the inner dispatch", async () => {
    const context = await loadContext();
    const controller = new AbortController();
    controller.abort("do-not-throw-this-string");
    process.env.SERAI_HUB_TOKEN = "present-only-to-force-the-authenticated-discovery-path";

    await expect(context.dispatchActiveToolCall("hub_call", {
      tool: "hub_find_tools",
      input: { query: "context", scope: "catalog" }
    }, { signal: controller.signal })).rejects.toMatchObject({
      code: "REQUEST_CANCELLED",
      message: expect.stringMatching(/^MCP request was cancelled during hydration\.$/)
    });
  });
});
