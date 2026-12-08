import { describe, expect, it } from "vitest";

import { judgeFrameRetrieval } from "../src/context.js";
import { createDemoDataset } from "../src/fixtures.js";
import { retrieveForContext } from "../src/retrieval.js";
import { DEFAULT_TUNING, knobNumber, type HubTuning } from "../src/tuning/index.js";

const NOW = new Date("2026-07-18T12:00:00.000Z");
const INPUT = {
  workspaceId: "ws_demo",
  projectId: "proj_serai",
  actorId: "agent_codex",
  surface: "codex" as const,
  task: "m04boundary canonical evidence",
  forceRefresh: true,
  budget: { tier: "custom" as const, maxItems: 20, maxTokens: 20_000 }
};

function tuning(overrides: Record<string, number>): HubTuning {
  const knobs = { ...DEFAULT_TUNING.knobs };
  for (const [key, value] of Object.entries(overrides)) knobs[key] = { ...knobs[key]!, value };
  return { tuningVersion: DEFAULT_TUNING.tuningVersion, knobs };
}

function boundaryDataset() {
  const dataset = createDemoDataset();
  dataset.memories = [
    {
      id: "memory_live",
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      scope: "project",
      namespace: "m04boundary",
      subject: "live",
      content: "m04boundary canonical evidence live memory",
      source: "human",
      confidence: 1,
      createdAt: "2026-07-18T10:00:00.000Z"
    },
    {
      id: "memory_invalid",
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      scope: "project",
      namespace: "m04boundary",
      subject: "invalid",
      content: "m04boundary canonical evidence invalid memory",
      source: "human",
      confidence: 1,
      invalidAt: "2026-07-18T11:00:00.000Z",
      createdAt: "2026-07-18T09:00:00.000Z"
    }
  ];
  dataset.facts = [
    {
      id: "fact_old",
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      scope: "project",
      entityType: "m04boundary",
      entityId: "setting",
      predicate: "canonical",
      value: "m04boundary canonical evidence old fact",
      source: "human",
      confidence: 1,
      createdAt: "2026-07-18T08:00:00.000Z"
    },
    {
      id: "fact_new",
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      scope: "project",
      entityType: "m04boundary",
      entityId: "setting",
      predicate: "canonical",
      value: "m04boundary canonical evidence new fact",
      source: "human",
      confidence: 1,
      supersedes: ["fact_old"],
      createdAt: "2026-07-18T10:00:00.000Z"
    }
  ];
  return dataset;
}

describe("deterministic temporal and authority boundaries beside the judge quarantine", () => {
  it("keeps invalid records excluded and authority shaping default-off across a quarantine request", async () => {
    expect(knobNumber("retrieval.authorityContextEnabled")).toBe(0);
    expect(knobNumber("retrieval.authorityDemotionEnabled")).toBe(0);
    expect(knobNumber("retrieval.authorityAnnotationEnabled")).toBe(0);
    expect(knobNumber("frame.sufficiencyGateEnabled")).toBe(0);
    expect(knobNumber("retrieval.rerankMode")).toBe(0);

    const dataset = boundaryDataset();
    const base = retrieveForContext(dataset, INPUT, NOW);
    const sourceIds = base.items.map((item) => item.sourceId);
    expect(sourceIds).toContain("memory_live");
    expect(sourceIds).not.toContain("memory_invalid");
    expect(sourceIds).toContain("fact_old");
    expect(sourceIds).toContain("fact_new");

    const explicitOff = retrieveForContext(dataset, {
      ...INPUT,
      tuning: tuning({
        "retrieval.authorityContextEnabled": 0,
        "retrieval.authorityDemotionEnabled": 0,
        "retrieval.authorityAnnotationEnabled": 0
      })
    }, NOW);
    expect(explicitOff.items.map((item) => item.sourceId)).toEqual(sourceIds);

    const quarantineTuning = tuning({
      "frame.sufficiencyGateEnabled": 1,
      "retrieval.rerankMode": 1,
      "retrieval.relevanceFloor": 0.99
    });
    const quarantined = await judgeFrameRetrieval(base, { ...INPUT, tuning: quarantineTuning });
    expect(quarantined.items.map((item) => item.sourceId)).toEqual(sourceIds);
  });

  it("does not interfere with an explicitly enabled deterministic authority demotion", async () => {
    const dataset = boundaryDataset();
    const resolvedTuning = tuning({
      "retrieval.authorityDemotionEnabled": 1,
      "frame.sufficiencyGateEnabled": 1,
      "retrieval.rerankMode": 1
    });
    const retrieval = retrieveForContext(dataset, { ...INPUT, tuning: resolvedTuning }, NOW);
    const before = retrieval.items.map((item) => item.sourceId);
    const quarantined = await judgeFrameRetrieval(retrieval, { ...INPUT, tuning: resolvedTuning });

    expect(quarantined.items.map((item) => item.sourceId)).toEqual(before);
    expect(before).toContain("fact_new");
    const oldIndex = before.indexOf("fact_old");
    const newIndex = before.indexOf("fact_new");
    expect(oldIndex === -1 || oldIndex > newIndex).toBe(true);
    expect(before).not.toContain("memory_invalid");
  });
});
