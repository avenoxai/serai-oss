import { describe, expect, it } from "vitest";
import { createDemoDataset, InMemoryHubStore, type HubDataset } from "@serai/core";
import { createTunnelMcpHandler } from "../src/http.js";
import { runExclusiveOnStore } from "../src/server-context.js";
import type { TunnelOAuthConfig } from "../src/oauth.js";

// H13 regression: the runtime store is a process-global singleton shared by the stdio
// dispatch and the HTTP tunnel (index.ts wires both to the same instance). The per-call
// hydrate -> handler -> flush lifecycle mutates that shared snapshot; on the live backend
// refresh REPLACES facets for one scope and appendReceipt derives sequence/previousReceiptHash
// from the hydrated receipts window. Without serialization two concurrent calls can overlap
// and corrupt the WORM chain. runExclusiveOnStore serializes the lifecycle per store instance.

describe("runExclusiveOnStore (H13 per-store lifecycle mutex)", () => {
  it("serializes operations sharing a key and never interleaves them", async () => {
    const key = {};
    const order: string[] = [];
    const op = (tag: string) => async () => {
      order.push(`${tag}:enter`);
      await Promise.resolve();
      await Promise.resolve();
      order.push(`${tag}:exit`);
    };

    await Promise.all([runExclusiveOnStore(key, op("A")), runExclusiveOnStore(key, op("B"))]);

    // Strict serialization: A fully completes before B starts.
    expect(order).toEqual(["A:enter", "A:exit", "B:enter", "B:exit"]);
  });

  it("runs operations on DISTINCT keys in parallel (no global bottleneck)", async () => {
    const k1 = {};
    const k2 = {};
    const log: string[] = [];
    const op = (tag: string) => async () => {
      log.push(`${tag}:enter`);
      await new Promise((resolve) => setTimeout(resolve, 0));
      log.push(`${tag}:exit`);
    };

    await Promise.all([runExclusiveOnStore(k1, op("X")), runExclusiveOnStore(k2, op("Y"))]);

    // Both entered before either exited => the two stores were not serialized against each other.
    expect(log.slice(0, 2).sort()).toEqual(["X:enter", "Y:enter"]);
  });

  it("does not wedge the lock when an operation rejects", async () => {
    const key = {};
    await expect(runExclusiveOnStore(key, async () => { throw new Error("boom"); })).rejects.toThrow("boom");
    // A later operation on the same key still runs.
    await expect(runExclusiveOnStore(key, async () => "ok")).resolves.toBe("ok");
  });

  it("preserves return values and rejections of the wrapped operation", async () => {
    const key = {};
    await expect(runExclusiveOnStore(key, async () => 42)).resolves.toBe(42);
    await expect(runExclusiveOnStore(key, async () => { throw new Error("nope"); })).rejects.toThrow("nope");
  });
});

// A store whose refresh blocks on a gate the test controls and counts its entries. Two
// concurrent tunnel calls on the SAME instance must not both enter refresh: the second is
// queued behind the per-store mutex until the first call's full lifecycle completes.
class GatedRefreshStore extends InMemoryHubStore {
  refreshEntries = 0;
  private readonly gate: Promise<void>;
  private openGate!: () => void;

  constructor(dataset: HubDataset) {
    super(dataset);
    this.gate = new Promise<void>((resolve) => {
      this.openGate = resolve;
    });
  }

  async refresh(): Promise<void> {
    this.refreshEntries += 1;
    await this.gate;
  }

  async flush(): Promise<void> {}

  release(): void {
    this.openGate();
  }
}

function staticConfig(token: string, actorId: string): TunnelOAuthConfig {
  return { staticToken: token, staticWorkspaceId: "ws_demo", staticActorId: actorId, required: true };
}

describe("createTunnelMcpHandler H13 — concurrent calls on the shared store are serialized", () => {
  it("blocks a second concurrent lifecycle on the per-store mutex until the first finishes", async () => {
    const store = new GatedRefreshStore(createDemoDataset());
    const handlerA = createTunnelMcpHandler({ store, config: staticConfig("tok-a", "agent_codex"), enableLegacyContextBundle: true });
    const handlerB = createTunnelMcpHandler({ store, config: staticConfig("tok-b", "agent_readonly"), enableLegacyContextBundle: true });

    const pA = handlerA({
      headers: { authorization: "Bearer tok-a" },
      body: { tool: "hub_get_context", input: { projectId: "proj_serai" } }
    });
    const pB = handlerB({
      headers: { authorization: "Bearer tok-b" },
      body: { tool: "hub_get_context", input: { projectId: "proj_serai" } }
    });

    // Drain all queued microtasks while both calls race for the lock. With the mutex, only
    // the first call has entered refresh; the second is parked on the lock. Without the
    // mutex BOTH would have entered refresh (refreshEntries === 2) — the corruption window.
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(store.refreshEntries).toBe(1);

    store.release();
    const [rA, rB] = await Promise.all([pA, pB]);
    expect(rA.status).toBe(200);
    expect(rB.status).toBe(200);
    // Both lifecycles ran their single refresh once the lock was released in turn.
    expect(store.refreshEntries).toBe(2);
  });
});
