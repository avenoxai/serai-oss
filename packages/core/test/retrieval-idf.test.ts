import { describe, expect, it } from "vitest";
import { createBufferingBenchTraceCollector } from "../src/bench-trace/index.js";
import { createDemoDataset } from "../src/fixtures.js";
import { retrieveForContext } from "../src/retrieval.js";
import { DEFAULT_TUNING } from "../src/tuning/index.js";
import type { HubTuning } from "../src/tuning/index.js";
import type { HubDataset } from "../src/types.js";

const NOW = new Date("2026-07-18T12:00:00.000Z");

function idfTuning(enabled: number): HubTuning {
  const knob = DEFAULT_TUNING.knobs["retrieval.lexicalIdfEnabled"]!;
  return {
    tuningVersion: DEFAULT_TUNING.tuningVersion,
    knobs: {
      ...DEFAULT_TUNING.knobs,
      "retrieval.lexicalIdfEnabled": { ...knob, value: enabled }
    }
  };
}

function emptyRetrievalDataset(): HubDataset {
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
  return dataset;
}

function addMemory(dataset: HubDataset, id: string, content: string): void {
  dataset.memories.push({
    id,
    workspaceId: "ws_demo",
    projectId: "proj_serai",
    scope: "project",
    namespace: "context-v5-idf",
    subject: id,
    content,
    source: "human",
    confidence: 1,
    createdAt: NOW.toISOString()
  });
}

function retrieve(dataset: HubDataset, tuning: HubTuning, task = "rarion commion") {
  return retrieveForContext(dataset, {
    workspaceId: "ws_demo",
    projectId: "proj_serai",
    actorId: "agent_codex",
    surface: "codex",
    task,
    budget: {
      tier: "custom",
      maxItems: 20,
      maxTokens: 20_000,
      perSourceSoftCap: 1,
      budgetMode: "wire"
    },
    forceRefresh: true,
    tuning
  }, NOW);
}

describe("context-v5 lexical IDF weighting", () => {
  it("ranks a df=1 term above a term present in about 70 percent of the corpus", () => {
    const dataset = emptyRetrievalDataset();
    addMemory(dataset, "a_common_target", "commion");
    addMemory(dataset, "z_rare_target", "rarion");
    for (let index = 0; index < 6; index += 1) addMemory(dataset, `common_${index}`, "commion");
    addMemory(dataset, "filler_0", "unrelated alpha");
    addMemory(dataset, "filler_1", "unrelated beta");

    const result = retrieve(dataset, idfTuning(1));
    const ids = result.items.map((item) => item.sourceId);
    expect(ids.indexOf("z_rare_target")).toBeLessThan(ids.indexOf("a_common_target"));
  });

  it("is byte-identical to the incumbent result while the knob is off", () => {
    const dataset = emptyRetrievalDataset();
    addMemory(dataset, "a_common_target", "commion");
    addMemory(dataset, "z_rare_target", "rarion");

    const incumbent = retrieve(dataset, DEFAULT_TUNING);
    const explicitOff = retrieve(dataset, idfTuning(0));
    expect(explicitOff).toEqual(incumbent);
    expect(incumbent.items.map((item) => item.sourceId).slice(0, 2)).toEqual([
      "a_common_target",
      "z_rare_target"
    ]);
  });

  it("handles an empty corpus and the df=N edge without NaN or scale drift", () => {
    expect(retrieve(emptyRetrievalDataset(), idfTuning(1), "ubiquitous").items).toEqual([]);

    const dataset = emptyRetrievalDataset();
    for (let index = 0; index < 3; index += 1) addMemory(dataset, `all_${index}`, "ubiquitous");
    const collector = createBufferingBenchTraceCollector({ idFactory: () => "trace_idf" });
    const result = retrieveForContext(dataset, {
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: "codex",
      task: "ubiquitous",
      budget: { tier: "custom", maxItems: 3, maxTokens: 10_000, perSourceSoftCap: 1 },
      forceRefresh: true,
      tuning: idfTuning(1)
    }, NOW, collector);
    const trace = collector.drain()[0];
    if (!trace || trace.payload.kind !== "retrieval.rank") throw new Error("missing retrieval trace");

    expect(result.items).toHaveLength(3);
    expect(result.items.every((item) => Number.isFinite(item.score))).toBe(true);
    expect(trace.payload.candidates).toHaveLength(3);
    expect(trace.payload.candidates.every((candidate) =>
      candidate.lexicalScore === 1 && candidate.semanticScore === 1
    )).toBe(true);
  });
});
