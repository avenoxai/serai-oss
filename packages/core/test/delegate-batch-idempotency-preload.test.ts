import { describe, expect, it, vi } from "vitest";
import { delegateBatchViaStore, resolveDelegateBatchReplayFanOutGroupId } from "../src/delegation.js";
import type { DelegateBatchInput, DelegateBatchResult, DelegateBatchRouteStore } from "../src/delegation.js";
import { createDemoDataset } from "../src/fixtures.js";
import { InMemoryHubStore } from "../src/store.js";

// Regression 2026-07-25. Narrowing the delegation hydration diet (commit 727c8945) removed the
// `receipts` facet, so prepareDelegateBatchOnStore's SYNCHRONOUS scan of the hydrated ledger for
// the prior batch receipt's idempotency key silently found nothing on Supabase. That receipt is
// load-bearing, not a fast path — delegation.ts reads fanOutGroupId, joinPolicy and
// contextSnapshotId off it:
//   fanOutGroupId = stringField(existingBatchReceipt?.metadata, "fanOutGroupId")
//                   ?? input.fanOutGroupId ?? randomUUID()
// so a retried batch without an explicit --fanOutGroupId would mint a BRAND NEW random group and
// silently split one fleet across two fan-outs, breaking the dedupe-safety delegate retries are
// documented to have. delegateBatchViaStore now keyed-preloads that one receipt first.

const BASE_INPUT = {
  workspaceId: "11111111-1111-4111-8111-111111111111",
  projectId: "22222222-2222-4222-8222-222222222222",
  actorId: "33333333-3333-4333-8333-333333333333",
  surface: "codex",
  items: [{ instructions: "lane one" }]
} as unknown as DelegateBatchInput;

function fakeStore(overrides: Partial<DelegateBatchRouteStore> = {}): {
  store: DelegateBatchRouteStore;
  preload: ReturnType<typeof vi.fn>;
} {
  const preload = vi.fn().mockResolvedValue(undefined);
  const store = {
    delegateBatch: vi.fn().mockReturnValue({ tasks: [] } as unknown as DelegateBatchResult),
    ensureReceiptLoadedByIdempotencyKey: preload,
    ...overrides
  } as unknown as DelegateBatchRouteStore;
  return { store, preload };
}

describe("delegateBatchViaStore keyed-preloads the prior batch receipt", () => {
  it("resolves the batch receipt by its idempotency scope before preparing the batch", async () => {
    const { store, preload } = fakeStore();

    await delegateBatchViaStore(store, { ...BASE_INPUT, idempotencyKey: "fleet-launch-abc" });

    expect(preload).toHaveBeenCalledTimes(1);
    expect(preload).toHaveBeenCalledWith({
      workspaceId: BASE_INPUT.workspaceId,
      projectId: BASE_INPUT.projectId,
      actorId: BASE_INPUT.actorId,
      // The batch receipt is minted under the ":hub_delegate_batch" suffix (delegation.ts),
      // NOT the bare caller key — preloading the bare key would resolve nothing.
      idempotencyKey: "fleet-launch-abc:hub_delegate_batch"
    });
  });

  it("preloads BEFORE dispatching, so the synchronous scan can see the receipt", async () => {
    const order: string[] = [];
    const preload = vi.fn().mockImplementation(async () => {
      order.push("preload");
      return undefined;
    });
    const store = {
      delegateBatch: vi.fn().mockImplementation(() => {
        order.push("delegateBatch");
        return { tasks: [] } as unknown as DelegateBatchResult;
      }),
      ensureReceiptLoadedByIdempotencyKey: preload
    } as unknown as DelegateBatchRouteStore;

    await delegateBatchViaStore(store, { ...BASE_INPUT, idempotencyKey: "k" });

    expect(order).toEqual(["preload", "delegateBatch"]);
  });

  it("runs an effect-time guard after preload and before dispatch", async () => {
    const order: string[] = [];
    const delegateBatch = vi.fn().mockImplementation(() => {
      order.push("delegateBatch");
      return { tasks: [] } as unknown as DelegateBatchResult;
    });
    const store = {
      delegateBatch,
      ensureReceiptLoadedByIdempotencyKey: vi.fn().mockImplementation(async () => {
        order.push("preload");
        return undefined;
      })
    } as unknown as DelegateBatchRouteStore;

    await expect(delegateBatchViaStore(
      store,
      { ...BASE_INPUT, idempotencyKey: "k" },
      {
        beforeEffect() {
          order.push("guard");
          throw new Error("ownership changed during receipt hydration");
        }
      }
    )).rejects.toThrow(/ownership changed/);

    expect(order).toEqual(["preload", "guard"]);
    expect(delegateBatch).not.toHaveBeenCalled();
  });

  it("preloads on the atomic route too — it prepares the batch the same way", async () => {
    const preload = vi.fn().mockResolvedValue(undefined);
    const delegateBatchAtomic = vi.fn().mockResolvedValue({ tasks: [] } as unknown as DelegateBatchResult);
    const store = {
      delegateBatch: vi.fn(),
      delegateBatchAtomic,
      ensureReceiptLoadedByIdempotencyKey: preload
    } as unknown as DelegateBatchRouteStore;

    await delegateBatchViaStore(store, { ...BASE_INPUT, idempotencyKey: "k" });

    expect(preload).toHaveBeenCalledTimes(1);
    expect(delegateBatchAtomic).toHaveBeenCalledTimes(1);
  });

  it("passes the same effect guard into the atomic backend", async () => {
    const beforeEffect = vi.fn();
    const delegateBatchAtomic = vi.fn().mockResolvedValue({ tasks: [] } as unknown as DelegateBatchResult);
    const { store } = fakeStore({ delegateBatchAtomic });

    await delegateBatchViaStore(store, { ...BASE_INPUT, idempotencyKey: "k" }, { beforeEffect });

    expect(delegateBatchAtomic).toHaveBeenCalledWith(
      expect.objectContaining({ idempotencyKey: "k" }),
      { beforeEffect }
    );
  });

  it("does not reach for a receipt when the caller supplied no idempotency key", async () => {
    const { store, preload } = fakeStore();

    await delegateBatchViaStore(store, BASE_INPUT);

    expect(preload).not.toHaveBeenCalled();
  });

  it("still delegates on a backend that hydrates the whole ledger and omits the hook", async () => {
    const delegateBatch = vi.fn().mockReturnValue({ tasks: [] } as unknown as DelegateBatchResult);
    const store = { delegateBatch } as unknown as DelegateBatchRouteStore;

    await expect(
      delegateBatchViaStore(store, { ...BASE_INPUT, idempotencyKey: "k" })
    ).resolves.toEqual({ tasks: [] });
    expect(delegateBatch).toHaveBeenCalledTimes(1);
  });
});

// A caller that names local state after the fan-out group (fleet launch reserves
// `fleets/<group>/manifest.json` before delegating) must know the group a replay will rejoin
// BEFORE it delegates, or every lost-response retry reserves under a group the hub refuses.
describe("resolveDelegateBatchReplayFanOutGroupId", () => {
  const demoScope = { workspaceId: "ws_demo", projectId: "proj_serai", actorId: "agent_codex" };

  it("returns the group a keyed batch stored, and nothing for another key or actor", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const committed = await delegateBatchViaStore(store, {
      ...demoScope,
      surface: "codex",
      idempotencyKey: "replay-lookup",
      items: [{ instructions: "lane one" }]
    } as DelegateBatchInput);

    await expect(resolveDelegateBatchReplayFanOutGroupId(store, { ...demoScope, idempotencyKey: "replay-lookup" }))
      .resolves.toBe(committed.fanOutGroupId);
    await expect(resolveDelegateBatchReplayFanOutGroupId(store, { ...demoScope, idempotencyKey: "never-used" }))
      .resolves.toBeUndefined();
    await expect(resolveDelegateBatchReplayFanOutGroupId(store, { ...demoScope, actorId: "agent_claude", idempotencyKey: "replay-lookup" }))
      .resolves.toBeUndefined();
    // The replay itself agrees with the lookup, even over an explicit different group.
    const replayed = await delegateBatchViaStore(store, {
      ...demoScope,
      surface: "codex",
      idempotencyKey: "replay-lookup",
      fanOutGroupId: "some-other-group",
      items: [{ instructions: "lane one" }]
    } as DelegateBatchInput);
    expect(replayed.fanOutGroupId).toBe(committed.fanOutGroupId);
  });

  it("does no read without an idempotency key", async () => {
    const { store, preload } = fakeStore();
    await expect(resolveDelegateBatchReplayFanOutGroupId(store, { ...BASE_INPUT })).resolves.toBeUndefined();
    expect(preload).not.toHaveBeenCalled();
  });

  it("keyed-preloads the batch receipt like delegateBatchViaStore, for backends that do not hydrate receipts", async () => {
    const preload = vi.fn().mockResolvedValue({
      idempotencyKey: "lost-response:hub_delegate_batch",
      metadata: { fanOutGroupId: "group-from-keyed-read" }
    });
    const store = {
      snapshot: () => ({ receipts: [] }),
      ensureReceiptLoadedByIdempotencyKey: preload
    } as unknown as DelegateBatchRouteStore;

    await expect(resolveDelegateBatchReplayFanOutGroupId(store, { ...BASE_INPUT, idempotencyKey: "lost-response" }))
      .resolves.toBe("group-from-keyed-read");
    expect(preload).toHaveBeenCalledWith({
      workspaceId: BASE_INPUT.workspaceId,
      projectId: BASE_INPUT.projectId,
      actorId: BASE_INPUT.actorId,
      idempotencyKey: "lost-response:hub_delegate_batch"
    });
  });
});
