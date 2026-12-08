import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { countModelTokens, countTokens, createDemoDataset, InMemoryHubStore, measureExactEmissionTokens, resolveContextReadRequirements, SqliteHubStore, TOKENIZER_FAST_ESTIMATE_ENV, type HubStore, type HubStoreHydrationFacetName } from "@serai/core";

const scope = { workspaceId: "ws_demo", projectId: "proj_serai", actorId: "agent_codex", surface: "mcp" };
const initialUri = "serai://context/earlier-observation/memories";
const config = { staticToken: "tunnel-test-token", staticWorkspaceId: scope.workspaceId, staticActorId: scope.actorId, required: true };

// These are the real stdio dispatcher and HTTP handler over fixture-only stores. The
// receipt/model authenticity question is separate from observing their returned JSON.
describe.each(["stdio", "http"] as const)("%s current context continuation", (transport) => {
  beforeEach(() => {
    vi.resetModules();
    vi.stubEnv("SERAI_RUNTIME_MODE", "demo");
    vi.stubEnv("SERAI_AUTH_MODE", "local");
    vi.stubEnv("SERAI_MCP_SURFACE", "mcp");
    vi.stubEnv("SERAI_STORE_PATH", "");
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-10-09T12:00:00Z"));
  });
  afterEach(() => { vi.useRealTimers(); vi.unstubAllEnvs(); });

  async function runtime() {
    let store: HubStore;
    let call: (tool: string, input: Record<string, unknown>) => Promise<any>;
    let restart: () => Promise<void>;
    let serialized = "";
    if (transport === "stdio") {
      const context = await import("../src/server-context.js");
      const { registerContextTools } = await import("../src/tools/context.js");
      registerContextTools();
      context.toolLoader.loadTool("hub_read_context_resource");
      context.toolLoader.loadTool("hub_get_context_frame");
      context.toolLoader.loadTool("hub_session_start");
      store = context.getRuntimeStore();
      call = async (tool, input) => {
        const response = await context.dispatchActiveToolCall(tool, { ...scope, ...input });
        serialized = JSON.stringify(response);
        const payload = JSON.parse(response.content[0]?.text ?? "{}");
        if (response.isError || payload.error || payload.unbound) throw new Error(JSON.stringify(payload));
        return payload;
      };
      restart = async () => (await import("../src/context-bundle-cache.js")).clearContextBundleCache();
    } else {
      const { createTunnelMcpHandler } = await import("../src/http.js");
      store = new InMemoryHubStore(createDemoDataset());
      let handler = createTunnelMcpHandler({ store, config, surface: "mcp" });
      call = async (tool, input) => {
        const response = await handler({ headers: { authorization: `Bearer ${config.staticToken}` }, body: { tool, input: { ...scope, ...input } } });
        serialized = JSON.stringify(response.body);
        if (response.status !== 200) throw new Error(serialized);
        const payload = (response.body as { result: any }).result;
        if (payload.error) throw new Error(JSON.stringify(payload));
        return payload;
      };
      restart = async () => { handler = createTunnelMcpHandler({ store, config, surface: "mcp" }); };
    }
    const activeCore = await import("@serai/core");
    return { store, call, restart, setHydrationDiagnostics: activeCore.setDatasetHydrationDiagnostics,
      wireTokens: () => countTokens(serialized, "mixed"), read: (input: Record<string, unknown> = {}) => call("hub_read_context_resource", { uri: initialUri, ...input }) };
  }

  it("uses the same workspace context retrieval query for task-less session start on both transports", async () => {
    const host = await runtime();
    const receiptsBefore = host.store.snapshot().retrievalReceipts.length;
    await host.call("hub_session_start", { noExternalMemory: true });
    const receipts = host.store.snapshot().retrievalReceipts.slice(receiptsBefore);
    expect(receipts.map(receipt => receipt.query)).toEqual(["workspace context"]);
    expect(receipts[0]?.eventName).toBeUndefined();
  });

  it("reads an advertised skill beyond the default catalog window after cache loss and rechecks audience", async () => {
    const host = await runtime();
    host.store.snapshot().actors.find(actor => actor.id === scope.actorId)!.ownerId = "user_ayse";
    const template = host.store.snapshot().skills[0]!;
    host.store.snapshot().skills = Array.from({ length: 30 }, (_, index) => ({
      ...template, id: `skill_catalog_${String(index).padStart(2, "0")}`, name: `catalog-${index}`,
      draftContent: `Current scoped procedure ${index}.`, useCount: 30 - index
    }));
    const initial = await host.call("hub_get_context_frame", {
      include: ["skills"], collectionLimits: { skills: 32 }, noExternalMemory: true, maxFrameTokens: 999999
    });
    const descriptor = initial.frame.included.skills.find((row: { id: string }) => row.id === "skill_catalog_29");
    expect(descriptor).toBeDefined();
    const uri = `serai://context/${initial.frame.contextSnapshotId}/${descriptor.pointer.rel}`;
    const loaded = await host.read({ uri, maxTokens: 16000 });
    expect(loaded.skill.id).toBe(descriptor.id);
    expect(loaded.markdown).toContain("Current scoped procedure 29.");
    await host.restart();
    const recovered = await host.read({ uri, maxTokens: 16000 });
    expect(recovered.skill).toEqual(loaded.skill);
    expect(recovered.continuation.completeness.complete).toBe(true);
    host.store.snapshot().resourceMarkings.push({
      id: "mark_catalog_revoked", workspaceId: scope.workspaceId, resourceKind: "skill", resourceId: descriptor.id,
      audience: "seat-private", seatOwnerId: "user_reader", projectId: scope.projectId,
      createdAt: new Date().toISOString(), updatedAt: new Date().toISOString()
    });
    await expect(host.read({ uri, maxTokens: 16000 })).rejects.toThrow();
  });

  it("returns changed content even when resource IDs and timestamps stay identical", async () => {
    const host = await runtime();
    const first = await host.read({ maxTokens: 16000 });
    const memory = host.store.snapshot().memories.find(row => first.section.some((item: { id: string }) => item.id === row.id))!;
    expect(memory).toBeDefined();
    const oldContent = memory.content;
    const oldTimestamp = memory.createdAt;
    memory.content = "current continuation content after an in-place edit";
    const changed = await host.read({ uri: first.uri, expectedContentHash: first.continuation.contentHash, maxTokens: 16000 });
    expect(memory.createdAt).toBe(oldTimestamp);
    expect(changed.served).toBe("live");
    expect(changed.continuation).toMatchObject({ contentComparison: "changed", status: "changed", requestedSnapshotId: first.contextSnapshotId });
    expect(changed.section.find((row: { id: string }) => row.id === memory.id).content).toBe(memory.content);
    expect(JSON.stringify(changed)).not.toContain(oldContent);
  });

  it("resolves a scoped pointer after cache loss and keeps content equality distinct from observation availability", async () => {
    const host = await runtime();
    const first = await host.read({ maxTokens: 16000 });
    await host.restart();
    const restored = await host.read({ uri: first.uri, maxTokens: 16000 });
    expect(restored.section).toEqual(first.section);
    expect(restored.continuation).toMatchObject({ contentComparison: "unknown", status: "unverified", completeness: { complete: true } });
    const proven = await host.read({ uri: first.uri, expectedContentHash: first.continuation.contentHash, maxTokens: 16000 });
    expect(proven.continuation.contentComparison).toBe("same");
    const otherScope = await host.call("hub_read_context_resource", { uri: first.uri, projectId: "proj_avenoxos", maxTokens: 16000 });
    expect(otherScope.continuation.scope.projectId).toBe("proj_avenoxos");
    expect(otherScope.continuation.contentHash).not.toBe(first.continuation.contentHash);
    expect(otherScope.section.every((row: { projectId?: string }) => !row.projectId || row.projectId === "proj_avenoxos")).toBe(true);
  });

  it("reports admitted contract and directory projections complete and refuses unavailable authority", async () => {
    const host = await runtime();
    for (const rel of ["contractBody", "agentDirectory"] as const) {
      const result = await host.read({ uri: `serai://context/earlier-observation/${rel}`, maxTokens: 16000 });
      expect(result.section).toBeDefined();
      expect(result.continuation.completeness).toMatchObject({
        complete: true, hydration: "complete", budgetLimited: false
      });
      expect(result.continuation.recovery.action).toBe("none");
    }
    host.setHydrationDiagnostics(host.store.snapshot(), {
      source: "derived", generatedAt: new Date().toISOString(), degraded: true,
      degradedFacets: ["kernel"], tables: []
    });
    await expect(host.read({ uri: "serai://context/earlier-observation/agentDirectory", maxTokens: 16000 }))
      .rejects.toThrow(transport === "stdio" ? /authority-degraded.*kernel/ : /MCP tool failed inside the hub/);
  });

  it("rechecks current audience and refuses a previously readable pointer after seat revocation", async () => {
    const host = await runtime();
    host.store.snapshot().actors.find(actor => actor.id === scope.actorId)!.ownerId = "user_ayse";
    const first = await host.read({ maxTokens: 16000 });
    const memory = host.store.snapshot().memories.find(row => first.section.some((item: { id: string }) => item.id === row.id))!;
    expect(memory).toBeDefined();
    host.store.snapshot().resourceMarkings.push({
      id: "mark_continuation_revoked", workspaceId: scope.workspaceId, resourceKind: "memory", resourceId: memory.id,
      audience: "seat-private", seatOwnerId: "user_reader", projectId: memory.projectId,
      createdAt: new Date().toISOString(), updatedAt: new Date().toISOString()
    });
    const privateNow = await host.read({ uri: first.uri, expectedContentHash: first.continuation.contentHash, maxTokens: 16000 });
    expect(privateNow.section.some((row: { id: string }) => row.id === memory.id)).toBe(false);
    expect(privateNow.continuation.contentComparison).toBe("changed");
    host.store.snapshot().members = host.store.snapshot().members.filter(member => member.userId !== "user_ayse");
    await expect(host.read({ uri: first.uri })).rejects.toThrow();
  });

  it("returns bounded whole records, refuses changed pages and reports an impossible authority floor", async () => {
    const host = await runtime();
    const template = host.store.snapshot().memories[0]!;
    host.store.snapshot().memories = [1, 2].map(index => ({ ...template, id: `continuation_memory_${index}`,
      content: `Continuation evidence ${index}. `.repeat(90) }));
    const first = await host.read({ maxTokens: 1800 });
    expect(host.wireTokens()).toBeLessThanOrEqual(1800);
    expect(first.continuation.budget.measurement).toBe("transport");
    expect(first.section).toHaveLength(1);
    expect(first.continuation.recovery).toMatchObject({ action: "read-next-page", offset: 1 });
    const second = await host.read({ ...first.continuation.recovery, maxTokens: 1800 });
    expect(host.wireTokens()).toBeLessThanOrEqual(1800);
    expect(second.section).toHaveLength(1);
    expect([...first.section, ...second.section].map(row => row.content)).toEqual(host.store.snapshot().memories.map(row => row.content));
    host.store.snapshot().memories[0]!.content = "Changed after page one";
    await expect(host.read({ ...first.continuation.recovery, maxTokens: 1800 })).rejects.toThrow(/context_continuation_invalidated/);
    const floor = await host.read({ maxTokens: 1 });
    expect(floor.section).toBeUndefined();
    expect(floor.continuation).toMatchObject({ budget: { maxTokens: 1, overBudget: true }, authority: { role: "owner" } });
    expect(floor.continuation.authority.rule).toContain("rule:");
  });
});

describe("HTTP local primary continuation", () => {
  it("returns a peer-committed SQLite memory replacement without a full context read", async () => {
    const directory = mkdtempSync(join(tmpdir(), "serai-http-context-sqlite-"));
    const databasePath = join(directory, "context.sqlite");
    const seed = createDemoDataset();
    const reader = new SqliteHubStore(seed, databasePath);
    const peer = new SqliteHubStore(seed, databasePath);
    const compile = vi.spyOn(reader, "getContext");
    const { createTunnelMcpHandler } = await import("../src/http.js");
    const handler = createTunnelMcpHandler({ store: reader, config, surface: "mcp" });
    const read = async (uri = initialUri, expectedContentHash?: string) => {
      const response = await handler({ headers: { authorization: `Bearer ${config.staticToken}` }, body: {
        tool: "hub_read_context_resource", input: { ...scope, uri, expectedContentHash, maxTokens: 16000 }
      } });
      expect(response.status, JSON.stringify(response.body)).toBe(200);
      return (response.body as { result: {
        uri: string; section: Array<{ id: string; content: string }>;
        continuation: { contentHash: string; contentComparison: string }
      } }).result;
    };
    try {
      const initial = await read();
      const prior = peer.snapshot().memories.find(row => initial.section.some(item => item.id === row.id))!;
      expect(prior).toBeDefined();
      const replacement = peer.appendMemory({ ...prior, id: "memory_http_peer_current",
        content: "Current HTTP continuation truth committed by a separate SQLite connection.", createdAt: new Date().toISOString() });
      expect(reader.snapshot().memories.some(row => row.id === replacement.id)).toBe(false);
      const current = await read(initial.uri, initial.continuation.contentHash);
      expect(current.section.find(row => row.id === replacement.id)?.content).toBe(replacement.content);
      expect(current.section.some(row => row.id === prior.id)).toBe(false);
      expect(current.continuation.contentHash).not.toBe(initial.continuation.contentHash);
      expect(current.continuation.contentComparison).toBe("changed");
      expect(compile).not.toHaveBeenCalled();
    } finally {
      compile.mockRestore();
      peer.close();
      reader.close();
      rmSync(directory, { recursive: true, force: true });
    }
  });
});

describe("HTTP targeted resource read cost", () => {
  class ObservedStore extends InMemoryHubStore {
    readonly reads: HubStoreHydrationFacetName[][] = [];
    contextCompiles = 0;
    async refresh(_scope: unknown, options?: { sections?: HubStoreHydrationFacetName[] }) { this.reads.push(options?.sections ?? []); }
    override getContext(input: Parameters<InMemoryHubStore["getContext"]>[0]) { this.contextCompiles++; return super.getContext(input); }
  }
  beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(new Date("2026-10-09T12:00:00Z")); });
  afterEach(() => { vi.useRealTimers(); vi.unstubAllEnvs(); });

  it("uses the declared authority plus requested section in one refresh and never calls the ranked context path", async () => {
    const { createTunnelMcpHandler } = await import("../src/http.js");
    const store = new ObservedStore(createDemoDataset());
    const handler = createTunnelMcpHandler({ store, config, surface: "mcp" });
    const response = await handler({ headers: { authorization: `Bearer ${config.staticToken}` },
      body: { tool: "hub_read_context_resource", input: { ...scope, uri: initialUri } } });
    expect(response.status).toBe(200);
    expect(store.reads).toEqual([[...resolveContextReadRequirements({ mode: "resource", rel: "memories" }).sections]]);
    expect(store.reads[0]).not.toContain("documents");
    expect(store.reads[0]).not.toContain("skills");
    expect(store.contextCompiles).toBe(0);
    const result = (response.body as { result: { section: unknown[]; continuation: { budget: { maxTokens: number } } } }).result;
    expect(result.section.length).toBeGreaterThan(0);
    expect(countTokens(JSON.stringify(response.body), "mixed")).toBeLessThanOrEqual(result.continuation.budget.maxTokens);
  });

  it("measures actual compact and two-read HTTP payload cost against rebuilding a full frame", async () => {
    const { createTunnelMcpHandler } = await import("../src/http.js");
    const store = new ObservedStore(createDemoDataset());
    const handler = createTunnelMcpHandler({ store, config, surface: "mcp" });
    const call = async (tool: string, input: Record<string, unknown>) => {
      const response = await handler({ headers: { authorization: `Bearer ${config.staticToken}` }, body: { tool, input: { ...scope, ...input } } });
      expect(response.status, JSON.stringify(response.body)).toBe(200);
      return response.body as { result: any };
    };
    const request = { task: "release checklist and approvals", noExternalMemory: true, maxFrameTokens: 999999,
      include: ["memories", "facts", "documents", "receipts", "contractBody"] };
    const compact = await call("hub_get_context_frame", { ...request, compact: true });
    const initialCalls = store.contextCompiles;
    const snapshot = compact.result.frame.contextSnapshotId;
    const memories = await call("hub_read_context_resource", { uri: `serai://context/${snapshot}/memories` });
    const facts = await call("hub_read_context_resource", { uri: `serai://context/${snapshot}/facts` });
    const afterRecovery = store.contextCompiles;
    const full = await call("hub_get_context_frame", request);
    const serialized = {
      compact: JSON.stringify(compact), memories: JSON.stringify(memories),
      facts: JSON.stringify(facts), fullRebuild: JSON.stringify(full)
    };
    const measurePayloads = <T>(measure: (text: string) => T) => ({
      compact: measure(serialized.compact), memories: measure(serialized.memories),
      facts: measure(serialized.facts), fullRebuild: measure(serialized.fullRebuild)
    });
    const totals = (counts: { compact: number; memories: number; facts: number; fullRebuild: number }) => ({
      ...counts, compactPlusTwoReads: counts.compact + counts.memories + counts.facts
    });
    // M retains the runtime's source multiplier and any estimator/fallback behavior.
    // Disable fast estimation only while measuring exact emission R, after all responses
    // and model-budget counts exist, then restore it (also guarded by fixture cleanup).
    const fastEstimate = process.env[TOKENIZER_FAST_ESTIMATE_ENV];
    const model = measurePayloads(text => countModelTokens({ text, sourceKind: "mixed" }));
    const exact = (() => {
      vi.stubEnv(TOKENIZER_FAST_ESTIMATE_ENV, "0");
      try {
        return measurePayloads(measureExactEmissionTokens);
      } finally {
        vi.stubEnv(TOKENIZER_FAST_ESTIMATE_ENV, fastEstimate);
      }
    })();
    const bytes = measurePayloads(text => Buffer.byteLength(text, "utf8"));
    for (const key of Object.keys(serialized) as Array<keyof typeof serialized>) {
      expect(exact[key].exactness).toBe("exact");
      expect(exact[key].encoding).toBe("o200k_base");
      expect(exact[key].tokenizerLibraryVersion).toBe(exact[key].requiredTokenizerLibraryVersion);
      expect(exact[key].utf8Bytes).toBe(bytes[key]);
    }
    const measurement = {
      transport: "http-json-envelope",
      exactEmissionR: {
        unit: exact.compact.unit, exactness: exact.compact.exactness, encoding: exact.compact.encoding,
        tokenizerLibrary: exact.compact.tokenizerLibrary, tokenizerLibraryVersion: exact.compact.tokenizerLibraryVersion,
        counts: totals({ compact: exact.compact.rawTokenCount, memories: exact.memories.rawTokenCount,
          facts: exact.facts.rawTokenCount, fullRebuild: exact.fullRebuild.rawTokenCount })
      },
      utf8BytesB: { unit: "B", counts: totals(bytes) },
      modelBudgetM: {
        unit: "M", sourceKind: "mixed", sourceMultiplier: model.compact.multiplier,
        fastEstimateRequested: fastEstimate === "1",
        reportedFallbackLibraries: [...new Set(Object.values(model).flatMap(value => value.fallbackLibrary ? [value.fallbackLibrary] : []))],
        counts: totals({ compact: model.compact.count, memories: model.memories.count,
          facts: model.facts.count, fullRebuild: model.fullRebuild.count })
      },
      refreshCalls: { initial: 1, targeted: 2, fullRebuild: 1 },
      selectedSections: { initial: store.reads[0]!.length, targeted: store.reads[1]!.length + store.reads[2]!.length, fullRebuild: store.reads[3]!.length },
      rankedContextCalls: { initial: initialCalls, targeted: afterRecovery - initialCalls, fullRebuild: store.contextCompiles - afterRecovery }
    };
    expect(memories.result.continuation.completeness.complete).toBe(true);
    expect(facts.result.continuation.completeness.complete).toBe(true);
    expect(memories.result.section).toEqual(full.result.frame.included.memories);
    expect(facts.result.section).toEqual(full.result.frame.included.facts);
    expect(measurement.exactEmissionR.counts.compactPlusTwoReads).toBeLessThan(measurement.exactEmissionR.counts.fullRebuild);
    expect(measurement.utf8BytesB.counts.compactPlusTwoReads).toBeLessThan(measurement.utf8BytesB.counts.fullRebuild);
    expect(measurement.modelBudgetM.counts.compactPlusTwoReads).toBeLessThan(measurement.modelBudgetM.counts.fullRebuild);
    expect(measurement.selectedSections.targeted).toBeLessThan(measurement.selectedSections.fullRebuild);
    expect(measurement.rankedContextCalls).toEqual({ initial: 1, targeted: 0, fullRebuild: 1 });
    expect(store.reads).toHaveLength(4);
    // Observable fixture reads and returned bytes, not hosted SQL I/O or a model outcome.
    console.info("context-continuation-economics", JSON.stringify(measurement));
  });

});
