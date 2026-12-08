import { describe, expect, it } from "vitest";
import { createDemoDataset } from "../src/fixtures.js";
import { extractEntityAnchors, retrieveForContext } from "../src/retrieval.js";
import { DEFAULT_TUNING } from "../src/tuning/index.js";
import type { HubTuning } from "../src/tuning/index.js";
import type { HubDataset } from "../src/types.js";

const NOW = new Date("2026-07-18T12:00:00.000Z");

function entityTuning(enabled: number, boost = 50): HubTuning {
  return {
    tuningVersion: DEFAULT_TUNING.tuningVersion,
    knobs: {
      ...DEFAULT_TUNING.knobs,
      "retrieval.entityAnchorEnabled": {
        ...DEFAULT_TUNING.knobs["retrieval.entityAnchorEnabled"]!,
        value: enabled
      },
      "retrieval.entityAnchorBoost": {
        ...DEFAULT_TUNING.knobs["retrieval.entityAnchorBoost"]!,
        value: boost
      }
    }
  };
}

function entityDataset(): HubDataset {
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
  const add = (id: string, subject: string, content: string) => dataset.memories.push({
    id,
    workspaceId: "ws_demo",
    projectId: "proj_serai",
    scope: "project",
    namespace: "context-v5-entities",
    subject,
    content,
    source: "human",
    confidence: 1,
    createdAt: NOW.toISOString()
  });
  add("target", "Orion payment pipeline", "repair Orion payment pipeline settlement failure");
  add("decoy", "Unrelated note", "Orion appeared once in an unrelated cafeteria note");
  add("control", "Payment background", "payment background without the named entity");
  return dataset;
}

function retrieve(dataset: HubDataset, tuning: HubTuning) {
  return retrieveForContext(dataset, {
    workspaceId: "ws_demo",
    projectId: "proj_serai",
    actorId: "agent_codex",
    surface: "codex",
    task: "repair Orion payment pipeline",
    budget: { tier: "custom", maxItems: 3, maxTokens: 10_000, perSourceSoftCap: 1 },
    forceRefresh: true,
    tuning
  }, NOW);
}

describe("context-v5 entity soft anchors", () => {
  it("extracts mid-sentence Orion while excluding sentence-initial The", () => {
    expect(extractEntityAnchors("repair Orion payment pipeline")).toContain("Orion");
    expect(extractEntityAnchors("The Orion service uses TaskComposer and route_v2-beta"))
      .toEqual(expect.arrayContaining(["Orion", "TaskComposer", "route_v2-beta"]));
    expect(extractEntityAnchors("The Orion service uses TaskComposer and route_v2-beta"))
      .not.toContain("The");
  });

  it("extracts sentence-initial entities and acronyms; rejects time/version noise", () => {
    // Sentence-initial entity — the most common task phrasing must not lose the entity.
    expect(extractEntityAnchors("Orion settlement failing")).toContain("Orion");
    expect(extractEntityAnchors("Fix the bug. Orion is broken")).toContain("Orion");
    // ALL-CAPS acronyms are entities.
    expect(extractEntityAnchors("check the API and RLS policy for SQL"))
      .toEqual(expect.arrayContaining(["API", "RLS", "SQL"]));
    // Digit-letter noise (digit-leading or too short) must not dilute the anchor set.
    expect(extractEntityAnchors("use v2 api at 5pm for 24h")).toEqual([]);
    // Sentence-initial imperatives/articles stay excluded.
    expect(extractEntityAnchors("Fix the bug. Orion is broken")).not.toContain("Fix");
  });

  it("keeps a stray entity mention below a target matching entity plus content", () => {
    const result = retrieve(entityDataset(), entityTuning(1));
    const ids = result.items.map((item) => item.sourceId);
    expect(ids[0]).toBe("target");
    expect(ids.indexOf("target")).toBeLessThan(ids.indexOf("decoy"));
  });

  it("applies exactly the bounded multiplier — 50 points is 1.5x, never the 100x path", () => {
    // Pin the boost against the SAME record with the knob off: any unbounded-multiplier
    // regression (for example boost/100 -> boost) changes this ratio to 51x and fails.
    const dataset = entityDataset();
    const boosted = retrieve(dataset, entityTuning(1));
    const unboosted = retrieve(dataset, entityTuning(0));
    const boostedDecoy = boosted.items.find((item) => item.sourceId === "decoy")!;
    const unboostedDecoy = unboosted.items.find((item) => item.sourceId === "decoy")!;
    expect(boostedDecoy.score / unboostedDecoy.score).toBeCloseTo(1.5, 5);
  });

  it("is byte-identical to incumbent retrieval while entity anchoring is off", () => {
    const dataset = entityDataset();
    expect(retrieve(dataset, entityTuning(0))).toEqual(retrieve(dataset, DEFAULT_TUNING));
  });
});
