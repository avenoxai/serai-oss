import { describe, expect, it, vi } from "vitest";

import { createBufferingBenchTraceCollector } from "../src/bench-trace/index.js";
import {
  buildContextBundle,
  buildContextFrameFromBundle,
  judgeFrameRetrieval,
  type FrameRelevanceJudge
} from "../src/context.js";
import { createDemoDataset } from "../src/fixtures.js";
import { retrieveForContext } from "../src/retrieval.js";
import { DEFAULT_TUNING, type HubTuning } from "../src/tuning/index.js";

const NOW = new Date("2026-07-18T12:00:00.000Z");

function tuning(overrides: Record<string, number>): HubTuning {
  const knobs = { ...DEFAULT_TUNING.knobs };
  for (const [key, value] of Object.entries(overrides)) knobs[key] = { ...knobs[key]!, value };
  return { tuningVersion: DEFAULT_TUNING.tuningVersion, knobs };
}

describe("context-v5 quarantined relevance telemetry", () => {
  it("keeps deterministic collection telemetry and reports no judge/floor measurements", async () => {
    const dataset = createDemoDataset();
    const resolvedTuning = tuning({
      "frame.sufficiencyGateEnabled": 1,
      "retrieval.rerankMode": 1,
      "retrieval.relevanceFloor": 0.95,
      "retrieval.entityAnchorEnabled": 1
    });
    const input = {
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: "codex" as const,
      task: "repair Orion settlement",
      forceRefresh: true,
      tuning: resolvedTuning
    };
    const retrieval = retrieveForContext(dataset, input, NOW);
    const judge: FrameRelevanceJudge = { judge: vi.fn() };
    const judged = await judgeFrameRetrieval(retrieval, input, { judge });
    const bundle = buildContextBundle(dataset, input, { retrieval: judged });
    const collector = createBufferingBenchTraceCollector({ idFactory: () => "trace_frame_relevance" });
    const frame = buildContextFrameFromBundle(bundle, { tuning: resolvedTuning, maxFrameTokens: 999_999 }, collector);

    expect(judge.judge).not.toHaveBeenCalled();
    expect(judged.summary.frameTelemetry).toBe(retrieval.summary.frameTelemetry);
    expect(judged.summary.droppedRelevantCount).toBe(retrieval.summary.droppedRelevantCount);
    expect(frame.retrieval.items.map((item) => item.id)).toEqual(retrieval.items.map((item) => item.id));
    for (const collection of Object.values(frame.diagnostics.collections ?? {})) {
      expect(collection.judge).toBeNull();
      expect(collection.floorRejections).toBe(0);
    }
    const trace = collector.drain().find((item) => item.payload.kind === "frame.compile");
    if (!trace || trace.payload.kind !== "frame.compile") throw new Error("missing frame.compile trace");
    expect(trace.payload.collectionRelevance).toEqual(frame.diagnostics.collections);
  });

  it("keeps all-off frame snapshots byte-identical and omits collection telemetry", () => {
    const dataset = createDemoDataset();
    const input = {
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: "codex" as const,
      task: "telemetry off pin",
      forceRefresh: true
    };
    const bundle = buildContextBundle(dataset, input);
    const incumbent = buildContextFrameFromBundle(bundle, { tuning: DEFAULT_TUNING });
    const explicitOff = buildContextFrameFromBundle(bundle, {
      tuning: tuning({
        "frame.sufficiencyGateEnabled": 0,
        "retrieval.rerankMode": 0,
        "retrieval.relevanceFloor": 0,
        "retrieval.cosineFloor": 0,
        "retrieval.entityAnchorEnabled": 0
      })
    });

    expect(JSON.stringify(explicitOff)).toBe(JSON.stringify(incumbent));
    expect(explicitOff.diagnostics.collections).toBeUndefined();
  });
});
