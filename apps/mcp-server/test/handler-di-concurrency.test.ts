import { afterEach, describe, expect, it, vi } from "vitest";
import { createReceipt } from "@serai/core";
import type { DeferredToolEntry, ToolHandlerContext } from "../src/tool-loader.js";

const INPUT = {
  workspaceId: "ws_demo",
  projectId: "proj_serai",
  actorId: "agent_codex",
  surface: "mcp"
};

function entry(handler: DeferredToolEntry["handler"]): DeferredToolEntry {
  return { description: "handler DI concurrency probe", inputSchema: {}, handler, options: {} };
}

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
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
  context.getRuntimeStoreExtras().flush = vi.fn(async () => undefined);
  context.getRuntimeStoreExtras().drainStatus = vi.fn(() => ({ pending: 0 }));
  context.getRuntimeStoreExtras().settleDeferred = vi.fn(() => ({ pendingCount: 0 }));
  return context;
}

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  vi.resetModules();
});

describe("executeToolEntry injected handler context concurrency", () => {
  it("runs two read handlers concurrently on independent hydrated snapshots", async () => {
    const context = await loadContext();
    const release = deferred();
    const firstStarted = deferred();
    const secondStarted = deferred();
    const handlerContexts: ToolHandlerContext[] = [];

    const first = context.executeToolEntry(
      "hub_list_modes",
      entry(async (_input, handlerContext) => {
        if (!handlerContext) throw new Error("missing handler context");
        handlerContexts.push(handlerContext);
        firstStarted.resolve();
        await release.promise;
        return context.jsonResponse({ call: "first" });
      }),
      INPUT
    );
    await firstStarted.promise;

    const second = context.executeToolEntry(
      "hub_get_active_mode",
      entry(async (_input, handlerContext) => {
        if (!handlerContext) throw new Error("missing handler context");
        handlerContexts.push(handlerContext);
        secondStarted.resolve();
        await release.promise;
        return context.jsonResponse({ call: "second" });
      }),
      INPUT
    );

    await secondStarted.promise;
    expect(handlerContexts).toHaveLength(2);
    expect(handlerContexts[0]!.store).not.toBe(context.getRuntimeStore());
    expect(handlerContexts[1]!.store).not.toBe(context.getRuntimeStore());
    expect(handlerContexts[0]!.store).not.toBe(handlerContexts[1]!.store);

    release.resolve();
    await Promise.all([first, second]);
  });

  it("keeps a mutation's full handler span exclusive from a concurrent read", async () => {
    const context = await loadContext();
    const releaseMutation = deferred();
    const mutationStarted = deferred();
    let readStarted = false;

    const mutation = context.executeToolEntry(
      "hub_create_document",
      entry(async (_input, handlerContext) => {
        if (!handlerContext) throw new Error("missing handler context");
        expect(handlerContext.store).toBe(context.getRuntimeStore());
        mutationStarted.resolve();
        await releaseMutation.promise;
        return context.jsonResponse({ mutation: "done" });
      }),
      INPUT
    );
    await mutationStarted.promise;

    const read = context.executeToolEntry(
      "hub_list_modes",
      entry(async () => {
        readStarted = true;
        return context.jsonResponse({ read: "done" });
      }),
      INPUT
    );
    await Promise.resolve();
    await Promise.resolve();
    expect(readStarted).toBe(false);

    releaseMutation.resolve();
    await mutation;
    await read;
    expect(readStarted).toBe(true);
  });

  it("persists side effects from receipt-producing read surfaces exactly once", async () => {
    const context = await loadContext();
    const before = context.getRuntimeStore().snapshot().receipts.length;
    let receiptId: string | undefined;

    await context.executeToolEntry(
      "hub_get_context_frame",
      entry(async (_input, handlerContext) => {
        if (!handlerContext) throw new Error("missing handler context");
        expect(handlerContext.store).toBe(context.getRuntimeStore());
        const receipt = handlerContext.store.appendReceipt(createReceipt({
          workspaceId: INPUT.workspaceId,
          projectId: INPUT.projectId,
          actorId: INPUT.actorId,
          toolName: "hub_get_context_frame",
          riskLevel: "read",
          status: "executed",
          input: {},
          outputHash: "handler-di-receipt"
        }));
        receiptId = receipt.id;
        return context.jsonResponse({ receipt });
      }),
      INPUT
    );

    expect(receiptId).toBeDefined();
    expect(context.getRuntimeStore().snapshot().receipts).toHaveLength(before + 1);
    expect(context.getRuntimeStore().snapshot().receipts.filter((receipt) => receipt.id === receiptId)).toHaveLength(1);
  });
});
