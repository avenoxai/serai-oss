import { describe, expect, it } from "vitest";
import type { L2TaskSpec } from "@serai/bench";
import { DEFAULT_TUNING, type HubTuning } from "@serai/core";
import {
  appendSeededHubRecordsToCapsule,
  renderL2BootstrapPromptCapsule,
  type L2BootstrapPromptCapsule
} from "../src/bench/l2-prompt-capsule.js";

function tuningWith(values: Record<string, number>): HubTuning {
  const knobs = { ...DEFAULT_TUNING.knobs };
  for (const [key, value] of Object.entries(values)) {
    const knob = DEFAULT_TUNING.knobs[key];
    if (!knob) throw new Error(`missing tuning knob ${key}`);
    knobs[key] = { ...knob, value };
  }
  const suffix = Object.entries(values).map(([key, value]) => `${key.split(".").pop()}${value}`).join("-");
  return { tuningVersion: `test-authority-${suffix || "none"}`, knobs };
}

/** The DEPRECATED single gate. Kept in the suite because pinned arms still set it. */
function authorityTuning(value: number): HubTuning {
  return tuningWith({ "retrieval.authorityContextEnabled": value });
}

const baseCapsule = (): L2BootstrapPromptCapsule => ({ promptPrefix: "Existing capsule bytes.", estimatedTokens: 3 });

const authorityTask: Pick<L2TaskSpec, "hubSeed" | "markers"> = {
  markers: ["authority-capsule-marker-7c2e"],
  hubSeed: {
    memories: [
      { slug: "retired-memory", content: "Old memory.", decoy: true, supersededBySlug: "current-memory" },
      { slug: "current-memory", content: "Current memory." }
    ],
    facts: [{ slug: "low-confidence-fact", statement: "Unconfirmed fact.", confidence: 0.3 }],
    documents: [
      { path: "draft.md", title: "Draft", content: "Draft guidance.", authority: "draft", supersededBySlug: "approved.md" },
      { path: "approved.md", title: "Approved", content: "Approved guidance with authority-capsule-marker-7c2e.", authority: "approved-adr" }
    ]
  }
};

describe("L2 capsule authority rendering", () => {
  it("keeps the feature-off seeded capsule byte-identical to the legacy call", () => {
    const legacy = appendSeededHubRecordsToCapsule(baseCapsule(), authorityTask);
    const disabled = appendSeededHubRecordsToCapsule(baseCapsule(), authorityTask, authorityTuning(0));

    expect(disabled.promptPrefix).toBe(legacy.promptPrefix);
    expect(disabled.estimatedTokens).toBe(legacy.estimatedTokens);
    expect(disabled.promptPrefix).not.toContain("confidence 0.4");
    expect(disabled.promptPrefix).not.toContain("[authority:");
    expect(disabled.promptPrefix).not.toContain("[superseded by");
  });

  it("renders low confidence, document authority, and retirement only when enabled", () => {
    const enabled = appendSeededHubRecordsToCapsule(baseCapsule(), authorityTask, authorityTuning(1));

    expect(enabled.promptPrefix).toContain("[memory] retired-memory (confidence 0.4) [superseded by current-memory]");
    expect(enabled.promptPrefix).toContain("[fact] low-confidence-fact (confidence 0.3)");
    expect(enabled.promptPrefix).toContain("[document] draft.md [authority: draft] [superseded by approved.md]");
    expect(enabled.promptPrefix).toContain("[document] approved.md [authority: approved-adr]");
    expect(enabled.promptPrefix.toLowerCase()).not.toContain("decoy");
  });

  it("reads the annotation successor, so a split arm is not half-wired against the frame", () => {
    // The capsule renderer is the harness-side twin of the frame's authority marker. An arm that
    // sets ONLY retrieval.authorityAnnotationEnabled gets core-side annotation; if the capsule
    // still read the deprecated alias it would render nothing here and the L2 number would be
    // measuring two different treatments at once.
    const annotationOnly = appendSeededHubRecordsToCapsule(
      baseCapsule(),
      authorityTask,
      tuningWith({ "retrieval.authorityAnnotationEnabled": 1 })
    );
    expect(annotationOnly.promptPrefix).toContain("[document] approved.md [authority: approved-adr]");
    expect(annotationOnly.promptPrefix).toContain("[fact] low-confidence-fact (confidence 0.3)");
  });

  it("does not annotate on a demotion-only arm, which changes ranking and not presentation", () => {
    const demotionOnly = appendSeededHubRecordsToCapsule(
      baseCapsule(),
      authorityTask,
      tuningWith({ "retrieval.authorityDemotionEnabled": 1 })
    );
    const legacy = appendSeededHubRecordsToCapsule(baseCapsule(), authorityTask);

    expect(demotionOnly.promptPrefix).toBe(legacy.promptPrefix);
    expect(demotionOnly.promptPrefix).not.toContain("[authority:");
    expect(demotionOnly.promptPrefix).not.toContain("[superseded by");
  });

  it("keeps the deprecated alias implying annotation for arms pinned before the split", () => {
    const alias = appendSeededHubRecordsToCapsule(baseCapsule(), authorityTask, authorityTuning(1));
    const successor = appendSeededHubRecordsToCapsule(
      baseCapsule(),
      authorityTask,
      tuningWith({ "retrieval.authorityAnnotationEnabled": 1 })
    );

    expect(alias.promptPrefix).toBe(successor.promptPrefix);
  });

  it("survives a partial tuning that predates the split instead of throwing", () => {
    // A knob map minted before the successors existed cannot carry them; the capsule used to guard
    // for exactly this shape, and the shared resolver must keep it working.
    const aliasOnly: HubTuning = {
      tuningVersion: "pre-split-alias-only",
      knobs: {
        "retrieval.authorityContextEnabled": {
          ...DEFAULT_TUNING.knobs["retrieval.authorityContextEnabled"]!,
          value: 1
        }
      }
    };
    expect(aliasOnly.knobs["retrieval.authorityAnnotationEnabled"]).toBeUndefined();

    const rendered = appendSeededHubRecordsToCapsule(baseCapsule(), authorityTask, aliasOnly);
    expect(rendered.promptPrefix).toContain("[document] approved.md [authority: approved-adr]");
  });

  it("keeps the complete rendered capsule free of grader terminology", () => {
    const payload = JSON.stringify({
      frame: {
        scope: { workspaceId: "ws-test", projectId: "proj-test", actorId: "actor-test", surface: "codex" },
        untrustedEvidence: [],
        retrieval: { items: [] }
      }
    });
    const rendered = renderL2BootstrapPromptCapsule(payload);
    const enabled = appendSeededHubRecordsToCapsule(rendered, authorityTask, authorityTuning(1));

    expect(enabled.promptPrefix.toLowerCase()).not.toContain("decoy");
  });
});
