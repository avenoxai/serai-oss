import { describe, expect, it } from "vitest";
import { createBufferingBenchTraceCollector } from "../src/bench-trace/index.js";
import { createDemoDataset } from "../src/fixtures.js";
import { retrieveForContextWithVectors } from "../src/retrieval.js";
import { DEFAULT_TUNING } from "../src/tuning/index.js";
import type { HubTuning } from "../src/tuning/index.js";
import type { HubDataset } from "../src/types.js";

const NOW = new Date("2026-07-18T12:00:00.000Z");
const QUERY_TOKENS = [
  "quorax", "veldrin", "nymora", "caldus", "boreal",
  "sylven", "torvik", "halcyon", "meridian", "zephyr"
];

function fusionTuning(mode: number): HubTuning {
  const knob = DEFAULT_TUNING.knobs["retrieval.fusionMode"]!;
  return {
    tuningVersion: DEFAULT_TUNING.tuningVersion,
    knobs: {
      ...DEFAULT_TUNING.knobs,
      "retrieval.fusionMode": { ...knob, value: mode }
    }
  };
}

function fusionDataset(): HubDataset {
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

  const add = (id: string, content: string) => dataset.memories.push({
    id,
    workspaceId: "ws_demo",
    projectId: "proj_serai",
    scope: "project",
    namespace: "context-v5-fusion",
    subject: id,
    content,
    source: "human",
    confidence: 1,
    createdAt: NOW.toISOString()
  });
  add("a_strong_lexical", QUERY_TOKENS.slice(0, 9).join(" "));
  add("b_noisy_semantic", QUERY_TOKENS[9]!);
  add("c_floor", "unrelated payload");
  return dataset;
}

async function run(mode: number) {
  const collector = createBufferingBenchTraceCollector({ idFactory: () => `trace_fusion_${mode}` });
  const result = await retrieveForContextWithVectors(fusionDataset(), {
    workspaceId: "ws_demo",
    projectId: "proj_serai",
    actorId: "agent_codex",
    surface: "codex",
    task: QUERY_TOKENS.join(" "),
    budget: { tier: "custom", maxItems: 3, maxTokens: 10_000, perSourceSoftCap: 1 },
    forceRefresh: true,
    tuning: fusionTuning(mode)
  }, async () => (record) => {
    if (record.sourceId === "a_strong_lexical") return 0.5;
    if (record.sourceId === "b_noisy_semantic") return 0.55;
    return 0;
  }, NOW, collector);
  const trace = collector.drain()[0];
  if (!trace || trace.payload.kind !== "retrieval.rank") throw new Error("missing retrieval trace");
  return { result, candidates: trace.payload.candidates };
}

describe("context-v5 relative-score fusion", () => {
  it("preserves a strong arm margin that rank-only RRF turns into a tie", async () => {
    const incumbent = await run(0);
    const relative = await run(1);
    const incumbentById = new Map(incumbent.candidates.map((candidate) => [candidate.sourceId, candidate]));
    const relativeById = new Map(relative.candidates.map((candidate) => [candidate.sourceId, candidate]));

    expect(incumbentById.get("a_strong_lexical")!.fusedScore)
      .toBe(incumbentById.get("b_noisy_semantic")!.fusedScore);
    expect(relativeById.get("a_strong_lexical")!.fusedScore)
      .toBeGreaterThan(relativeById.get("b_noisy_semantic")!.fusedScore);
    expect(relative.result.items[0]?.sourceId).toBe("a_strong_lexical");
    expect(relative.result.receipt.metadata).toMatchObject({
      fusionMode: "relativeScore",
      scoreScale: { score: expect.stringContaining("relative-score") }
    });
  });

  it("keeps the incumbent RRF result byte-identical while mode 0 is selected", async () => {
    const explicitOff = await run(0);
    const collector = createBufferingBenchTraceCollector({ idFactory: () => "trace_fusion_default" });
    const incumbent = await retrieveForContextWithVectors(fusionDataset(), {
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: "codex",
      task: QUERY_TOKENS.join(" "),
      budget: { tier: "custom", maxItems: 3, maxTokens: 10_000, perSourceSoftCap: 1 },
      forceRefresh: true,
      tuning: DEFAULT_TUNING
    }, async () => (record) => {
      if (record.sourceId === "a_strong_lexical") return 0.5;
      if (record.sourceId === "b_noisy_semantic") return 0.55;
      return 0;
    }, NOW, collector);

    expect(explicitOff.result).toEqual(incumbent);
    expect(explicitOff.result.receipt.metadata).not.toHaveProperty("fusionMode");
    expect(explicitOff.result.receipt.metadata?.scoreScale).toMatchObject({
      score: "rrf-fused+boosts (typical top < 0.15)"
    });
  });
});
