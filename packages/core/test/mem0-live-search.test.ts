import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { evaluateHookEventWithMem0FailureSearch, retrieveForContextWithMem0LiveSearch } from "../src/mem0-live-search.js";
import { buildContextBundle, buildContextFrameFromBundle } from "../src/context.js";
import { createDemoDataset } from "../src/fixtures.js";
import { createBufferingLatencyTracer, runWithLatencyTracer } from "../src/latency/index.js";
import { buildMem0MemoryWriteRequest, mergeMem0SearchHits, resolveMem0Connection, type Mem0ProviderRequest } from "../src/mem0.js";
import { buildReceiptSafeSummary, createReceipt, sha256 } from "../src/receipt.js";
import { createResourceMarking } from "../src/sharing.js";
import { setDatasetHydrationDiagnostics } from "../src/store.js";
import { knobNumber } from "../src/tuning/accessors.js";

const contextInput = {
  workspaceId: "ws_demo",
  projectId: "proj_serai",
  actorId: "agent_codex",
  surface: "codex" as const,
  task: "alpha external memory",
  framePurpose: "boot" as const
};

const scopedMem0Metadata = { workspaceId: "ws_demo", projectId: "proj_serai", actorId: "agent_codex" };

describe("mem0 world-validity in current context", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-07-10T13:00:00.000Z"));
  });
  afterEach(() => { vi.useRealTimers(); });

  it.each([
    [{ validUntil: "2026-07-10T12:59:59.999Z" }, false],
    [{ validUntil: "2026-07-10T13:00:00.000Z" }, false],
    [{ valid_until: "2026-07-10T16:00:00+03:00" }, false],
    [{ validUntil: "2026-07-10T13:00:00.001Z" }, true],
    [{ validUntil: "not-a-date" }, true],
    [{}, true],
    [{ validAt: "2026-07-11T13:00:00Z" }, false],
    [{ invalidAt: "2026-07-10T13:00:00Z" }, false]
  ])("honors provider validity metadata %j", async (validity, live) => {
    const recallDataset = createDemoDataset();
    const added = mergeMem0SearchHits(recallDataset, { ...contextInput, now: new Date().toISOString(),
      hits: [{ id: "expiryprovider", memory: "expiryprovider canonical memory evidence",
        score: 1, metadata: { ...scopedMem0Metadata, ...validity } }] });
    // CLI mem0-search and MCP hub_search_external_memory return this merge result directly.
    expect(added).toHaveLength(Number(live));
    expect(recallDataset.memories.some(memory => memory.id === "retr_mem0_expiryprovider")).toBe(live);
    for (const framePurpose of ["boot", "reanchor"] as const) {
      const dataset = createDemoDataset();
      const input = { ...contextInput, framePurpose, task: "expiryprovider canonical memory", forceRefresh: true,
        budget: { tier: "custom" as const, maxItems: 20, maxTokens: 20_000 } };
      const result = await retrieveForContextWithMem0LiveSearch({
        dataset, contextInput: input,
        connection: resolveMem0Connection(dataset, "ws_demo", "proj_serai", "agent_codex"),
        credentialAvailable: true,
        fetchHits: async () => [{ id: "expiryprovider", memory: "expiryprovider canonical memory evidence",
          score: 1, metadata: { ...scopedMem0Metadata, ...validity } }]
      });
      expect(result.items.some(item => item.sourceId === "retr_mem0_expiryprovider")).toBe(live);
      const bundle = buildContextBundle(dataset, input, { retrieval: result });
      const frame = buildContextFrameFromBundle(bundle, { framePurpose, maxFrameTokens: 20_000 });
      expect(JSON.stringify(frame).includes("expiryprovider canonical memory evidence")).toBe(live);
      expect(dataset.memories.some(memory => memory.id === "retr_mem0_expiryprovider")).toBe(false);
    }
  });
});

function deepFreeze<T>(value: T, seen = new Set<unknown>()): T {
  if (value === null || typeof value !== "object" || seen.has(value)) return value;
  seen.add(value);
  for (const child of Object.values(value)) deepFreeze(child, seen);
  return Object.freeze(value);
}

describe("retrieveForContextWithMem0LiveSearch", () => {
  it("does not mutate a deeply frozen base dataset while merging context-search hits", async () => {
    const dataset = createDemoDataset();
    const connection = resolveMem0Connection(dataset, "ws_demo", "proj_serai", "agent_codex");
    const memories = dataset.memories;
    const resourceMarkings = dataset.resourceMarkings;
    const memoryCount = memories.length;
    const markingCount = resourceMarkings.length;
    deepFreeze(dataset);

    const result = await retrieveForContextWithMem0LiveSearch({
      dataset,
      contextInput,
      connection,
      credentialAvailable: true,
      fetchHits: async () => [{
        id: "frozen_context",
        memory: "alpha frozen context memory",
        score: 0.99,
        metadata: { ...scopedMem0Metadata, namespace: "project.fact", subject: "frozen context" }
      }],
      now: new Date("2026-06-10T00:00:00.000Z")
    });

    expect(dataset.memories).toBe(memories);
    expect(dataset.resourceMarkings).toBe(resourceMarkings);
    expect(dataset.memories).toHaveLength(memoryCount);
    expect(dataset.resourceMarkings).toHaveLength(markingCount);
    expect(result.items.some((item) => item.sourceId === "retr_mem0_frozen_context")).toBe(true);
    expect(result.summary.externalMemory).toMatchObject({ status: "executed", merged: 1 });
  });

  it("leaves an unfrozen caller dataset structurally unchanged and re-merges the same hit on every call", async () => {
    // The frozen variant above cannot see a write that some inner catch swallows; an unfrozen
    // dataset lets any such write land, so the snapshot comparison catches it. Calling twice
    // also proves the merge never reached the caller: a leaked hit would dedupe to merged 0.
    const dataset = createDemoDataset();
    const connection = resolveMem0Connection(dataset, "ws_demo", "proj_serai", "agent_codex");
    const snapshot = structuredClone(dataset);
    const run = () => retrieveForContextWithMem0LiveSearch({
      dataset,
      contextInput: { ...contextInput, forceRefresh: true },
      connection,
      credentialAvailable: true,
      fetchHits: async () => [{
        id: "leak_probe",
        memory: "alpha leak probe memory",
        score: 0.99,
        metadata: { ...scopedMem0Metadata, namespace: "project.fact", subject: "leak probe" }
      }],
      now: new Date("2026-06-10T00:00:00.000Z")
    });

    const results = [await run(), await run()];

    expect(dataset).toStrictEqual(snapshot);
    expect(dataset.memories.some((memory) => memory.id === "retr_mem0_leak_probe")).toBe(false);
    expect(dataset.resourceMarkings.some((marking) => marking.resourceId === "retr_mem0_leak_probe")).toBe(false);
    for (const result of results) {
      expect(result.summary.externalMemory).toMatchObject({ status: "executed", merged: 1 });
      expect(result.items.some((item) => item.sourceId === "retr_mem0_leak_probe")).toBe(true);
    }
  });

  it("merges fake mem0 hits through the real safety gate before retrieval ranking", async () => {
    const dataset = createDemoDataset();
    const connection = resolveMem0Connection(dataset, "ws_demo", "proj_serai", "agent_codex");
    const fetchHits = vi.fn(async () => [
      { id: "alpha", memory: "alpha external memory should surface from mem0", score: 0.99, metadata: { ...scopedMem0Metadata, namespace: "project.fact", subject: "alpha" } }
    ]);

    const result = await retrieveForContextWithMem0LiveSearch({
      dataset,
      contextInput,
      connection,
      credentialAvailable: true,
      fetchHits,
      now: new Date("2026-06-10T00:00:00.000Z")
    });

    expect(fetchHits).toHaveBeenCalledTimes(1);
    expect(result.items.some((item) => item.sourceId === "retr_mem0_alpha")).toBe(true);
    expect(result.citations.some((citation) => citation.sourceId === "retr_mem0_alpha")).toBe(true);
    expect((result.summary as { externalMemory?: unknown }).externalMemory).toMatchObject({ status: "executed", received: 1, merged: 1 });
  });

  it("does not let an audience-invisible local content duplicate suppress a live mem0 hit", async () => {
    const dataset = createDemoDataset();
    const connection = resolveMem0Connection(dataset, "ws_demo", "proj_serai", "agent_codex");
    const readerContext = { ...contextInput, actorId: "agent_readonly", surface: "cli" as const };
    const content = "invisible duplicate must not suppress external semantic recall";
    const local = {
      id: "memory_invisible_content_duplicate",
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      scope: "project" as const,
      namespace: "project.fact",
      subject: "invisible duplicate",
      content,
      source: "agent" as const,
      confidence: 0.9,
      createdAt: "2026-06-09T00:00:00.000Z"
    };
    dataset.memories.push(local);
    dataset.resourceMarkings.push(createResourceMarking({
      workspaceId: local.workspaceId,
      projectId: local.projectId,
      resourceKind: "memory",
      resourceId: local.id,
      audience: "seat-private",
      seatOwnerId: "user_avenox",
      createdBy: "user_avenox",
      now: local.createdAt
    }));
    const providerMetadata = buildMem0MemoryWriteRequest({
      connection,
      workspaceId: readerContext.workspaceId,
      projectId: readerContext.projectId,
      actorId: readerContext.actorId,
      namespace: local.namespace,
      subject: local.subject,
      content,
      confidence: 0.99
    }).body?.metadata as Record<string, unknown>;
    const beforeSourceIds = new Set((await retrieveForContextWithMem0LiveSearch({
      dataset,
      contextInput: { ...readerContext, task: content, forceRefresh: true, budget: { tier: "custom", maxItems: 40, maxTokens: 20_000 } },
      connection: undefined,
      credentialAvailable: false,
      fetchHits: async () => [],
      now: new Date("2026-06-10T00:00:00.000Z")
    })).items.map((item) => item.sourceId));

    const result = await retrieveForContextWithMem0LiveSearch({
      dataset,
      contextInput: { ...readerContext, task: content, forceRefresh: true, budget: { tier: "custom", maxItems: 40, maxTokens: 20_000 } },
      connection,
      credentialAvailable: true,
      fetchHits: async () => [{ id: "visible_external_duplicate", memory: content, score: 0.99, metadata: providerMetadata }],
      now: new Date("2026-06-10T00:00:00.000Z")
    });
    const newlyVisible = result.items.map((item) => item.sourceId).filter((sourceId) => !beforeSourceIds.has(sourceId));

    expect(result.summary.externalMemory).toMatchObject({ status: "executed", received: 1, merged: 1 });
    expect(newlyVisible).toEqual(["retr_mem0_visible_external_duplicate"]);
  });

  it("preserves windowed receipt coverage through a successful mem0 dataset transform", async () => {
    const dataset = createDemoDataset();
    const receipt = createReceipt({
      id: "receipt_mem0_windowed_coverage",
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      toolName: "coverage.windowed_receipt_sentinel",
      riskLevel: "read",
      status: "executed",
      input: { probe: "windowed receipt sentinel" },
      outputHash: sha256({ ok: true }),
      safeSummary: buildReceiptSafeSummary({
        decision: "executed",
        args: { probe: "windowed receipt sentinel" },
        result: { coverage: "retained records only" }
      })
    });
    dataset.receipts.push(receipt);
    setDatasetHydrationDiagnostics(dataset, {
      source: "supabase",
      generatedAt: "2026-06-10T00:00:00.000Z",
      degraded: false,
      tables: [{
        table: "tool_call_receipts",
        collection: "receipts",
        status: "windowed",
        returned: dataset.receipts.length,
        window: dataset.receipts.length
      }]
    });
    const connection = resolveMem0Connection(dataset, "ws_demo", "proj_serai", "agent_codex");
    const input = {
      ...contextInput,
      taskHint: receipt.toolName,
      budget: { tier: "high" as const, maxItems: 40, maxTokens: 10_000 },
      forceRefresh: true
    };

    const result = await retrieveForContextWithMem0LiveSearch({
      dataset,
      contextInput: input,
      connection,
      credentialAvailable: true,
      fetchHits: async () => [{
        id: "coverage",
        memory: `${receipt.toolName} retained receipt coverage`,
        score: 0.99,
        metadata: { ...scopedMem0Metadata, namespace: "project.fact", subject: "coverage" }
      }],
      now: new Date("2026-08-30T00:00:00.000Z")
    });
    const receiptItem = result.items.find((item) => item.sourceId === receipt.id);
    const bundle = buildContextBundle(dataset, input, { retrieval: result });

    expect(result.summary.receiptCoverage).toMatchObject({
      basis: "retained-records",
      complete: false
    });
    expect(result.receipt.metadata?.receiptCoverage).toEqual(result.summary.receiptCoverage);
    expect(receiptItem?.metadata).toMatchObject({
      receiptCoverage: { basis: "retained-records", complete: false },
      receiptEvidenceApproximate: true
    });
    expect(bundle.receiptCoverage).toMatchObject({ complete: false });
    expect(bundle.retrieval.receiptCoverage).toMatchObject({ complete: false });
  });

  it("rejects secret-shaped hits and reports merged count without leaking the secret", async () => {
    const dataset = createDemoDataset();
    const connection = resolveMem0Connection(dataset, "ws_demo", "proj_serai", "agent_codex");

    const result = await retrieveForContextWithMem0LiveSearch({
      dataset,
      contextInput,
      connection,
      credentialAvailable: true,
      fetchHits: async () => [
        { id: "leak", memory: "never surface sk-FAKE_TEST_TOKEN_xxxxxxxxxxxxxxxxxxxxx", score: 1 }
      ],
      now: new Date("2026-06-10T00:00:00.000Z")
    });

    expect(JSON.stringify(result)).not.toContain("sk-FAKE_TEST_TOKEN");
    expect(result.items.some((item) => item.sourceId === "retr_mem0_leak")).toBe(false);
    expect((result.summary as { externalMemory?: unknown }).externalMemory).toMatchObject({ status: "executed", received: 1, merged: 0 });
  });

  it("drops provider hits tagged to another project before frame retrieval", async () => {
    const dataset = createDemoDataset();
    const connection = resolveMem0Connection(dataset, "ws_demo", "proj_serai", "agent_codex");

    const result = await retrieveForContextWithMem0LiveSearch({
      dataset,
      contextInput,
      connection,
      credentialAvailable: true,
      fetchHits: async () => [
        {
          id: "foreign_project",
          memory: "FOREIGN_PROJECT_MEMORY_MUST_NOT_SURFACE",
          score: 0.99,
          metadata: { workspaceId: "ws_demo", projectId: "proj_other", namespace: "project.fact", subject: "foreign project" }
        }
      ],
      now: new Date("2026-06-10T00:00:00.000Z")
    });

    expect(JSON.stringify(result)).not.toContain("FOREIGN_PROJECT_MEMORY_MUST_NOT_SURFACE");
    expect(result.items.some((item) => item.sourceId === "retr_mem0_foreign_project")).toBe(false);
    expect((result.summary as { externalMemory?: unknown }).externalMemory).toMatchObject({ status: "executed", received: 1, merged: 0 });
  });

  it("fails open to hub-only retrieval with a diagnostic when the mem0 call errors", async () => {
    const dataset = createDemoDataset();
    const connection = resolveMem0Connection(dataset, "ws_demo", "proj_serai", "agent_codex");

    const result = await retrieveForContextWithMem0LiveSearch({
      dataset,
      contextInput,
      connection,
      credentialAvailable: true,
      fetchHits: async () => {
        throw new Error("provider offline");
      },
      now: new Date("2026-06-10T00:00:00.000Z")
    });

    expect(result.items.some((item) => String(item.sourceId).startsWith("retr_mem0_"))).toBe(false);
    // SP-04: the reason is the typed classification, never the provider's own text.
    expect(result.summary.externalMemory).toMatchObject({ status: "degraded", reason: "provider-error" });
    expect(JSON.stringify(result.summary.externalMemory)).not.toContain("provider offline");
    const frame = buildContextFrameFromBundle(buildContextBundle(dataset, contextInput, { retrieval: result }), contextInput);
    expect(frame.hydrationHints).toContain("external memory degraded; local retrieval remains separate; run explicit `hub context` read before assuming memory is absent");
    expect(JSON.stringify(frame.hydrationHints)).not.toContain("provider offline");
  });

  it("ctx-v3 T4: a dropped mem0 fetch marks the FRAME as knowingly incomplete (externalMemoryPending)", async () => {
    const dataset = createDemoDataset();
    const connection = resolveMem0Connection(dataset, "ws_demo", "proj_serai", "agent_codex");

    const degraded = await retrieveForContextWithMem0LiveSearch({
      dataset,
      contextInput,
      connection,
      credentialAvailable: true,
      fetchHits: async () => {
        // Simulates the bounded boot deadline firing (mem0-timeout aborts → AbortError → "timeout").
        const error = new Error("aborted");
        error.name = "AbortError";
        throw error;
      },
      now: new Date("2026-06-10T00:00:00.000Z")
    });
    expect(degraded.summary.externalMemory).toMatchObject({ status: "degraded", reason: "timeout" });

    const bundle = buildContextBundle(dataset, contextInput, { retrieval: degraded });
    const frame = buildContextFrameFromBundle(bundle, contextInput);
    // The drop is a diagnostic marker only — the deadline/tradeoff itself is untouched.
    expect(frame.diagnostics.externalMemoryPending).toMatchObject({ reason: "timeout" });
    expect(frame.diagnostics.externalMemoryPending?.retry).toContain("hub context");
    expect(frame.hydrationHints).toContain("external memory degraded (timeout); local retrieval remains separate; run explicit `hub context` read before assuming memory is absent");

    // Healthy merge → no incompleteness marker (the field must never cry wolf).
    const healthy = await retrieveForContextWithMem0LiveSearch({
      dataset,
      contextInput,
      connection,
      credentialAvailable: true,
      fetchHits: async () => [
        { id: "alpha", memory: "alpha external memory should surface from mem0", score: 0.99, metadata: { ...scopedMem0Metadata, namespace: "project.fact", subject: "alpha" } }
      ],
      now: new Date("2026-06-10T00:00:00.000Z")
    });
    const healthyFrame = buildContextFrameFromBundle(buildContextBundle(dataset, contextInput, { retrieval: healthy }), contextInput);
    expect(healthyFrame.diagnostics.externalMemoryPending).toBeUndefined();
    expect(healthyFrame.hydrationHints?.some((hint) => hint.startsWith("external memory degraded"))).toBe(false);
  });

  it("honors opt-out and never calls the host fetch boundary", async () => {
    const dataset = createDemoDataset();
    const connection = resolveMem0Connection(dataset, "ws_demo", "proj_serai", "agent_codex");
    const fetchHits = vi.fn(async () => [{ id: "skip", memory: "skip" }]);

    const result = await retrieveForContextWithMem0LiveSearch({
      dataset,
      contextInput,
      connection,
      credentialAvailable: true,
      enabled: false,
      fetchHits,
      now: new Date("2026-06-10T00:00:00.000Z")
    });

    expect(fetchHits).not.toHaveBeenCalled();
    expect((result.summary as { externalMemory?: unknown }).externalMemory).toMatchObject({ enabled: false, status: "disabled" });
  });

  it("skips the mem0 host boundary in wiki-only memory mode", async () => {
    const dataset = createDemoDataset();
    const connection = resolveMem0Connection(dataset, "ws_demo", "proj_serai", "agent_codex");
    const fetchHits = vi.fn(async () => [{ id: "skip", memory: "skip" }]);

    const result = await retrieveForContextWithMem0LiveSearch({
      dataset,
      contextInput,
      connection,
      credentialAvailable: true,
      memoryMode: "wiki",
      fetchHits,
      now: new Date("2026-06-10T00:00:00.000Z")
    });

    expect(fetchHits).not.toHaveBeenCalled();
    expect((result.summary as { externalMemory?: unknown }).externalMemory).toMatchObject({ status: "skipped", reason: "memory-mode-wiki" });
  });

  it("is boot-only and never calls the host fetch boundary for gate-purpose builds", async () => {
    const dataset = createDemoDataset();
    const connection = resolveMem0Connection(dataset, "ws_demo", "proj_serai", "agent_codex");
    const fetchHits = vi.fn(async () => [{ id: "gate", memory: "gate" }]);

    const result = await retrieveForContextWithMem0LiveSearch({
      dataset,
      contextInput: { ...contextInput, framePurpose: "gate" },
      connection,
      credentialAvailable: true,
      fetchHits,
      now: new Date("2026-06-10T00:00:00.000Z")
    });

    expect(fetchHits).not.toHaveBeenCalled();
    expect((result.summary as { externalMemory?: unknown }).externalMemory).toMatchObject({ status: "skipped", reason: "non-boot-purpose" });
  });

  it("uses the injected local-vector scorer for fallback boot retrieval", async () => {
    const dataset = createDemoDataset();
    dataset.memories.push({
      id: "memory_live_search_vector_target",
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      scope: "project",
      namespace: "retrieval-test",
      subject: "Vector fallback target",
      content: "deployment semantic-only operational substrate answer",
      source: "agent",
      confidence: 0.9,
      createdAt: "2026-06-10T00:00:00.000Z"
    });
    dataset.memories.push({
      id: "memory_live_search_vector_noise",
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      scope: "project",
      namespace: "retrieval-test",
      subject: "Blue deployment runbook noise",
      content: "blue deployment runbook blue deployment runbook",
      source: "agent",
      confidence: 0.9,
      createdAt: "2026-06-10T00:00:00.000Z"
    });
    const fetchHits = vi.fn(async () => [{ id: "unused", memory: "unused" }]);
    const buildSemanticScorer = vi.fn(async () => (record: { sourceId: string }) => {
      if (record.sourceId === "memory_live_search_vector_target") return 1;
      if (record.sourceId === "memory_live_search_vector_noise") return 0;
      return undefined;
    });

    const result = await retrieveForContextWithMem0LiveSearch({
      dataset,
      contextInput: {
        ...contextInput,
        task: "blue deployment runbook",
        budget: { tier: "custom", maxItems: 80, maxTokens: 50_000, perSourceSoftCap: 20 }
      },
      buildSemanticScorer,
      fetchHits,
      now: new Date("2026-06-10T00:00:00.000Z")
    });

    expect(fetchHits).not.toHaveBeenCalled();
    expect(buildSemanticScorer).toHaveBeenCalledWith({ text: expect.stringContaining("blue deployment runbook"), task: "retrieval_query" });
    const sourceIds = result.items.map((item) => item.sourceId);
    expect(sourceIds).toEqual(expect.arrayContaining(["memory_live_search_vector_target", "memory_live_search_vector_noise"]));
    expect(sourceIds.indexOf("memory_live_search_vector_target")).toBeLessThan(sourceIds.indexOf("memory_live_search_vector_noise"));
    expect(result.summary.execution).toEqual({ arm: "local_vector_cache", degraded: false });
    expect(result.receipt.metadata).toMatchObject({ vectorArm: "local_vector_cache" });
    expect((result.summary as { externalMemory?: unknown }).externalMemory).toMatchObject({ status: "skipped", reason: "missing-connection" });
  });

  it("respects the existing retrieval budget after mem0 merge", async () => {
    const dataset = createDemoDataset();
    const connection = resolveMem0Connection(dataset, "ws_demo", "proj_serai", "agent_codex");

    let requestedTopK: number | undefined;
    const fetchHits = vi.fn(async (request: Mem0ProviderRequest) => {
      const topK = request.body?.top_k;
      requestedTopK = typeof topK === "number" ? topK : undefined;
      return [
        { id: "one", memory: "alpha external memory one", score: 1 },
        { id: "two", memory: "alpha external memory two", score: 0.9 }
      ];
    });

    const result = await retrieveForContextWithMem0LiveSearch({
      dataset,
      contextInput: { ...contextInput, budget: { tier: "custom", maxItems: 1, maxTokens: 1000, perSourceSoftCap: 1, budgetMode: "wire" } },
      connection,
      credentialAvailable: true,
      fetchHits,
      now: new Date("2026-06-10T00:00:00.000Z")
    });

    expect(fetchHits).toHaveBeenCalledTimes(1);
    expect(requestedTopK).toBe(1);
    expect(result.items).toHaveLength(1);
    expect(result.summary.budget.maxItems).toBe(1);
  });

  it("keeps a live mem0 hit in capped boot auto-retrieval without relaxing the low token cap", async () => {
    const dataset = createDemoDataset();
    const connection = resolveMem0Connection(dataset, "ws_demo", "proj_serai", "agent_codex");
    const highRankLocalContent = "packages/core/src/retrieval/engine.ts retrieval budget local anchor ".repeat(80);
    for (let index = 0; index < 24; index += 1) {
      dataset.memories.push({
        id: `memory_boot_budget_local_${index}`,
        workspaceId: "ws_demo",
        projectId: "proj_serai",
        scope: "project",
        namespace: "retrieval-test",
        subject: `Boot budget local ${index}`,
        content: highRankLocalContent,
        source: "agent",
        confidence: 0.9,
        createdAt: "2026-06-10T00:00:00.000Z"
      });
    }

    const result = await retrieveForContextWithMem0LiveSearch({
      dataset,
      contextInput: {
        ...contextInput,
        task: "debug packages/core/src/retrieval/engine.ts retrieval budget regression",
        framePurpose: "boot"
      },
      connection,
      credentialAvailable: true,
      fetchHits: async () => [
        {
          id: "pinned_boot",
          memory: "LIVE_MEM0_PINNED_BOOT_BUDGET_SENTINEL",
          score: 0.99,
          metadata: { ...scopedMem0Metadata, namespace: "project.fact", subject: "pinned boot" }
        }
      ],
      now: new Date("2026-06-10T00:00:00.000Z")
    });

    expect(result.summary.budget.tier).toBe("high");
    expect(result.summary.budget.maxTokens).toBe(knobNumber("retrieval.bootMaxTokens"));
    expect(result.items.some((item) => item.sourceId === "retr_mem0_pinned_boot")).toBe(true);
    expect(result.items.length).toBeLessThanOrEqual(result.summary.budget.maxItems);
  });
});

describe("evaluateHookEventWithMem0FailureSearch", () => {
  const failureHookInput = {
    workspaceId: "ws_demo",
    projectId: "proj_serai",
    actorId: "agent_codex",
    surface: "codex" as const,
    eventName: "PostToolUse" as const,
    toolName: "github.push_branch",
    toolOutput: { ok: false, exitCode: 1, error: "remote rejected" }
  };

  function datasetWithPriorFailure() {
    const dataset = createDemoDataset();
    dataset.receipts.push(createReceipt({
      id: "receipt_prior_push_failure",
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_claude_code",
      toolName: "github.push_branch",
      riskLevel: "write",
      status: "failed",
      input: { branch: "main" },
      outputHash: sha256({ failed: true }),
      safeSummary: buildReceiptSafeSummary({
        decision: "failed",
        args: { branch: "main" },
        result: { error: "remote rejected non-fast-forward" }
      })
    }));
    return dataset;
  }

  it("does not mutate a deeply frozen base dataset while evaluating merged failure hits", async () => {
    const dataset = datasetWithPriorFailure();
    const connection = resolveMem0Connection(dataset, "ws_demo", "proj_serai", "agent_codex");
    const memories = dataset.memories;
    const resourceMarkings = dataset.resourceMarkings;
    const memoryCount = memories.length;
    const markingCount = resourceMarkings.length;
    deepFreeze(dataset);

    const evaluation = await evaluateHookEventWithMem0FailureSearch({
      dataset,
      hookInput: failureHookInput,
      connection,
      credentialAvailable: true,
      fetchHits: async () => [{
        id: "frozen_lesson",
        memory: "Protected pushes need a rebase before retrying.",
        score: 0.98,
        metadata: { ...scopedMem0Metadata, namespace: "harness/anti-patterns", subject: "github.push_branch lesson" }
      }],
      now: new Date("2026-06-10T00:00:00.000Z")
    });

    expect(dataset.memories).toBe(memories);
    expect(dataset.resourceMarkings).toBe(resourceMarkings);
    expect(dataset.memories).toHaveLength(memoryCount);
    expect(dataset.resourceMarkings).toHaveLength(markingCount);
    expect(evaluation.event.metadata?.additionalContext).toContain("Protected pushes need a rebase");
    expect(evaluation.event.metadata?.externalAntiPatterns).toMatchObject({ status: "executed", merged: 1 });
  });

  it("leaves an unfrozen caller dataset structurally unchanged and re-merges the same lesson on every call", async () => {
    const dataset = datasetWithPriorFailure();
    const connection = resolveMem0Connection(dataset, "ws_demo", "proj_serai", "agent_codex");
    const snapshot = structuredClone(dataset);
    const run = () => evaluateHookEventWithMem0FailureSearch({
      dataset,
      hookInput: failureHookInput,
      connection,
      credentialAvailable: true,
      fetchHits: async () => [{
        id: "leak_lesson",
        memory: "Protected pushes need a rebase before retrying.",
        score: 0.98,
        metadata: { ...scopedMem0Metadata, namespace: "harness/anti-patterns", subject: "github.push_branch lesson" }
      }],
      now: new Date("2026-06-10T00:00:00.000Z")
    });

    const evaluations = [await run(), await run()];

    expect(dataset).toStrictEqual(snapshot);
    expect(dataset.memories.some((memory) => memory.id === "retr_mem0_leak_lesson")).toBe(false);
    expect(dataset.resourceMarkings.some((marking) => marking.resourceId === "retr_mem0_leak_lesson")).toBe(false);
    for (const evaluation of evaluations) {
      expect(evaluation.event.metadata?.externalAntiPatterns).toMatchObject({ status: "executed", merged: 1 });
      expect(evaluation.event.metadata?.additionalContext).toContain("Protected pushes need a rebase");
    }
  });

  it("surfaces a mem0-recalled paraphrased lesson inside the capped failure-precedent block", async () => {
    const dataset = datasetWithPriorFailure();
    const connection = resolveMem0Connection(dataset, "ws_demo", "proj_serai", "agent_codex");
    const fetchHits = vi.fn(async () => [
      {
        id: "lesson",
        // Paraphrased lesson: no "failure/anti-pattern" needle words in the content — the
        // semantic match is mem0's; the subject anchors local re-ranking to the tool.
        memory: "Pushes to protected branches bounce until you rebase onto the remote head first.",
        score: 0.97,
        metadata: { ...scopedMem0Metadata, namespace: "harness/anti-patterns", subject: "github.push_branch lesson" }
      }
    ]);

    const evaluation = await evaluateHookEventWithMem0FailureSearch({
      dataset,
      hookInput: failureHookInput,
      connection,
      credentialAvailable: true,
      fetchHits,
      now: new Date("2026-06-10T00:00:00.000Z")
    });

    expect(fetchHits).toHaveBeenCalledTimes(1);
    const context = evaluation.event.metadata?.additionalContext as string;
    expect(context).toContain("this failed before: github.push_branch");
    expect(context).toContain("rebase onto the remote head");
    expect(evaluation.event.metadata?.externalAntiPatterns).toMatchObject({ status: "executed", received: 1, merged: 1 });
  });

  it("sends toolName + task to mem0 but never the raw toolOutput", async () => {
    const dataset = datasetWithPriorFailure();
    const connection = resolveMem0Connection(dataset, "ws_demo", "proj_serai", "agent_codex");
    let sentBody: Record<string, unknown> | undefined;
    await evaluateHookEventWithMem0FailureSearch({
      dataset,
      hookInput: { ...failureHookInput, task: "ship the queue refactor", toolOutput: { ok: false, exitCode: 1, error: "RAW_OUTPUT_MUST_NOT_LEAVE_HOST" } },
      connection,
      credentialAvailable: true,
      fetchHits: async (request) => {
        sentBody = request.body;
        return [];
      },
      now: new Date("2026-06-10T00:00:00.000Z")
    });

    const serialized = JSON.stringify(sentBody);
    expect(serialized).toContain("github.push_branch");
    expect(serialized).toContain("ship the queue refactor");
    expect(serialized).not.toContain("RAW_OUTPUT_MUST_NOT_LEAVE_HOST");
  });

  it("skips the fetch entirely on non-failure events", async () => {
    const dataset = datasetWithPriorFailure();
    const connection = resolveMem0Connection(dataset, "ws_demo", "proj_serai", "agent_codex");
    const fetchHits = vi.fn(async () => []);

    const evaluation = await evaluateHookEventWithMem0FailureSearch({
      dataset,
      hookInput: { ...failureHookInput, toolOutput: { ok: true, exitCode: 0 } },
      connection,
      credentialAvailable: true,
      fetchHits,
      now: new Date("2026-06-10T00:00:00.000Z")
    });

    expect(fetchHits).not.toHaveBeenCalled();
    expect(evaluation.event.metadata?.externalAntiPatterns).toMatchObject({ status: "skipped", reason: "not-failure-event" });
  });

  it("fails open to the local-only evaluation when the mem0 call errors — the local precedent still renders", async () => {
    const dataset = datasetWithPriorFailure();
    const connection = resolveMem0Connection(dataset, "ws_demo", "proj_serai", "agent_codex");

    const evaluation = await evaluateHookEventWithMem0FailureSearch({
      dataset,
      hookInput: failureHookInput,
      connection,
      credentialAvailable: true,
      fetchHits: async () => {
        throw new Error("provider offline");
      },
      now: new Date("2026-06-10T00:00:00.000Z")
    });

    const context = evaluation.event.metadata?.additionalContext as string;
    expect(context).toContain("this failed before: github.push_branch");
    expect(evaluation.event.metadata?.externalAntiPatterns).toMatchObject({ status: "degraded", reason: "provider-error" });
    expect(JSON.stringify(evaluation.event.metadata?.externalAntiPatterns)).not.toContain("provider offline");
  });

  it("rejects secret-shaped hits at the shared merge gate — nothing secret reaches the evaluation", async () => {
    const dataset = datasetWithPriorFailure();
    const connection = resolveMem0Connection(dataset, "ws_demo", "proj_serai", "agent_codex");

    const evaluation = await evaluateHookEventWithMem0FailureSearch({
      dataset,
      hookInput: failureHookInput,
      connection,
      credentialAvailable: true,
      fetchHits: async () => [
        { id: "leak", memory: "never surface sk-FAKE_TEST_TOKEN_xxxxxxxxxxxxxxxxxxxxx", score: 1, metadata: { namespace: "harness/anti-patterns", subject: "github.push_branch lesson" } }
      ],
      now: new Date("2026-06-10T00:00:00.000Z")
    });

    expect(JSON.stringify(evaluation)).not.toContain("sk-FAKE_TEST_TOKEN");
    expect(evaluation.event.metadata?.externalAntiPatterns).toMatchObject({ status: "executed", received: 1, merged: 0 });
  });

  it("honors the disabled opt-out and guard rails without touching the fetch boundary", async () => {
    const dataset = datasetWithPriorFailure();
    const connection = resolveMem0Connection(dataset, "ws_demo", "proj_serai", "agent_codex");
    const fetchHits = vi.fn(async () => []);

    const disabled = await evaluateHookEventWithMem0FailureSearch({
      dataset,
      hookInput: failureHookInput,
      connection,
      credentialAvailable: true,
      enabled: false,
      fetchHits,
      now: new Date("2026-06-10T00:00:00.000Z")
    });
    expect(disabled.event.metadata?.externalAntiPatterns).toMatchObject({ enabled: false, status: "disabled" });

    const noCredential = await evaluateHookEventWithMem0FailureSearch({
      dataset,
      hookInput: failureHookInput,
      connection,
      credentialAvailable: false,
      fetchHits,
      now: new Date("2026-06-10T00:00:00.000Z")
    });
    expect(noCredential.event.metadata?.externalAntiPatterns).toMatchObject({ status: "skipped", reason: "missing-credential" });

    const noConnection = await evaluateHookEventWithMem0FailureSearch({
      dataset,
      hookInput: failureHookInput,
      credentialAvailable: true,
      fetchHits,
      now: new Date("2026-06-10T00:00:00.000Z")
    });
    expect(noConnection.event.metadata?.externalAntiPatterns).toMatchObject({ status: "skipped", reason: "missing-connection" });

    expect(fetchHits).not.toHaveBeenCalled();
  });
});

describe("retrieveForContextWithMem0LiveSearch local vector arm (P3)", () => {
  // A host scorer factory is injected the same way the CLI host injects buildLocalVectorScorerFactory.
  // When present, retrieval must route through the vector engine entry (arm "local_vector_cache") for
  // BOTH the mem0-merged dataset and every skip/degrade fallback — core stays lexical only when no
  // factory is supplied.
  it("ranks through the vector arm on a skip path (non-boot) and never touches the fetch boundary", async () => {
    const dataset = createDemoDataset();
    const connection = resolveMem0Connection(dataset, "ws_demo", "proj_serai", "agent_codex");
    const fetchHits = vi.fn(async () => [{ id: "x", memory: "x" }]);
    const buildSemanticScorer = vi.fn(async () => () => 0.5);

    const result = await retrieveForContextWithMem0LiveSearch({
      dataset,
      contextInput: { ...contextInput, framePurpose: "gate" },
      connection,
      credentialAvailable: true,
      buildSemanticScorer,
      fetchHits,
      now: new Date("2026-06-10T00:00:00.000Z")
    });

    expect(fetchHits).not.toHaveBeenCalled();
    expect(buildSemanticScorer).toHaveBeenCalledTimes(1);
    expect(result.summary.execution).toMatchObject({ arm: "local_vector_cache", degraded: false });
    expect((result.summary as { externalMemory?: unknown }).externalMemory).toMatchObject({ status: "skipped", reason: "non-boot-purpose" });
  });

  it("ranks the mem0-merged dataset through the vector arm on the executed path", async () => {
    const dataset = createDemoDataset();
    const connection = resolveMem0Connection(dataset, "ws_demo", "proj_serai", "agent_codex");
    const fetchHits = vi.fn(async () => [
      { id: "alpha", memory: "alpha external memory should surface from mem0", score: 0.99, metadata: { ...scopedMem0Metadata, namespace: "project.fact", subject: "alpha" } }
    ]);
    const buildSemanticScorer = vi.fn(async () => () => 0.5);

    const result = await retrieveForContextWithMem0LiveSearch({
      dataset,
      contextInput,
      connection,
      credentialAvailable: true,
      buildSemanticScorer,
      fetchHits,
      now: new Date("2026-06-10T00:00:00.000Z")
    });

    expect(fetchHits).toHaveBeenCalledTimes(1);
    expect(buildSemanticScorer).toHaveBeenCalledTimes(1);
    expect(result.summary.execution).toMatchObject({ arm: "local_vector_cache", degraded: false });
    expect((result.summary as { externalMemory?: unknown }).externalMemory).toMatchObject({ status: "executed", merged: 1 });
    expect(result.items.some((item) => item.sourceId === "retr_mem0_alpha")).toBe(true);
  });

  it("records external memory and local-vector retrieval as sibling latency spans", async () => {
    const dataset = createDemoDataset();
    const connection = resolveMem0Connection(dataset, "ws_demo", "proj_serai", "agent_codex");
    const tracer = createBufferingLatencyTracer({
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: "codex",
      sessionRef: "mem0-vector-span-test",
      unitName: "test.mem0-vector-span",
      sampleRate: 1
    });

    await runWithLatencyTracer(tracer, async () => {
      const result = await retrieveForContextWithMem0LiveSearch({
        dataset,
        contextInput,
        connection,
        credentialAvailable: true,
        buildSemanticScorer: async () => () => 0.5,
        fetchHits: async () => [
          { id: "alpha", memory: "alpha external memory should surface from mem0", score: 0.99, metadata: { ...scopedMem0Metadata, namespace: "project.fact", subject: "alpha" } }
        ],
        now: new Date("2026-06-10T00:00:00.000Z")
      });
      expect((result.summary as { externalMemory?: unknown }).externalMemory).toMatchObject({ status: "executed", merged: 1 });
      expect(result.summary.execution).toMatchObject({ arm: "local_vector_cache", degraded: false });
    });

    const spans = tracer.drain();
    const external = spans.find((span) => span.unitName === "memory.external-search");
    const vector = spans.find((span) => span.unitName === "retrieval.local-vector");
    expect(external).toBeDefined();
    expect(vector).toBeDefined();
    expect(vector?.parentSpanId).not.toBe(external?.id);
  });

  it("routes through the vector arm but marks it degraded when the factory yields no scorer (cold/stale cache)", async () => {
    const dataset = createDemoDataset();
    const connection = resolveMem0Connection(dataset, "ws_demo", "proj_serai", "agent_codex");
    const buildSemanticScorer = vi.fn(async () => undefined);

    const result = await retrieveForContextWithMem0LiveSearch({
      dataset,
      contextInput: { ...contextInput, framePurpose: "gate" },
      connection,
      credentialAvailable: true,
      buildSemanticScorer,
      fetchHits: async () => [],
      now: new Date("2026-06-10T00:00:00.000Z")
    });

    expect(buildSemanticScorer).toHaveBeenCalledTimes(1);
    expect(result.summary.execution).toMatchObject({ arm: "local_vector_cache", degraded: true });
  });

  it("stays on the lexical arm when no scorer factory is supplied (unchanged default)", async () => {
    const dataset = createDemoDataset();
    const connection = resolveMem0Connection(dataset, "ws_demo", "proj_serai", "agent_codex");

    const result = await retrieveForContextWithMem0LiveSearch({
      dataset,
      contextInput: { ...contextInput, framePurpose: "gate" },
      connection,
      credentialAvailable: true,
      fetchHits: async () => [],
      now: new Date("2026-06-10T00:00:00.000Z")
    });

    expect(result.summary.execution.arm).not.toBe("local_vector_cache");
  });
});
