import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createDemoDataset } from "../src/fixtures.js";
import { planSkillCuration } from "../src/skill-forge/curation.js";
import { cosineSimilarity, resolveSkillForgeDedupThresholds, type SkillForgeEmbeddingProvider } from "../src/skill-forge/embeddings.js";
import { AUTO_CURATION_ORIGINS } from "../src/skill-promotion-policy.js";
import type { HubDataset, SkillCurationAction, SkillUsageRecord } from "../src/types.js";

// PRN4-3 (DO-4167). `mergeActions` gathers a group by similarity to its SEED and then merges every
// member into the group's best-used member. When that target is not the seed, another member can
// be far from it: the pair was proposed anyway, with a reason saying the threshold was crossed.
// Each source is now judged again against the target it would be merged into.

const SCOPE = { workspaceId: "ws_demo", projectId: "proj_serai" } as const;
const NOW = "2026-09-20T12:00:00.000Z";
const THRESHOLD = resolveSkillForgeDedupThresholds(undefined).mergeCandidate;

/** A unit vector at `degrees`: the similarity of two names is the cosine of the angle between them. */
function at(degrees: number): number[] {
  const radians = (degrees * Math.PI) / 180;
  return [Math.cos(radians), Math.sin(radians)];
}

function provider(angles: Record<string, number>): SkillForgeEmbeddingProvider {
  return {
    name: "curation-requalify-fixture",
    embedText: (value) => {
      const degrees = angles[value];
      if (degrees === undefined) throw new Error(`no fixture angle for ${JSON.stringify(value)}`);
      return at(degrees);
    }
  };
}

function usage(name: string, useCount: number, overrides: Partial<SkillUsageRecord> = {}): SkillUsageRecord {
  return {
    id: `usage_${name}`,
    ...SCOPE,
    scope: "project",
    skillId: `skill_${name}`,
    name,
    origin: AUTO_CURATION_ORIGINS[0]!,
    lifecycleState: "active",
    agentCreated: true,
    pinned: false,
    viewCount: 0,
    useCount,
    patchCount: 0,
    lastUsedAt: NOW,
    createdAt: NOW,
    updatedAt: NOW,
    ...overrides
  };
}

/** A dataset whose only skill usage is `records`, in the order given (the order seeds are tried). */
function datasetWith(records: SkillUsageRecord[]): HubDataset {
  const dataset = createDemoDataset();
  dataset.skills = [];
  dataset.skillUsage = records;
  return dataset;
}

function merges(records: SkillUsageRecord[], angles: Record<string, number>): SkillCurationAction[] {
  const plan = planSkillCuration({ dataset: datasetWith(records), ...SCOPE, now: NOW, embeddingProvider: provider(angles) });
  const actions = plan.actions.filter((action) => action.type === "merge-into-umbrella");
  expect(plan.summary.mergeCandidates).toBe(actions.length);
  return actions;
}

const pairs = (actions: SkillCurationAction[]) => actions.map((action) => `${action.skillName}->${action.targetSkillName}`).sort();

/** The similarity a merge reason states, as a number. */
function statedSimilarity(action: SkillCurationAction): number {
  const match = /^Embedding similarity (\d+\.\d{2}) crossed the merge-candidate threshold;/.exec(action.reason);
  if (!match) throw new Error(`unexpected merge reason: ${action.reason}`);
  return Number(match[1]);
}

describe("planSkillCuration merge candidates are requalified against the chosen target", () => {
  // seed at 0, target at +30, bystander at -30: both are within the threshold of the seed
  // (cos 30 = 0.87) and the bystander is far from the target (cos 60 = 0.50).
  const ANGLES = { seed: 0, target: 30, bystander: -30 };

  it("positions the fixture on both sides of the threshold", () => {
    expect(THRESHOLD).toBeGreaterThan(0.5);
    expect(THRESHOLD).toBeLessThan(0.86);
    expect(cosineSimilarity(at(ANGLES.seed), at(ANGLES.target))).toBeGreaterThanOrEqual(THRESHOLD);
    expect(cosineSimilarity(at(ANGLES.seed), at(ANGLES.bystander))).toBeGreaterThanOrEqual(THRESHOLD);
    expect(cosineSimilarity(at(ANGLES.bystander), at(ANGLES.target))).toBeLessThan(THRESHOLD);
  });

  it("does not propose merging a source that is only similar to the seed into a different target", () => {
    const actions = merges([usage("seed", 1), usage("target", 9), usage("bystander", 2)], ANGLES);

    expect(pairs(actions)).toEqual(["seed->target"]);
    expect(actions[0]).toMatchObject({ skillId: "skill_seed", targetSkillId: "skill_target", requiresApproval: true });
  });

  it("states a similarity at or above the threshold in every reason it gives", () => {
    const actions = merges(
      [usage("seed", 1), usage("target", 9), usage("bystander", 2), usage("near", 3)],
      { ...ANGLES, near: 20 }
    );

    expect(pairs(actions)).toEqual(["near->target", "seed->target"]);
    for (const action of actions) expect(statedSimilarity(action)).toBeGreaterThanOrEqual(Number(THRESHOLD.toFixed(2)));
  });

  it("leaves the dropped source free to merge with a skill it IS similar to", () => {
    // `neighbour` at -60 is within the threshold of the bystander only.
    const actions = merges(
      [usage("seed", 1), usage("target", 9), usage("bystander", 2), usage("neighbour", 1)],
      { ...ANGLES, neighbour: -60 }
    );

    expect(pairs(actions)).toEqual(["neighbour->bystander", "seed->target"]);
  });

  it("never names one skill as both a merge source and a merge target, or as a source twice", () => {
    const actions = merges(
      [usage("seed", 1), usage("target", 9), usage("bystander", 2), usage("neighbour", 1), usage("near", 3)],
      { ...ANGLES, neighbour: -60, near: 20 }
    );

    const sources = actions.map((action) => action.skillId);
    const targets = new Set(actions.map((action) => action.targetSkillId));
    expect(new Set(sources).size).toBe(sources.length);
    for (const source of sources) expect(targets.has(source)).toBe(false);
  });

  it("is unchanged when the seed is itself the best-used member: every member already qualified", () => {
    const actions = merges([usage("seed", 9), usage("target", 1), usage("bystander", 2)], ANGLES);

    expect(pairs(actions)).toEqual(["bystander->seed", "target->seed"]);
  });

  it("keeps a pair just inside the threshold and drops one just outside it", () => {
    const edge = (Math.acos(THRESHOLD) * 180) / Math.PI;
    // The seed sits between them, so both are gathered; only the distance to the target differs.
    const kept = merges([usage("seed", 1), usage("target", 9), usage("edge", 2)], { seed: 0, target: edge / 2, edge: -edge / 2 + 0.001 });
    const dropped = merges([usage("seed", 1), usage("target", 9), usage("edge", 2)], { seed: 0, target: edge / 2, edge: -edge / 2 - 1 });

    expect(pairs(kept)).toEqual(["edge->target", "seed->target"]);
    expect(pairs(dropped)).toEqual(["seed->target"]);
  });

  it.each([
    { label: "no eligible skills", records: [] as SkillUsageRecord[] },
    { label: "a single skill", records: [usage("seed", 1)] },
    { label: "two skills under the threshold", records: [usage("target", 1), usage("bystander", 1)] }
  ])("proposes nothing for $label", ({ records }) => {
    expect(merges(records, ANGLES)).toEqual([]);
  });

  it.each([
    { label: "pinned", overrides: { pinned: true } },
    { label: "archived", overrides: { lifecycleState: "archived" as const } },
    { label: "not agent-created", overrides: { agentCreated: false } }
  ])("still leaves a $label skill out of every group", ({ overrides }) => {
    const actions = merges([usage("seed", 1), usage("target", 9, overrides), usage("near", 3)], { ...ANGLES, near: 20 });

    expect(pairs(actions)).toEqual(["seed->near"]);
  });
});

describe("skill forge curation and evaluation boundary guards", () => {
  it("evaluateSkillForge handles NaN weights without crashing or producing unstable sort", async () => {
    const { evaluateSkillForge } = await import("../src/skill-forge/evaluate.js");
    const evaluation = evaluateSkillForge({
      workspaceId: "ws_demo",
      actorId: "actor_123",
      surface: "cli",
      task: "demo task",
      dataset: datasetWith([]),
      allowNewSkillCandidate: false,
      signals: [
        { kind: "reused_receipt", weight: NaN, description: "A" },
        { kind: "session_duration", weight: 0.5, description: "B" },
        { kind: "skill_patch_rejection", weight: NaN, description: "C" },
      ],
      usedCitationIds: []
    } as any);

    expect(evaluation.recommendation).toBeDefined();
    expect(evaluation.recommendation?.evidence.signals).toBeDefined();
  });

  it("planSkillCuration safely formats reason for unparseable NaN dates", () => {
    const records = [
      usage("seed", 1, { lastUsedAt: "NaN-invalid", lifecycleState: "stale" })
    ];
    const plan = planSkillCuration({ dataset: datasetWith(records), ...SCOPE, now: NOW });
    const action = plan.actions.find(a => a.skillId === "skill_seed");
    expect(action?.reason).not.toMatch(/Infinity/);
  });

  it("planSkillCuration merge candidates handles NaN useCounts", () => {
    const ANGLES = { seed: 0, target: 30, bystander: -30 };
    const actions = merges([
      usage("seed", NaN), 
      usage("target", 9), 
      usage("bystander", 2)
    ], ANGLES);
    const pairsRes = pairs(actions);
    expect(pairsRes).toEqual(["seed->target"]);
  });
});

describe("next-wave Forge curation boundaries", () => {
  beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(new Date(NOW)); });
  afterEach(() => vi.useRealTimers());

  it("preserves input-order usage ties and higher-use umbrella priority across permutations", () => {
    const records = [usage("a_target", 4), usage("A_target", 4), usage("z_source", 4)];
    const angles = { a_target: 0, A_target: 0, z_source: 0 };
    for (const [order, expected] of [
      [records, ["A_target->a_target", "z_source->a_target"]],
      [[...records].reverse(), ["A_target->z_source", "a_target->z_source"]]
    ] as const) {
      const actions = merges([...order], angles);
      expect(pairs(actions)).toEqual(expected);
      expect(actions.every((action) => action.requiresApproval)).toBe(true);
      expect(actions.every((action) => statedSimilarity(action) >= Number(THRESHOLD.toFixed(2)))).toBe(true);
      const higherUse = merges(order.map((record) => record.name === "z_source" ? { ...record, useCount: 9 } : record), angles);
      expect(pairs(higherUse)).toEqual(["A_target->z_source", "a_target->z_source"]);
      expect(higherUse.every((action) => action.requiresApproval)).toBe(true);
    }
  });

  it("preserves nontransitive seed partitions while requalifying every proposed pair", () => {
    const records = [usage("a_center", 4), usage("z_right", 4), usage("A_left", 4)];
    const angles = { A_left: -30, a_center: 0, z_right: 30 };
    expect(cosineSimilarity(at(angles.A_left), at(angles.z_right))).toBeLessThan(THRESHOLD);
    for (const [order, expected, higherUseExpected] of [
      [records, ["A_left->a_center", "z_right->a_center"], ["A_left->a_center", "z_right->a_center"]],
      [[...records].reverse(), ["a_center->A_left"], ["A_left->a_center"]],
      [[records[1]!, records[2]!, records[0]!], ["a_center->z_right"], ["z_right->a_center"]]
    ] as const) {
      const actions = merges([...order], angles);
      expect(pairs(actions)).toEqual(expected);
      expect(actions.every((action) => statedSimilarity(action) >= Number(THRESHOLD.toFixed(2)))).toBe(true);
      expect(actions.every((action) => action.requiresApproval)).toBe(true);
      const higherUse = merges(order.map((record) => record.name === "a_center" ? { ...record, useCount: 9 } : record), angles);
      expect(pairs(higherUse)).toEqual(higherUseExpected);
      expect(higherUse.every((action) => statedSimilarity(action) >= Number(THRESHOLD.toFixed(2)))).toBe(true);
      expect(higherUse.every((action) => action.requiresApproval)).toBe(true);
    }
  });

  it.each(["invalid-now", "2026-02-30T12:00:00Z", "2026-09-20T12:00:00"])("refuses an invalid supplied curation clock %s before generating actions", (now) => {
    const dataset = datasetWith([usage("old", 1, { lifecycleState: "stale", lastUsedAt: "2020-01-01T00:00:00Z" })]);
    const before = structuredClone(dataset);
    expect(() => planSkillCuration({ dataset, ...SCOPE, now })).toThrow(/clock|date|timestamp|instant/i);
    expect(dataset).toEqual(before);
  });

  it("retains the omitted-clock default and a real stale archive decision", () => {
    const dataset = datasetWith([usage("old", 1, { lifecycleState: "stale", lastUsedAt: "2020-01-01T00:00:00Z" })]);
    const explicit = planSkillCuration({ dataset, ...SCOPE, now: NOW });
    const omitted = planSkillCuration({ dataset, ...SCOPE });
    expect(omitted).toEqual(explicit);
    expect(explicit.actions).toEqual([expect.objectContaining({ type: "archive", skillId: "skill_old", requiresApproval: true })]);
  });
});

