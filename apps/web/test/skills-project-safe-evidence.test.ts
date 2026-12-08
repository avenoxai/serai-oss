import { describe, expect, it } from "vitest";
import { buildSkillDashboardFromRecords, type ResolvedScope } from "../lib/dao/skills-projection";
import type { SkillForgeCluster, SkillImprovementRecommendation } from "@serai/core";

const RAW_ACTOR = "actor_web_cross_seat";
const RAW_OBSERVATION = "observation_web_cross_seat";
const RAW_RECEIPT = "receipt_web_cross_seat";
const RAW_EVIDENCE = `evidence actor=${RAW_ACTOR} receipt=${RAW_RECEIPT}`;

const baseScope: ResolvedScope = {
  workspaceId: "ws_demo",
  projectId: "proj_serai",
  ownerId: "owner_workspace",
  viewerOwnerId: "ordinary_viewer",
  workspaceName: "Workspace",
  projectName: "Project"
};

const cluster: SkillForgeCluster = {
  id: "cluster_web_sec_05a",
  workspaceId: "ws_demo",
  projectId: "proj_serai",
  scope: "project",
  workflowFingerprint: "workflow_web_secret",
  observationIds: [RAW_OBSERVATION],
  observationCount: 1,
  sessionCount: 1,
  actorIds: [RAW_ACTOR],
  signalKinds: ["workflow-correction"],
  recommendedAction: "create-cross-actor-skill",
  confidence: 0.9,
  metadata: { sourceReceiptIds: [RAW_RECEIPT] },
  createdAt: "2026-08-11T08:00:00.000Z",
  updatedAt: "2026-08-11T08:00:00.000Z"
};

const improvement: SkillImprovementRecommendation = {
  id: "improvement_web_sec_05a",
  workspaceId: "ws_demo",
  projectId: "proj_serai",
  scope: "project",
  clusterId: cluster.id,
  skillName: "Cross-seat candidate",
  sources: [{ kind: "forge-cluster", detail: "cross-seat source", evidence: RAW_EVIDENCE }],
  verdict: null,
  status: "open",
  resolvedBy: RAW_ACTOR,
  createdAt: "2026-08-11T08:00:00.000Z",
  updatedAt: "2026-08-11T08:00:00.000Z"
};

function dashboard(scope: ResolvedScope, viewerActorIds: string[] = []) {
  return buildSkillDashboardFromRecords({
    source: "supabase",
    scope,
    candidates: [],
    usage: [],
    clusters: [cluster],
    skillImprovements: [improvement],
    viewerActorIds
  });
}

describe("SEC-05A web skill evidence projection", () => {
  it("does not serialize raw cross-seat evidence for an ordinary viewer", () => {
    const serialized = JSON.stringify(dashboard(baseScope));
    for (const raw of [RAW_ACTOR, RAW_OBSERVATION, RAW_RECEIPT, RAW_EVIDENCE]) {
      expect(serialized).not.toContain(raw);
    }
    expect(dashboard(baseScope).forgeClusters[0]?.sourceReceiptIds[0]).toMatch(/^opaque:sourceReceiptIds:/);
    expect(dashboard(baseScope).skillImprovements[0]?.sourceEvidence[0]).toMatch(/^opaque:evidence:/);
  });

  it("leaves owner and aligned-seat dashboard evidence unchanged", () => {
    const owner = dashboard({ ...baseScope, viewerOwnerId: baseScope.ownerId });
    expect(owner.forgeClusters[0]?.sourceReceiptIds).toEqual([RAW_RECEIPT]);
    expect(owner.skillImprovements[0]?.sourceEvidence).toEqual([RAW_EVIDENCE]);

    const aligned = dashboard(baseScope, [RAW_ACTOR]);
    expect(aligned.forgeClusters[0]?.sourceReceiptIds).toEqual([RAW_RECEIPT]);
    expect(aligned.skillImprovements[0]?.sourceEvidence).toEqual([RAW_EVIDENCE]);
  });
});
