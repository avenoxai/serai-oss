import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  addAgentSkill,
  createDemoDataset,
  createResourceMarking,
  createSkillCandidate,
  hashReceipt,
  InMemoryHubStore,
  saveSkillBody,
  sha256,
  type SkillSaveStore
} from "../src/index.js";

describe("saveSkillBody private abandon projection", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-10-03T10:00:00.000Z"));
  });
  afterEach(() => vi.useRealTimers());

  it("keeps the private abandon audit but withholds its target id and hashes the disclosed view", async () => {
    const dataset = createDemoDataset();
    const privateSkill = createSkillCandidate({
      id: "skill_private_abandon_target",
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      name: "Private Rotation Oracle",
      description: "Rotate vault credentials after an incident and verify the replacement key.",
      triggerReason: "vault credential rotation after an incident",
      draftContent: "# Private Rotation Oracle\n\nPRIVATE_ABANDON_CANARY",
      status: "active"
    });
    dataset.skills.push(privateSkill);
    dataset.resourceMarkings.push(createResourceMarking({
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      resourceKind: "skill",
      resourceId: privateSkill.id,
      audience: "seat-private",
      seatOwnerId: "user_avenox",
      createdBy: "agent_codex"
    }));
    dataset.actors.push({
      id: "agent_private_abandon_editor",
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      ownerId: "user_ayse",
      surface: "codex",
      label: "Private abandon editor",
      displayName: "Private abandon editor",
      runtimeFamily: "coding-agent",
      connectionMode: "cli",
      capabilities: ["context-read", "skill-forge"]
    });

    const store = new InMemoryHubStore(dataset);
    let privateReceiptHash: string | undefined;
    const recording: SkillSaveStore = {
      snapshot: () => store.snapshot(),
      addAgentSkill: (input) => {
        const unmarked = { ...store.snapshot(), resourceMarkings: [] };
        const result = addAgentSkill({ ...input, dataset: unmarked, explicitHumanRequest: true });
        result.receipt = store.appendReceipt(result.receipt);
        privateReceiptHash = result.receipt.outputHash;
        if (result.forgeActionEvent) store.appendForgeActionEvent(result.forgeActionEvent);
        return result;
      },
      appendSkillCandidate: (candidate) => store.appendSkillCandidate(candidate),
      appendReceipt: (receipt) => store.appendReceipt(receipt),
      upsertSkillSyncState: (state) => store.upsertSkillSyncState(state),
      appendResourceVersion: (version) => store.appendResourceVersion(version),
      listResourceVersionHistory: (input) => store.listResourceVersionHistory(input)
    };

    const result = await saveSkillBody({
      store: recording,
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_private_abandon_editor",
      slug: "credential-rotation-drill",
      name: "Credential Rotation Drill",
      description: privateSkill.description,
      triggerReason: privateSkill.triggerReason,
      body: "# Credential Rotation Drill\n\nRotate credentials safely.",
      acknowledgedSimilarSkillIds: [privateSkill.id],
      dedupDecision: "abandon",
      install: () => undefined,
      flush: async () => undefined
    });

    expect(result.saved).toBe(false);
    expect(result.selfService?.forgeActionEvent).toBeUndefined();
    expect(JSON.stringify(result)).not.toContain(privateSkill.id);
    expect(JSON.stringify(result)).not.toContain("PRIVATE_ABANDON_CANARY");
    expect(store.snapshot().forgeActionEvents).toEqual([
      expect.objectContaining({ actionKind: "abandon", targetSkillId: privateSkill.id })
    ]);
    expect(store.snapshot().receipts.at(-1)?.outputHash).toBe(privateReceiptHash);
    expect(result.receipt?.outputHash).not.toBe(privateReceiptHash);
    expect(result.receipt?.outputHash).toBe(sha256({
      decision: "abandon",
      status: "abandoned",
      reason: result.reason,
      similar: []
    }));
    // The disclosed copy must verify on its own; the durable private row and its next
    // ledger link must still verify against the original private audit hash.
    const { receiptHash: disclosedHash, ...disclosedReceipt } = result.receipt!;
    expect(disclosedHash).toBe(hashReceipt(disclosedReceipt));
    const privateReceipt = store.snapshot().receipts.at(-1)!;
    const { receiptHash: privateHash, ...privateFields } = privateReceipt;
    expect(privateHash).toBe(hashReceipt(privateFields));
    const next = store.appendReceipt({ ...privateReceipt, id: "receipt_after_private_abandon" });
    expect(next.previousReceiptHash).toBe(privateHash);
    expect(next.sequence).toBe(privateReceipt.sequence! + 1);
  });

  it("retains the visible abandon event and the original verifiable receipt", async () => {
    const dataset = createDemoDataset();
    const visibleSkill = createSkillCandidate({
      id: "skill_visible_abandon_target",
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      name: "Owner Rotation Runbook",
      description: "Rotate vault credentials after an incident and verify the replacement key.",
      triggerReason: "vault credential rotation after an incident",
      draftContent: "# Owner Rotation Runbook\n\nVISIBLE_ABANDON_CANARY",
      status: "active"
    });
    dataset.skills.push(visibleSkill);
    const store = new InMemoryHubStore(dataset);
    const result = await saveSkillBody({
      store,
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      slug: "credential-rotation-drill",
      name: "Credential Rotation Drill",
      description: visibleSkill.description,
      triggerReason: visibleSkill.triggerReason,
      body: "# Credential Rotation Drill\n\nRotate credentials safely.",
      acknowledgedSimilarSkillIds: [visibleSkill.id],
      dedupDecision: "abandon",
      install: () => undefined,
      flush: async () => undefined
    });

    expect(result.saved).toBe(false);
    expect(result.selfService?.decision).toBe("abandon");
    expect(result.selfService?.forgeActionEvent).toMatchObject({ actionKind: "abandon", targetSkillId: visibleSkill.id });
    expect(result.similar?.[0]?.body).toContain("VISIBLE_ABANDON_CANARY");
    expect(result.receipt).toEqual(store.snapshot().receipts.at(-1));
    const { receiptHash, ...receiptFields } = result.receipt!;
    expect(receiptHash).toBe(hashReceipt(receiptFields));
  });
});
