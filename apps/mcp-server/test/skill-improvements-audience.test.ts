import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createHubToken, type SkillForgeCluster } from "@serai/core";

// ISO-2 (2026-08-07 security audit): SEC-05A projects cross-seat Skill Forge evidence in frames
// and on the web, but hub_list_skill_improvements returned every improvement's raw sources,
// evidence, decision receipt and resolver to any seat in the project. The list must project
// through the same seat audience model the frame uses.

const SECRET = "test-jwt-secret-value-not-real";
// Quote-free marker inside the evidence, so a check over serialized JSON cannot pass vacuously.
const RAW_EVIDENCE_MARKER = "rcpt_iso2_raw_evidence";
const RAW_EVIDENCE = `{"actorIds":["agent_codex"],"receiptId":"${RAW_EVIDENCE_MARKER}"}`;
const RAW_RECEIPT = "rcpt_iso2_decision_receipt";
const NOW = "2026-06-11T01:10:00.000Z";

function mintToken(userId: string, actorId: string): string {
  return createHubToken({
    secret: SECRET,
    userId,
    workspaceId: "ws_demo",
    projectId: "proj_serai",
    actorId,
    expiresInSeconds: 900
  }).token;
}

function parseToolResponse<T>(response: { content: Array<{ text: string }> }): T {
  return JSON.parse(response.content[0]!.text) as T;
}

async function listImprovementsAs(userId: string, actorId: string) {
  const context = await import("../src/server-context.js");
  const { registerSkillsTools } = await import("../src/tools/skills.js");
  registerSkillsTools();
  const handler = context.toolLoader.getEntry("hub_list_skill_improvements")?.handler;
  expect(handler, "hub_list_skill_improvements is not registered").toBeDefined();

  const store = context.getRuntimeStore();
  // The owner seat's agent is the cluster's only actor; user_reader's agent_readonly is not in it.
  const cluster: SkillForgeCluster = {
    id: "cluster_iso2_mcp",
    workspaceId: "ws_demo",
    projectId: "proj_serai",
    scope: "project",
    workflowFingerprint: "workflow_iso2_mcp",
    observationIds: ["observation_iso2_mcp"],
    observationCount: 1,
    sessionCount: 1,
    actorIds: ["agent_codex"],
    signalKinds: ["workflow-correction"],
    recommendedAction: "create-cross-actor-skill",
    confidence: 0.9,
    createdAt: NOW,
    updatedAt: NOW
  };
  store.appendSkillForgeCluster(cluster);
  store.appendSkillImprovement({
    id: "skill_improvement_iso2_mcp",
    workspaceId: "ws_demo",
    projectId: "proj_serai",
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
  });

  const response = await handler!({ hubToken: mintToken(userId, actorId) });
  const parsed = parseToolResponse<{ improvements: Array<{ id: string; sources: Array<{ evidence?: string }>; decisionReceiptId?: string }> }>(response);
  return parsed.improvements.find((item) => item.id === "skill_improvement_iso2_mcp");
}

describe("hub_list_skill_improvements projects cross-seat evidence (ISO-2)", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-06-11T02:00:00Z"));
    vi.stubEnv("SERAI_RUNTIME_MODE", "demo");
    vi.stubEnv("SERAI_STORE_PATH", "");
    vi.stubEnv("SUPABASE_URL", "");
    vi.stubEnv("NEXT_PUBLIC_SUPABASE_URL", "");
    vi.stubEnv("SUPABASE_SERVICE_ROLE_KEY", "");
    vi.stubEnv("SERAI_HUB_TOKEN_SECRET", SECRET);
    vi.stubEnv("SERAI_HUB_TOKEN", "");
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllEnvs();
    vi.resetModules();
  });

  it("gives a viewer seat outside the cluster opaque refs instead of raw evidence and receipts", async () => {
    const improvement = await listImprovementsAs("user_reader", "agent_readonly");

    expect(improvement).toBeDefined();
    const serialized = JSON.stringify(improvement);
    expect(serialized).not.toContain(RAW_EVIDENCE_MARKER);
    expect(serialized).not.toContain(RAW_RECEIPT);
    expect(improvement!.sources[0]!.evidence).toMatch(/^opaque:evidence:/);
    expect(improvement!.decisionReceiptId).toMatch(/^opaque:receiptId:/);
  });

  it("keeps the raw evidence for the owner seat", async () => {
    const improvement = await listImprovementsAs("user_avenox", "agent_codex");

    expect(improvement!.sources[0]!.evidence).toBe(RAW_EVIDENCE);
    expect(improvement!.decisionReceiptId).toBe(RAW_RECEIPT);
  });
});
