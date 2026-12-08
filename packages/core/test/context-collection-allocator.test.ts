import { beforeEach, describe, expect, it } from "vitest";
import { applyTuningOverrides, DEFAULT_TUNING } from "../src/index.js";
import { buildContextBundle } from "../src/context.js";
import { createDemoDataset } from "../src/fixtures.js";
import { clearRetrievalCache } from "../src/retrieval.js";
import type { HubDataset, MemoryRecord } from "../src/types.js";
import {
  allocateCollectionLimits,
  buildRetrievalScoreIndex,
  contextCollectionNames,
  resolveContextCollectionLimits,
  type RetrievalScoreIndex
} from "../src/context/internal.js";

const enabledTuning = applyTuningOverrides(
  DEFAULT_TUNING,
  { "retrieval.collectionBudgetAllocatorEnabled": 1 },
  1
);

function scoreIndex(masses: Partial<Record<(typeof contextCollectionNames)[number], number>>): RetrievalScoreIndex {
  return {
    bySourceId: new Map(),
    byDocumentId: new Map(),
    byCollectionName: new Map(Object.entries(masses) as Array<[(typeof contextCollectionNames)[number], number]>)
  };
}

function total(limits: Record<(typeof contextCollectionNames)[number], number>): number {
  return contextCollectionNames.reduce((sum, name) => sum + limits[name], 0);
}

describe("allocateCollectionLimits", () => {
  it("builds collection masses from the pre-truncation retrieval scores", () => {
    const item = (overrides: Record<string, unknown>) => ({
      id: "item_x",
      workspaceId: "ws_demo",
      scope: "global",
      sourceKind: "memories",
      sourceId: "source_x",
      title: "title",
      content: "content",
      score: 1,
      tokenCount: 1,
      citationId: "citation_x",
      scopePath: "memory/default",
      semanticPath: "subject",
      redactedForEmbedding: false,
      ...overrides
    }) as Parameters<typeof buildRetrievalScoreIndex>[0][number];
    const index = buildRetrievalScoreIndex([
      item({ sourceId: "fact_a", score: 3, scopePath: "facts/project/a" }),
      item({ sourceId: "fact_b", score: 2, scopePath: "facts/project/b" }),
      item({ sourceId: "memory_a", score: 4 }),
      item({ sourceId: "zero", score: 0 })
    ]);

    expect(index.byCollectionName).toEqual(new Map([["facts", 5], ["memories", 4]]));
  });

  it.each([
    {},
    { limit: 1 },
    { limit: 7.9 },
    { limit: 80 },
    { limit: Number.NaN },
    { limit: 9, collectionLimits: { facts: 40, tools: 0, receipts: 100 } }
  ])("keeps flat limits byte-identical while the knob is off: %j", (input) => {
    expect(allocateCollectionLimits(input, scoreIndex({ facts: 10 }), DEFAULT_TUNING))
      .toEqual(resolveContextCollectionLimits(input));
  });

  it("splits the budget by retrieval mass with scored floors and deterministic rounding", () => {
    const input = { limit: 1 };
    const allocated = allocateCollectionLimits(
      input,
      scoreIndex({ facts: 6, skills: 3, tools: 1 }),
      enabledTuning
    );

    expect({ facts: allocated.facts, skills: allocated.skills, tools: allocated.tools }).toEqual({
      facts: 9,
      skills: 7,
      tools: 5
    });
    expect(total(allocated)).toBe(total(resolveContextCollectionLimits(input)));
  });

  it("clamps a dominant collection at the ceiling and conserves the total", () => {
    const input = { limit: 1, collectionLimits: { documents: 45 } };
    const allocated = allocateCollectionLimits(input, scoreIndex({ facts: 9, skills: 1 }), enabledTuning);

    expect({ facts: allocated.facts, skills: allocated.skills }).toEqual({ facts: 50, skills: 15 });
    expect(total(allocated)).toBe(65);
  });

  it("falls back to flat limits for an empty score index", () => {
    const input = { limit: 12, collectionLimits: { facts: 30 } };
    expect(allocateCollectionLimits(input, scoreIndex({}), enabledTuning))
      .toEqual(resolveContextCollectionLimits(input));
  });

  it("saturates a single scored collection then spreads unavoidable residual deterministically", () => {
    const allocated = allocateCollectionLimits({}, scoreIndex({ facts: 1 }), enabledTuning);

    expect(allocated.facts).toBe(50);
    expect(allocated.agentRegistrations).toBe(15);
    expect(allocated.goalProfiles).toBe(15);
    expect(allocated.latestVersions).toBe(14);
    expect(total(allocated)).toBe(16 * contextCollectionNames.length);
  });

  it("falls back to flat limits when every recorded collection mass is zero", () => {
    const input = { limit: 8 };
    expect(allocateCollectionLimits(input, scoreIndex({ facts: 0, skills: 0 }), enabledTuning))
      .toEqual(resolveContextCollectionLimits(input));
  });
});

// Bundle wiring: buildContextBundle computes truncation-phase limits through
// allocateCollectionLimits, so the knob reshapes returned collections only when
// a retrieval query basis exists. Knob-off and no-basis calls must stay
// byte-identical to the flat-limit behavior (the slug-twin incident pinned this
// invariance class: a knob must never leak into no-basis bootstrap frames).
describe("buildContextBundle allocator wiring", () => {
  const WORKSPACE_ID = "ws_demo";
  const PROJECT_ID = "proj_serai";
  const PROBE = "zxallocatorprobe";

  function probeDataset(): HubDataset {
    const dataset = createDemoDataset();
    const memories: MemoryRecord[] = Array.from({ length: 40 }, (_, index) => ({
      id: `memory_probe_${index}`,
      workspaceId: WORKSPACE_ID,
      scope: "project",
      projectId: PROJECT_ID,
      namespace: "bench",
      subject: `${PROBE} subject ${index}`,
      content: `${PROBE} allocation mass record ${index}`,
      source: "agent",
      confidence: 0.9,
      createdAt: "2026-07-01T00:00:00.000Z"
    }));
    dataset.memories = [...dataset.memories, ...memories];
    return dataset;
  }

  const probeInput = {
    workspaceId: WORKSPACE_ID,
    projectId: PROJECT_ID,
    actorId: "agent_codex",
    surface: "codex" as const,
    limit: 5,
    task: `${PROBE} allocation mass`
  };

  beforeEach(() => {
    clearRetrievalCache();
  });

  it("keeps flat truncation limits when the allocator knob is off", () => {
    const bundle = buildContextBundle(probeDataset(), probeInput);
    expect(bundle.memories).toHaveLength(5);
  });

  it("expands a mass-dominant collection beyond its flat limit when the knob is on", () => {
    const bundle = buildContextBundle(probeDataset(), { ...probeInput, tuning: enabledTuning });
    expect(bundle.memories.length).toBeGreaterThan(5);
  });

  it("ignores the knob when the bundle has no retrieval query basis", () => {
    const dataset = probeDataset();
    const { task: _task, ...noBasisInput } = probeInput;
    const flat = buildContextBundle(dataset, noBasisInput);
    clearRetrievalCache();
    const knobbed = buildContextBundle(dataset, { ...noBasisInput, tuning: enabledTuning });
    expect(knobbed.memories.map((memory) => memory.id)).toEqual(flat.memories.map((memory) => memory.id));
    expect(knobbed.memories).toHaveLength(flat.memories.length);
  });
});
