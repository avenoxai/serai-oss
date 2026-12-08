import { randomUUID } from "node:crypto";
import { createDemoDataset, createHubToken, createMemoryRecord, createResourceMarking, createResourceShareGrant, hydrationSectionsForMcpTool, InMemoryHubStore, setDatasetHydrationDiagnostics } from "@serai/core";
import { describe, expect, it, vi, afterEach } from "vitest";
import { createTunnelMcpHandler } from "../src/http.js";
import { readNativeMemories } from "../src/native-memory-read.js";
import { toolEffectFor } from "../src/tool-effects.js";

const scope = { workspaceId: "ws_demo", projectId: "proj_serai", actorId: "agent_codex" };
afterEach(() => vi.useRealTimers());

describe("native memory HTTP parity", () => {
  function fixture() {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-09-09T00:00:00Z"));
    const dataset = createDemoDataset();
    dataset.memories = [];
    dataset.resourceMarkings = dataset.resourceMarkings.filter(marking => marking.resourceKind !== "memory");
    const actor = dataset.actors.find(item => item.id === scope.actorId)!;
    actor.ownerId = "reader-owner";
    const store = new InMemoryHubStore(dataset);
    store.appendWorkspaceMember({ id: "memory-reader", workspaceId: scope.workspaceId, userId: "reader-owner", role: "viewer", status: "active", createdAt: "2026-09-09T00:00:00Z" });
    for (const [subject, namespace, projectId, audience] of [
      ["Shared", "agent.note", scope.projectId, "project-shared"],
      ["Other namespace", "project.decision", scope.projectId, "project-shared"],
      ["Private", "agent.note", scope.projectId, "seat-private"],
      ["Foreign", "agent.note", "proj_foreign", "project-shared"]
    ] as const) {
      const memory = store.appendMemory(createMemoryRecord({ workspaceId: scope.workspaceId, projectId, namespace, subject, content: "Cobalt orchard fixture decision." }));
      store.appendResourceMarking(createResourceMarking({ workspaceId: scope.workspaceId, projectId, resourceKind: "memory", resourceId: memory.id,
        audience, seatOwnerId: "other-owner", createdBy: "other-owner" }));
    }
    const credential = randomUUID();
    const handler = createTunnelMcpHandler({ store, config: { required: true, staticToken: credential, staticWorkspaceId: scope.workspaceId, staticActorId: scope.actorId } });
    const call = (tool: string, input: Record<string, unknown> = {}) => handler({ headers: { authorization: `Bearer ${credential}` }, body: { tool, input: { projectId: scope.projectId, ...input } } });
    return { store, call };
  }

  it("returns the same scoped native payload for search and list without provider calls", async () => {
    const { store, call } = fixture();
    for (const operation of ["search", "list"] as const) {
      const input = { query: " cobalt orchard ", namespace: " agent.note ", limit: 100 };
      const response = await call(`hub_${operation}_memories`, input);
      expect(response.status).toBe(200);
      const result = (response.body as { result: ReturnType<typeof readNativeMemories> }).result;
      expect(result).toEqual(readNativeMemories(store, scope, operation, input));
      expect(result.memories.map(memory => memory.subject)).toEqual(["Shared"]);
      expect(hydrationSectionsForMcpTool(`hub_${operation}_memories`)).toEqual(["kernel", "memory", "resourceAudience"]);
      expect(toolEffectFor(`hub_${operation}_memories`)).toBe("read");
    }
    expect((await call("hub_search_memories", { query: "unknown-zirconium" })).body).toMatchObject({ result: { store: "hub", memories: [] } });
  });

  it.each([
    { query: "" }, { query: " " }, { query: 5 }, { query: "x".repeat(4097) },
    { query: "cobalt", limit: 0 }, { query: "cobalt", limit: 101 }, { query: "cobalt", limit: 1.5 },
    { query: "cobalt", limit: "1" }, { query: "cobalt", namespace: " " }, { query: "cobalt", namespace: "x".repeat(257) },
    { query: "cobalt", actorId: 7 }, { query: "cobalt", workspaceId: 7 }, { query: "cobalt", projectId: 7 }
  ])("rejects invalid selectors on HTTP and shared stdio parser (%#)", async input => {
    const { store, call } = fixture();
    expect(() => readNativeMemories(store, scope, "search", input)).toThrow();
    expect((await call("hub_search_memories", input)).status).toBe(400);
  });

  it("requires affirmative complete audience evidence for Supabase snapshots and recovers after complete hydration", async () => {
    const { store, call } = fixture();
    for (const operation of ["search", "list"]) {
      for (const status of ["absent", "degraded", "windowed"] as const) {
        setDatasetHydrationDiagnostics(store.snapshot(), { source: "supabase", generatedAt: new Date().toISOString(), degraded: false,
          tables: [{ table: "resource_scope_bindings", status, returned: 1, window: 1 }] });
        expect((await call(`hub_${operation}_memories`, { query: "cobalt" })).body).toMatchObject({ result: { memories: [], degraded: { withheld: true } } });
      }
      // A later unrelated refresh must not convert missing authorization evidence into complete.
      setDatasetHydrationDiagnostics(store.snapshot(), { source: "supabase", generatedAt: new Date().toISOString(), degraded: false, tables: [] });
      expect((await call(`hub_${operation}_memories`, { query: "cobalt" })).body).toMatchObject({ result: { memories: [], degraded: { withheld: true } } });
      setDatasetHydrationDiagnostics(store.snapshot(), { source: "supabase", generatedAt: new Date().toISOString(), degraded: false,
        tables: ["resource_scope_bindings", "resource_share_grants", "resource_crews", "resource_crew_members"].map(table => ({ table, status: "complete", returned: 4, window: 1000 })) });
      const response = await call(`hub_${operation}_memories`, { query: "cobalt", namespace: "agent.note" });
      expect(response.body).toMatchObject({ result: { memories: [expect.objectContaining({ subject: "Shared" })] } });
      expect((response.body as { result: { degraded?: unknown } }).result.degraded).toBeUndefined();
    }
  });

  it.each(["supabase", "mirror"])("does not assume completeness when a %s read projection has no diagnostics", async readSourceBackendKind => {
    const { store, call } = fixture();
    Object.assign(store, { readSourceBackendKind });
    expect((await call("hub_list_memories")).body).toMatchObject({ result: { memories: [], degraded: { withheld: true } } });
    setDatasetHydrationDiagnostics(store.snapshot(), { source: "supabase", generatedAt: new Date().toISOString(), degraded: false,
      tables: ["resource_scope_bindings", "resource_share_grants", "resource_crews", "resource_crew_members"].map(table => ({ table, status: "complete", returned: 4, window: 1000 })) });
    expect((await call("hub_list_memories", { namespace: "agent.note" })).body).toMatchObject({ result: { memories: [expect.objectContaining({ subject: "Shared" })] } });
  });

  it("excludes expired or revoked grants and superseded or deleted records on both native HTTP tools", async () => {
    const { store, call } = fixture();
    const privateMemory = store.snapshot().memories.find(memory => memory.subject === "Private")!;
    const grant = createResourceShareGrant({ workspaceId: scope.workspaceId, resourceKind: "memory", resourceId: privateMemory.id,
      granteeWorkspaceId: scope.workspaceId, granteeOwnerId: "reader-owner", permission: "read", grantedBy: "other-owner", ttlMs: 1000 });
    store.appendResourceShareGrant(grant);
    for (const tool of ["hub_search_memories", "hub_list_memories"]) {
      expect((await call(tool, { query: "cobalt" })).body).toMatchObject({ result: { memories: expect.arrayContaining([expect.objectContaining({ id: privateMemory.id })]) } });
    }
    vi.setSystemTime(new Date("2026-09-09T00:00:02Z"));
    for (const state of ["expired", "revoked"] as const) {
      if (state === "revoked") store.appendResourceShareGrant({ ...grant, expiresAt: "2027-01-01T00:00:00Z", status: "revoked", revokedAt: new Date().toISOString() });
      for (const tool of ["hub_search_memories", "hub_list_memories"]) {
        const response = await call(tool, { query: "cobalt" });
        expect(JSON.stringify(response.body)).not.toContain(privateMemory.id);
      }
    }
    const original = store.appendMemory(createMemoryRecord({ ...scope, namespace: "fixture.lifecycle", subject: "Decision", content: "Cobalt orchard old decision." }));
    vi.setSystemTime(new Date("2026-09-09T00:00:03Z"));
    const current = store.appendMemory(createMemoryRecord({ ...scope, namespace: "fixture.lifecycle", subject: "Decision", content: "Cobalt orchard current decision." }));
    const deleted = store.appendMemory({ ...createMemoryRecord({ ...scope, namespace: "fixture.lifecycle", subject: "Deleted", content: "Cobalt orchard deleted decision." }), invalidAt: new Date().toISOString() });
    for (const tool of ["hub_search_memories", "hub_list_memories"]) {
      const response = await call(tool, { query: "cobalt", namespace: "fixture.lifecycle" });
      expect(response.body).toMatchObject({ result: { memories: [expect.objectContaining({ id: current.id })] } });
      expect(JSON.stringify(response.body)).not.toContain(original.id);
      expect(JSON.stringify(response.body)).not.toContain(deleted.id);
    }
  });

  it("rejects forged identity and reports incomplete hydration explicitly", async () => {
    const { store, call } = fixture();
    for (const input of [{ workspaceId: "foreign" }, { actorId: "agent_other" }]) {
      expect((await call("hub_list_memories", input)).status).toBe(400);
    }
    Object.assign(store, { lastHydrationDegrade: { facets: ["memory"], reason: "fixture-timeout" } });
    const result = await call("hub_list_memories");
    expect(result.body).toMatchObject({ result: { store: "hub", degraded: {
      store: "hub", facets: ["memory"], reason: "fixture-timeout",
      retryHint: "Retry after hub memory hydration recovers; this result may be incomplete."
    } } });
  });

  it("derives native reads from a project-bound JWT and rejects a foreign project", async () => {
    const { store } = fixture();
    const secret = randomUUID();
    const credential = createHubToken({ secret, userId: "reader-owner", ...scope }).token;
    const handler = createTunnelMcpHandler({ store, config: { jwtSecret: secret, required: true } });
    for (const tool of ["hub_search_memories", "hub_list_memories"]) {
      const call = (input: Record<string, unknown>) => handler({ headers: { authorization: `Bearer ${credential}` },
        body: { method: "tools/call", params: { name: tool, arguments: input } } });
      const derived = await call({ query: "cobalt", namespace: "agent.note" });
      expect(derived.status).toBe(200);
      expect(derived.body).toMatchObject({ result: { store: "hub", memories: [expect.objectContaining({ subject: "Shared" })] } });
      expect((await call({ query: "cobalt", projectId: "proj_foreign" })).status).toBe(400);
    }
  });

  it.each([
    { facets: ["resourceAudience"], reason: "fixture-audience-timeout", windowSaturated: [] },
    { facets: [], windowSaturated: ["resource_scope_bindings"] },
    { facets: [], windowSaturated: ["resource_share_grants"] }
  ])("withholds all native results when authorization hydration is incomplete (%#)", async hydration => {
    const { store, call } = fixture();
    const privateMemory = store.snapshot().memories.find(memory => memory.subject === "Private")!;
    // Reproduce a private row outside the bounded authorization window.
    store.snapshot().resourceMarkings = store.snapshot().resourceMarkings.filter(mark => mark.resourceId !== privateMemory.id);
    Object.assign(store, { lastHydrationDegrade: hydration });
    for (const operation of ["search", "list"]) {
      const response = await call(`hub_${operation}_memories`, { query: "cobalt" });
      expect(response.status).toBe(200);
      expect(response.body).toMatchObject({ result: { store: "hub", memories: [], degraded: {
        facets: ["resourceAudience"], reason: "authorization_hydration_incomplete", withheld: true
      } } });
    }
  });
});
