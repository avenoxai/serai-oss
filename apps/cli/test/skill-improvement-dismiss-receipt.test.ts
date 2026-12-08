import { describe, expect, it } from "vitest";
import { createDemoDataset, InMemoryHubStore, sha256, type ImportSurface } from "@serai/core";

import { handleSkillsCommand } from "../src/handlers/skills.js";

const WS = "ws_demo";
const PROJECT = "proj_serai";
const NOW = "2026-09-24T04:00:00.000Z";
const IMPROVEMENT_ID = "skill_improvement_dismiss_receipt";

function storeWithOpenImprovement(): InMemoryHubStore {
  const dataset = createDemoDataset();
  dataset.skillImprovements = [{
    id: IMPROVEMENT_ID,
    workspaceId: WS,
    projectId: PROJECT,
    scope: "project",
    recommendedAction: "create-cross-actor-skill",
    skillName: "Dismiss receipt candidate",
    sources: [{ kind: "forge-cluster", detail: "converged workflow" }],
    verdict: null,
    status: "open",
    createdAt: NOW,
    updatedAt: NOW
  }];
  return new InMemoryHubStore(dataset);
}

async function resolveAs(store: InMemoryHubStore, resolution: string, overrides: Record<string, unknown> = {}): Promise<unknown> {
  return handleSkillsCommand({
    command: "skill-improvements:resolve",
    flags: { resourceId: IMPROVEMENT_ID, resolution, reason: "not a workflow we run", ...overrides },
    runtimeStore: store,
    workspaceId: WS,
    projectId: PROJECT,
    actorId: "agent_codex",
    argv: ["skill-improvements", "resolve"],
    requireActorForCommand: (value) => value,
    assertImportSurface: (value) => value as ImportSurface,
    persistSkillForgeEvaluation: (result) => result,
    flushRuntimeStore: async () => undefined
  });
}

describe("hub skill-improvements resolve --resolution dismissed records a receipt", () => {
  it("appends one hub_dismiss_skill_improvement receipt in the shape the web dismissal uses", async () => {
    const store = storeWithOpenImprovement();
    const before = store.snapshot().receipts.filter((receipt) => receipt.toolName === "hub_dismiss_skill_improvement");
    expect(before).toHaveLength(0);

    await resolveAs(store, "dismissed");

    const receipts = store.snapshot().receipts.filter((receipt) => receipt.toolName === "hub_dismiss_skill_improvement");
    expect(receipts).toHaveLength(1);
    const receipt = receipts[0]!;
    expect(receipt).toMatchObject({
      workspaceId: WS,
      projectId: PROJECT,
      actorId: "agent_codex",
      riskLevel: "write",
      status: "executed"
    });
    expect(receipt.inputHash).toBe(sha256({
      improvementId: IMPROVEMENT_ID,
      skillId: undefined,
      clusterId: undefined,
      sourceKinds: ["forge-cluster"],
      reason: "not a workflow we run"
    }));
    expect(receipt.metadata).toMatchObject({
      improvementId: IMPROVEMENT_ID,
      resolution: "dismissed",
      hubGeneratesSkillBody: false,
      verdict: null
    });
  });
  it.each([
    { reason: "   " },
    { resourceId: "missing-improvement" }
  ])("does not record a successful receipt for a refused dismissal %j", async (flags) => {
    const store = storeWithOpenImprovement();
    const before = structuredClone(store.snapshot());
    await expect(resolveAs(store, "dismissed", flags)).rejects.toThrow();
    expect(store.snapshot()).toEqual(before);
  });

});
