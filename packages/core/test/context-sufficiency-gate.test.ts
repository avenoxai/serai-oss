import { describe, expect, it, vi } from "vitest";

import {
  FRAME_RELEVANCE_JUDGE_DISABLED_NOTE,
  buildContextBundle,
  buildContextFrameFromBundle,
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
  task: "repair Orion",
  forceRefresh: true
};

function gateTuning(enabled: number): HubTuning {
  return {
    tuningVersion: DEFAULT_TUNING.tuningVersion,
    knobs: {
      ...DEFAULT_TUNING.knobs,
      "frame.sufficiencyGateEnabled": {
        ...DEFAULT_TUNING.knobs["frame.sufficiencyGateEnabled"]!,
        value: enabled
      }
    }
  };
}

describe("quarantined context-v5 sufficiency gate", () => {
  it("cannot thin the frame through an injected insufficient decision", async () => {
    const dataset = createDemoDataset();
    const resolvedTuning = gateTuning(1);
    const retrieval = retrieveForContext(dataset, { ...INPUT, tuning: resolvedTuning }, NOW);
    const judge: FrameRelevanceJudge = {
      judge: vi.fn(async () => ({
        available: true as const,
        sufficient: false,
        candidates: retrieval.items.map((item) => ({ id: item.id, relevance: 0 })),
        cacheHit: false
      }))
    };
    const judged = await judgeFrameRetrieval(retrieval, { ...INPUT, tuning: resolvedTuning }, { judge });
    const bundle = buildContextBundle(dataset, { ...INPUT, tuning: resolvedTuning }, { retrieval: judged });
    const frame = buildContextFrameFromBundle(bundle, { tuning: resolvedTuning, maxFrameTokens: 999_999 });

    expect(judge.judge).not.toHaveBeenCalled();
    expect(frame.retrieval.items.map((item) => item.id)).toEqual(retrieval.items.map((item) => item.id));
    expect(frame.retrieval.citations.map((citation) => citation.id))
      .toEqual(retrieval.citations.map((citation) => citation.id));
    expect(frame.retrieval.abstention).toBeUndefined();
    expect(frame.retrieval.warning).toBeUndefined();
    expect(frame.diagnostics.relevanceJudge).toEqual({
      used: false,
      available: false,
      cacheHit: false,
      candidateIds: retrieval.items.map((item) => item.id),
      note: FRAME_RELEVANCE_JUDGE_DISABLED_NOTE
    });
  });

  it("keeps incumbent rendering byte-identical while the consumer knob is off", () => {
    const dataset = createDemoDataset();
    const bundle = buildContextBundle(dataset, INPUT);
    const incumbent = buildContextFrameFromBundle(bundle, { tuning: DEFAULT_TUNING });
    const explicitOff = buildContextFrameFromBundle(bundle, { tuning: gateTuning(0) });

    expect(JSON.stringify(explicitOff)).toBe(JSON.stringify(incumbent));
    expect(explicitOff.diagnostics.relevanceJudge).toBeUndefined();
  });
});
