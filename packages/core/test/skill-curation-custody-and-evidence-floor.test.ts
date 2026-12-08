import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createDemoDataset } from "../src/fixtures.js";
import { aggregateSkillForgeObservations } from "../src/skill-forge-aggregation.js";
import {
  AUTO_CURATION_ORIGINS,
  AUTONOMOUS_PROMOTION_ORIGINS,
  isAutonomousPromotionOrigin
} from "../src/skill-promotion-policy.js";
import { planSkillCuration } from "../src/skill-forge/curation.js";
import { buildSkillForgeDecision } from "../src/skill-forge/decision.js";
import { SKILL_FORGE_CLUSTER_EVIDENCE_FLOOR } from "../src/skill-forge/embeddings.js";
import { createSkillForgeObservation } from "../src/skill-forge/evaluate.js";
import type { SkillOrigin, SkillUsageRecord } from "../src/types.js";

const NOW = "2026-08-13T12:00:00.000Z";

function usageRecord(origin: SkillOrigin): SkillUsageRecord {
  return {
    id: `usage_${origin}`,
    workspaceId: "ws_demo",
    projectId: "proj_serai",
    scope: "project",
    skillId: `skill_${origin}`,
    name: `${origin} skill`,
    origin,
    lifecycleState: "active",
    agentCreated: true,
    pinned: false,
    viewCount: 0,
    useCount: 0,
    patchCount: 0,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z"
  };
}

function observation(index: number) {
  return {
    ...createSkillForgeObservation({
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      sessionId: `session_${index % SKILL_FORGE_CLUSTER_EVIDENCE_FLOOR.minSessionCount}`,
      surface: "codex",
      eventName: "PostToolUse",
      task: "repeatable evidence floor workflow",
      summary: "repeatable evidence floor workflow",
      signalKinds: ["tool-sequence"],
      sourceReceiptIds: [`receipt_floor_${index}`]
    }),
    id: `obs_floor_${index}`,
    workflowFingerprint: "wf_shared_evidence_floor",
    embedding: [1, 0],
    createdAt: `2026-08-13T12:0${index}:00.000Z`
  };
}

describe("shared Skill Forge custody vocabulary", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(NOW));
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("pins exact origin membership and the promotion superset invariant", () => {
    expect(AUTO_CURATION_ORIGINS).toEqual(["background-review", "gardener"]);
    expect(AUTONOMOUS_PROMOTION_ORIGINS).toEqual(["agent", "background-review", "gardener"]);
    expect(AUTO_CURATION_ORIGINS.every((origin) => AUTONOMOUS_PROMOTION_ORIGINS.includes(origin))).toBe(true);
    expect(AUTONOMOUS_PROMOTION_ORIGINS.length).toBeGreaterThanOrEqual(AUTO_CURATION_ORIGINS.length);
  });

  it("keeps foreground agent custody review-only for curation while promotion remains eligible", () => {
    const dataset = createDemoDataset();
    dataset.skills = [];
    dataset.skillUsage = [
      usageRecord("agent"),
      usageRecord("background-review"),
      usageRecord("gardener")
    ];

    const plan = planSkillCuration({
      dataset,
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      now: NOW
    });

    expect(plan.actions.find((action) => action.skillId === "skill_agent")?.type).toBe("keep");
    expect(plan.actions.find((action) => action.skillId === "skill_background-review")?.type).toBe("mark-stale");
    expect(plan.actions.find((action) => action.skillId === "skill_gardener")?.type).toBe("mark-stale");
    expect(isAutonomousPromotionOrigin("agent")).toBe(true);
    expect(plan.policy.autoTransitionOrigins).toEqual(AUTO_CURATION_ORIGINS);
  });

  it.each([0, -1, Number.NaN, Number.POSITIVE_INFINITY])(
    "refuses a staleAfterDays of %s instead of marking every skill stale or none",
    (staleAfterDays) => {
      const dataset = createDemoDataset();
      dataset.skills = [];
      dataset.skillUsage = [{ ...usageRecord("gardener"), createdAt: "2026-08-13T00:00:00.000Z", updatedAt: "2026-08-13T00:00:00.000Z" }];
      const plan = (days?: number) =>
        planSkillCuration({ dataset, workspaceId: "ws_demo", projectId: "proj_serai", now: NOW, staleAfterDays: days });

      expect(plan().actions[0]?.type).toBe("keep");
      expect(() => plan(staleAfterDays)).toThrow(/staleAfterDays must be a positive, finite number of days/);
    }
  );

  it.each([0, -1, Number.NaN])("refuses an archiveAfterDays of %s", (archiveAfterDays) => {
    const dataset = createDemoDataset();
    dataset.skills = [];
    dataset.skillUsage = [{ ...usageRecord("gardener"), lifecycleState: "stale" }];
    expect(() =>
      planSkillCuration({ dataset, workspaceId: "ws_demo", projectId: "proj_serai", now: NOW, archiveAfterDays })
    ).toThrow(/archiveAfterDays must be a positive, finite number of days/);
  });

  it.each(["source", "target"] as const)("excludes lifecycle-pinned skills from merge %s selection", (position) => {
    const dataset = createDemoDataset();
    dataset.skills = [];
    const pinned: SkillUsageRecord = {
      ...usageRecord("background-review"),
      name: "Release verification",
      lifecycleState: "pinned",
      useCount: position === "target" ? 10 : 0
    };
    const active = {
      ...usageRecord("gardener"),
      name: "Release verification",
      useCount: 1
    };
    dataset.skillUsage = [pinned, active];

    const plan = planSkillCuration({
      dataset,
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      now: NOW
    });

    expect(plan.actions.filter((action) => action.skillId === pinned.skillId).map((action) => action.type)).toEqual(["keep"]);
    expect(plan.actions.some((action) => action.targetSkillId === pinned.skillId)).toBe(false);
    expect(plan.actions.filter((action) => action.type === "merge-into-umbrella")).toEqual([]);

    pinned.lifecycleState = "active";
    const unpinnedPlan = planSkillCuration({
      dataset,
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      now: NOW
    });
    expect(unpinnedPlan.actions.filter((action) => action.type === "merge-into-umbrella")).toEqual([
      expect.objectContaining({
        skillId: position === "source" ? pinned.skillId : active.skillId,
        targetSkillId: position === "target" ? pinned.skillId : active.skillId
      })
    ]);
  });
});

describe("shared Skill Forge cluster evidence floor", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(NOW));
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("drives both deferred-decision evidence and its operator-facing text", () => {
    const dataset = createDemoDataset();
    dataset.skills = [];
    dataset.receipts = [];

    const decision = buildSkillForgeDecision({
      dataset,
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: "codex",
      correction: "preserve this repeatable evidence workflow",
      allowNewSkillCandidate: false
    });

    const deferred = decision.evidence.deferredNewSkillCandidate as {
      requiredEvidence?: typeof SKILL_FORGE_CLUSTER_EVIDENCE_FLOOR;
    } | undefined;
    expect(deferred?.requiredEvidence).toEqual(SKILL_FORGE_CLUSTER_EVIDENCE_FLOOR);
    expect(decision.noSkillReason).toContain(
      `at least ${SKILL_FORGE_CLUSTER_EVIDENCE_FLOOR.minObservationCount} observations across ${SKILL_FORGE_CLUSTER_EVIDENCE_FLOOR.minSessionCount} sessions`
    );
  });

  it("is the default eligibility floor for aggregation while explicit overrides still win", () => {
    const dataset = createDemoDataset();
    dataset.skills = [];
    dataset.skillForgeObservations = Array.from(
      { length: SKILL_FORGE_CLUSTER_EVIDENCE_FLOOR.minObservationCount },
      (_, index) => observation(index)
    );

    const belowFloor = aggregateSkillForgeObservations({
      dataset: {
        ...dataset,
        skillForgeObservations: dataset.skillForgeObservations.slice(
          0,
          SKILL_FORGE_CLUSTER_EVIDENCE_FLOOR.minObservationCount - 1
        )
      },
      workspaceId: "ws_demo",
      projectId: "proj_serai"
    });
    const atFloor = aggregateSkillForgeObservations({
      dataset,
      workspaceId: "ws_demo",
      projectId: "proj_serai"
    });
    const overridden = aggregateSkillForgeObservations({
      dataset,
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      minObservationCount: SKILL_FORGE_CLUSTER_EVIDENCE_FLOOR.minObservationCount + 1
    });

    expect(belowFloor).toHaveLength(0);
    expect(atFloor).toHaveLength(1);
    expect(overridden).toHaveLength(0);
  });
});
