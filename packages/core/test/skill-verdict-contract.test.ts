import { describe, expect, it } from "vitest";

import { createDemoDataset } from "../src/fixtures.js";
import { resolveSkillImprovementOnStore } from "../src/skill-gardener.js";
import { mapSkillImprovementVerdict } from "../src/supabase/repositories/skills.js";
import { InMemoryHubStore } from "../src/store.js";
import type { HubDataset, SkillCandidate, SkillImprovementRecommendation, SkillImprovementVerdict } from "../src/types.js";

const now = "2026-06-11T05:00:00.000Z";

function activeSkill(dataset: HubDataset): SkillCandidate {
  const skill = dataset.skills.find((item) => item.status === "active" && item.workspaceId === "ws_demo" && item.projectId === "proj_serai");
  if (!skill) throw new Error("demo dataset missing active project skill");
  return skill;
}

function improvement(skill: SkillCandidate, overrides: Partial<SkillImprovementRecommendation> = {}): SkillImprovementRecommendation {
  return {
    id: "skill_improve_verdict",
    workspaceId: skill.workspaceId,
    projectId: skill.projectId,
    scope: skill.scope,
    skillId: skill.id,
    skillName: skill.name,
    sources: [{ kind: "curation", detail: "near-duplicate of umbrella skill", evidence: "umbrella" }],
    verdict: null,
    status: "open",
    createdAt: now,
    updatedAt: now,
    ...overrides
  };
}

// ---------------------------------------------------------------------------
// F-SKILL-IMPROVEMENT-VERDICT-CONTRACT-WEAK-001 — camelCase key is load-bearing.
// ---------------------------------------------------------------------------
describe("mapSkillImprovementVerdict pins the exact camelCase decidedAt key", () => {
  it("reads back a well-formed camelCase verdict", () => {
    expect(mapSkillImprovementVerdict({ kind: "deprecate", reason: "superseded", decidedAt: "2026-07-03T00:00:00.000Z" }))
      .toEqual({ kind: "deprecate", reason: "superseded", decidedAt: "2026-07-03T00:00:00.000Z" });
  });

  it("rejects a lowercase `decidedat` typo (missing the required camelCase field) as null", () => {
    // The DB CHECK + this mapper both require the camelCase key; a lowercase JSON-key typo
    // must NOT resolve a verdict object (it would otherwise read a bogus half-verdict).
    expect(mapSkillImprovementVerdict({ kind: "keep", reason: "r", decidedat: "2026-07-03T00:00:00.000Z" }))
      .toBeNull();
  });

  it("rejects a verdict missing reason or decidedAt entirely", () => {
    expect(mapSkillImprovementVerdict({ kind: "keep" })).toBeNull();
    expect(mapSkillImprovementVerdict({ kind: "keep", reason: "r" })).toBeNull();
    expect(mapSkillImprovementVerdict({ kind: "bogus", reason: "r", decidedAt: "t" })).toBeNull();
    expect(mapSkillImprovementVerdict(null)).toBeNull();
  });

  it("treats decidedAt as a string timestamp (not a validated ISO), matching the DB CHECK", () => {
    // The doc contract is deliberately "string timestamp"; the mapper stays tolerant so it
    // agrees with the CHECK's jsonb_typeof(...) = 'string'. A non-ISO string still maps.
    expect(mapSkillImprovementVerdict({ kind: "keep", reason: "r", decidedAt: "not-an-iso-string" }))
      .toEqual({ kind: "keep", reason: "r", decidedAt: "not-an-iso-string" });
  });
});

// ---------------------------------------------------------------------------
// F-SKILL-IMPROVEMENT-DISMISS-PRESERVES-REJECTED-VERDICT-001 (INTENTIONAL behavior).
// ---------------------------------------------------------------------------
describe("dismissal verdict handling (intentional preserve)", () => {
  it("preserves a decisive `deprecate` verdict when the recommendation is dismissed", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const skill = activeSkill(store.snapshot());
    const priorVerdict: SkillImprovementVerdict = {
      kind: "deprecate",
      reason: "curation deprecated the skill",
      decidedAt: "2026-07-01T00:00:00.000Z"
    };
    store.appendSkillImprovement(improvement(skill, { verdict: priorVerdict }));

    const dismissed = resolveSkillImprovementOnStore(store, {
      id: "skill_improve_verdict",
      resolution: "dismissed",
      actorId: "agent_codex",
      reason: "not pursuing the split right now",
      now
    });

    expect(dismissed.status).toBe("dismissed");
    // Intentional: the decisive curation verdict stands; it is NOT downgraded to `keep`.
    expect(dismissed.verdict).toEqual(priorVerdict);
  });

  it("records a `keep` verdict when dismissing a recommendation that had none", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const skill = activeSkill(store.snapshot());
    store.appendSkillImprovement(improvement(skill, { verdict: null }));

    const dismissed = resolveSkillImprovementOnStore(store, {
      id: "skill_improve_verdict",
      resolution: "dismissed",
      actorId: "agent_codex",
      reason: "false positive",
      now
    });

    expect(dismissed.verdict).toEqual({ kind: "keep", reason: "dismissed: false positive", decidedAt: now });
  });
});
