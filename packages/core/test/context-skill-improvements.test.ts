import { describe, expect, it } from "vitest";
import { buildContextBundle, buildContextFrameFromBundle } from "../src/context.js";
import { createDemoDataset } from "../src/fixtures.js";
import { buildSearchableRecords, retrievalRecordAclStamp } from "../src/retrieval/records.js";
import type { SkillImprovementRecommendation } from "../src/types.js";

function skillImprovement(overrides: Partial<SkillImprovementRecommendation> = {}): SkillImprovementRecommendation {
  return {
    id: "skill_improve_frame",
    workspaceId: "ws_demo",
    projectId: "proj_serai",
    scope: "project",
    skillId: "skill_repo_skeleton_completion",
    skillName: "Repo Skeleton Completion",
    sources: [{ kind: "staleness", detail: "missing-path: docs/missing.md", evidence: "docs/missing.md" }],
    verdict: null,
    status: "open",
    createdAt: "2026-06-11T05:00:00.000Z",
    updatedAt: "2026-06-11T05:00:00.000Z",
    ...overrides
  };
}

describe("context frame skill improvements", () => {
  it("surfaces open improvements and drops them with the skill-forge tier under budget pressure", () => {
    const dataset = createDemoDataset();
    const skill = dataset.skills.find((item) => item.status === "active" && item.projectId === "proj_serai");
    if (!skill) throw new Error("demo dataset missing active skill");
    const improvement = skillImprovement({
      workspaceId: skill.workspaceId,
      projectId: skill.projectId,
      scope: skill.scope,
      skillId: skill.id,
      skillName: skill.name
    });
    dataset.skillImprovements.push(improvement);

    const bundle = buildContextBundle(dataset, {
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      surface: "codex",
      collectionLimits: { skillImprovements: 1 }
    });
    expect(bundle.skillImprovements).toEqual([improvement]);
    expect(bundle.diagnostics.counts.skillImprovements.total).toBe(1);

    const frame = buildContextFrameFromBundle(bundle, {
      include: ["skillForgeClusters", "skillImprovements"],
      maxFrameTokens: 10
    });
    expect(frame.diagnostics.budget?.droppedSections).toEqual(
      expect.arrayContaining(["skillForgeClusters", "skillImprovements"])
    );
    expect(frame.included?.skillImprovements).toBeUndefined();
  });

  it("keeps in-progress improvements in the context bundle until they are resolved or dismissed", () => {
    const dataset = createDemoDataset();
    const skill = dataset.skills.find((item) => item.status === "active" && item.projectId === "proj_serai");
    if (!skill) throw new Error("demo dataset missing active skill");
    const inProgress = skillImprovement({
      id: "skill_improve_in_progress",
      workspaceId: skill.workspaceId,
      projectId: skill.projectId,
      scope: skill.scope,
      skillId: skill.id,
      skillName: skill.name,
      status: "in-progress",
      updatedAt: "2026-06-11T06:00:00.000Z"
    });
    dataset.skillImprovements.push(
      inProgress,
      skillImprovement({
        id: "skill_improve_dismissed",
        workspaceId: skill.workspaceId,
        projectId: skill.projectId,
        scope: skill.scope,
        skillId: skill.id,
        skillName: skill.name,
        status: "dismissed",
        dismissReason: "not actionable",
        updatedAt: "2026-06-11T07:00:00.000Z"
      })
    );

    const bundle = buildContextBundle(dataset, {
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      surface: "codex",
      collectionLimits: { skillImprovements: 5 }
    });

    expect(bundle.skillImprovements).toEqual([inProgress]);
    expect(bundle.diagnostics.counts.skillImprovements.total).toBe(1);
  });

  it("indexes live skill improvements as skill-scoped retrieval records", () => {
    const dataset = createDemoDataset();
    const skill = dataset.skills.find((item) => item.status === "active" && item.projectId === "proj_serai");
    if (!skill) throw new Error("demo dataset missing active skill");
    dataset.skillImprovements.push(
      skillImprovement({
        id: "skill_improve_open_retrieval",
        workspaceId: skill.workspaceId,
        projectId: skill.projectId,
        scope: skill.scope,
        skillId: skill.id,
        skillName: skill.name
      }),
      skillImprovement({
        id: "skill_improve_in_progress_retrieval",
        workspaceId: skill.workspaceId,
        projectId: skill.projectId,
        scope: skill.scope,
        skillId: skill.id,
        skillName: skill.name,
        status: "in-progress",
        sources: [{ kind: "low-effectiveness", detail: "recorded outcomes indicate review is needed" }]
      }),
      skillImprovement({
        id: "skill_improve_resolved_retrieval",
        workspaceId: skill.workspaceId,
        projectId: skill.projectId,
        scope: skill.scope,
        skillId: skill.id,
        skillName: skill.name,
        status: "resolved"
      })
    );

    const records = buildSearchableRecords(dataset, {
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: "codex"
    }).filter((record) => record.metadata?.kind === "skill-improvement");

    expect(records.map((record) => record.id).sort()).toEqual([
      "retr_skill_improvement_skill_improve_in_progress_retrieval",
      "retr_skill_improvement_skill_improve_open_retrieval"
    ]);
    expect(records[0]).toMatchObject({
      resourceKind: "skill",
      resourceId: skill.id,
      sourceKind: "skills"
    });
    expect(records.map((record) => record.content).join("\n")).toContain("recorded outcomes indicate review is needed");
    expect(records.every((record) => retrievalRecordAclStamp(record)?.aclResourceKind === "skill")).toBe(true);
  });
});
