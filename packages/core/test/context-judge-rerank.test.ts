import { describe, expect, it, vi } from "vitest";

import {
  FRAME_RELEVANCE_JUDGE_DISABLED_NOTE,
  judgeFrameRetrieval,
  type FrameRelevanceJudge
} from "../src/context.js";
import { createDemoDataset } from "../src/fixtures.js";
import { retrieveForContext } from "../src/retrieval.js";
import { DEFAULT_TUNING, type HubTuning } from "../src/tuning/index.js";

const NOW = new Date("2026-07-18T12:00:00.000Z");
const INPUT = {
  workspaceId: "ws_demo",
  projectId: "proj_serai",
  actorId: "agent_codex",
  surface: "codex" as const,
  task: "judge rerank probe",
  forceRefresh: true
};

function tuning(overrides: Record<string, number>): HubTuning {
  const knobs = { ...DEFAULT_TUNING.knobs };
  for (const [key, value] of Object.entries(overrides)) knobs[key] = { ...knobs[key]!, value };
  return { tuningVersion: DEFAULT_TUNING.tuningVersion, knobs };
}

describe("quarantined judge rerank and relevance floor", () => {
  it.each([
    ["rerank", { "retrieval.rerankMode": 1 }],
    ["rerank with floor", { "retrieval.rerankMode": 1, "retrieval.relevanceFloor": 0.95 }],
    ["rerank with sufficiency", { "retrieval.rerankMode": 1, "retrieval.relevanceFloor": 0.95, "frame.sufficiencyGateEnabled": 1 }]
  ] as const)("preserves fused order and admission for %s", async (_name, overrides) => {
    const dataset = createDemoDataset();
    const resolvedTuning = tuning(overrides);
    const retrieval = retrieveForContext(dataset, { ...INPUT, tuning: resolvedTuning }, NOW);
    const judge: FrameRelevanceJudge = {
      judge: vi.fn(async () => ({
        available: true as const,
        sufficient: false,
        candidates: retrieval.items.map((item) => ({ id: item.id, relevance: 0 })),
        cacheHit: true
      }))
    };

    const result = await judgeFrameRetrieval(retrieval, { ...INPUT, tuning: resolvedTuning }, { judge });

    expect(judge.judge).not.toHaveBeenCalled();
    expect(result.items).toBe(retrieval.items);
    expect(result.citations).toBe(retrieval.citations);
    expect(result.summary.abstained).toBe(retrieval.summary.abstained);
    expect(result.summary.droppedRelevantCount).toBe(retrieval.summary.droppedRelevantCount);
    expect(result.summary.frameRelevance?.judge).toEqual({
      available: false,
      cacheHit: false,
      note: FRAME_RELEVANCE_JUDGE_DISABLED_NOTE
    });
    expect(result.receipt.metadata).not.toHaveProperty("frameRelevanceSelection");
  });

  it("returns the exact retrieval object while rerank and sufficiency consumers are off", async () => {
    const dataset = createDemoDataset();
    const resolvedTuning = tuning({ "retrieval.rerankMode": 0, "retrieval.relevanceFloor": 0, "frame.sufficiencyGateEnabled": 0 });
    const retrieval = retrieveForContext(dataset, { ...INPUT, tuning: resolvedTuning }, NOW);
    const judge: FrameRelevanceJudge = { judge: vi.fn() };

    expect(await judgeFrameRetrieval(retrieval, { ...INPUT, tuning: resolvedTuning }, { judge })).toBe(retrieval);
    expect(judge.judge).not.toHaveBeenCalled();
  });

  it("removes stale judge selection metadata instead of presenting it as current", async () => {
    const dataset = createDemoDataset();
    const resolvedTuning = tuning({ "retrieval.rerankMode": 1 });
    const retrieval = retrieveForContext(dataset, { ...INPUT, tuning: resolvedTuning }, NOW);
    retrieval.receipt.metadata = {
      ...retrieval.receipt.metadata,
      frameRelevanceJudge: { available: true, cacheHit: true, sufficient: true },
      frameRelevanceSelection: { rerankMode: "judge", floorRejectedCount: 1 }
    };

    const result = await judgeFrameRetrieval(retrieval, { ...INPUT, tuning: resolvedTuning });

    expect(result.receipt.metadata).not.toHaveProperty("frameRelevanceSelection");
    expect(result.receipt.metadata?.frameRelevanceJudge).toMatchObject({
      available: false,
      cacheHit: false,
      note: FRAME_RELEVANCE_JUDGE_DISABLED_NOTE
    });
  });
});
