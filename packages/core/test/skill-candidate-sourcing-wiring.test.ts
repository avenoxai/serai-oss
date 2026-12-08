import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildContextBundle, selectSkillHintCandidatesDetailed } from "../src/context.js";
import { findBestExistingSkill } from "../src/skill-forge.js";
import { clearRetrievalCache } from "../src/retrieval.js";
import { createDemoDataset } from "../src/fixtures.js";
import { createEmptyDataset } from "../src/store.js";
import type { ContextBundle, SkillCandidate } from "../src/types.js";

// skills.continuous-learning.v1 D2 — candidate sourcing wired into the hint + dedup pipelines.
// The scorers are unchanged; only the candidate SET they run over becomes union(lexical prefilter,
// ANN top-K, loaded). These pin: (a) a skill reachable ONLY through the injected ANN shortlist is
// scored/surfaced, and (b) with no ANN arm the small-catalog result is byte-identical (the wiring
// is inert until a caller supplies an ANN shortlist).

const testNow = "2026-07-05T12:00:00.000Z";

function skill(overrides: Partial<SkillCandidate> & { id: string }): SkillCandidate {
  const base = createDemoDataset().skills[0]!;
  return {
    ...base,
    workspaceId: "ws_demo",
    projectId: "proj_serai",
    scope: "project",
    status: "active",
    origin: "agent",
    // Clean text surface so the deterministic embedding reflects only name/description/trigger
    // (skillSearchText also folds draftManifest + evidence — leaving demo data there would dilute
    // the cosine similarity used by the dedup band logic).
    sourceReceiptIds: [],
    evidence: {},
    metadata: {},
    draftContent: undefined,
    draftManifest: undefined,
    embedding: undefined,
    embeddingMetadata: undefined,
    duplicateOf: undefined,
    ...overrides
  };
}

function bundleFor(skills: SkillCandidate[], task: string): ContextBundle {
  const dataset = createDemoDataset();
  dataset.skills = skills;
  dataset.skillUsage = [];
  return buildContextBundle(dataset, {
    workspaceId: "ws_demo",
    projectId: "proj_serai",
    actorId: "agent_codex",
    surface: "codex",
    task,
    collectionLimits: { skills: 50 }
  });
}

describe("hint candidate sourcing (D2 wiring)", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(testNow));
    clearRetrievalCache();
  });
  afterEach(() => vi.useRealTimers());

  it("scores a skill reachable only through the injected ANN shortlist", () => {
    const inPool = skill({ id: "skill_ledger", name: "Ledger Notes", description: "bookkeeping ledgers", triggerReason: "bookkeeping ledgers" });
    const annOnly = skill({
      id: "skill_vesting",
      name: "Vesting Schedule Runbook",
      description: "compile the vesting schedule report",
      triggerReason: "vesting schedule report"
    });
    const bundle = bundleFor([inPool], "compile the vesting schedule report");

    // Without the ANN arm the annOnly skill is invisible (not in bundle.skills).
    const withoutAnn = selectSkillHintCandidatesDetailed(bundle, { limit: 3 });
    expect(withoutAnn.map((c) => c.skillId)).not.toContain("skill_vesting");

    // Injected via annCandidates it is merged into the candidate set and scored by the SAME scorer.
    const withAnn = selectSkillHintCandidatesDetailed(bundle, { limit: 3, annCandidates: [annOnly] });
    const vesting = withAnn.find((c) => c.skillId === "skill_vesting");
    expect(vesting).toBeDefined();
    // It out-scores the unrelated in-pool skill on task overlap and is selected.
    expect(vesting!.taskScore).toBeGreaterThan(0);
    expect(vesting!.selected).toBe(true);
  });

  it("is byte-stable when no ANN arm is supplied (small catalog identity)", () => {
    const skills = [
      skill({ id: "skill_a", name: "Deploy Pipeline", triggerReason: "deploy pipeline" }),
      skill({ id: "skill_b", name: "Ledger Notes", triggerReason: "bookkeeping" })
    ];
    const bundle = bundleFor(skills, "deploy the pipeline");
    const baseline = selectSkillHintCandidatesDetailed(bundle, { limit: 3 });
    const withEmptyOptions = selectSkillHintCandidatesDetailed(bundle, { limit: 3, annCandidates: [], loadedSkillNames: [] });
    expect(withEmptyOptions).toEqual(baseline);
  });
});

describe("dedup candidate sourcing (D2 wiring)", () => {
  it("finds a near-duplicate supplied only through the ANN shortlist", () => {
    const dataset = createEmptyDataset(); // empty local catalog
    const annDuplicate = skill({
      id: "skill_dup",
      name: "compile vesting schedule report",
      description: "compile vesting schedule report",
      triggerReason: "compile vesting schedule report"
    });
    const input = {
      dataset,
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: "skill" as const,
      task: "compile vesting schedule report"
    };

    // Empty local catalog + no ANN arm → nothing to match.
    expect(findBestExistingSkill(input)).toBeUndefined();

    // The ANN shortlist surfaces the duplicate; the unchanged band logic scores it as a match.
    const match = findBestExistingSkill({ ...input, annCandidates: [annDuplicate] });
    expect(match?.skill.id).toBe("skill_dup");
    expect(match?.band).toBe("duplicate");
  });

  it("re-filters injected ANN candidates through the dedup scope gate", () => {
    const dataset = createEmptyDataset();
    const outOfScope = skill({
      id: "skill_other_ws",
      workspaceId: "ws_other",
      name: "compile vesting schedule report",
      description: "compile vesting schedule report",
      triggerReason: "compile vesting schedule report"
    });
    const match = findBestExistingSkill({
      dataset,
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: "skill" as const,
      task: "compile vesting schedule report",
      annCandidates: [outOfScope]
    });
    // A cross-workspace ANN candidate can never bypass the dedup scope invariant.
    expect(match).toBeUndefined();
  });
});
