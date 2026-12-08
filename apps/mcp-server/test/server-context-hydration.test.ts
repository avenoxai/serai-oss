import { describe, expect, it, vi } from "vitest";
import {
  createDemoDataset,
  createLatencyTracer,
  enforceContextReadRequirements,
  getDatasetHydrationDiagnostics,
  resolveActorAccess,
  resolveContextReadRequirements,
  runWithLatencyTracer,
  setDatasetHydrationDiagnostics
} from "@serai/core";
import type { ToolHandlerContext } from "../src/tool-loader.js";

// Isolated from server.test.ts ON PURPOSE. This test seeds and instruments the
// module-level runtimeStore singleton and drives the REAL getRuntimeContext,
// whose boot/external-memory path mutates the store (context compile, usage,
// receipts) beyond the seeded scope. vitest runs each test FILE in its own module
// registry, so keeping this alone here means those mutations cannot leak into
// other suites — the P2.R1 ListTools round-trip in server.test.ts previously
// failed from exactly that cross-test pollution.
describe("MCP getRuntimeContext hydration", () => {
  it("forwards wrapper hydrates and leaves write invalidation to the core store", async () => {
    vi.stubEnv("SERAI_MCP_FACET_TTL_MS", "15000");
    const {
      flushRuntimeStore,
      hydrateRuntimeStore,
      getRuntimeStoreExtras
    } = await import("../src/server-context.js");
    const runtimeStoreExtras = getRuntimeStoreExtras();
    const originalRefresh = runtimeStoreExtras.refresh;
    const refresh = vi.fn(async () => undefined);
    runtimeStoreExtras.refresh = refresh as unknown as typeof originalRefresh;
    try {
      const input = { workspaceId: "ws_freshness", projectId: "proj_freshness" };
      const tracer = createLatencyTracer({ workspaceId: input.workspaceId, projectId: input.projectId, sampleRate: 1 });
      await runWithLatencyTracer(tracer, () => hydrateRuntimeStore(input, { sections: ["skills"] }));
      tracer?.finish();
      expect(tracer?.drain().find((span) => span.unitName === "store.hydrate")?.metadata).toMatchObject({
        facetFreshness: { facets: { skills: { hydrated: expect.any(Number) } } }
      });
      await hydrateRuntimeStore(input, { sections: ["skills"] });
      expect(refresh).toHaveBeenCalledTimes(2);

      await flushRuntimeStore();
      await hydrateRuntimeStore(input, { sections: ["skills"] });
      expect(refresh).toHaveBeenCalledTimes(3);
    } finally {
      runtimeStoreExtras.refresh = originalRefresh;
      vi.unstubAllEnvs();
    }
  });

  it("hydrates exactly once on the external-memory no-credential fallback", async () => {
    vi.stubEnv("SERAI_FORCE_DEMO", "1");
    // Pins the actual READ COUNT on the boot/external-memory branch when no mem0
    // credential resolves: the snapshot is hydrated exactly ONCE (via
    // runtimeStoreExtras.refresh) and the bundle compiled from that hydrated
    // snapshot (getContextFromSnapshotAsync) — never the double-read path that also
    // calls getContextAsync (which refreshes again). Pre-fix that was two refreshes.
    const { getRuntimeContext, getRuntimeStore, getRuntimeStoreExtras } = await import("../src/server-context.js");
    const runtimeStoreExtras = getRuntimeStoreExtras();
    const runtimeStore = getRuntimeStore();

    // The singleton defaults to an empty in-memory backend (no demo gravity); seed
    // only the scope the call resolves so the real getContext fallback builds a
    // bundle instead of throwing UnknownWorkspaceError.
    const seed = createDemoDataset();
    const store = runtimeStore as unknown as {
      appendWorkspace: (w: (typeof seed.workspaces)[number]) => unknown;
      appendProject: (p: (typeof seed.projects)[number]) => unknown;
      appendActor: (a: (typeof seed.actors)[number]) => unknown;
    };
    for (const workspace of seed.workspaces.filter((w) => w.id === "ws_demo")) store.appendWorkspace(workspace);
    for (const project of seed.projects.filter((p) => p.id === "proj_serai")) store.appendProject(project);
    for (const actor of seed.actors.filter((a) => a.id === "agent_codex")) store.appendActor(actor);

    const originalRefresh = runtimeStoreExtras.refresh?.bind(runtimeStoreExtras);
    const originalFromSnapshot = runtimeStoreExtras.getContextFromSnapshotAsync?.bind(runtimeStoreExtras);
    const originalGetContextAsync = runtimeStore.getContextAsync?.bind(runtimeStore);

    const refresh = vi.fn(async (...args: Parameters<NonNullable<typeof originalRefresh>>) =>
      originalRefresh ? await originalRefresh(...args) : undefined
    );
    const fromSnapshot = vi.fn(async (input: Parameters<typeof runtimeStore.getContext>[0]) =>
      originalFromSnapshot ? await originalFromSnapshot(input) : runtimeStore.getContext(input)
    );
    const getContextAsync = vi.fn(async (input: Parameters<typeof runtimeStore.getContext>[0]) =>
      originalGetContextAsync ? await originalGetContextAsync(input) : runtimeStore.getContext(input)
    );

    runtimeStoreExtras.refresh = refresh as unknown as typeof originalRefresh;
    runtimeStoreExtras.getContextFromSnapshotAsync = fromSnapshot as typeof originalFromSnapshot;
    (runtimeStore as { getContextAsync?: typeof getContextAsync }).getContextAsync = getContextAsync;

    try {
      const bundle = await getRuntimeContext({
        workspaceId: "ws_demo",
        projectId: "proj_serai",
        actorId: "agent_codex",
        surface: "codex",
        externalMemory: true,
        framePurpose: "boot"
      });

      // One hydration, not two: refresh fired exactly once.
      expect(refresh).toHaveBeenCalledTimes(1);
      // The bundle came from the hydrated snapshot compiler.
      expect(fromSnapshot).toHaveBeenCalledTimes(1);
      expect(bundle).toBeTruthy();
      // The second-read path (getContextAsync, which refreshes again) is never taken.
      expect(getContextAsync).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllEnvs();
      runtimeStoreExtras.refresh = originalRefresh;
      runtimeStoreExtras.getContextFromSnapshotAsync = originalFromSnapshot;
      (runtimeStore as { getContextAsync?: typeof originalGetContextAsync }).getContextAsync = originalGetContextAsync;
    }
  });

  it("keeps direct dataset reads and store reads on the same isolated authority projection", async () => {
    vi.stubEnv("SERAI_RUNTIME_MODE", "demo");
    vi.stubEnv("SERAI_AUTH_MODE", "local");
    vi.stubEnv("SERAI_MCP_SURFACE", "mcp");
    const { executeToolEntry, getRuntimeStore, jsonResponse } = await import("../src/server-context.js");
    const store = getRuntimeStore();
    const live = store.snapshot();
    const previous = structuredClone(live);
    const backendKind = store.capabilities.backendKind;
    Object.assign(live, createDemoDataset());
    live.actors.find(actor => actor.id === "agent_codex")!.ownerId = "user_ayse";
    const scope = { workspaceId: "ws_demo", projectId: "proj_serai", actorId: "agent_codex", surface: "mcp" };
    const plan = resolveContextReadRequirements({ mode: "resource", rel: "memories" });
    const memory = live.memories[0]!;
    const originalContent = memory.content;
    const originalRole = resolveActorAccess(live, scope.workspaceId, scope.actorId).role;
    expect(originalRole).toBeTruthy();
    setDatasetHydrationDiagnostics(live, {
      source: "supabase", generatedAt: "2026-10-09T12:00:00.000Z", degraded: false,
      readCoverage: { ...scope, selectedSections: plan.sections, appliedSections: plan.sections, reusedSections: [] },
      tables: []
    });
    // Exercise hosted coverage validation even though this fixture performs no network reads.
    Object.assign(store.capabilities, { backendKind: "supabase" });
    let release!: () => void;
    let started!: (context: ToolHandlerContext) => void;
    const resume = new Promise<void>(resolve => { release = resolve; });
    const began = new Promise<ToolHandlerContext>(resolve => { started = resolve; });
    const pending = executeToolEntry("hub_read_context_resource", {
      description: "isolated context read", inputSchema: {}, options: {},
      handler: async (_input, context) => {
        if (!context) throw new Error("Expected isolated handler context.");
        started(context);
        await resume;
        return jsonResponse({
          content: context.dataset.memories.find(row => row.id === memory.id)?.content,
          role: resolveActorAccess(context.dataset, scope.workspaceId, scope.actorId).role,
          hydration: enforceContextReadRequirements(context.dataset, plan, "supabase", scope)
        });
      }
    }, { ...scope, uri: "serai://context/isolated-read/memories" });
    try {
      const context = await Promise.race([began, pending.then(() => { throw new Error("Read handler did not begin."); })]);
      // A queued scope refresh can mutate existing rows or replace the whole collection.
      memory.content = "later scope mutated this row";
      live.memories = [];
      live.members = [];
      setDatasetHydrationDiagnostics(live, {
        source: "supabase", generatedAt: "2026-10-09T12:00:01.000Z", degraded: true,
        readCoverage: { workspaceId: "other_workspace", selectedSections: [], appliedSections: [], reusedSections: [] },
        tables: [{ table: "members", facet: "kernel", status: "degraded", returned: 0 }]
      });
      expect(context.dataset).toBe(context.store.snapshot());
      expect(context.dataset).not.toBe(live);
      expect(context.dataset.memories.find(row => row.id === memory.id)?.content).toBe(originalContent);
      expect(resolveActorAccess(live, scope.workspaceId, scope.actorId).role).toBeUndefined();
      expect(Reflect.get(context.store, "readSourceBackendKind")).toBe("supabase");
      expect(context.store.capabilities.backendKind).toBe("in-memory");
      expect(getDatasetHydrationDiagnostics(context.dataset)).toMatchObject({
        degraded: false, readCoverage: { workspaceId: scope.workspaceId, projectId: scope.projectId, appliedSections: plan.sections }
      });
      expect(() => enforceContextReadRequirements(live, plan, "supabase", scope)).toThrow();
      release();
      const result = await pending;
      expect(JSON.parse(result.content[0].text)).toMatchObject({
        content: originalContent, role: originalRole, hydration: { status: "complete", missingOptionalSections: [] }
      });
    } finally {
      release();
      await pending.catch(() => undefined);
      Object.assign(live, previous);
      Object.assign(store.capabilities, { backendKind });
      vi.unstubAllEnvs();
    }
  });
});
