import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createDemoDataset,
  createSkillForgeObservation,
  InMemoryHubStore,
  type HubDataset,
  type ImportSurface,
  type SkillForgeCluster,
  type SkillImprovementRecommendation
} from "@serai/core";

import { handleSkillsCommand, type SkillsCommandInput } from "../src/handlers/skills.js";

// ISO-2 (2026-08-07 security audit): SEC-05A projects cross-seat Skill Forge evidence in frames
// and on the web, but `hub skill-improvements list` returned raw sources, evidence, decision
// receipts and resolvers to any seat in the project. The list must project through the same seat
// audience model the frame uses, keyed on the acting agent.

const WS = "ws_demo";
const PROJECT = "proj_serai";
const NOW = "2026-09-24T04:00:00.000Z";
// Quote-free marker inside the evidence, so a check over serialized JSON cannot pass vacuously.
const RAW_EVIDENCE_MARKER = "rcpt_iso2_cli_raw_evidence";
const RAW_EVIDENCE = `{"actorIds":["agent_codex"],"receiptId":"${RAW_EVIDENCE_MARKER}"}`;
const RAW_RECEIPT = "rcpt_iso2_cli_decision_receipt";

function crossSeatStore(): InMemoryHubStore {
  const dataset = createDemoDataset();
  // The owner seat's agent is the cluster's only actor; agent_readonly (user_reader, viewer seat)
  // is not in it.
  const cluster: SkillForgeCluster = {
    id: "cluster_iso2_cli",
    workspaceId: WS,
    projectId: PROJECT,
    scope: "project",
    workflowFingerprint: "workflow_iso2_cli",
    observationIds: ["observation_iso2_cli"],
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
    id: "skill_improvement_iso2_cli",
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

async function runAs(
  actorId: string,
  command: string,
  options: { store?: InMemoryHubStore; flags?: Record<string, unknown>; argv?: string[] } = {}
): Promise<unknown> {
  const input: SkillsCommandInput = {
    command,
    flags: options.flags ?? {},
    runtimeStore: options.store ?? crossSeatStore(),
    workspaceId: WS,
    projectId: PROJECT,
    actorId,
    argv: options.argv ?? command.split(":"),
    requireActorForCommand: (value) => value,
    assertImportSurface: (value) => value as ImportSurface,
    persistSkillForgeEvaluation: (result) => result,
    flushRuntimeStore: async () => undefined
  };
  return handleSkillsCommand(input);
}

async function listAs(actorId: string, command = "skill-improvements:list"): Promise<SkillImprovementRecommendation | undefined> {
  const result = await runAs(actorId, command, {
    argv: command === "skill-improvements" ? ["skill-improvements"] : ["skill-improvements", "list"]
  }) as { improvements: SkillImprovementRecommendation[] };
  return result.improvements.find((item) => item.id === "skill_improvement_iso2_cli");
}

describe("hub skill-improvements list projects cross-seat evidence (ISO-2)", () => {
  it.each(["skill-improvements:list", "skill-improvements"])(
    "%s gives a viewer seat outside the cluster opaque refs instead of raw evidence and receipts",
    async (command) => {
      const improvement = await listAs("agent_readonly", command);

      expect(improvement).toBeDefined();
      const serialized = JSON.stringify(improvement);
      expect(serialized).not.toContain(RAW_EVIDENCE_MARKER);
      expect(serialized).not.toContain(RAW_RECEIPT);
      expect(improvement!.sources[0]!.evidence).toMatch(/^opaque:evidence:/);
      expect(improvement!.decisionReceiptId).toMatch(/^opaque:receiptId:/);
    }
  );

  it("fails closed for an actor the workspace does not know", async () => {
    const improvement = await listAs("agent_not_in_workspace");

    expect(improvement!.sources[0]!.evidence).toMatch(/^opaque:evidence:/);
  });

  it("keeps the raw evidence for the owner seat", async () => {
    const improvement = await listAs("agent_codex");

    expect(improvement!.sources[0]!.evidence).toBe(RAW_EVIDENCE);
    expect(improvement!.decisionReceiptId).toBe(RAW_RECEIPT);
  });
});

// ISO-2b (review F3 of wave-vq-0924 Q2-sec): the list was projected, but the verbs that aggregate,
// run the gardener and decide a row still answered with raw cluster evidence.
describe("hub Skill Forge reports and decisions project cross-seat evidence (ISO-2b)", () => {
  const OBSERVED_AT = "2026-09-24T03:00:00.000Z";

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date(NOW));
  });

  afterEach(() => vi.useRealTimers());

  // agent_codex (owner seat) and agent_readonly (viewer seat) converge on one workflow in two
  // sessions; agent_ayse holds an editor seat and took part in neither.
  function convergingStore(): InMemoryHubStore {
    const dataset: HubDataset = createDemoDataset();
    const codex = dataset.actors.find((actor) => actor.id === "agent_codex")!;
    dataset.actors.push({ ...codex, id: "agent_ayse", ownerId: "user_ayse" });
    const workspace = dataset.workspaces.find((item) => item.id === WS)!;
    workspace.settings = { ...(workspace.settings ?? {}), gardener: { enabled: true, intervalHours: 168, minIdleHours: 2 } };
    dataset.skillForgeClusters = [];
    dataset.skillImprovements = [];
    dataset.receipts = [];
    const base = {
      workspaceId: WS,
      projectId: PROJECT,
      surface: "codex" as const,
      eventName: "Stop" as const,
      task: "shared cross actor deploy verify workflow",
      signalKinds: ["tool-sequence" as const],
      sourceReceiptIds: ["rcpt_iso2b_cli_source"]
    };
    dataset.skillForgeObservations = [
      { ...createSkillForgeObservation({ ...base, actorId: "agent_codex", sessionId: "session_a", toolName: "pnpm.test" }), id: "obs_iso2b_cli_1", workflowFingerprint: "wf_iso2b_cli", summary: "shared cross actor deploy verify harden pnpm.test", embedding: [1, 0], createdAt: OBSERVED_AT },
      { ...createSkillForgeObservation({ ...base, actorId: "agent_readonly", sessionId: "session_b", toolName: "pnpm.typecheck" }), id: "obs_iso2b_cli_2", workflowFingerprint: "wf_iso2b_cli", summary: "shared cross actor deploy verify harden pnpm.typecheck", embedding: [1, 0], createdAt: OBSERVED_AT },
      { ...createSkillForgeObservation({ ...base, actorId: "agent_readonly", sessionId: "session_b", toolName: "pnpm.build" }), id: "obs_iso2b_cli_3", workflowFingerprint: "wf_iso2b_cli", summary: "shared cross actor deploy verify harden pnpm.build", embedding: [1, 0], createdAt: OBSERVED_AT }
    ];
    return new InMemoryHubStore(dataset);
  }

  const RAW_CLUSTER_EVIDENCE = ["agent_readonly", "obs_iso2b_cli_1", "obs_iso2b_cli_3", "rcpt_iso2b_cli_source", "wf_iso2b_cli"];

  it.each([["compact", {}], ["--verbose", { verbose: true }]] as const)(
    "skill-forge-aggregate (%s) gives a seat outside the cluster opaque actors, observations and artifacts",
    async (_label, flags) => {
      const store = convergingStore();

      const output = await runAs("agent_ayse", "skill-forge-aggregate", { store, flags: { ...flags } }) as {
        crossActorArtifacts: Array<{ actorIds: string[] }>;
      };

      expect(output.crossActorArtifacts).toHaveLength(1);
      const serialized = JSON.stringify(output);
      for (const raw of RAW_CLUSTER_EVIDENCE) expect(serialized).not.toContain(raw);
      expect(output.crossActorArtifacts[0]!.actorIds.every((id) => id.startsWith("opaque:actorId:"))).toBe(true);
      expect(store.snapshot().skillForgeClusters.some((row) => row.actorIds.includes("agent_readonly"))).toBe(true);
    }
  );

  it("skill-forge-aggregate keeps raw evidence for a seat whose agent is in the cluster", async () => {
    const output = await runAs("agent_readonly", "skill-forge-aggregate", { store: convergingStore() }) as {
      crossActorArtifacts: Array<{ actorIds: string[] }>;
    };

    expect([...output.crossActorArtifacts[0]!.actorIds].sort()).toEqual(["agent_codex", "agent_readonly"]);
  });

  it.each([["a dry run", false], ["an applied pass", true]] as const)(
    "gardener-run (%s) gives a seat outside the cluster opaque Forge inbox evidence",
    async (_label, apply) => {
      const output = await runAs("agent_ayse", "gardener-run", {
        store: convergingStore(),
        flags: { surface: "codex", ...(apply ? { apply: true } : {}) }
      }) as {
        mode: string;
        forgeClusterInboxUpserts: SkillImprovementRecommendation[];
        crossActorRecommendations?: Array<{ artifact: { actorIds: string[] } }>;
      };

      expect(output.mode).toBe(apply ? "apply" : "dry-run");
      expect(output.forgeClusterInboxUpserts).toHaveLength(1);
      expect(output.forgeClusterInboxUpserts[0]!.sources[0]!.evidence).toMatch(/^opaque:evidence:/);
      const evidenceSections = JSON.stringify([output.forgeClusterInboxUpserts, output.crossActorRecommendations ?? []]);
      for (const raw of RAW_CLUSTER_EVIDENCE) expect(evidenceSections).not.toContain(raw);
      if (apply) expect(output.crossActorRecommendations?.[0]?.artifact.actorIds[0]).toMatch(/^opaque:actorId:/);
    }
  );

  it("gardener-run keeps raw Forge inbox evidence for the owner seat", async () => {
    const output = await runAs("agent_codex", "gardener-run", { store: convergingStore(), flags: { surface: "codex" } }) as {
      forgeClusterInboxUpserts: SkillImprovementRecommendation[];
    };

    expect(output.forgeClusterInboxUpserts[0]!.sources[0]!.evidence).toContain("agent_readonly");
  });

  it("skill-improvements resolve answers a dismissal from outside the cluster with the projected row", async () => {
    const output = await runAs("agent_readonly", "skill-improvements:resolve", {
      flags: { resourceId: "skill_improvement_iso2_cli", resolution: "dismissed", reason: "not a workflow we run" }
    }) as { improvement: SkillImprovementRecommendation };

    const serialized = JSON.stringify(output.improvement);
    expect(output.improvement.status).toBe("dismissed");
    expect(serialized).not.toContain(RAW_EVIDENCE_MARKER);
    expect(serialized).not.toContain(RAW_RECEIPT);
    expect(output.improvement.sources[0]!.evidence).toMatch(/^opaque:evidence:/);
    expect(output.improvement.resolvedBy).toBe("agent_readonly");
  });
});

describe("hub skill-improvements list --status membership", () => {
  // The MCP twin declares the status as an enum; the CLI used to cast any string and return an
  // empty list for a misspelling such as `--status opn`.
  it("refuses an unknown status instead of returning an empty list", async () => {
    await expect(runAs("agent_codex", "skill-improvements:list", {
      argv: ["skill-improvements", "list"],
      flags: { status: "opn" }
    })).rejects.toThrow('Unknown skill-improvements status "opn". Expected one of: open, in-progress, resolved, dismissed');
  });

  it("still lists with a valid status", async () => {
    const result = await runAs("agent_codex", "skill-improvements:list", {
      argv: ["skill-improvements", "list"],
      flags: { status: "open" }
    }) as { improvements: unknown[] };
    expect(result.improvements).toHaveLength(1);
  });
});
