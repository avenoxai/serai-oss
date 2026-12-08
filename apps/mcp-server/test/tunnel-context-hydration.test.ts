import { describe, expect, it, vi } from "vitest";
import {
  createDemoDataset,
  InMemoryHubStore,
  type ContextBundle,
  type ContextBundleInput,
  type HubDataset,
  type HubStoreHydrationFacetName
} from "@serai/core";
import { createTunnelMcpHandler } from "../src/http.js";
import type { TunnelOAuthConfig } from "../src/oauth.js";

// H1 regression: the HTTP tunnel must hydrate the same required context facets as
// stdio before compilation. Both surfaces now prepare the shared read plan once,
// then compile the hydrated snapshot without a second backend refresh. A kernel-only
// preparation would still serve a cold or residual snapshot for optional context.

const STATIC_CONFIG: TunnelOAuthConfig = {
  staticToken: "tunnel-h1-token",
  staticWorkspaceId: "ws_demo",
  staticActorId: "agent_codex",
  required: true
};
const AUTH = `Bearer ${STATIC_CONFIG.staticToken}`;

// Models a durable-backend store whose in-memory snapshot is COLD for the non-kernel
// facets until a refresh hydrates them. refresh() is section-aware (non-destructive
// partial hydration, exactly like the live store). The legacy getContextAsync API
// performs its own refresh; the current tunnel prepares the shared read plan before
// compiling the snapshot, so that legacy fallback is unnecessary.
class LazyHydrationStore extends InMemoryHubStore {
  readonly refreshLog: string[][] = [];

  constructor(
    private readonly durable: { memories: HubDataset["memories"]; skills: HubDataset["skills"] },
    cold: HubDataset
  ) {
    super(cold);
  }

  async refresh(
    _input?: { workspaceId?: string; projectId?: string },
    options?: { sections?: HubStoreHydrationFacetName[] }
  ): Promise<void> {
    const sections = options?.sections;
    this.refreshLog.push([...(sections ?? ["<all>"])]);
    const wants = (facet: string) => !sections || sections.includes(facet as HubStoreHydrationFacetName);
    if (wants("memory")) this.dataset.memories = this.durable.memories.map((item) => ({ ...item }));
    if (wants("skills")) this.dataset.skills = this.durable.skills.map((item) => ({ ...item }));
  }

  async getContextAsync(input: ContextBundleInput): Promise<ContextBundle> {
    // Mirror SupabaseHubStore.getContextAsync: full-facet refresh, then build.
    await this.refresh({ workspaceId: input.workspaceId, projectId: input.projectId });
    return super.getContext(input);
  }

  async flush(): Promise<void> {}
}

function lazyStore(): LazyHydrationStore {
  const seed = createDemoDataset();
  const durable = { memories: seed.memories, skills: seed.skills };
  const cold = createDemoDataset();
  // Cold snapshot: the kernel (workspace/project/actors) is hydrated, but the non-kernel
  // facets are empty until refresh restores them.
  cold.memories = [];
  cold.skills = [];
  return new LazyHydrationStore(durable, cold);
}

describe("createTunnelMcpHandler H1 — full-facet context hydration", () => {
  it("returns a typed deadline envelope and cancels a slow session context build", async () => {
    let started: (() => void) | undefined;
    let finish: ((bundle: ContextBundle) => void) | undefined;
    let observedSignal: AbortSignal | undefined;
    const began = new Promise<void>((resolve) => { started = resolve; });
    class SlowContextStore extends InMemoryHubStore {
      async getContextFromSnapshotAsync(input: ContextBundleInput): Promise<ContextBundle> {
        observedSignal = input.signal;
        started?.();
        return new Promise<ContextBundle>((resolve) => { finish = resolve; });
      }
      async flush(): Promise<void> {}
    }
    const store = new SlowContextStore(createDemoDataset());
    const handler = createTunnelMcpHandler({ store, config: STATIC_CONFIG });
    vi.useFakeTimers();
    try {
      const pending = handler({
        headers: { authorization: AUTH },
        body: { tool: "hub_session_start", input: {
          workspaceId: "ws_demo", projectId: "proj_serai", actorId: "agent_codex", task: "slow boot"
        } }
      });
      await began;
      await vi.advanceTimersByTimeAsync(8_000);
      const response = await pending;
      expect(response.status).toBe(200);
      expect((response.body as { result: unknown }).result).toMatchObject({
        error: "session_start_deadline_exceeded", degraded: true, phase: "context_build", retry: "hub_get_context_frame"
      });
      expect(observedSignal?.aborted).toBe(true);
      const receiptsAtTimeout = store.snapshot().receipts.length;
      finish?.(store.getContext({ workspaceId: "ws_demo", projectId: "proj_serai", actorId: "agent_codex", surface: "codex" }));
      await Promise.resolve();
      expect(store.snapshot().receipts).toHaveLength(receiptsAtTimeout);
    } finally {
      vi.useRealTimers();
    }
  });
  it("guards the fixture: the demo dataset actually seeds memories and skills for ws_demo", () => {
    const seed = createDemoDataset();
    expect(seed.memories.length).toBeGreaterThan(0);
    expect(seed.skills.length).toBeGreaterThan(0);
  });

  it("hub_get_context hydrates the required context facets before compiling the snapshot", async () => {
    const store = lazyStore();
    const handler = createTunnelMcpHandler({ store, config: STATIC_CONFIG, enableLegacyContextBundle: true });
    const response = await handler({
      headers: { authorization: AUTH },
      body: { tool: "hub_get_context", input: { workspaceId: "ws_demo", projectId: "proj_serai", actorId: "agent_codex" } }
    });

    expect(response.status).toBe(200);
    const bundle = (response.body as { result: ContextBundle }).result;
    // The shared read plan must restore these facets for the scope before compilation.
    expect(bundle.memories.length).toBeGreaterThan(0);
    expect(bundle.skills.length).toBeGreaterThan(0);
  });

  it("hub_get_context_frame includes the freshly hydrated memories/skills facets", async () => {
    const store = lazyStore();
    const handler = createTunnelMcpHandler({ store, config: STATIC_CONFIG });
    const response = await handler({
      headers: { authorization: AUTH },
      body: {
        tool: "hub_get_context_frame",
        input: {
          workspaceId: "ws_demo",
          projectId: "proj_serai",
          actorId: "agent_codex",
          include: ["memories", "skills"],
          // This test pins HYDRATION (the facets reach the frame), not the token budget.
          // At the default budget the demo frame sits near the cliff, and any unrelated
          // frame growth (a new executor backend row, a new tool) pushes the drop pass
          // into deleting included sections — skills is early in the drop order. Ask for
          // an explicit generous budget so the assertion cannot break on frame growth.
          maxFrameTokens: 100000
        }
      }
    });

    expect(response.status).toBe(200);
    const frame = (response.body as { result: { frame: { included?: { memories?: unknown[]; skills?: unknown[] } } } }).result.frame;
    expect(frame.included?.memories?.length ?? 0).toBeGreaterThan(0);
    expect(frame.included?.skills?.length ?? 0).toBeGreaterThan(0);
  });

  it("hub_session_start surfaces the freshly hydrated facets on its frame", async () => {
    const store = lazyStore();
    const handler = createTunnelMcpHandler({ store, config: STATIC_CONFIG });
    const response = await handler({
      headers: { authorization: AUTH },
      body: {
        tool: "hub_session_start",
        input: {
          workspaceId: "ws_demo",
          projectId: "proj_serai",
          actorId: "agent_codex",
          task: "h1 bootstrap",
          include: ["memories", "skills"]
        }
      }
    });

    expect(response.status).toBe(200);
    const result = (response.body as { result: { frame: { included?: { memories?: unknown[]; skills?: unknown[] } } } }).result;
    expect(result.frame.included?.memories?.length ?? 0).toBeGreaterThan(0);
    expect(result.frame.included?.skills?.length ?? 0).toBeGreaterThan(0);
  });
});
