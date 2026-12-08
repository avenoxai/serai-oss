import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  InMemoryHubStore,
  createDemoDataset,
  type SkillForgeCluster,
  type SkillImprovementRecommendation
} from "@serai/core";

// ISO-2b (review F3 of wave-vq-0924 Q2-sec). The skills dashboard projects cross-seat Skill Forge
// evidence, but the decision endpoint answered with the raw decided row: a governance seat outside
// the cluster could dismiss an open row and read its evidence in the response. The response must be
// the row as that seat's later dashboard read shows it.

const mocks = vi.hoisted(() => ({
  getRequestDbClient: vi.fn(),
  loadRuntimeStore: vi.fn(),
  flushRuntimeStore: vi.fn()
}));

vi.mock("../lib/request-context", async (importOriginal) => ({
  ...await importOriginal<typeof import("../lib/request-context")>(),
  getRequestDbClient: mocks.getRequestDbClient
}));

vi.mock("../lib/runtime-store", async (importOriginal) => ({
  ...await importOriginal<typeof import("../lib/runtime-store")>(),
  loadRuntimeStore: mocks.loadRuntimeStore,
  flushRuntimeStore: mocks.flushRuntimeStore
}));

import { decideSkillImprovement } from "../lib/dao/skills";

const WS = "ws_demo";
const PROJECT = "proj_serai";
const NOW = "2026-09-24T04:00:00.000Z";
// Quote-free markers, so a check over serialized JSON cannot pass vacuously.
const RAW_EVIDENCE_MARKER = "rcpt_iso2b_web_raw_evidence";
const RAW_EVIDENCE = `{"actorIds":["agent_codex"],"receiptId":"${RAW_EVIDENCE_MARKER}"}`;
const RAW_RECEIPT = "rcpt_iso2b_web_decision_receipt";
const IMPROVEMENT_ID = "skill_improvement_iso2b_web";

// The owner seat's agent (agent_codex) is the cluster's only actor; agent_readonly is not in it.
function crossSeatStore(): InMemoryHubStore {
  const dataset = createDemoDataset();
  const cluster: SkillForgeCluster = {
    id: "cluster_iso2b_web",
    workspaceId: WS,
    projectId: PROJECT,
    scope: "project",
    workflowFingerprint: "workflow_iso2b_web",
    observationIds: ["observation_iso2b_web"],
    observationCount: 1,
    sessionCount: 1,
    actorIds: ["agent_codex"],
    signalKinds: ["workflow-correction"],
    recommendedAction: "create-cross-actor-skill",
    confidence: 0.9,
    createdAt: NOW,
    updatedAt: NOW
  };
  dataset.skillForgeClusters = [cluster];
  dataset.skillImprovements = [{
    id: IMPROVEMENT_ID,
    workspaceId: WS,
    projectId: PROJECT,
    scope: "project",
    clusterId: cluster.id,
    clusterRevision: 1,
    recommendedAction: "create-cross-actor-skill",
    skillName: "Cross-seat candidate",
    sources: [{ kind: "forge-cluster", detail: `decided in ${RAW_RECEIPT}`, evidence: RAW_EVIDENCE }],
    verdict: null,
    status: "open",
    decisionReceiptId: RAW_RECEIPT,
    createdAt: NOW,
    updatedAt: NOW
  }];
  return new InMemoryHubStore(dataset);
}

describe("decideSkillImprovement answers with the deciding seat's projected row (ISO-2b)", () => {
  let store: InMemoryHubStore;

  beforeEach(() => {
    vi.clearAllMocks();
    store = crossSeatStore();
    mocks.getRequestDbClient.mockResolvedValue({ kind: "demo", reason: "explicit-demo" });
    mocks.loadRuntimeStore.mockResolvedValue(store);
    mocks.flushRuntimeStore.mockResolvedValue(undefined);
  });

  async function dismissAs(actorId: string): Promise<SkillImprovementRecommendation> {
    const result = await decideSkillImprovement({
      workspaceId: WS,
      projectId: PROJECT,
      actorId,
      improvementId: IMPROVEMENT_ID,
      resolution: "dismissed",
      reason: "not a workflow we run"
    });
    if (result.kind !== "demo" && result.kind !== "ok") throw new Error(`decision failed: ${JSON.stringify(result)}`);
    return result.result.improvement;
  }

  it("gives a seat outside the cluster opaque evidence and receipts, and its own name back", async () => {
    const improvement = await dismissAs("agent_readonly");

    const serialized = JSON.stringify(improvement);
    expect(improvement.status).toBe("dismissed");
    expect(serialized).not.toContain(RAW_EVIDENCE_MARKER);
    expect(serialized).not.toContain(RAW_RECEIPT);
    expect(improvement.sources[0]!.evidence).toMatch(/^opaque:evidence:/);
    expect(improvement.decisionReceiptId).toMatch(/^opaque:receiptId:/);
    expect(improvement.resolvedBy).toBe("agent_readonly");
    // Output only: the store keeps the raw row.
    const stored = store.snapshot().skillImprovements.find((row) => row.id === IMPROVEMENT_ID);
    expect(stored?.sources[0]?.evidence).toBe(RAW_EVIDENCE);
    expect(stored?.status).toBe("dismissed");
  });

  it("keeps the raw row for the owner seat", async () => {
    const improvement = await dismissAs("agent_codex");

    expect(improvement.sources[0]!.evidence).toBe(RAW_EVIDENCE);
    expect(improvement.decisionReceiptId).toBe(RAW_RECEIPT);
  });
});
