import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createBufferingBenchTraceCollector } from "../src/bench-trace/index.js";
import { createDemoDataset } from "../src/fixtures.js";
import {
  buildSearchableRecords,
  retrieveForContext,
  retrieveForContextFromSqlRows,
  retrieveForContextWithVectors,
  type HybridRetrievalSqlRow,
  type RetrievalResult,
  type RetrievalSemanticCoverage,
  type SemanticVectorScorerFactory
} from "../src/retrieval.js";
import { cosineSimilarity } from "../src/skill-forge/embeddings.js";
import { DEFAULT_TUNING, type HubTuning } from "../src/tuning/index.js";
import type { ContextBundleInput, HubDataset, MemoryRecord } from "../src/types.js";

const NOW = new Date("2026-10-09T12:00:00.000Z");
const INPUT: ContextBundleInput = {
  workspaceId: "ws_demo",
  projectId: "proj_serai",
  actorId: "agent_codex",
  surface: "codex",
  task: "canary recovery procedure",
  budget: { tier: "custom", maxItems: 10, maxTokens: 10_000, perSourceSoftCap: 1, budgetMode: "content" },
  forceRefresh: true
};

function tuning(overrides: Record<string, number>): HubTuning {
  const knobs = { ...DEFAULT_TUNING.knobs };
  for (const [key, value] of Object.entries(overrides)) {
    if (!knobs[key]) throw new Error(`unknown knob ${key}`);
    knobs[key] = { ...knobs[key]!, value };
  }
  return { tuningVersion: DEFAULT_TUNING.tuningVersion, knobs };
}

function memory(id: string, content = "canary recovery procedure restores the previous version"): MemoryRecord {
  return {
    id,
    workspaceId: "ws_demo",
    projectId: "proj_serai",
    scope: "project",
    namespace: "native-quality",
    subject: id,
    content,
    source: "human",
    confidence: 1,
    createdAt: NOW.toISOString()
  };
}

function datasetWith(memories = [memory("needle"), memory("middle"), memory("tail")]): HubDataset {
  const dataset = createDemoDataset();
  for (const key of [
    "contextSources", "documents", "documentRevisions", "documentChunks", "facts",
    "worklogEntries", "receipts", "compactionArtifacts", "integrations", "mcpConnections",
    "hookEvents", "scratchpadNotes", "skills", "skillImprovements", "tools", "resourceVersions",
    "goalProfiles", "goalResourceLinks", "retrievalUsage", "toolEnrichmentFeedback"
  ] as const) dataset[key] = [];
  dataset.memories = memories;
  return dataset;
}

function coverage(result: RetrievalResult): RetrievalSemanticCoverage {
  return result.receipt.metadata?.semanticCoverage as RetrievalSemanticCoverage;
}

function rowsFor(dataset: HubDataset, input: ContextBundleInput, scores: Record<string, number | string | undefined>): HybridRetrievalSqlRow[] {
  return buildSearchableRecords(dataset, input, NOW).map((record) => ({
    id: `sql_${record.id}`,
    source_metadata: { retrievalRecordId: record.id },
    lexical_score: 0.5,
    semantic_score: scores[record.sourceId] ?? 0,
    lexical_rrf: 0.01,
    semantic_rrf: scores[record.sourceId] === undefined ? 0 : 0.01,
    fused_relevance: 0.02
  }));
}

function addFeedback(dataset: HubDataset, sourceId: string): void {
  for (let index = 0; index < 24; index += 1) dataset.toolEnrichmentFeedback.push({
    id: `wrong_${sourceId}_${index}`,
    workspaceId: INPUT.workspaceId,
    projectId: INPUT.projectId,
    scope: "project",
    actorId: INPUT.actorId!,
    traceId: `trace_${sourceId}_${index}`,
    verdict: "wrong",
    usedItems: [{ sourceKind: "memories", sourceId }],
    createdAt: NOW.toISOString()
  });
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
});
afterEach(() => vi.useRealTimers());

describe("native retrieval vector evidence and fallback contract", () => {
  it.each([0, 1])("preserves zero and negative SQL cosines through the IDF authority with fusion=%s", async (fusionMode) => {
    const dataset = datasetWith();
    const input = { ...INPUT, tuning: tuning({
      "retrieval.lexicalIdfEnabled": 1,
      "retrieval.cosineFloor": 0.15,
      "retrieval.fusionMode": fusionMode
    }) };
    const scores = { needle: 0.4, middle: 0, tail: -0.4 };
    const collector = createBufferingBenchTraceCollector({ idFactory: () => "trace_sql_cosine" });
    const sql = retrieveForContextFromSqlRows(dataset, input,
      rowsFor(dataset, input, { needle: "0.4", middle: "0", tail: "-0.4" }), NOW, collector);
    const local = await retrieveForContextWithVectors(dataset, input, async () => (record) => scores[record.sourceId as keyof typeof scores], NOW);

    expect(sql.items.map((item) => item.sourceId)).toEqual(["needle"]);
    expect(sql.items).toEqual(local.items);
    expect(coverage(sql)).toMatchObject({ candidateCount: 3, vectorCandidateCount: 3, mode: "complete-vector" });
    const trace = collector.drain()[0];
    if (!trace || trace.payload.kind !== "retrieval.rank") throw new Error("missing rank trace");
    for (const id of ["middle", "tail"]) expect(trace.payload.candidates.find((candidate) => candidate.sourceId === id))
      .toMatchObject({ selected: false, dropReason: "below-floor", semanticScore: scores[id as keyof typeof scores] });
  });

  it.each([0, 1])("keeps missing SQL semantic legs lexical and names the evaluated window with IDF=%s", async (idfEnabled) => {
    const dataset = datasetWith();
    const input = { ...INPUT, tuning: tuning({ "retrieval.cosineFloor": 0.15, "retrieval.lexicalIdfEnabled": idfEnabled }) };
    const result = retrieveForContextFromSqlRows(dataset, input, rowsFor(dataset, input, { needle: 0.4, middle: -0.4 }), NOW);
    expect(result.items.map((item) => item.sourceId)).toEqual(idfEnabled ? ["tail", "needle"] : ["needle", "tail"]);
    if (idfEnabled) {
      const local = await retrieveForContextWithVectors(dataset, input,
        async () => record => ({ needle: 0.4, middle: -0.4 }[record.sourceId as "needle" | "middle"]), NOW);
      expect(result.items).toEqual(local.items);
      expect(result.citations).toEqual(local.citations);
    }
    expect(coverage(result)).toEqual({
      basis: idfEnabled ? "scoped-searchable-records" : "materialized-sql-rows", mode: "partial-vector", candidateCount: 3,
      vectorCandidateCount: 2, nonVectorCandidateCount: 1, invalidVectorScoreCount: 0, scorerErrorCount: 0
    });
    expect(result.items.find((item) => item.sourceId === "tail")).not.toHaveProperty("semanticSimilarity");
  });

  it("reports partial scoped coverage before the budget walk and never scores scope decoys", async () => {
    const dataset = datasetWith();
    dataset.memories.push(
      { ...memory("foreign_workspace"), workspaceId: "ws_other" },
      { ...memory("foreign_project"), projectId: "proj_other" }
    );
    const scored: string[] = [];
    const result = await retrieveForContextWithVectors(dataset, {
      ...INPUT,
      budget: { tier: "custom", maxItems: 1, maxTokens: 10_000, perSourceSoftCap: 1, budgetMode: "content" }
    }, async () => (record) => {
      scored.push(record.sourceId);
      return record.sourceId === "needle" ? 0.9 : undefined;
    }, NOW);

    expect(result.items).toHaveLength(1);
    expect(scored.sort()).toEqual(["middle", "needle", "tail"]);
    expect(coverage(result)).toEqual({
      basis: "scoped-searchable-records", mode: "partial-vector", candidateCount: 3,
      vectorCandidateCount: 1, nonVectorCandidateCount: 2, invalidVectorScoreCount: 0, scorerErrorCount: 0
    });
    // Partial coverage is the steady state of a healthy cache (fresh writes, external recall hits
    // and unembedded kinds carry no mirrored vector). It is reported through semanticCoverage and
    // the mixed scorer label, exactly as the SQL arm treats lexical-only arrivals, not as a fault.
    expect(result.summary.execution).toEqual({ arm: "local_vector_cache", degraded: false });
    expect(result.receipt.metadata).toMatchObject({
      inMemoryScorer: "mixed_vector_lexical_v1", semanticProvider: "local_vector_cosine",
      vectorArm: "local_vector_cache", degraded: false
    });
  });

  it("reports partial coverage identically on the SQL and local arms without a degraded execution", async () => {
    const dataset = datasetWith();
    const scores = { needle: 0.9 };
    const sql = retrieveForContextFromSqlRows(dataset, INPUT, rowsFor(dataset, INPUT, scores), NOW);
    const local = await retrieveForContextWithVectors(dataset, INPUT,
      async () => (record) => scores[record.sourceId as keyof typeof scores], NOW);
    for (const result of [sql, local]) {
      expect(coverage(result)).toMatchObject({ mode: "partial-vector", vectorCandidateCount: 1, nonVectorCandidateCount: 2 });
      expect(result.summary.execution.degraded).toBe(false);
    }
  });

  const vectorFaults: Array<[string, (record: { sourceId: string }) => number, Partial<RetrievalSemanticCoverage>]> = [
    ["a scorer read error", (record): number => {
      if (record.sourceId === "middle") throw new Error("unreadable shard");
      return 0.8;
    }, { scorerErrorCount: 1, invalidVectorScoreCount: 0 }],
    ["an invalid cosine", (record): number => record.sourceId === "middle" ? Number.NaN : 0.8,
      { scorerErrorCount: 0, invalidVectorScoreCount: 1 }]
  ];
  it.each(vectorFaults)("reports a degraded execution when the vector leg faults on %s", async (_name, scorer, counts) => {
    const result = await retrieveForContextWithVectors(datasetWith(), INPUT, async () => scorer, NOW);
    expect(coverage(result)).toMatchObject({ mode: "partial-vector", vectorCandidateCount: 2, ...counts });
    expect(result.summary.execution).toEqual({
      arm: "local_vector_cache", degraded: true, degradedFrom: "local_vector_cache",
      reason: "vector scorer faulted for 1 of 3 scoped candidates"
    });
  });

  it.each([
    ["factory unavailable", async () => undefined],
    ["all records missing", async () => () => undefined],
    ["factory failed", async () => { throw new Error("provider failed"); }]
  ] satisfies Array<[string, SemanticVectorScorerFactory]>)("preserves the full lexical result when %s", async (_name, factory) => {
    const dataset = datasetWith();
    const lexical = retrieveForContext(dataset, INPUT, NOW);
    const fallback = await retrieveForContextWithVectors(dataset, INPUT, factory, NOW);
    expect(fallback.items).toEqual(lexical.items);
    expect(fallback.citations).toEqual(lexical.citations);
    expect(fallback.summary.execution.degraded).toBe(true);
    expect(coverage(fallback)).toMatchObject({ mode: "no-vector", candidateCount: 3, vectorCandidateCount: 0, nonVectorCandidateCount: 3 });
    expect(fallback.receipt.metadata).toMatchObject({ semanticProvider: "none", vectorArm: "lexical_fallback" });
    expect(lexical.summary.execution.degraded).toBe(false);
    expect(coverage(lexical).mode).toBe("lexical-only");
    expect(fallback.items.every((item) => item.semanticSimilarity === undefined)).toBe(true);
  });

  it.each([NaN, Infinity, -Infinity, 1.5, -1.5])("replaces an invalid cosine %s with finite lexical evidence", async (invalid) => {
    const dataset = datasetWith();
    const lexical = retrieveForContext(dataset, INPUT, NOW);
    const result = await retrieveForContextWithVectors(dataset, INPUT, async () => () => invalid, NOW);
    expect(result.items).toEqual(lexical.items);
    expect(coverage(result)).toMatchObject({ mode: "no-vector", invalidVectorScoreCount: 3, vectorCandidateCount: 0 });
    expect(result.items.every((item) => Number.isFinite(item.score) && item.semanticSimilarity === undefined)).toBe(true);
  });

  it("clamps endpoint rounding noise while retaining negative cosine floor evidence", async () => {
    const dataset = datasetWith();
    const input = { ...INPUT, tuning: tuning({ "retrieval.cosineFloor": 0.15 }) };
    const scores = { needle: 1 + Number.EPSILON, middle: -1 - Number.EPSILON, tail: NaN };
    const result = await retrieveForContextWithVectors(dataset, input,
      async () => (record) => scores[record.sourceId as keyof typeof scores], NOW);
    expect(result.items.map((item) => item.sourceId).sort()).toEqual(["needle", "tail"]);
    expect(result.items.find((item) => item.sourceId === "needle")?.semanticSimilarity).toBe(1);
    expect(coverage(result)).toMatchObject({ vectorCandidateCount: 2, nonVectorCandidateCount: 1, invalidVectorScoreCount: 1 });
  });

  it.each([0, 1])("rejects malformed SQL cosine evidence with IDF=%s", (idfEnabled) => {
    const dataset = datasetWith();
    const input = { ...INPUT, tuning: tuning({ "retrieval.lexicalIdfEnabled": idfEnabled }) };
    const result = retrieveForContextFromSqlRows(dataset, input,
      rowsFor(dataset, input, { needle: 0.8, middle: "not-a-number", tail: 0.5 }), NOW);
    expect(coverage(result)).toMatchObject({ vectorCandidateCount: 2, nonVectorCandidateCount: 1, invalidVectorScoreCount: 1 });
    expect(result.items.find((item) => item.sourceId === "middle")).not.toHaveProperty("semanticSimilarity");
    expect(result.items.every((item) => Number.isFinite(item.score))).toBe(true);
  });

  it.each([true, false, [], [0.8], {}].map((malformed) => ({ malformed })))("does not coerce non-numeric SQL input $malformed into a cosine", ({ malformed }) => {
    const dataset = datasetWith();
    const rows = rowsFor(dataset, INPUT, { needle: 0.8, tail: 0.5 });
    const malformedRow = rows.find((row) => row.source_metadata?.retrievalRecordId === "retr_memory_middle")!;
    malformedRow.semantic_score = malformed as unknown as HybridRetrievalSqlRow["semantic_score"];
    malformedRow.semantic_rrf = 0.01;
    const result = retrieveForContextFromSqlRows(dataset, INPUT, rows, NOW);
    expect(coverage(result)).toMatchObject({ vectorCandidateCount: 2, nonVectorCandidateCount: 1, invalidVectorScoreCount: 1 });
    expect(result.items.find((item) => item.sourceId === "middle")).not.toHaveProperty("semanticSimilarity");
  });

  it("rejects an object SQL score without invoking its coercion hooks", () => {
    const dataset = datasetWith();
    const valueOf = vi.fn(() => { throw new Error("score coercion must not execute"); });
    const rows = rowsFor(dataset, INPUT, { needle: 0.8, tail: 0.5 });
    const malformedRow = rows.find((row) => row.source_metadata?.retrievalRecordId === "retr_memory_middle")!;
    malformedRow.semantic_score = { valueOf } as unknown as HybridRetrievalSqlRow["semantic_score"];
    malformedRow.semantic_rrf = 0.01;
    const result = retrieveForContextFromSqlRows(dataset, INPUT, rows, NOW);
    expect(coverage(result).invalidVectorScoreCount).toBe(1);
    expect(valueOf).not.toHaveBeenCalled();
  });

  it("contains one scorer read error while preserving independent valid vectors", async () => {
    const dataset = datasetWith();
    const result = await retrieveForContextWithVectors(dataset, INPUT, async () => (record) => {
      if (record.sourceId === "middle") throw new Error("unreadable shard");
      return 0.8;
    }, NOW);
    expect(result.items.map((item) => item.sourceId).sort()).toEqual(["middle", "needle", "tail"]);
    expect(coverage(result)).toMatchObject({ mode: "partial-vector", vectorCandidateCount: 2, nonVectorCandidateCount: 1, scorerErrorCount: 1 });
    expect(result.items.find((item) => item.sourceId === "middle")).not.toHaveProperty("semanticSimilarity");
    expect(result.items.find((item) => item.sourceId === "needle")?.semanticSimilarity).toBe(0.8);
  });

  it("does not hide caller cancellation as a provider failure", async () => {
    const controller = new AbortController();
    await expect(retrieveForContextWithVectors(datasetWith(), { ...INPUT, signal: controller.signal }, async () => {
      controller.abort(new Error("retrieval cancelled"));
      throw new Error("provider aborted");
    }, NOW)).rejects.toThrow("retrieval cancelled");
  });

  it("propagates caller cancellation during a per-record scorer failure", async () => {
    const controller = new AbortController();
    await expect(retrieveForContextWithVectors(datasetWith(), { ...INPUT, signal: controller.signal }, async () => () => {
      controller.abort(new Error("record scoring cancelled"));
      throw new Error("scorer aborted");
    }, NOW)).rejects.toThrow("record scoring cancelled");
  });

  it("does not request a query embedding for an empty scoped corpus", async () => {
    const factory = vi.fn<SemanticVectorScorerFactory>(async () => () => 0.9);
    const result = await retrieveForContextWithVectors(datasetWith([]), INPUT, factory, NOW);
    expect(factory).not.toHaveBeenCalled();
    expect(result.items).toEqual([]);
    expect(result.summary.execution.degraded).toBe(false);
    expect(coverage(result)).toMatchObject({ mode: "empty", candidateCount: 0, vectorCandidateCount: 0 });
    expect(result.receipt.metadata?.vectorArm).toBe("not-needed");
  });

  it("retains exact anchors with adverse feedback and low cosine across native arms", async () => {
    const dataset = datasetWith([
      memory("anchor", "ADR-7321 pins the canary recovery procedure"),
      memory("neighbor", "canary recovery procedure has an alternative")
    ]);
    addFeedback(dataset, "anchor");
    dataset.memories.push(
      { ...memory("foreign_workspace", "ADR-7321"), workspaceId: "ws_other" },
      { ...memory("foreign_project", "ADR-7321"), projectId: "proj_other" }
    );
    const input = { ...INPUT, task: "explain ADR-7321", tuning: tuning({
      "retrieval.lexicalIdfEnabled": 1, "retrieval.cosineFloor": 0.15
    }) };
    const scores = { anchor: -0.4, neighbor: 0.9 };
    const sqlRows = rowsFor(dataset, input, scores);
    for (const id of ["foreign_workspace", "foreign_project"]) sqlRows.push({
      id: `sql_${id}`, source_metadata: { retrievalRecordId: `retr_memory_${id}` },
      exact_score: 1_000, semantic_score: 1, fused_relevance: 1_000
    });
    const results = [
      retrieveForContext(dataset, input, NOW),
      await retrieveForContextWithVectors(dataset, input, async () => (record) => scores[record.sourceId as keyof typeof scores], NOW),
      retrieveForContextFromSqlRows(dataset, input, sqlRows, NOW)
    ];
    for (const result of results) {
      expect(result.items[0]?.sourceId).toBe("anchor");
      expect(result.items.every((item) => !item.sourceId.startsWith("foreign_"))).toBe(true);
      expect(result.receipt.metadata?.items).toEqual(expect.arrayContaining([
        expect.objectContaining({ sourceId: "anchor", feedbackPenalty: 1 })
      ]));
    }
  });

  it("applies adverse feedback consistently without a hosted judge", async () => {
    const penalized = memory("a_penalized");
    const control = memory("z_control");
    penalized.subject = control.subject = "canary recovery procedure";
    const dataset = datasetWith([penalized, control]);
    addFeedback(dataset, penalized.id);
    const input = { ...INPUT, tuning: tuning({ "retrieval.lexicalIdfEnabled": 1 }) };
    const results = [
      retrieveForContext(dataset, input, NOW),
      await retrieveForContextWithVectors(dataset, input, async () => () => 0.8, NOW),
      retrieveForContextFromSqlRows(dataset, input, rowsFor(dataset, input, { a_penalized: 0.8, z_control: 0.8 }), NOW)
    ];
    for (const result of results) {
      expect(result.items.map((item) => item.sourceId)).toEqual(["z_control", "a_penalized"]);
      expect(result.items[0]!.score).toBeGreaterThan(result.items[1]!.score);
    }
  });

  it("makes the loss of a vector-only semantic neighbor explicit while retaining lexical recall", async () => {
    const dataset = datasetWith([
      memory("lexical"),
      memory("semantic", "Revert a rollout to the previously healthy revision.")
    ]);
    const input = { ...INPUT, tuning: tuning({ "retrieval.requirePositiveEvidenceEnabled": 1 }) };
    // Deterministic numeric vectors prove execution semantics, not the quality of a hosted model.
    const vectors: Record<string, number[]> = { lexical: [0.8, 0.6], semantic: [0.96, 0.28] };
    const complete = await retrieveForContextWithVectors(dataset, input,
      async () => (record) => cosineSimilarity([1, 0], vectors[record.sourceId]), NOW);
    const fallback = await retrieveForContextWithVectors(dataset, input, async () => undefined, NOW);
    expect(complete.items.map((item) => item.sourceId).sort()).toEqual(["lexical", "semantic"]);
    expect(complete.items.find((item) => item.sourceId === "semantic")?.semanticSimilarity).toBe(0.96);
    expect(fallback.items.map((item) => item.sourceId)).toEqual(["lexical"]);
    expect(coverage(complete).mode).toBe("complete-vector");
    expect(coverage(fallback).mode).toBe("no-vector");
    expect(fallback.summary.execution.degraded).toBe(true);
  });
});
