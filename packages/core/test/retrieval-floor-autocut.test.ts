import { describe, expect, it } from "vitest";
import { createBufferingBenchTraceCollector } from "../src/bench-trace/index.js";
import { buildContextBundle, buildContextFrameFromBundle } from "../src/context.js";
import { createDemoDataset } from "../src/fixtures.js";
import {
  buildSearchableRecords,
  retrieveForContextFromSqlRows,
  retrieveForContextWithVectors
} from "../src/retrieval.js";
import { DEFAULT_TUNING } from "../src/tuning/index.js";
import type { HubTuning } from "../src/tuning/index.js";
import type { HubDataset } from "../src/types.js";
import type { RankedRecord } from "../src/retrieval/engine.js";
import { applyAutocut, minMaxNormalizedScores } from "../src/retrieval/scoring.js";

const NOW = new Date("2026-07-18T12:00:00.000Z");
const ABSTENTION_LINE = "No relevant workspace context found for this task.";

function tuning(overrides: Record<string, number>): HubTuning {
  const knobs = { ...DEFAULT_TUNING.knobs };
  for (const [key, value] of Object.entries(overrides)) {
    const knob = knobs[key];
    if (!knob) throw new Error(`missing knob ${key}`);
    knobs[key] = { ...knob, value };
  }
  return { tuningVersion: DEFAULT_TUNING.tuningVersion, knobs };
}

function vectorDataset(): HubDataset {
  const dataset = createDemoDataset();
  dataset.contextSources = [];
  dataset.documents = [];
  dataset.documentRevisions = [];
  dataset.documentChunks = [];
  dataset.memories = [];
  dataset.facts = [];
  dataset.worklogEntries = [];
  dataset.receipts = [];
  dataset.compactionArtifacts = [];
  dataset.integrations = [];
  dataset.mcpConnections = [];
  dataset.hookEvents = [];
  dataset.scratchpadNotes = [];
  dataset.skills = [];
  dataset.skillImprovements = [];
  dataset.tools = [];
  dataset.resourceVersions = [];
  for (const id of ["needle", "middle", "tail"]) {
    dataset.memories.push({
      id,
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      scope: "project",
      namespace: "context-v5-floor",
      subject: id,
      content: "unrelated payload",
      source: "human",
      confidence: 1,
      createdAt: NOW.toISOString()
    });
  }
  return dataset;
}

const INPUT = {
  workspaceId: "ws_demo",
  projectId: "proj_serai",
  actorId: "agent_codex",
  surface: "codex" as const,
  task: "unseenquery",
  budget: { tier: "custom" as const, maxItems: 3, maxTokens: 10_000, perSourceSoftCap: 1 },
  forceRefresh: true
};

async function vectorRetrieval(
  scores: Record<string, number>,
  resolvedTuning: HubTuning,
  collector = createBufferingBenchTraceCollector({ idFactory: () => "trace_floor" })
) {
  const dataset = vectorDataset();
  const result = await retrieveForContextWithVectors(dataset, { ...INPUT, tuning: resolvedTuning }, async () =>
    (record) => scores[record.sourceId], NOW, collector);
  return { dataset, result, collector };
}

describe("context-v5 cosine floor, abstention, and autocut", () => {
  it("records below-floor rejection and keeps a 0.4-cosine needle above a 0.15 floor", async () => {
    const { result, collector } = await vectorRetrieval(
      { needle: 0.4, middle: 0.1, tail: 0.05 },
      tuning({ "retrieval.cosineFloor": 0.15 })
    );
    const trace = collector.drain()[0];
    if (!trace || trace.payload.kind !== "retrieval.rank") throw new Error("missing retrieval trace");
    const byId = new Map(trace.payload.candidates.map((candidate) => [candidate.sourceId, candidate]));

    expect(result.items.map((item) => item.sourceId)).toEqual(["needle"]);
    expect(result.items[0]?.semanticSimilarity).toBe(0.4);
    expect(byId.get("middle")).toMatchObject({
      selected: false,
      dropReason: "below-floor",
      rejectReason: "below-floor"
    });
    expect(byId.get("needle")?.selected).toBe(true);
  });

  it("renders the exact abstention line when every real-vector candidate is sub-floor", async () => {
    const resolvedTuning = tuning({ "retrieval.cosineFloor": 0.15 });
    const { dataset, result } = await vectorRetrieval(
      { needle: 0.1, middle: 0.08, tail: 0.05 },
      resolvedTuning
    );
    const bundle = buildContextBundle(dataset, { ...INPUT, tuning: resolvedTuning }, { retrieval: result });
    const frame = buildContextFrameFromBundle(bundle, { tuning: resolvedTuning });

    expect(result.items).toEqual([]);
    expect(result.summary.abstained).toBe(true);
    expect(frame.retrieval).toEqual({ items: [], citations: [], abstention: ABSTENTION_LINE });
    expect(JSON.stringify(frame)).toContain(ABSTENTION_LINE);
  });

  it("autocuts a 0.9/0.85/0.2 score slate after the second candidate", async () => {
    const { result, collector } = await vectorRetrieval(
      { needle: 0.9, middle: 0.85, tail: 0.2 },
      tuning({ "retrieval.fusionMode": 1, "retrieval.autocutEnabled": 1 })
    );
    const trace = collector.drain()[0];
    if (!trace || trace.payload.kind !== "retrieval.rank") throw new Error("missing retrieval trace");

    expect(result.items.map((item) => item.sourceId)).toEqual(["needle", "middle"]);
    expect(trace.payload.candidates.find((candidate) => candidate.sourceId === "tail"))
      .toMatchObject({ selected: false, dropReason: "autocut", semanticScore: 0.2 });
  });

  it("never autocuts a near-tied slate — noise-level differences are not a knee", async () => {
    const { result, collector } = await vectorRetrieval(
      { needle: 0.901, middle: 0.9, tail: 0.899 },
      tuning({ "retrieval.fusionMode": 1, "retrieval.autocutEnabled": 1 })
    );
    const trace = collector.drain()[0];
    if (!trace || trace.payload.kind !== "retrieval.rank") throw new Error("missing retrieval trace");
    // Budget caps may still trim the tail — but nothing on a near-tied slate may be
    // attributed to autocut: rescaled noise is not a knee.
    expect(trace.payload.candidates.filter((candidate) => candidate.dropReason === "autocut")).toEqual([]);
    expect(result.items.map((item) => item.sourceId)).toContain("needle");
  });

  it("never autocuts a linear slate with no real cliff", async () => {
    const { collector } = await vectorRetrieval(
      { needle: 0.9, middle: 0.8, tail: 0.7 },
      tuning({ "retrieval.fusionMode": 1, "retrieval.autocutEnabled": 1 })
    );
    const trace = collector.drain()[0];
    if (!trace || trace.payload.kind !== "retrieval.rank") throw new Error("missing retrieval trace");
    expect(trace.payload.candidates.filter((candidate) => candidate.dropReason === "autocut")).toEqual([]);
  });

  it("exempts exact-anchor matches from the cosine floor — naming the resource beats a low cosine", async () => {
    const anchor = "0b7e4a52-9c1d-4f6e-8a3b-2d5c7e9f1a4b";
    const dataset = vectorDataset();
    const anchored = dataset.memories.find((memory) => memory.id === "needle")!;
    anchored.content = `decision ${anchor} pins the settlement lane`;
    const resolvedTuning = tuning({ "retrieval.cosineFloor": 0.15 });
    const result = await retrieveForContextWithVectors(
      dataset,
      { ...INPUT, task: `verify decision ${anchor}`, tuning: resolvedTuning },
      async () => (record) => (record.sourceId === "needle" ? 0.05 : 0.02),
      NOW,
      createBufferingBenchTraceCollector({ idFactory: () => "trace_anchor" })
    );

    expect(result.items.map((item) => item.sourceId)).toContain("needle");
    expect(result.summary.abstained).toBeUndefined();
  });

  it("floor-rejects negative cosines in the TS arm — distant vectors are not lexical", async () => {
    const { result } = await vectorRetrieval(
      { needle: 0.4, middle: -0.2, tail: 0.05 },
      tuning({ "retrieval.cosineFloor": 0.15 })
    );
    expect(result.items.map((item) => item.sourceId)).toEqual(["needle"]);
  });

  it("floor-rejects negative-cosine SQL rows — provider is decided by presence, not sign", () => {
    const dataset = vectorDataset();
    const input = { ...INPUT, tuning: tuning({ "retrieval.cosineFloor": 0.15 }) };
    const recordIds = new Map(
      buildSearchableRecords(dataset, input, NOW).map((record) => [record.sourceId, record.id])
    );
    const result = retrieveForContextFromSqlRows(dataset, input, [
      {
        id: "00000000-0000-4000-8000-000000000601",
        source_metadata: { retrievalRecordId: recordIds.get("needle")! },
        lexical_score: 0.2,
        semantic_score: 0.4,
        semantic_rrf: 0.01,
        fused_relevance: 1
      },
      {
        // Distant vector: SQL computes 1 - distance, legitimately negative. Sign-based
        // provider mapping would call this row "lexical" and exempt it from the floor.
        id: "00000000-0000-4000-8000-000000000602",
        source_metadata: { retrievalRecordId: recordIds.get("middle")! },
        lexical_score: 0.9,
        semantic_score: -0.2,
        semantic_rrf: 0.01,
        fused_relevance: 0.9
      },
      {
        // Pure-lexical arrival: semantic leg absent — stays floor-exempt.
        id: "00000000-0000-4000-8000-000000000603",
        source_metadata: { retrievalRecordId: recordIds.get("tail")! },
        lexical_score: 0.5,
        semantic_score: 0,
        semantic_rrf: 0,
        fused_relevance: 0.5
      }
    ], NOW);
    const ids = result.items.map((item) => item.sourceId);

    expect(ids).toContain("needle");
    expect(ids).toContain("tail");
    expect(ids).not.toContain("middle");
  });

  it("keeps both new selection knobs byte-identical while they are off", async () => {
    const scores = { needle: 0.1, middle: 0.08, tail: 0.05 };
    const incumbent = await vectorRetrieval(scores, DEFAULT_TUNING);
    const explicitOff = await vectorRetrieval(scores, tuning({
      "retrieval.cosineFloor": 0,
      "retrieval.autocutEnabled": 0
    }));

    expect(explicitOff.result).toEqual(incumbent.result);
    expect(explicitOff.result.summary.abstained).toBeUndefined();
    expect(explicitOff.result.receipt.metadata).not.toHaveProperty("relevanceSelection");
  });
});

describe("retrieval score normalization and uncertain cutoff evidence", () => {
  function slate(scores: readonly number[], exactCount = 0): RankedRecord[] {
    const record = buildSearchableRecords(vectorDataset(), INPUT, NOW)
      .find(candidate => candidate.sourceId === "needle")!;
    return scores.map((score, index) => ({
      record: { ...record, id: `score_${index}`, sourceId: `source_${index}` },
      lexicalScore: score,
      semanticScore: score,
      exactMatch: index < exactCount,
      exactPriority: index < exactCount,
      fusedScore: score,
      baseScore: score,
      linkBoost: 1,
      usageBoost: 1,
      feedbackPenalty: 1,
      recencyPercentile: 1,
      ageDays: 0,
      finalScore: score,
      redactedContent: record.content,
      redactedForEmbedding: false
    }));
  }

  it.each([
    [[NaN, 0, 1], [0, 0, 1]],
    [[2, NaN, 4], [0, 0, 1]],
    [[NaN, 1], [0, 1]],
    [[Infinity, -Infinity, NaN], [0, 0, 0]],
    [[5, 5], [1, 1]],
    [[0, 0], [0, 0]],
    [[-5, -5], [0, 0]],
    [[-5, 5], [0, 1]],
    [[-Number.MAX_VALUE, 0, Number.MAX_VALUE], [0, 0.5, 1]]
  ])("normalizes %j with finite extrema and zero evidence for invalid rows", (scores, expected) => {
    const ranked = slate(scores);
    const items = ranked.map(item => ({ record: item.record, score: item.finalScore }));
    const normalized = minMaxNormalizedScores(items);
    expect(items.map(item => normalized.get(item.record.id))).toEqual(expected);
    expect(items.map(item => item.score)).toEqual(scores);
    for (const score of normalized.values()) {
      expect(Number.isFinite(score)).toBe(true);
      expect(score).toBeGreaterThanOrEqual(0);
      expect(score).toBeLessThanOrEqual(1);
    }
    expect(minMaxNormalizedScores([...items].reverse())).toEqual(normalized);
  });

  it.each([
    [NaN, 10, 9, 1],
    [10, 9, NaN, 1],
    [10, 9, 8, Infinity],
    [10, -Infinity, 8, 1],
    [Number.MAX_VALUE, -Number.MAX_VALUE, -Number.MAX_VALUE]
  ])("does not invent a cutoff from an uncertain or overflowing score structure %j", (...scores) => {
    const ranked = slate(scores);
    const result = applyAutocut(ranked, tuning({ "retrieval.autocutEnabled": 1 }));
    expect(result.ranked).toBe(ranked);
    expect(result.rejectedIds.size).toBe(0);
  });

  it("retains the ordinary finite cliff and excludes pinned exact scores from cutoff evidence", () => {
    const enabled = tuning({ "retrieval.autocutEnabled": 1 });
    const ranked = slate([10, 9, 8, 0]);
    expect(applyAutocut(ranked, enabled)).toEqual({
      ranked: ranked.slice(0, 3), rejectedIds: new Set([ranked[3]!.record.id])
    });
    const pinned = slate([NaN, 10, 9, 8, 0], 1);
    expect(applyAutocut(pinned, enabled)).toEqual({
      ranked: pinned.slice(0, 4), rejectedIds: new Set([pinned[4]!.record.id])
    });
    expect(applyAutocut(ranked, DEFAULT_TUNING).ranked).toBe(ranked);
    const tied = slate([10, 10, 10]);
    expect(applyAutocut(tied, enabled).ranked).toBe(tied);
  });
});
