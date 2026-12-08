import { afterEach, describe, expect, it, vi } from "vitest";

import {
  analyzeContextStats,
  CONTEXT_INJECTION_TELEMETRY_METADATA_KEY,
  CONTEXT_INJECTION_TELEMETRY_VERSION,
  type ContextInjectionTelemetry
} from "../src/context-stats.js";
import { createDemoDataset } from "../src/fixtures.js";
import { createHookRecord } from "../src/harness.js";
import { createReceipt } from "../src/receipt.js";
import type { ContextStatsInput } from "../src/context-stats.js";
import type { DocumentChunk, DocumentRecord, DocumentRevision, HookEventRecord, HubDataset, RetrievalReceipt, ToolCallReceipt } from "../src/types.js";

const NOW = "2026-06-11T12:00:00.000Z";

afterEach(() => {
  vi.useRealTimers();
});

function addDocument(dataset: HubDataset, documentId: string, title = documentId): void {
  const revisionId = `rev_${documentId}`;
  const now = "2026-06-11T09:00:00.000Z";
  const document: DocumentRecord = {
    id: documentId,
    workspaceId: "ws_demo",
    projectId: "proj_serai",
    scope: "project",
    sourceUri: `file:///vault/${documentId}.md`,
    path: `notes/${documentId}.md`,
    title,
    mimeType: "text/markdown",
    kind: "markdown",
    status: "active",
    currentRevisionId: revisionId,
    currentVersion: 1,
    contentHash: `hash_${documentId}`,
    createdBy: "agent_codex",
    updatedBy: "agent_codex",
    createdAt: now,
    updatedAt: now,
    lastIndexedAt: now
  };
  const revision: DocumentRevision = {
    id: revisionId,
    workspaceId: "ws_demo",
    projectId: "proj_serai",
    scope: "project",
    documentId,
    version: 1,
    operation: "create",
    actorId: "agent_codex",
    sourceUri: document.sourceUri,
    path: document.path,
    title,
    mimeType: "text/markdown",
    kind: "markdown",
    extractionMode: "plain-text",
    content: `# ${title}\n\nalpha context`,
    contentHash: document.contentHash,
    byteLength: 24,
    createdAt: now
  };
  const chunk: DocumentChunk = {
    id: `chunk_${documentId}`,
    workspaceId: "ws_demo",
    projectId: "proj_serai",
    scope: "project",
    documentId,
    revisionId,
    chunkIndex: 0,
    content: `alpha context for ${title}`,
    contentHash: `chunk_hash_${documentId}`,
    tokenCount: 4,
    tokenizerName: "test",
    tokenizerLibrary: "test",
    tokenizerLibraryVersion: "0",
    chunkerVersion: "test",
    embeddingModel: "test",
    embeddingDimensions: 0,
    scopePath: document.path,
    semanticPath: title,
    createdAt: now
  };
  dataset.documents.push(document);
  dataset.documentRevisions.push(revision);
  dataset.documentChunks.push(chunk);
}

function telemetry(
  documents: Array<{ documentId: string; score: number }>,
  overrides: Partial<ContextInjectionTelemetry> = {}
): ContextInjectionTelemetry {
  return {
    version: CONTEXT_INJECTION_TELEMETRY_VERSION,
    hookKind: "SessionStart",
    surface: "codex",
    maxDocs: 3,
    effectiveThreshold: 0.03,
    thresholdSource: "fixed-small-corpus",
    tokenBudget: 400,
    tokensConsumed: 80,
    corpusSize: documents.length,
    candidateCount: documents.length,
    eligibleCount: documents.length,
    selectedCount: documents.length,
    documents,
    ...overrides
  };
}

function injectionReceipt(
  id: string,
  at: string,
  documents: Array<{ documentId: string; score: number }>,
  sessionId = "session_a",
  overrides: Partial<ContextInjectionTelemetry> = {}
): ToolCallReceipt {
  vi.useFakeTimers();
  vi.setSystemTime(new Date(at));
  return createReceipt({
    id,
    workspaceId: "ws_demo",
    projectId: "proj_serai",
    actorId: "agent_codex",
    sessionId,
    toolName: "hub_hook_SessionStart",
    riskLevel: "read",
    status: "executed",
    completedAt: at,
    input: { eventName: "SessionStart" },
    metadata: {
      [CONTEXT_INJECTION_TELEMETRY_METADATA_KEY]: telemetry(documents, overrides)
    }
  });
}

function injectionHookEvent(input: {
  id: string;
  at: string;
  receiptId?: string;
  sessionId?: string;
  telemetry: ContextInjectionTelemetry;
}): HookEventRecord {
  vi.useFakeTimers();
  vi.setSystemTime(new Date(input.at));
  return createHookRecord({
    workspaceId: "ws_demo",
    projectId: "proj_serai",
    actorId: "agent_codex",
    sessionId: input.sessionId ?? "session_a",
    surface: input.telemetry.surface ?? "codex",
    eventName: input.telemetry.hookKind
  }, "allow", "test injection telemetry", {
    id: input.id,
    createdAt: input.at,
    ...(input.receiptId ? { receiptId: input.receiptId } : {}),
    metadata: {
      [CONTEXT_INJECTION_TELEMETRY_METADATA_KEY]: input.telemetry
    }
  });
}

function retrievalReceipt(input: {
  id: string;
  at: string;
  mode: string;
  documentId?: string;
  itemIds?: string[];
  sessionId?: string;
}): RetrievalReceipt {
  return {
    id: input.id,
    workspaceId: "ws_demo",
    projectId: "proj_serai",
    scope: "project",
    actorId: "agent_codex",
    surface: "codex",
    query: "alpha",
    budget: {
      tier: "custom",
      maxTokens: 10_000,
      maxItems: 10,
      perSourceSoftCap: 1,
      budgetMode: "content"
    },
    itemIds: input.itemIds ?? [],
    citationIds: [],
    truncated: false,
    cacheStatus: "miss",
    sourceCounts: { docs: input.itemIds?.length ?? 1 },
    createdAt: input.at,
    metadata: {
      mode: input.mode,
      ...(input.documentId ? { documentId: input.documentId } : {}),
      ...(input.sessionId ? { sessionId: input.sessionId } : {})
    }
  };
}

function report(dataset: HubDataset, overrides: Partial<Omit<ContextStatsInput, "dataset">> = {}) {
  return analyzeContextStats({
    dataset,
    workspaceId: "ws_demo",
    projectId: "proj_serai",
    surface: "codex",
    sinceHours: 24,
    now: NOW,
    ...overrides
  });
}

describe("analyzeContextStats", () => {
  it("returns an empty report for a window with no injection telemetry or document usage", () => {
    const dataset = createDemoDataset();
    const stats = report(dataset);
    expect(stats.totalInjections).toBe(0);
    expect(stats.totalDocumentInjections).toBe(0);
    expect(stats.distinctDocsInjected).toBe(0);
    expect(stats.perDoc).toEqual([]);
    expect(stats.neverUsedInjectedDocs).toEqual([]);
    expect(stats.usedButNeverInjectedDocs).toEqual([]);
    expect(stats.feedbackSignals).toEqual([]);
    expect(stats.injectionCost.aggregate).toEqual({
      fires: 0,
      firesWithText: 0,
      zeroSelectionFires: 0,
      zeroSelectionShare: 0,
      tokensConsumed: { total: 0, average: 0, p50: 0, p90: 0 },
      tokenBudget: { total: 0, utilization: 0 },
      averageCounts: { corpus: 0, candidates: 0, eligible: 0, selected: 0 },
      thresholdSources: { env: 0, "fixed-small-corpus": 0, "adaptive-corpus": 0 }
    });
    expect(stats.injectionCost.bySession).toEqual([]);
    expect(stats.injectionCost.byHookKind).toEqual([]);
    expect(stats.injectionCost.injections).toEqual([]);
    expect(stats.injectionCost.coverage.complete).toBe("unknown");
    expect(stats.injectionCost.coverage.note).toContain("source completeness is unknown");
    expect(stats.suggestedThreshold.basis).toBe("no_injections");
  });

  it("includes zero-selection rows in per-session injection cost and aggregate percentiles", () => {
    const dataset = createDemoDataset();
    dataset.receipts = [];
    dataset.hookEvents = [];
    dataset.retrievalReceipts = [];
    dataset.receipts.push(injectionReceipt(
      "receipt_inject_cost",
      "2026-06-11T10:00:00.000Z",
      [{ documentId: "doc_cost", score: 0.12 }],
      "session_a"
    ));
    dataset.hookEvents.push(injectionHookEvent({
      id: "event_zero_selection",
      at: "2026-06-11T10:05:00.000Z",
      sessionId: "session_b",
      telemetry: telemetry([], {
        hookKind: "UserPromptSubmit",
        thresholdSource: "adaptive-corpus",
        tokensConsumed: 0,
        corpusSize: 62,
        candidateCount: 5,
        eligibleCount: 0,
        selectedCount: 0
      })
    }));

    const stats = report(dataset, {
      windowAuthorityCounts: { hookEvents: 1, toolCallReceipts: 1 }
    });

    expect(stats.totalInjections).toBe(2);
    expect(stats.totalDocumentInjections).toBe(1);
    expect(stats.suggestedThreshold.basis).not.toBe("no_injections");
    expect(stats.injectionCost.aggregate).toMatchObject({
      fires: 2,
      firesWithText: 1,
      zeroSelectionFires: 1,
      zeroSelectionShare: 0.5,
      tokensConsumed: { total: 80, average: 40, p50: 40, p90: 72 },
      tokenBudget: { total: 800, utilization: 0.1 }
    });
    expect(stats.injectionCost.aggregate.averageCounts).toEqual({
      corpus: 31.5,
      candidates: 3,
      eligible: 0.5,
      selected: 0.5
    });
    expect(stats.injectionCost.bySession.map((session) => ({
      sessionId: session.sessionId,
      fires: session.fires,
      zeroSelectionFires: session.zeroSelectionFires
    }))).toEqual([
      { sessionId: "session_a", fires: 1, zeroSelectionFires: 0 },
      { sessionId: "session_b", fires: 1, zeroSelectionFires: 1 }
    ]);
    expect(stats.injectionCost.byHookKind.map((hook) => ({
      hookKind: hook.hookKind,
      fires: hook.fires,
      zeroSelectionFires: hook.zeroSelectionFires
    }))).toEqual([
      { hookKind: "SessionStart", fires: 1, zeroSelectionFires: 0 },
      { hookKind: "UserPromptSubmit", fires: 1, zeroSelectionFires: 1 }
    ]);
    expect(stats.injectionCost.injections).toEqual([
      expect.objectContaining({
        sourceKind: "receipt",
        sessionId: "session_a",
        hookKind: "SessionStart",
        tokenBudget: 400,
        tokensConsumed: 80,
        budgetUtilization: 0.2,
        selectedCount: 1,
        zeroSelection: false
      }),
      expect.objectContaining({
        sourceKind: "hookEvent",
        sourceId: "event_zero_selection",
        sessionId: "session_b",
        hookKind: "UserPromptSubmit",
        tokenBudget: 400,
        tokensConsumed: 0,
        budgetUtilization: 0,
        corpusSize: 62,
        candidateCount: 5,
        eligibleCount: 0,
        selectedCount: 0,
        zeroSelection: true
      })
    ]);
    expect(stats.injectionCost.coverage.complete).toBe(true);
    expect(stats.injectionCost.coverage.note).toContain("fully represented");
  });

  it("reuses injection cost buckets for a 2k-event session", () => {
    const dataset = createDemoDataset();
    dataset.receipts = [];
    dataset.retrievalReceipts = [];
    const eventCount = 2_000;
    dataset.hookEvents = Array.from({ length: eventCount }, (_, index) => injectionHookEvent({
      id: `event_large_session_${index}`,
      at: "2026-06-11T10:00:00.000Z",
      sessionId: "session_large",
      telemetry: telemetry([], {
        tokenBudget: 2,
        tokensConsumed: 1
      })
    }));

    const mapSet = vi.spyOn(Map.prototype, "set");
    const stats = report(dataset, {
      windowAuthorityCounts: { hookEvents: 2_000, toolCallReceipts: 0 }
    });
    const groupingWrites = mapSet.mock.calls.length;
    mapSet.mockRestore();

    // The spy sees every Map write the report makes, not only the two grouping maps, so an exact
    // count would break on any unrelated Map added elsewhere in the report. What must hold is that
    // writes follow the number of buckets, not the number of events: one session and one hook kind
    // need at least the two bucket creations, and a write per event on even one of the two maps
    // costs `eventCount` or more. A tenth of that leaves room for bookkeeping and none for a
    // per-event regression.
    expect(groupingWrites).toBeGreaterThanOrEqual(2);
    expect(groupingWrites).toBeLessThanOrEqual(eventCount / 10);
    expect(stats.injectionCost.aggregate).toMatchObject({
      fires: 2_000,
      zeroSelectionFires: 2_000,
      tokensConsumed: { total: 2_000, average: 1 },
      tokenBudget: { total: 4_000, utilization: 0.5 }
    });
    expect(stats.injectionCost.bySession).toEqual([
      expect.objectContaining({ sessionId: "session_large", fires: 2_000 })
    ]);
    expect(stats.injectionCost.byHookKind).toEqual([
      expect.objectContaining({ hookKind: "SessionStart", fires: 2_000 })
    ]);
    expect(stats.injectionCost.injections).toHaveLength(2_000);
    expect(stats.injectionCost.coverage.complete).toBe(true);
  });

  it("dedupes one receipt and hook event sharing a receiptId", () => {
    const dataset = createDemoDataset();
    dataset.receipts = [];
    dataset.hookEvents = [];
    const receipt = injectionReceipt(
      "receipt_deduped",
      "2026-06-11T10:00:00.000Z",
      [{ documentId: "doc_deduped", score: 0.1 }]
    );
    dataset.receipts.push(receipt);
    dataset.hookEvents.push(injectionHookEvent({
      id: "event_deduped",
      at: "2026-06-11T10:00:00.000Z",
      receiptId: receipt.id,
      telemetry: telemetry([{ documentId: "doc_deduped", score: 0.1 }])
    }));

    const stats = report(dataset);

    expect(stats.totalInjections).toBe(1);
    expect(stats.totalDocumentInjections).toBe(1);
    expect(stats.injectionCost.aggregate.fires).toBe(1);
    expect(stats.injectionCost.injections).toEqual([
      expect.objectContaining({ sourceKind: "receipt", sourceId: receipt.id })
    ]);
  });

  it.each([
    { requestedSurface: "codex" as const, expectedReceiptId: "receipt_surface_codex" },
    { requestedSurface: "claude-code" as const, expectedReceiptId: "receipt_surface_claude" }
  ])(
    "filters paired receipt telemetry and hook events to the requested $requestedSurface surface before deduplication",
    ({ requestedSurface, expectedReceiptId }) => {
      const dataset = createDemoDataset();
      dataset.receipts = [];
      dataset.hookEvents = [];
      const fixtures = [
        {
          receiptId: "receipt_surface_codex",
          eventId: "event_surface_codex",
          documentId: "doc_surface_codex",
          surface: "codex" as const
        },
        {
          receiptId: "receipt_surface_claude",
          eventId: "event_surface_claude",
          documentId: "doc_surface_claude",
          surface: "claude-code" as const
        }
      ];
      for (const fixture of fixtures) {
        const injectionTelemetry = telemetry(
          [{ documentId: fixture.documentId, score: 0.1 }],
          { surface: fixture.surface }
        );
        const receipt = injectionReceipt(
          fixture.receiptId,
          "2026-06-11T10:00:00.000Z",
          injectionTelemetry.documents,
          "session_a",
          { surface: fixture.surface }
        );
        dataset.receipts.push(receipt);
        dataset.hookEvents.push(injectionHookEvent({
          id: fixture.eventId,
          at: "2026-06-11T10:00:00.000Z",
          receiptId: receipt.id,
          telemetry: injectionTelemetry
        }));
      }

      const stats = report(dataset, { surface: requestedSurface });

      expect(stats.totalInjections).toBe(1);
      expect(stats.injectionCost.injections).toEqual([
        expect.objectContaining({
          sourceKind: "receipt",
          sourceId: expectedReceiptId,
          surface: requestedSurface
        })
      ]);
      expect(stats.injectionCost.injections.every((injection) => injection.surface === requestedSurface)).toBe(true);
    }
  );

  it("keeps a valid zero-selection row visible when no document scores exist", () => {
    const dataset = createDemoDataset();
    dataset.receipts = [];
    dataset.hookEvents = [injectionHookEvent({
      id: "event_valid_zero_selection",
      at: "2026-06-11T10:00:00.000Z",
      telemetry: telemetry([], {
        tokensConsumed: 0,
        corpusSize: 62,
        candidateCount: 4,
        eligibleCount: 0,
        selectedCount: 0
      })
    })];

    const stats = report(dataset);

    expect(stats.totalInjections).toBe(1);
    expect(stats.totalDocumentInjections).toBe(0);
    expect(stats.injectionCost.aggregate).toMatchObject({
      fires: 1,
      firesWithText: 0,
      zeroSelectionFires: 1,
      zeroSelectionShare: 1,
      tokensConsumed: { total: 0, average: 0, p50: 0, p90: 0 }
    });
    expect(stats.suggestedThreshold.basis).toBe("no_scores");
  });

  it("rejects malformed zero-document telemetry whose selectedCount claims a document", () => {
    const dataset = createDemoDataset();
    dataset.receipts = [];
    dataset.hookEvents = [injectionHookEvent({
      id: "event_malformed_zero_selection",
      at: "2026-06-11T10:00:00.000Z",
      telemetry: telemetry([], { selectedCount: 1 })
    })];

    const stats = report(dataset);

    expect(stats.totalInjections).toBe(0);
    expect(stats.injectionCost.aggregate.fires).toBe(0);
    expect(stats.suggestedThreshold.basis).toBe("no_injections");
  });

  it("labels injection cost as bounded when authoritative ledger counts exceed hydration", () => {
    const dataset = createDemoDataset();
    dataset.receipts = [injectionReceipt(
      "receipt_incomplete_coverage",
      "2026-06-11T10:00:00.000Z",
      [{ documentId: "doc_coverage", score: 0.1 }]
    )];
    dataset.hookEvents = [];

    const stats = report(dataset, {
      windowAuthorityCounts: { hookEvents: 0, toolCallReceipts: 5 }
    });

    expect(stats.injectionCost.coverage.complete).toBe(false);
    expect(stats.injectionCost.coverage.receipts).toMatchObject({
      hydratedWindow: 1,
      authoritativeWindow: 5,
      truncated: true,
      effectiveWindowKnown: false
    });
    expect(stats.injectionCost.coverage.note).toContain("source hydration is incomplete");
    expect(stats.injectionCost.coverage.note).toContain("bounded to retained rows");
  });

  it("reports injected documents with zero subsequent fetches as never used", () => {
    const dataset = createDemoDataset();
    addDocument(dataset, "doc_a", "Alpha");
    dataset.receipts.push(injectionReceipt("receipt_inject_a", "2026-06-11T10:00:00.000Z", [{ documentId: "doc_a", score: 0.12 }]));
    const stats = report(dataset);
    expect(stats.totalInjections).toBe(1);
    expect(stats.totalDocumentInjections).toBe(1);
    expect(stats.perDoc[0]).toMatchObject({
      documentId: "doc_a",
      injectionCount: 1,
      usedInjectionCount: 0,
      usageRate: 0
    });
    expect(stats.neverUsedInjectedDocs.map((doc) => doc.documentId)).toEqual(["doc_a"]);
    expect(stats.feedbackSignals).toEqual([{
      documentId: "doc_a",
      outcome: "injected_but_unused",
      observedAt: "2026-06-11T10:00:00.000Z"
    }]);
  });

  it("reports document search hits with no prior injection as missed injections", () => {
    const dataset = createDemoDataset();
    addDocument(dataset, "doc_b", "Beta");
    dataset.retrievalReceipts.push(retrievalReceipt({
      id: "retrieval_search_b",
      at: "2026-06-11T10:15:00.000Z",
      mode: "document-search",
      itemIds: ["chunk_doc_b"]
    }));
    const stats = report(dataset);
    expect(stats.totalInjections).toBe(0);
    expect(stats.distinctDocsUsed).toBe(1);
    expect(stats.usedButNeverInjectedDocs).toEqual([expect.objectContaining({
      documentId: "doc_b",
      usageCount: 1,
      title: "Beta"
    })]);
    expect(stats.feedbackSignals).toEqual([{
      documentId: "doc_b",
      outcome: "used_without_injection",
      observedAt: "2026-06-11T10:15:00.000Z"
    }]);
  });

  it("builds the document chunk lookup once for all retrieval receipts in the report", () => {
    const dataset = createDemoDataset();
    addDocument(dataset, "doc_a", "Alpha");
    addDocument(dataset, "doc_b", "Beta");
    dataset.retrievalReceipts.push(
      retrievalReceipt({
        id: "retrieval_search_a",
        at: "2026-06-11T10:15:00.000Z",
        mode: "document-search",
        itemIds: ["chunk_doc_a"]
      }),
      retrievalReceipt({
        id: "retrieval_search_b",
        at: "2026-06-11T10:16:00.000Z",
        mode: "document-search-semantic",
        itemIds: ["chunk_doc_b"]
      })
    );

    let mapCalls = 0;
    dataset.documentChunks = new Proxy(dataset.documentChunks, {
      get(target, property, receiver) {
        if (property === "map") mapCalls += 1;
        return Reflect.get(target, property, receiver);
      }
    }) as HubDataset["documentChunks"];

    const stats = report(dataset);

    expect(stats.distinctDocsUsed).toBe(2);
    expect(mapCalls).toBe(1);
  });

  it("counts multiple injections of the same doc in one session as used by a later fetch", () => {
    const dataset = createDemoDataset();
    addDocument(dataset, "doc_c", "Gamma");
    dataset.receipts.push(
      injectionReceipt("receipt_inject_c1", "2026-06-11T10:00:00.000Z", [{ documentId: "doc_c", score: 0.1 }]),
      injectionReceipt("receipt_inject_c2", "2026-06-11T10:05:00.000Z", [{ documentId: "doc_c", score: 0.09 }])
    );
    dataset.retrievalReceipts.push(retrievalReceipt({
      id: "retrieval_context_c",
      at: "2026-06-11T10:10:00.000Z",
      mode: "document-context",
      documentId: "doc_c",
      sessionId: "session_a"
    }));
    const stats = report(dataset);
    expect(stats.perDoc).toHaveLength(1);
    expect(stats.perDoc[0]).toMatchObject({
      documentId: "doc_c",
      injectionCount: 2,
      usedInjectionCount: 2,
      usageRate: 1,
      usageCount: 1
    });
    expect(stats.neverUsedInjectedDocs).toEqual([]);
    expect(stats.usedButNeverInjectedDocs).toEqual([]);
    expect(stats.correlation.sessionExactUsageSignals).toBe(1);
    expect(stats.correlation.evidenceClass).toBe("engagement");
    expect(stats.feedbackSignals).toEqual([
      { documentId: "doc_c", outcome: "used_after_injection", observedAt: "2026-06-11T10:00:00.000Z" },
      { documentId: "doc_c", outcome: "used_after_injection", observedAt: "2026-06-11T10:05:00.000Z" }
    ]);
  });
});
