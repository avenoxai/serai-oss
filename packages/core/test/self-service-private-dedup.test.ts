import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  addAgentSkill,
  createDemoDataset,
  createResourceMarking,
  createSkillCandidate,
  defaultSkillForgeEmbeddingProvider,
  findBestExistingSkill,
  InMemoryHubStore,
  type HubDataset,
  type SkillCandidate
} from "../src/index.js";

const scope = { workspaceId: "ws_demo", projectId: "proj_serai" } as const;
const ownerActor = "agent_codex";
const editorActor = "agent_private_dedup_editor";
const canary = "PRIVATE_DEDUP_CANARY_NEVER_DISCLOSE";
const description = "Rotate vault credentials after an incident and verify the replacement key.";
const triggerReason = "vault credential rotation after an incident";

function fixture(status: SkillCandidate["status"] = "active"): { dataset: HubDataset; privateSkill: SkillCandidate } {
  const dataset = createDemoDataset();
  dataset.actors.push({
    id: editorActor,
    ...scope,
    ownerId: "user_ayse",
    surface: "codex",
    label: "Private dedup editor",
    displayName: "Private dedup editor",
    runtimeFamily: "coding-agent",
    connectionMode: "cli",
    capabilities: ["context-read", "skill-forge"]
  });
  const privateSkill = createSkillCandidate({
    id: "skill_private_dedup_canary",
    ...scope,
    actorId: ownerActor,
    name: "Vault Rotation Runbook",
    description,
    triggerReason,
    draftContent: `# Vault Rotation Runbook\n\n${canary}`,
    status,
    embedding: defaultSkillForgeEmbeddingProvider.embedText(`Vault Rotation Runbook ${description} ${triggerReason}`)
  });
  dataset.skills.push(privateSkill);
  dataset.resourceMarkings.push(createResourceMarking({
    ...scope,
    resourceKind: "skill",
    resourceId: privateSkill.id,
    audience: "seat-private",
    seatOwnerId: "user_avenox",
    createdBy: ownerActor
  }));
  return { dataset, privateSkill };
}

function proposal(dataset: HubDataset, overrides: Partial<Parameters<typeof addAgentSkill>[0]> = {}) {
  return addAgentSkill({
    dataset,
    ...scope,
    actorId: editorActor,
    name: "Credential Rotation Drill",
    description,
    triggerReason,
    ...overrides
  });
}

describe("addAgentSkill private dedup audience", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-10-03T10:00:00.000Z"));
  });
  afterEach(() => vi.useRealTimers());

  it("declines a hidden semantic neighbour without echoing any private channel", () => {
    const { dataset, privateSkill } = fixture();
    const result = proposal(dataset);

    expect(result.decision).toBe("must_read_similar");
    expect(result.resource).toBeUndefined();
    expect(result.similar).toBeUndefined();
    expect(result.choices).toBeUndefined();
    const rendered = JSON.stringify(result);
    expect(rendered).not.toContain(privateSkill.id);
    expect(rendered).not.toContain(privateSkill.name);
    expect(rendered).not.toContain(canary);
  });

  it("does not turn an acknowledged hidden id into an update, fork, or abandon oracle", () => {
    const { dataset, privateSkill } = fixture();
    for (const dedupDecision of ["create-new", "update-existing", "abandon"] as const) {
      const result = proposal(dataset, { acknowledgedSimilarSkillIds: [privateSkill.id], dedupDecision });
      expect(result.decision).toBe("must_read_similar");
      expect(result.resource).toBeUndefined();
      expect(result.forgeActionEvent).toBeUndefined();
      expect(JSON.stringify(result)).not.toContain(privateSkill.id);
    }
  });

  it("keeps a hidden same-slug collision reserved without disclosing its row", () => {
    const { dataset, privateSkill } = fixture();
    const result = proposal(dataset, {
      name: privateSkill.name,
      description: "Completely unrelated wording that does not rely on semantic matching.",
      triggerReason: "A separate repeated workflow."
    });

    expect(result.decision).toBe("must_read_similar");
    expect(result.resource).toBeUndefined();
    expect(JSON.stringify(result)).not.toContain(privateSkill.id);
    expect(JSON.stringify(result)).not.toContain(canary);
  });

  it("returns a readable neighbour and includes supplied readable ANN candidates only", () => {
    const { dataset, privateSkill } = fixture();
    dataset.resourceMarkings[dataset.resourceMarkings.length - 1]!.audience = "workspace-shared";
    const result = proposal(dataset);
    expect(result.similar?.[0]).toMatchObject({ skillId: privateSkill.id, name: privateSkill.name });
    expect(result.similar?.[0]?.body).toContain(canary);

    dataset.resourceMarkings[dataset.resourceMarkings.length - 1]!.audience = "seat-private";
    const match = findBestExistingSkill({
      dataset: { ...dataset, skills: [] },
      ...scope,
      actorId: editorActor,
      surface: "skill",
      task: "Vault Rotation Runbook",
      workflowSummary: description,
      correction: triggerReason,
      candidateAudience: "readable",
      annCandidates: [privateSkill]
    });
    expect(match).toBeUndefined();

    dataset.resourceMarkings[dataset.resourceMarkings.length - 1]!.audience = "workspace-shared";
    const readableAnnMatch = findBestExistingSkill({
      dataset: { ...dataset, skills: [] },
      ...scope,
      actorId: editorActor,
      surface: "skill",
      task: "Vault Rotation Runbook",
      workflowSummary: description,
      correction: triggerReason,
      candidateAudience: "readable",
      annCandidates: [privateSkill]
    });
    expect(readableAnnMatch?.skill.id).toBe(privateSkill.id);
  });

  it("withholds archived private semantic neighbours under the authoring guard", () => {
    const { dataset, privateSkill } = fixture("archived");
    const result = proposal(dataset, { acknowledgedSimilarSkillIds: [privateSkill.id], dedupDecision: "abandon" });
    expect(result.decision).toBe("must_read_similar");
    expect(result.forgeActionEvent).toBeUndefined();
    expect(JSON.stringify(result)).not.toContain(privateSkill.id);
  });

  it.each(["create-new", "update-existing", "abandon"] as const)("preserves the hidden row and refuses %s through the real store", (dedupDecision) => {
    const { dataset, privateSkill } = fixture();
    const before = structuredClone(privateSkill);
    const store = new InMemoryHubStore(dataset);
    const result = store.addAgentSkill({
      dataset,
      ...scope,
      actorId: editorActor,
      name: "Credential Rotation Drill",
      description,
      triggerReason,
      acknowledgedSimilarSkillIds: [privateSkill.id],
      dedupDecision,
      explicitHumanRequest: true
    });

    expect(result.decision).toBe("must_read_similar");
    expect(store.snapshot().skills).toEqual(dataset.skills);
    expect(store.snapshot().skills.find((skill) => skill.id === privateSkill.id)).toEqual(before);
    expect(store.snapshot().forgeActionEvents).toEqual(dataset.forgeActionEvents);
    expect(JSON.stringify(result)).not.toContain(privateSkill.id);
    expect(JSON.stringify(result)).not.toContain(canary);
  });

  it("retains the owner's readable private abandon event", () => {
    const { dataset, privateSkill } = fixture();
    const result = proposal(dataset, {
      actorId: ownerActor,
      acknowledgedSimilarSkillIds: [privateSkill.id],
      dedupDecision: "abandon"
    });

    expect(result.decision).toBe("abandon");
    expect(result.similar?.[0]?.body).toContain(canary);
    expect(result.forgeActionEvent).toMatchObject({ actionKind: "abandon", targetSkillId: privateSkill.id });
  });
});
