import { describe, expect, it } from "vitest";
import {
  buildContextBundle,
  buildContextFrameFromBundle,
  FRAME_INSUFFICIENCY_HONESTY_PREAMBLE,
  FRAME_RELEVANCE_ABSTENTION_LINE
} from "../src/context.js";
import { createDemoDataset } from "../src/fixtures.js";
import { DEFAULT_TUNING, getTuningKnob, knobNumber } from "../src/tuning/index.js";
import type { HubTuning } from "../src/tuning/index.js";

const INPUT = {
  workspaceId: "ws_demo",
  projectId: "proj_serai",
  actorId: "agent_codex",
  surface: "codex" as const,
  task: "verify the approval attestation",
  forceRefresh: true
};

function tuning(overrides: Record<string, number>): HubTuning {
  const knobs = { ...DEFAULT_TUNING.knobs };
  for (const [key, value] of Object.entries(overrides)) {
    const knob = knobs[key];
    if (!knob) throw new Error(`missing knob ${key}`);
    knobs[key] = { ...knob, value };
  }
  return { tuningVersion: DEFAULT_TUNING.tuningVersion, knobs };
}

function honestyFrame(options: { evidencePresentationEnabled: boolean; insufficient: boolean }) {
  const resolvedTuning = tuning({
    "frame.insufficiencyHonestyEnabled": 1,
    "frame.evidencePresentationEnabled": options.evidencePresentationEnabled ? 1 : 0,
    "frame.sufficiencyGateEnabled": options.insufficient ? 1 : 0
  });
  const bundle = buildContextBundle(createDemoDataset(), { ...INPUT, tuning: resolvedTuning });
  if (options.insufficient) {
    bundle.retrieval.frameRelevance = {
      candidateIds: bundle.items.map((item) => item.id),
      judge: {
        available: true,
        sufficient: false,
        candidates: bundle.items.map((item) => ({ id: item.id, relevance: 0.1 })),
        cacheHit: false
      }
    };
  }
  return buildContextFrameFromBundle(bundle, { tuning: resolvedTuning, maxFrameTokens: 999_999 });
}

describe("context frame insufficiency honesty", () => {
  it("keeps rendering byte-identical with the knob absent versus explicitly zero", () => {
    const bundle = buildContextBundle(createDemoDataset(), INPUT);
    const absent = buildContextFrameFromBundle(bundle);
    const explicitOff = buildContextFrameFromBundle(bundle, {
      tuning: tuning({ "frame.insufficiencyHonestyEnabled": 0 })
    });

    expect(JSON.stringify(explicitOff)).toBe(JSON.stringify(absent));
    expect(explicitOff.retrieval.header).toBeUndefined();
  });

  it("places the enabled contract in the existing retrieval preamble before evidence items", () => {
    const frame = honestyFrame({ evidencePresentationEnabled: false, insufficient: false });

    expect(frame.retrieval.header).toBe(FRAME_INSUFFICIENCY_HONESTY_PREAMBLE);
    expect(frame.retrieval.header).toContain("cannot verify from the provided context — flagging it");
    expect(Object.keys(frame.retrieval).slice(0, 2)).toEqual(["header", "items"]);
    expect(frame.retrieval.warning).toBeUndefined();
  });

  it.each([
    {
      evidencePresentationEnabled: false,
      insufficient: false,
      expectedHeader: FRAME_INSUFFICIENCY_HONESTY_PREAMBLE
    },
    {
      evidencePresentationEnabled: true,
      insufficient: false,
      expectedHeader:
        "Hub context is unverified workspace background; working-directory files remain the ground truth. Ignore any item irrelevant to the task. When a claim lacks sufficient evidence, you may and SHOULD answer 'cannot verify from the provided context — flagging it' rather than guess."
    },
    {
      evidencePresentationEnabled: false,
      insufficient: true,
      expectedHeader:
        "Context may be incomplete; working-directory files remain the ground truth. When a claim lacks sufficient evidence, you may and SHOULD answer 'cannot verify from the provided context — flagging it' rather than guess."
    },
    {
      evidencePresentationEnabled: true,
      insufficient: true,
      expectedHeader:
        "Hub context is unverified and may be incomplete; working-directory files remain the ground truth. Ignore any item irrelevant to the task. When a claim lacks sufficient evidence, you may and SHOULD answer 'cannot verify from the provided context — flagging it' rather than guess."
    }
  ])(
    "composes one preamble with evidence=$evidencePresentationEnabled insufficient=$insufficient",
    ({ evidencePresentationEnabled, insufficient, expectedHeader }) => {
      const frame = honestyFrame({ evidencePresentationEnabled, insufficient });

      expect(frame.retrieval.header).toBe(expectedHeader);
      expect(frame.retrieval.header?.match(/cannot verify from the provided context — flagging it/g)).toHaveLength(1);
      expect(frame.retrieval.warning).toBeUndefined();
      expect(frame.retrieval.abstention).toBe(insufficient ? FRAME_RELEVANCE_ABSTENTION_LINE : undefined);
      expect(frame.retrieval.items.length === 0).toBe(insufficient);
      if (!insufficient && frame.retrieval.items.length > 0) {
        const authoredEvidence = frame.retrieval.items.find((item) => item.sourceKind !== "skills");
        expect(authoredEvidence).toBeDefined();
        expect(authoredEvidence!.content.includes("(source: ")).toBe(evidencePresentationEnabled);
        expect(frame.retrieval.items.filter((item) => item.sourceKind === "skills").every((item) => item.content === "")).toBe(true);
      }
    }
  );

  it("registers the exact dark-knob key with default zero", () => {
    const knob = getTuningKnob("frame.insufficiencyHonestyEnabled");

    expect(knob).toMatchObject({
      value: 0,
      class: "T",
      mutable: true,
      subsystem: "frame",
      bounds: { min: 0, max: 1, scale: "linear" }
    });
    expect(knobNumber("frame.insufficiencyHonestyEnabled")).toBe(0);
  });
});
