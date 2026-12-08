import { describe, expect, it } from "vitest";
import { approveSkillCandidate, createSkillCandidate, slugifySkillName } from "../src/skills.js";
import { reservedSkillVerbNames } from "../src/skill-save.js";
import { checkRecommendationRevision, advanceRecommendationRevision } from "../src/skill-forge/index.js";
import { hasRecentSkillReadEvidence, projectSkillAttentionRecords, skillViewEvidence } from "../src/skill-forge/usage.js";
import { buildContextBundle } from "../src/context.js";
import { createDemoDataset } from "../src/fixtures.js";
import {
  SkillDescriptionBudgetError,
  SKILL_DESCRIPTION_HARD_CAP_CHARACTERS,
  SKILL_DESCRIPTION_SOFT_BUDGET_CHARACTERS
} from "../src/skill-forge/validation.js";
import { reservedSkillSlugRefusal, reservedSkillVerbSlugOfName } from "../src/skills-merge.js";
import { planSkillBodyRollback } from "../src/skill-body-rollback.js";
import { skillBodyBaselineNeeded, skillBodyVersionsFromDataset } from "../src/skill-body-versions.js";
import { skillContentDigest } from "../src/skill-sync/content-digest.js";
import { stampSkillProvenance } from "../src/skill-sync/provenance.js";
import { InMemoryHubStore } from "../src/store.js";
import type { HubDataset, SkillCandidate, SkillForgeCluster, SkillSyncState, SkillUsageRecord } from "../src/types.js";

const SOFT = SKILL_DESCRIPTION_SOFT_BUDGET_CHARACTERS;
const HARD = SKILL_DESCRIPTION_HARD_CAP_CHARACTERS;

const workspaceId = "ws_demo";
const projectId = "proj_serai";
const actorId = "agent_codex";
const now = "2026-06-11T01:20:00.000Z";

function activeSkill(id: string, name: string, body: string, receipts: string[] = []): SkillCandidate {
  return createSkillCandidate({
    id,
    workspaceId,
    projectId,
    actorId,
    name,
    description: `${name} description`,
    triggerReason: `${name} trigger`,
    status: "active",
    origin: "agent",
    sourceReceiptIds: receipts,
    draftContent: body,
    evidence: { sourceReceiptIds: receipts }
  });
}

function usage(skill: SkillCandidate, overrides: Partial<SkillUsageRecord>): SkillUsageRecord {
  return {
    id: `usage_${skill.id}`,
    workspaceId,
    projectId,
    scope: "project",
    skillId: skill.id,
    name: skill.name,
    origin: skill.origin,
    lifecycleState: "active",
    agentCreated: true,
    pinned: false,
    viewCount: 0,
    useCount: 0,
    patchCount: 0,
    outcomes: { helped: 0, neutral: 0, misled: 0, stale: 0 },
    createdAt: "2026-06-10T00:00:00.000Z",
    updatedAt: "2026-06-10T00:00:00.000Z",
    ...overrides
  };
}

function syncState(id: string, skill: SkillCandidate): SkillSyncState {
  return {
    id,
    workspaceId,
    projectId,
    scope: "project",
    surface: "codex",
    rootPath: `/tmp/${id}`,
    slug: skill.name,
    contentSha: `sha_${id}`,
    hubSkillId: skill.id,
    hubRevision: 3,
    lastSyncedAt: "2026-06-10T00:00:00.000Z",
    status: "synced",
    createdAt: "2026-06-10T00:00:00.000Z",
    updatedAt: "2026-06-10T00:00:00.000Z"
  };
}

describe("mergeSkills", () => {
  it("does not echo caller-controlled target ids from missing or archived refusals", () => {
    const dataset = createDemoDataset();
    const archivedId = "skill_archived_private_boundary";
    const validId = "skill_valid_boundary_peer";
    dataset.skills = [
      activeSkill(archivedId, "archived target", "# Archived\n\nOld body"),
      activeSkill(validId, "valid target", "# Valid\n\nCurrent body")
    ];
    dataset.skills[0]!.status = "archived";
    const store = new InMemoryHubStore(dataset);
    const merge = (targetIds: string[]) => store.mergeSkills({
      workspaceId, projectId, actorId, targetIds,
      mergedName: "safe merge", mergedDescription: "Safe merged procedure.",
      mergedBody: "# Safe merge\n\nUse the reviewed path.", now
    });

    expect(() => merge(["skill_missing_private_boundary", validId])).toThrow(/^A merge target was not found in this scope\.$/);
    expect(() => merge([archivedId, validId])).toThrow(/^An archived skill cannot be merged\.$/);
    for (const id of ["skill_missing_private_boundary", archivedId]) {
      try { merge([id, validId]); } catch (error) { expect((error as Error).message).not.toContain(id); }
    }
  });

  it("creates a staged merged skill and sweeps source, duplicate, usage, sync, receipt, and version invariants", () => {
    const dataset = createDemoDataset();
    dataset.skills = [];
    dataset.skillUsage = [];
    dataset.skillSyncStates = [];
    const alpha = activeSkill("skill_alpha", "alpha deploy", "# Alpha\n\nFirst body", ["receipt_a", "receipt_b"]);
    const beta = activeSkill("skill_beta", "beta deploy", "# Beta\n\nSecond body", ["receipt_b", "receipt_c"]);
    const duplicate = activeSkill("skill_duplicate", "dup deploy", "# Dup\n\nVariant body");
    duplicate.duplicateOf = alpha.id;
    dataset.skills.push(alpha, beta, duplicate);
    dataset.skillUsage.push(
      usage(alpha, {
        viewCount: 2,
        useCount: 3,
        patchCount: 1,
        outcomes: { helped: 1, neutral: 2, misled: 0, stale: 1 },
        lastUsedAt: "2026-06-10T02:00:00.000Z"
      }),
      usage(beta, {
        viewCount: 5,
        useCount: 7,
        patchCount: 2,
        outcomes: { helped: 4, neutral: 0, misled: 1, stale: 0 },
        lastUsedAt: "2026-06-10T03:00:00.000Z"
      })
    );
    dataset.skillSyncStates.push(syncState("sync_alpha", alpha), syncState("sync_beta", beta));

    const store = new InMemoryHubStore(dataset);
    const result = store.mergeSkills({
      workspaceId,
      projectId,
      actorId,
      targetIds: [alpha.id, beta.id],
      mergedName: "merged deploy",
      mergedDescription: "Merged deployment runbook.",
      mergedBody: "# Merged deploy\n\nUse the combined verified path.",
      sourceReceiptIds: ["receipt_extra"],
      now
    });

    expect(result.candidate.status).toBe("candidate");
    expect(result.candidate.origin).toBe("agent");
    expect(result.candidate.duplicateOf).toBeUndefined();
    expect(result.candidate.evidence?.mergedFrom).toEqual([alpha.id, beta.id]);
    expect(result.candidate.evidence?.autonomousPromotionGate).toMatchObject({ allowed: false, mode: "off" });
    expect(result.candidate.sourceReceiptIds).toEqual(["receipt_a", "receipt_b", "receipt_c", "receipt_extra"]);
    expect(result.policy.activation).toBe("manual-review");
    expect(result.policy.mergedSkillStatus).toBe("candidate");
    expect(approveSkillCandidate(result.candidate, { now }).updated.status).toBe("active");

    const snapshot = store.snapshot();
    expect(snapshot.skills.find((skill) => skill.id === alpha.id)?.status).toBe("deprecated");
    expect(snapshot.skills.find((skill) => skill.id === beta.id)?.status).toBe("deprecated");
    expect(snapshot.skills.find((skill) => skill.id === alpha.id)?.draftManifest?.lineage).toMatchObject({
      action: "merged",
      targetSkillId: result.candidate.id
    });
    expect(snapshot.skills.find((skill) => skill.id === duplicate.id)?.duplicateOf).toBe(result.candidate.id);

    const mergedUsage = snapshot.skillUsage.find((record) => record.skillId === result.candidate.id);
    expect(mergedUsage).toMatchObject({
      viewCount: 7,
      useCount: 10,
      patchCount: 3,
      outcomes: { helped: 5, neutral: 2, misled: 1, stale: 1 },
      lastUsedAt: "2026-06-10T03:00:00.000Z"
    });
    expect(snapshot.skillSyncStates.map((state) => state.hubSkillId)).toEqual([result.candidate.id, result.candidate.id]);
    expect(snapshot.skillSyncStates.every((state) => state.status === "hub-changed")).toBe(true);
    expect(result.receipt.toolName).toBe("hub_merge_skills");
    expect(result.versions.map((version) => version.resourceId).sort()).toEqual([alpha.id, beta.id, duplicate.id].sort());

    const bundle = buildContextBundle(snapshot, { workspaceId, projectId, surface: "codex", limit: 50 });
    const bundleIds = bundle.skills.map((skill) => skill.id);
    expect(bundle.skills.find((skill) => skill.id === result.candidate.id)?.status).toBe("candidate");
    expect(bundleIds).not.toContain(alpha.id);
    expect(bundleIds).not.toContain(beta.id);
  });

  it("rejects empty or verbatim merged bodies before mutating", () => {
    const dataset = createDemoDataset();
    dataset.skills = [];
    const alpha = activeSkill("skill_alpha", "alpha deploy", "# Alpha\n\nFirst body");
    const beta = activeSkill("skill_beta", "beta deploy", "# Beta\n\nSecond body");
    dataset.skills.push(alpha, beta);
    const store = new InMemoryHubStore(dataset);

    expect(() => store.mergeSkills({
      workspaceId,
      projectId,
      actorId,
      targetIds: [alpha.id, beta.id],
      mergedName: "bad",
      mergedDescription: "bad",
      mergedBody: "   "
    })).toThrow(/requires agent-authored mergedBody/);

    expect(() => store.mergeSkills({
      workspaceId,
      projectId,
      actorId,
      targetIds: [alpha.id, beta.id],
      mergedName: "bad",
      mergedDescription: "bad",
      mergedBody: "# Alpha\n\nFirst body"
    })).toThrow(/must not equal any source skill body verbatim/);
    expect(store.snapshot().skills.every((skill) => skill.status === "active")).toBe(true);
  });

  it("returns stale_recommendation with the fresh row and prevents a second candidate in a two-agent sequence", () => {
    const dataset = createDemoDataset();
    dataset.skills = [];
    dataset.skillForgeClusters = [];
    const cluster: SkillForgeCluster = {
      id: "rec_merge",
      workspaceId,
      projectId,
      scope: "project",
      revision: 0,
      workflowFingerprint: "fp",
      observationIds: [],
      observationCount: 2,
      sessionCount: 2,
      actorIds: [actorId],
      signalKinds: ["tool-sequence"],
      recommendedAction: "create-umbrella-skill",
      confidence: 0.9,
      createdAt: now,
      updatedAt: now,
      metadata: {}
    };
    const store = new InMemoryHubStore(dataset);
    store.appendSkillForgeCluster(cluster);

    function actWithExpectedZero() {
      const checked = checkRecommendationRevision(store.snapshot(), {
        workspaceId,
        projectId,
        recommendationId: cluster.id,
        expectedRevision: 0
      });
      if (checked.status === "stale_recommendation") return checked;
      const result = store.addAgentSkill({
        dataset: store.snapshot(),
        workspaceId,
        projectId,
        actorId,
        name: "race skill",
        description: "race skill",
        triggerReason: "race skill",
        draftContent: "# Race\n\nBody"
      });
      if (result.resource) {
        advanceRecommendationRevision(store, {
          workspaceId,
          projectId,
          actorId,
          recommendationId: cluster.id,
          expectedRevision: 0,
          action: "hub_propose_skill",
          targetId: result.resource.id,
          now
        });
      }
      return result;
    }

    const first = actWithExpectedZero();
    expect(first.status).toBe("created");
    const second = actWithExpectedZero();
    expect(second.status).toBe("stale_recommendation");
    if (second.status !== "stale_recommendation") throw new Error("expected stale recommendation");
    expect(second.recommendation.revision).toBe(1);
    expect(store.snapshot().skills).toHaveLength(1);
  });

  it("guards active same-slug skill creation at write time", () => {
    const dataset = createDemoDataset();
    dataset.skills = [activeSkill("skill_existing", "Release Verify", "# Release\n\nExisting body")];
    const store = new InMemoryHubStore(dataset);

    const result = store.addAgentSkill({
      dataset: store.snapshot(),
      workspaceId,
      projectId,
      actorId,
      name: "release verify",
      description: "A colliding active slug.",
      triggerReason: "Same slug race.",
      draftContent: "# New\n\nBody",
      acknowledgedSimilarSkillIds: ["skill_existing"],
      dedupDecision: "create-new"
    });

    expect(result.status).toBe("must_read_similar");
    expect(result.resource).toBeUndefined();
    expect(result.similar?.[0]?.skillId).toBe("skill_existing");
    expect(store.snapshot().skills).toHaveLength(1);
  });
});

// `mergedDescription` is the second description-writing seam (after recordSkillContribution).
// The merged row is model-authored right now, so the NEW-description tier always applies: over
// the soft budget warns and still writes, over the hard cap refuses the merge outright.
describe("mergeSkills — description budget", () => {
  function descriptionWithLength(length: number): string {
    const value = "a ".repeat(Math.ceil(length / 2)).slice(0, length);
    return value.endsWith(" ") ? `${value.slice(0, -1)}a` : value;
  }

  function mergeFixture(sourceDescription?: string): { store: InMemoryHubStore; dataset: HubDataset; targetIds: string[] } {
    const dataset = createDemoDataset();
    dataset.skills = [];
    dataset.skillUsage = [];
    dataset.skillSyncStates = [];
    const alpha = activeSkill("skill_alpha", "alpha deploy", "# Alpha\n\nFirst body");
    const beta = activeSkill("skill_beta", "beta deploy", "# Beta\n\nSecond body");
    if (sourceDescription !== undefined) {
      alpha.description = sourceDescription;
      beta.description = sourceDescription;
    }
    dataset.skills.push(alpha, beta);
    return { store: new InMemoryHubStore(dataset, { clone: false }), dataset, targetIds: [alpha.id, beta.id] };
  }

  function merge(store: InMemoryHubStore, targetIds: string[], mergedDescription: string) {
    return store.mergeSkills({
      workspaceId,
      projectId,
      actorId,
      targetIds,
      mergedName: "merged deploy",
      mergedDescription,
      mergedBody: "# Merged deploy\n\nUse the combined verified path.",
      now
    });
  }

  it("refuses a merged description past the hard cap and leaves no receipt, version, or candidate behind", () => {
    const { store, dataset, targetIds } = mergeFixture();
    const receiptsBefore = dataset.receipts.length;
    const versionsBefore = dataset.resourceVersions.length;

    expect(() => merge(store, targetIds, descriptionWithLength(HARD + 1))).toThrow(SkillDescriptionBudgetError);
    expect(() => merge(store, targetIds, descriptionWithLength(HARD + 1))).toThrow(
      new RegExp(`Skill description exceeds the ${HARD}-character hard cap \\(${HARD + 1}\\)\\.`)
    );

    expect(dataset.receipts).toHaveLength(receiptsBefore);
    expect(dataset.resourceVersions).toHaveLength(versionsBefore);
    expect(dataset.skills).toHaveLength(2);
    expect(dataset.skills.every((skill) => skill.status === "active")).toBe(true);
  });

  it("carries the evaluation on the thrown error so a caller can report the overrun", () => {
    const { store, targetIds } = mergeFixture();

    try {
      merge(store, targetIds, descriptionWithLength(HARD + 25));
      throw new Error("expected mergeSkills to reject the over-cap description");
    } catch (error) {
      expect(error).toBeInstanceOf(SkillDescriptionBudgetError);
      const budgetError = error as SkillDescriptionBudgetError;
      expect(budgetError.code).toBe("skill_description_budget_exceeded");
      expect(budgetError.evaluation).toMatchObject({
        status: "reject",
        characters: HARD + 25,
        softBudgetCharacters: SOFT,
        hardCapCharacters: HARD,
        grandfathered: false
      });
    }
  });

  it("merges with a warning when the description sits between the soft budget and the hard cap", () => {
    const { store, targetIds } = mergeFixture();

    const result = merge(store, targetIds, descriptionWithLength(SOFT + 1));

    expect(result.candidate.description).toBe(descriptionWithLength(SOFT + 1));
    expect(result.descriptionBudget).toMatchObject({
      status: "warn",
      characters: SOFT + 1,
      softBudgetCharacters: SOFT,
      hardCapCharacters: HARD,
      grandfathered: false
    });
    expect(result.descriptionBudget.warning).toMatch(new RegExp(`exceeds the ${SOFT}-character soft budget`));
    expect(result.descriptionBudget.error).toBeUndefined();
    expect(result.receipt.metadata).toMatchObject({ descriptionBudget: { status: "warn", characters: SOFT + 1 } });
    expect(store.snapshot().skills.find((skill) => skill.id === result.candidate.id)).toBeDefined();
  });

  it.each([
    ["exactly at the soft budget", 0],
    ["one under the soft budget", -1]
  ])("merges silently with a description %s", (_label, offset) => {
    const { store, targetIds } = mergeFixture();

    const result = merge(store, targetIds, descriptionWithLength(SOFT + offset));

    expect(result.descriptionBudget).toMatchObject({ status: "ok", characters: SOFT + offset });
    expect(result.descriptionBudget.warning).toBeUndefined();
    expect(result.receipt.metadata?.descriptionBudget).toBeUndefined();
  });

  it("accepts a merged description sitting exactly on the hard cap", () => {
    const { store, targetIds } = mergeFixture();

    const result = merge(store, targetIds, descriptionWithLength(HARD));

    expect(result.descriptionBudget).toMatchObject({ status: "warn", characters: HARD });
    expect(result.candidate.status).toBe("candidate");
  });

  // The grandfathering boundary for this seam: grandfathering exists so legacy rows an author
  // did not write are not punished, and it only ever comes from a store-resolved PREVIOUS
  // description. A merge mints a new umbrella row, so there is no previous — over-cap source
  // descriptions must not launder an over-cap merged description past the budget.
  it("does not grandfather a merged description from over-cap source descriptions", () => {
    const overCapSource = descriptionWithLength(HARD + 200);
    const { store, dataset, targetIds } = mergeFixture(overCapSource);
    expect(dataset.skills.every((skill) => skill.description === overCapSource)).toBe(true);

    expect(() => merge(store, targetIds, descriptionWithLength(HARD + 1))).toThrow(SkillDescriptionBudgetError);

    // A shorter-than-every-source description is still refused: length relative to the sources
    // is irrelevant, because a merge is authorship, not an update of any one source row.
    expect(() => merge(store, targetIds, descriptionWithLength(HARD + 100))).toThrow(SkillDescriptionBudgetError);

    // Only fitting the cap on its own merits lands the merge, and it is never marked grandfathered.
    const result = merge(store, targetIds, descriptionWithLength(HARD));
    expect(result.descriptionBudget.grandfathered).toBe(false);
    expect(result.descriptionBudget).not.toHaveProperty("previousCharacters");
  });
});

// F2 regression. `mergeSkills` used to `throw new Error(...)` when the merged body cleared the
// 5,000-token budget. Merging is precisely the operation that produces long bodies — twelve shipped
// serai-* skills sit at 2,000-2,800 tokens, so merging almost any two of them exceeds it — which
// turned `hub skill-merge` into a verb that threw on its most ordinary input. A merged body is
// derived from skills the hub already accepted, so size is reported, never refused.
describe("mergeSkills body budget", () => {
  function twoSkillDataset(): HubDataset {
    const dataset = createDemoDataset();
    dataset.skills = [];
    dataset.skillUsage = [];
    dataset.skillSyncStates = [];
    dataset.skills.push(
      activeSkill("skill_alpha", "alpha runbook", "# Alpha\n\nFirst body"),
      activeSkill("skill_beta", "beta runbook", "# Beta\n\nSecond body")
    );
    return dataset;
  }

  // 4 bytes per repeat, so N repeats is ~N tokens. Newlines keep the base64-blob trust scan quiet.
  function bodyWithTokens(tokens: number): string {
    return "abc\n".repeat(tokens);
  }

  it("lands a merge whose combined body exceeds the reject budget, reporting it as a warn", () => {
    const store = new InMemoryHubStore(twoSkillDataset());
    const result = store.mergeSkills({
      workspaceId,
      projectId,
      actorId,
      targetIds: ["skill_alpha", "skill_beta"],
      mergedName: "merged runbook",
      mergedDescription: "Merged runbook.",
      mergedBody: bodyWithTokens(5_200),
      now
    });

    expect(result.candidate.id).toBeDefined();
    expect(result.bodyBudget.status).toBe("reject");
    expect(result.bodyBudget.tokens).toBe(5_200);
    const sizeFinding = result.findings.find((finding) => finding.kind === "size-limit");
    expect(sizeFinding?.severity).toBe("warn");
    expect(sizeFinding?.detail).toMatch(/merged body is ~5200 tokens/);
  });

  it("reports no size finding for a merged body inside the budget", () => {
    const store = new InMemoryHubStore(twoSkillDataset());
    const result = store.mergeSkills({
      workspaceId,
      projectId,
      actorId,
      targetIds: ["skill_alpha", "skill_beta"],
      mergedName: "merged runbook",
      mergedDescription: "Merged runbook.",
      mergedBody: "# Merged\n\nShort combined body.",
      now
    });

    expect(result.bodyBudget.status).toBe("ok");
    expect(result.findings).toEqual([]);
  });

  it("still refuses a merged body carrying a secret, however long", () => {
    const store = new InMemoryHubStore(twoSkillDataset());
    expect(() => store.mergeSkills({
      workspaceId,
      projectId,
      actorId,
      targetIds: ["skill_alpha", "skill_beta"],
      mergedName: "merged runbook",
      mergedDescription: "Merged runbook.",
      mergedBody: `${bodyWithTokens(5_200)}\nexport TOKEN=sk-FAKE_TEST_TOKEN_xxxxxxxxxxxxxxxxxxxxx\n`,
      now
    })).toThrow(/secret or credential/);
  });
});

// B-USAGE-VIEW-MERGE: attention counts views only from `skillViewEvidence` markers, so a merge that
// dropped them reset the merged skill's read history. The markers now ride along, tagged with the
// skill each read happened on, and the D5 forced-read gate still demands a read of the merged body.
describe("mergeSkills — read history", () => {
  const HOUR_MS = 60 * 60 * 1000;

  function seededStore(): InMemoryHubStore {
    const dataset = createDemoDataset();
    dataset.skills = [];
    dataset.skillUsage = [];
    dataset.skillSyncStates = [];
    const alpha = activeSkill("skill_alpha", "alpha deploy", "# Alpha\n\nFirst body");
    const beta = activeSkill("skill_beta", "beta deploy", "# Beta\n\nSecond body");
    const gamma = activeSkill("skill_gamma", "gamma deploy", "# Gamma\n\nThird body");
    dataset.skills.push(alpha, beta, gamma);
    dataset.skillUsage.push(
      usage(alpha, {
        viewCount: 1,
        metadata: { skillViewEvidence: [{ actorId, viewedAt: "2026-06-11T01:00:00.000Z", sessionId: "sess_read" }] }
      }),
      usage(beta, {
        viewCount: 1,
        metadata: { skillViewEvidence: [{ actorId: "agent_readonly", viewedAt: "2026-06-11T01:05:00.000Z" }] }
      }),
      usage(gamma, {
        viewCount: 1,
        metadata: { skillViewEvidence: [{ actorId: "agent_readonly", viewedAt: "2026-06-11T01:10:00.000Z" }] }
      })
    );
    return new InMemoryHubStore(dataset);
  }

  function merge(store: InMemoryHubStore, targetIds: string[], mergedName: string) {
    return store.mergeSkills({
      workspaceId,
      projectId,
      actorId,
      targetIds,
      mergedName,
      mergedDescription: `${mergedName} runbook.`,
      mergedBody: `# ${mergedName}\n\nCombined verified path.`,
      now
    });
  }

  function markersOf(store: InMemoryHubStore, skillId: string): Array<[string, string | undefined]> {
    const row = store.snapshot().skillUsage.find((record) => record.skillId === skillId);
    return skillViewEvidence(row!).map((entry) => [entry.actorId, entry.inheritedFromSkillId]);
  }

  it("carries the sources' read markers onto the merged row and keeps its attention views", () => {
    const store = seededStore();
    const merged = merge(store, ["skill_alpha", "skill_beta"], "merged deploy");

    expect(markersOf(store, merged.candidate.id)).toEqual([
      [actorId, "skill_alpha"],
      ["agent_readonly", "skill_beta"]
    ]);
    const mergedRow = store.snapshot().skillUsage.find((record) => record.skillId === merged.candidate.id)!;
    expect(projectSkillAttentionRecords({ usage: [mergedRow] })).toEqual([
      { skillId: merged.candidate.id, kind: "view", at: "2026-06-11T01:00:00.000Z" },
      { skillId: merged.candidate.id, kind: "view", at: "2026-06-11T01:05:00.000Z" }
    ]);
  });

  it("does not let a read of a source satisfy the forced-read gate for the merged skill", () => {
    const store = seededStore();
    const merged = merge(store, ["skill_alpha", "skill_beta"], "merged deploy");
    const gate = {
      dataset: store.snapshot(),
      workspaceId,
      projectId,
      actorId,
      sessionId: "sess_read",
      windowMs: 24 * HOUR_MS,
      now
    };

    expect(hasRecentSkillReadEvidence({ ...gate, skillId: merged.candidate.id })).toBe(false);
    // The source's own row is untouched: the read still counts for the skill that was read.
    expect(hasRecentSkillReadEvidence({ ...gate, skillId: "skill_alpha" })).toBe(true);
  });

  it("counts every read exactly once through chained and overlapping merges", () => {
    const store = seededStore();
    const first = merge(store, ["skill_alpha", "skill_beta"], "merged deploy");

    const chained = merge(store, [first.candidate.id, "skill_gamma"], "chained deploy");
    expect(markersOf(store, chained.candidate.id)).toEqual([
      [actorId, "skill_alpha"],
      ["agent_readonly", "skill_beta"],
      ["agent_readonly", "skill_gamma"]
    ]);

    // alpha is deprecated (not archived) after the first merge, so it can be merged again with the
    // row that already carries its reads; those reads must not be counted twice.
    const overlapping = merge(store, ["skill_alpha", first.candidate.id], "overlap deploy");
    expect(markersOf(store, overlapping.candidate.id)).toEqual([
      [actorId, "skill_alpha"],
      ["agent_readonly", "skill_beta"]
    ]);
  });

  function countedStore(): InMemoryHubStore {
    const store = seededStore();
    for (const [skillId, viewCount, useCount] of [
      ["skill_alpha", 3, 2], ["skill_beta", 5, 7], ["skill_gamma", 11, 13]
    ] as const) {
      const row = store.snapshot().skillUsage.find((record) => record.skillId === skillId)!;
      store.appendSkillUsage({ ...row, viewCount, useCount });
    }
    return store;
  }

  it.each([false, true])("does not recount deprecated source counters (source first: %s)", (sourceFirst) => {
    const store = countedStore();
    const first = merge(store, ["skill_alpha", "skill_beta"], "first counts");
    expect(first.usage).toMatchObject({ viewCount: 8, useCount: 9 });
    const ids = ["skill_alpha", first.candidate.id];
    const repeated = merge(store, sourceFirst ? ids : ids.reverse(), "repeated counts");
    expect(repeated.usage).toMatchObject({ viewCount: 8, useCount: 9 });
    expect(store.snapshot().skillUsage.find((row) => row.skillId === "skill_alpha")).toMatchObject({ viewCount: 3, useCount: 2 });
  });

  it("does not recount a deprecated source from a legacy merge without counter snapshots", () => {
    const store = countedStore();
    const first = merge(store, ["skill_alpha", "skill_beta"], "legacy counts");
    const metadata = { ...first.usage.metadata };
    delete metadata.skillUsageCounterSources;
    store.appendSkillUsage({ ...first.usage, metadata });
    const repeated = merge(store, ["skill_alpha", first.candidate.id], "repeated legacy counts");
    expect(repeated.usage).toMatchObject({ viewCount: 8, useCount: 9 });
    const again = merge(store, [repeated.candidate.id, "skill_alpha"], "again legacy counts");
    expect(again.usage).toMatchObject({ viewCount: 8, useCount: 9 });
  });

  it("keeps counters once through chained and partially overlapping merges", () => {
    const store = countedStore();
    const first = merge(store, ["skill_alpha", "skill_beta"], "first counts");
    const other = merge(store, ["skill_alpha", "skill_gamma"], "other counts");
    const overlap = merge(store, [first.candidate.id, other.candidate.id], "overlap counts");
    expect(overlap.usage).toMatchObject({ viewCount: 19, useCount: 22 });
    const repeated = merge(store, [overlap.candidate.id, "skill_alpha"], "chained counts");
    expect(repeated.usage).toMatchObject({ viewCount: 19, useCount: 22 });
  });

  it("retains new use and view increments on both the source and the merged body", () => {
    const store = countedStore();
    const first = merge(store, ["skill_alpha", "skill_beta"], "first counts");
    const alpha = store.snapshot().skillUsage.find((row) => row.skillId === "skill_alpha")!;
    store.appendSkillUsage({ ...alpha, viewCount: alpha.viewCount + 1, useCount: alpha.useCount + 2 });
    store.appendSkillUsage({ ...first.usage, viewCount: first.usage.viewCount + 4, useCount: first.usage.useCount + 5 });
    const repeated = merge(store, ["skill_alpha", first.candidate.id], "fresh counts");
    expect(repeated.usage).toMatchObject({ viewCount: 13, useCount: 16 });
    const again = merge(store, [repeated.candidate.id, first.candidate.id], "again counts");
    expect(again.usage).toMatchObject({ viewCount: 13, useCount: 16 });
  });

  it("adds no marker key when no source was ever read", () => {
    const store = new InMemoryHubStore((() => {
      const dataset = createDemoDataset();
      dataset.skills = [];
      dataset.skillUsage = [];
      dataset.skillSyncStates = [];
      const alpha = activeSkill("skill_alpha", "alpha deploy", "# Alpha\n\nFirst body");
      const beta = activeSkill("skill_beta", "beta deploy", "# Beta\n\nSecond body");
      dataset.skills.push(alpha, beta);
      dataset.skillUsage.push(usage(alpha, { viewCount: 3 }), usage(beta, {}));
      return dataset;
    })());
    const merged = merge(store, ["skill_alpha", "skill_beta"], "merged deploy");
    const mergedRow = store.snapshot().skillUsage.find((record) => record.skillId === merged.candidate.id)!;

    expect(mergedRow.viewCount).toBe(3);
    expect(mergedRow.metadata).not.toHaveProperty("skillViewEvidence");
    expect(mergedRow.metadata).toMatchObject({ provenance: "mergeSkills", mergedFrom: ["skill_alpha", "skill_beta"] });
  });
});

// rev-skill A-5: `hub.merge_skills` minted a candidate whose slug a `hub skill` sub-verb owns.
describe("mergeSkills — reserved slug", () => {
  function reservedFixture(): { store: InMemoryHubStore; dataset: HubDataset; targetIds: string[] } {
    const dataset = createDemoDataset();
    dataset.skills = [];
    dataset.skillUsage = [];
    dataset.skillSyncStates = [];
    const alpha = activeSkill("skill_alpha", "alpha deploy", "# Alpha\n\nFirst body");
    const beta = activeSkill("skill_beta", "beta deploy", "# Beta\n\nSecond body");
    dataset.skills.push(alpha, beta);
    dataset.skillUsage.push(usage(alpha, { useCount: 2 }), usage(beta, { useCount: 3 }));
    dataset.skillSyncStates.push(syncState("sync_alpha", alpha), syncState("sync_beta", beta));
    return { store: new InMemoryHubStore(dataset, { clone: false }), dataset, targetIds: [alpha.id, beta.id] };
  }

  function mergeAs(store: InMemoryHubStore, targetIds: string[], mergedName: string, actor = actorId) {
    return store.mergeSkills({
      workspaceId,
      projectId,
      actorId: actor,
      targetIds,
      mergedName,
      mergedDescription: "Merged deployment runbook.",
      mergedBody: "# Merged deploy\n\nUse the combined verified path.",
      now
    });
  }

  function reservedSentence(slug: string): string {
    return `"${slug}" is a reserved skill sub-verb (${reservedSkillVerbNames.join(", ")}); a skill cannot claim that slug.`;
  }

  function expectNothingWritten(dataset: HubDataset, before: string): void {
    expect(JSON.stringify({
      skills: dataset.skills,
      receipts: dataset.receipts,
      resourceVersions: dataset.resourceVersions,
      skillUsage: dataset.skillUsage,
      skillSyncStates: dataset.skillSyncStates,
      forgeActionEvents: dataset.forgeActionEvents
    })).toBe(before);
  }

  function writeState(dataset: HubDataset): string {
    return JSON.stringify({
      skills: dataset.skills,
      receipts: dataset.receipts,
      resourceVersions: dataset.resourceVersions,
      skillUsage: dataset.skillUsage,
      skillSyncStates: dataset.skillSyncStates,
      forgeActionEvents: dataset.forgeActionEvents
    });
  }

  it.each([...reservedSkillVerbNames])("refuses the merged name %s and writes nothing", (reserved) => {
    const { store, dataset, targetIds } = reservedFixture();
    const before = writeState(dataset);

    expect(() => mergeAs(store, targetIds, reserved)).toThrow(reservedSentence(reserved));

    expectNothingWritten(dataset, before);
    expect(dataset.skills.map((skill) => skill.status)).toEqual(["active", "active"]);
    expect(dataset.skills.some((skill) => slugifySkillName(skill.name) === reserved)).toBe(false);
  });

  it.each([
    ["upper case", "SAVE", "save"],
    ["surrounding whitespace", "  find  ", "find"],
    ["mixed case with punctuation", "--Sync!!", "sync"],
    ["tab and newline padding", "\tGet\n", "get"],
    ["trailing separator", "doctor_", "doctor"]
  ])("refuses a %s variant that slugs to a reserved name", (_label, mergedName, slug) => {
    const { store, dataset, targetIds } = reservedFixture();
    const before = writeState(dataset);

    expect(() => mergeAs(store, targetIds, mergedName)).toThrow(reservedSentence(slug));

    expectNothingWritten(dataset, before);
  });

  // DO-3222. `slugifySkillName` turns a character a renderer does not show into a separator, so
  // these names slug to `sa-ve`, `fi-nd`, ... and used to be stored reading as the sub-verb.
  it.each([
    ["zero-width space", `sa${String.fromCodePoint(0x200b)}ve`, "save"],
    ["zero-width non-joiner, upper case", `FI${String.fromCodePoint(0x200c)}ND`, "find"],
    ["right-to-left override", `${String.fromCodePoint(0x202e)}for${String.fromCodePoint(0x202e)}ge`, "forge"],
    ["soft hyphen", `roll${String.fromCodePoint(0xad)}back`, "rollback"],
    ["byte order mark", `l${String.fromCodePoint(0xfeff)}ist`, "list"],
    ["variation selector with padding", `  ra${String.fromCodePoint(0xfe0f)}te  `, "rate"]
  ])("refuses a name that only displays as a reserved name (%s)", (_label, mergedName, slug) => {
    const { store, dataset, targetIds } = reservedFixture();
    const before = writeState(dataset);
    // Positive control: as written the name slugs to something else.
    expect(slugifySkillName(mergedName)).not.toBe(slug);

    expect(() => mergeAs(store, targetIds, mergedName)).toThrow(reservedSentence(slug));

    expectNothingWritten(dataset, before);
  });

  it.each([
    ["an invisible character in an ordinary name", `deploy${String.fromCodePoint(0x200b)}notes`],
    ["a reserved word plus more text", `save${String.fromCodePoint(0x200b)} the cache`],
    ["a written separator, no invisible character", "sa-ve"]
  ])("still merges %s, stored as written", (_label, mergedName) => {
    const { store, targetIds } = reservedFixture();
    const result = mergeAs(store, targetIds, mergedName);
    expect(result.candidate.name).toBe(mergedName);
  });

  it.each([
    ["an ordinary reserved name", "save", "save"],
    ["a name that displays as one", `sy${String.fromCodePoint(0x2060)}nc`, "sync"],
    ["an ordinary name", "deploy notes", undefined],
    ["a blank name", "   ", undefined],
    ["only invisible characters", String.fromCodePoint(0x200b, 0xfeff), undefined]
  ])("reservedSkillSlugRefusal answers %s", (_label, name, slug) => {
    const refused = reservedSkillSlugRefusal(name);
    expect(refused?.slug).toBe(slug);
    expect(reservedSkillVerbSlugOfName(name)).toBe(slug);
    if (slug) expect(refused).toEqual({ slug, code: "reserved_slug", reason: reservedSentence(slug), kinds: ["reserved-slug"] });
  });

  it("answers a seat without admin with the admin refusal, not the reserved rule", () => {
    const { store, dataset, targetIds } = reservedFixture();
    const before = writeState(dataset);

    expect(() => mergeAs(store, targetIds, "save", "agent_readonly")).toThrow(
      /^Merging skills requires an admin-capable agent identity\.$/
    );

    expectNothingWritten(dataset, before);
  });

  it.each(["save-deploy", "saved", "finder", "list of deploys"])(
    "still merges %s, which only contains a reserved word",
    (mergedName) => {
      const { store, targetIds } = reservedFixture();
      const result = mergeAs(store, targetIds, mergedName);
      expect(result.candidate.name).toBe(mergedName);
      expect(result.candidate.status).toBe("candidate");
      expect(result.receipt.toolName).toBe("hub_merge_skills");
    }
  );
});

// adr-skill-body-ledger-v0: a merge mints a skill body, so the merged row's first state belongs in
// the version ledger, cited to the merge's own receipt, like every other body writer's.
describe("mergeSkills — body version ledger", () => {
  const mergedBody = "# Merged ledger\n\nUse the combined verified path.";

  function ledgerStore(): { store: InMemoryHubStore; targetIds: string[] } {
    const dataset = createDemoDataset();
    dataset.skills = [];
    dataset.skillUsage = [];
    dataset.skillSyncStates = [];
    dataset.resourceVersions = [];
    const alpha = activeSkill("skill_ledger_alpha", "ledger alpha", "# Alpha\n\nFirst body");
    const beta = activeSkill("skill_ledger_beta", "ledger beta", "# Beta\n\nSecond body");
    dataset.skills.push(alpha, beta);
    return { store: new InMemoryHubStore(dataset), targetIds: [alpha.id, beta.id] };
  }
  function merge(store: InMemoryHubStore, targetIds: string[], extra: { recommendationId?: string; sessionId?: string } = {}) {
    return store.mergeSkills({
      workspaceId,
      projectId,
      actorId,
      targetIds,
      mergedName: "merged ledger",
      mergedDescription: "Merged ledger runbook.",
      mergedBody,
      now,
      ...extra
    });
  }

  it("records exactly one create version for the merged skill, citing the merge receipt", () => {
    const { store, targetIds } = ledgerStore();
    const result = merge(store, targetIds);
    const snapshot = store.snapshot();
    const stored = snapshot.skills.find((skill) => skill.id === result.candidate.id)!;
    const rows = snapshot.resourceVersions.filter((version) => version.resourceKind === "skill" && version.resourceId === stored.id);

    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      workspaceId,
      operation: "create",
      version: 1,
      resourceName: "merged ledger",
      sourceReceiptIds: [result.receipt.id]
    });
    expect(rows[0]!.parentVersionId).toBeUndefined();
    expect(rows[0]!.snapshot).toMatchObject({
      skillId: stored.id,
      name: stored.name,
      status: stored.status,
      origin: stored.origin,
      draftContent: mergedBody,
      description: "Merged ledger runbook.",
      triggerReason: stored.triggerReason,
      hubRevision: 0,
      writer: "merge"
    });
    // A row with no recorded digest is judged by its bytes (see the stamped-body case below).
    expect(rows[0]!.snapshot).not.toHaveProperty("contentSha");
    // The version is scoped like the skill it describes, not like the session that merged it.
    expect(rows[0]!.scope).toBe(stored.scope);
    expect(rows[0]!.projectId).toBe(stored.scope === "project" ? stored.projectId : undefined);
    // The pre-merge snapshots of the sources are still there and still cite the same receipt.
    for (const sourceId of targetIds) {
      const sourceRows = snapshot.resourceVersions.filter((version) => version.resourceId === sourceId);
      expect(sourceRows).toHaveLength(1);
      expect(sourceRows[0]!.sourceReceiptIds).toContain(result.receipt.id);
    }
    expect(result.versions.map((version) => version.resourceId).sort()).toEqual([...targetIds].sort());
  });

  it("names the merge as the evidence producer and records no digest it could not compute canonically", () => {
    const { store, targetIds } = ledgerStore();
    const result = merge(store, targetIds);

    expect(result.candidate.evidence).not.toHaveProperty("contentSha");
    expect(result.candidate.evidence?.generatedBy).toBe("hub merge skills");
    expect(result.candidate.evidence?.mergedFrom).toEqual(targetIds);
    expect(result.candidate.evidence?.mergeReceiptId).toBe(result.receipt.id);
  });

  it("leaves the ledger head carrying the merged state, so the next write needs no baseline row", () => {
    const { store, targetIds } = ledgerStore();
    const result = merge(store, targetIds);
    const snapshot = store.snapshot();
    const stored = snapshot.skills.find((skill) => skill.id === result.candidate.id)!;
    const history = skillBodyVersionsFromDataset(snapshot, { workspaceId, projectId, skillId: stored.id });

    expect(history).toHaveLength(1);
    expect(skillBodyBaselineNeeded(history[0], stored)).toBe(false);
  });

  it("answers a rollback of the fresh merge with no_prior_body rather than no_recorded_history", async () => {
    const { store, targetIds } = ledgerStore();
    const result = merge(store, targetIds);

    const planned = await planSkillBodyRollback(store, { workspaceId, projectId, actorId, skillId: result.candidate.id });
    expect(planned.planned).toBe(false);
    expect(planned.planned === false && planned.error.code).toBe("no_prior_body");
  });

  it("keeps a merged body that carries a provenance stamp restorable", async () => {
    const { store, targetIds } = ledgerStore();
    const unstamped = `---\nname: "merged ledger"\ndescription: "Merged ledger runbook."\n---\n\n${mergedBody}\n`;
    const stamped = stampSkillProvenance(unstamped, {
      skillId: null,
      bundleVersion: null,
      contentSha: skillContentDigest(unstamped),
      origin: "agent",
      status: "active",
      trust: "untrusted",
      verifiedAt: now
    });
    expect(stamped).not.toBe(unstamped);
    expect(skillContentDigest(stamped)).toBe(skillContentDigest(unstamped));

    const result = store.mergeSkills({
      workspaceId,
      projectId,
      actorId,
      targetIds,
      mergedName: "merged ledger",
      mergedDescription: "Merged ledger runbook.",
      mergedBody: stamped,
      now
    });
    const row = store.snapshot().resourceVersions.find((version) => version.resourceId === result.candidate.id)!;
    expect(row.snapshot).toMatchObject({ draftContent: stamped, writer: "merge" });

    // The head row must pass the rollback's integrity check: a digest taken over the stamped bytes
    // differs from the canonical one, and the plan would answer version_record_corrupt.
    const planned = await planSkillBodyRollback(store, { workspaceId, projectId, actorId, skillId: result.candidate.id });
    expect(planned.planned === false && planned.error.code).toBe("no_prior_body");
  });

  it("carries the recommendation and session that drove the merge onto the version", () => {
    const { store, targetIds } = ledgerStore();
    const result = merge(store, targetIds, { sessionId: "session_ledger" });
    const row = store.snapshot().resourceVersions.find((version) => version.resourceId === result.candidate.id)!;

    expect(row.snapshot).toMatchObject({ sessionId: "session_ledger" });
    expect(row.snapshot).not.toHaveProperty("sourceRecommendationId");
  });

  it("records nothing for a merge that is refused", () => {
    const { store, targetIds } = ledgerStore();
    expect(() => store.mergeSkills({
      workspaceId,
      projectId,
      actorId,
      targetIds,
      mergedName: "merged ledger",
      mergedDescription: "Merged ledger runbook.",
      mergedBody: "   ",
      now
    })).toThrow();
    expect(store.snapshot().resourceVersions).toEqual([]);
    expect(store.snapshot().skills.map((skill) => skill.id).sort()).toEqual([...targetIds].sort());
  });
});
