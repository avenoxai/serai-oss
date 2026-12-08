import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createDemoDataset } from "../src/fixtures.js";
import { persistSkillForgeEvaluationOnHostStore } from "../src/host-integration.js";
import {
  advanceRecommendationRevision,
  createForgeActionEvent,
  evaluateSkillForge,
  recordSkillForgeEvaluationAction
} from "../src/skill-forge.js";
import {
  compareForgeActionLedgerToCandidateProjection,
  computeSkillAdoptionFromDataset
} from "../src/skill-adoption.js";
import { createSkillCandidate } from "../src/skills.js";
import { InMemoryHubStore } from "../src/store.js";
import { persistForgeActionEvent, type SupabaseStoreContext } from "../src/supabase-store.js";
import type {
  HubDataset,
  ResourceContributor,
  SkillCandidate,
  SkillForgeAction,
  SkillForgeCluster
} from "../src/types.js";

const WORKSPACE = "ws_demo";
const PROJECT = "proj_serai";
const ACTOR = "agent_codex";
const SESSION = "session_forge_action_ledger";
const NOW = "2026-08-23T21:30:00.000Z";

function forgeCluster(id: string, action: SkillForgeCluster["recommendedAction"]): SkillForgeCluster {
  return {
    id,
    workspaceId: WORKSPACE,
    projectId: PROJECT,
    scope: "project",
    revision: 0,
    workflowFingerprint: `fingerprint_${id}`,
    observationIds: [],
    observationCount: 2,
    sessionCount: 2,
    actorIds: [ACTOR],
    signalKinds: ["tool-sequence"],
    recommendedAction: action,
    confidence: 0.9,
    createdAt: NOW,
    updatedAt: NOW,
    metadata: {}
  };
}

function authoredSkill(id: string, name: string, action?: SkillForgeAction): SkillCandidate {
  return createSkillCandidate({
    id,
    workspaceId: WORKSPACE,
    projectId: PROJECT,
    actorId: ACTOR,
    name,
    description: `${name} description`,
    triggerReason: `${name} trigger`,
    status: "active",
    origin: "agent",
    draftContent: `# ${name}\n\nVerified procedure.`,
    evidence: action ? { skillForge: { action } } : {}
  });
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date(NOW));
});

afterEach(() => {
  vi.useRealTimers();
});

describe("canonical Forge action ledger", () => {
  it("records create, update, merge, abandon, and no-skill at their mutation boundaries exactly once", () => {
    const createDataset = createDemoDataset();
    createDataset.skills = [];
    createDataset.skillForgeClusters = [forgeCluster("forge_create", "create-umbrella-skill")];
    const createStore = new InMemoryHubStore(createDataset);
    const createInput = {
      dataset: createStore.snapshot(),
      workspaceId: WORKSPACE,
      projectId: PROJECT,
      actorId: ACTOR,
      sessionId: SESSION,
      name: "Action ledger create",
      description: "Create a durable action ledger skill.",
      triggerReason: "A repeatable Forge workflow was accepted.",
      draftContent: "# Action ledger create\n\nUse the accepted workflow.",
      recommendationId: "forge_create",
      expectedRevision: 0,
      now: NOW
    };
    const created = createStore.addAgentSkill(createInput);
    expect(created.status).toBe("created");
    if (!created.forgeActionEvent) throw new Error("create boundary did not return its Forge action event");
    createStore.appendForgeActionEvent(created.forgeActionEvent);
    expect(createStore.snapshot().forgeActionEvents).toHaveLength(1);
    expect(createStore.snapshot().forgeActionEvents[0]).toMatchObject({
      actionKind: "create",
      recommendationId: "forge_create",
      recommendationRevision: 0,
      candidateRevision: 0,
      actorId: ACTOR,
      sessionId: SESSION
    });
    expect(() => createForgeActionEvent({
      dataset: createStore.snapshot(),
      workspaceId: WORKSPACE,
      projectId: PROJECT,
      actionKind: "create",
      decisionIdentity: "stale-create-attempt",
      recommendationId: "forge_create",
      expectedRecommendationRevision: 1,
      reason: "This stale decision must not be recorded.",
      now: NOW
    })).toThrow(/^Forge recommendation changed before this action completed; refresh and retry\.$/);

    const updateDataset = createDemoDataset();
    const updateTarget = authoredSkill("skill_update_target", "Update target");
    updateDataset.skills = [updateTarget];
    updateDataset.skillForgeClusters = [forgeCluster("forge_update", "update-existing-skill")];
    const seedContributor: ResourceContributor = {
      id: "contributor_seed",
      workspaceId: WORKSPACE,
      resourceKind: "skill",
      resourceId: updateTarget.id,
      canonicalKey: "canonical_update",
      contributorOwnerId: ACTOR,
      contributorActorId: ACTOR,
      contentHash: "content_update",
      contributionKind: "author",
      sourceReceiptIds: [],
      createdAt: NOW
    };
    updateDataset.resourceContributors = [seedContributor];
    const updateStore = new InMemoryHubStore(updateDataset);
    const updateInput = {
      workspaceId: WORKSPACE,
      projectId: PROJECT,
      actorId: ACTOR,
      proposedResourceId: updateTarget.id,
      canonicalKey: seedContributor.canonicalKey,
      contentHash: seedContributor.contentHash,
      recommendationId: "forge_update",
      expectedRevision: 0,
      sessionId: SESSION,
      now: NOW
    };
    expect(updateStore.recordSkillContribution(updateInput).resolution.action).toBe("attach");
    expect(updateStore.recordSkillContribution(updateInput).resolution.action).toBe("attach");
    expect(updateStore.snapshot().forgeActionEvents).toHaveLength(1);
    expect(updateStore.snapshot().forgeActionEvents[0]).toMatchObject({
      actionKind: "update",
      recommendationId: "forge_update",
      recommendationRevision: 0,
      targetSkillId: updateTarget.id,
      targetSkillRevision: 0
    });

    const mergeDataset = createDemoDataset();
    const alpha = authoredSkill("skill_merge_alpha", "Merge alpha");
    const beta = authoredSkill("skill_merge_beta", "Merge beta");
    mergeDataset.skills = [alpha, beta];
    mergeDataset.skillUsage = [];
    mergeDataset.skillSyncStates = [];
    mergeDataset.skillForgeClusters = [forgeCluster("forge_merge", "merge-into-umbrella")];
    const mergeStore = new InMemoryHubStore(mergeDataset);
    const mergeInput = {
      workspaceId: WORKSPACE,
      projectId: PROJECT,
      actorId: ACTOR,
      sessionId: SESSION,
      targetIds: [alpha.id, beta.id],
      mergedName: "Merged action workflow",
      mergedDescription: "One authored workflow for both source skills.",
      mergedBody: "# Merged action workflow\n\nUse the combined verified procedure.",
      recommendationId: "forge_merge",
      expectedRevision: 0,
      now: NOW
    };
    mergeStore.mergeSkills(mergeInput);
    expect(mergeStore.snapshot().forgeActionEvents).toHaveLength(1);
    expect(mergeStore.snapshot().forgeActionEvents[0]).toMatchObject({
      actionKind: "merge",
      recommendationId: "forge_merge",
      recommendationRevision: 0,
      sourceSkillIds: [alpha.id, beta.id]
    });

    const abandonDataset = createDemoDataset();
    abandonDataset.skillForgeClusters = [forgeCluster("forge_abandon", "create-umbrella-skill")];
    const abandonStore = new InMemoryHubStore(abandonDataset);
    advanceRecommendationRevision(abandonStore, {
      workspaceId: WORKSPACE,
      projectId: PROJECT,
      actorId: ACTOR,
      sessionId: SESSION,
      recommendationId: "forge_abandon",
      expectedRevision: 0,
      action: "hub_dismiss_forge_recommendation",
      reason: "The workflow is not durable enough to preserve.",
      now: NOW
    });
    advanceRecommendationRevision(abandonStore, {
      workspaceId: WORKSPACE,
      projectId: PROJECT,
      actorId: ACTOR,
      sessionId: SESSION,
      recommendationId: "forge_abandon",
      expectedRevision: 0,
      action: "hub_dismiss_forge_recommendation",
      reason: "The workflow is not durable enough to preserve.",
      now: NOW
    });
    expect(abandonStore.snapshot().forgeActionEvents).toHaveLength(1);
    expect(abandonStore.snapshot().forgeActionEvents[0]).toMatchObject({
      actionKind: "abandon",
      recommendationId: "forge_abandon",
      recommendationRevision: 0,
      reason: "The workflow is not durable enough to preserve."
    });

    const noSkillStore = new InMemoryHubStore(createDemoDataset());
    const noSkillEvaluation = evaluateSkillForge({
      dataset: noSkillStore.snapshot(),
      workspaceId: WORKSPACE,
      projectId: PROJECT,
      actorId: ACTOR,
      surface: "codex",
      sessionId: SESSION,
      task: "A one-off edit with no reusable procedure",
      toolCallCount: 0,
      sourceReceiptIds: [],
      observations: [],
      declaredNoSkillReason: "No repeatable workflow was learned."
    });
    persistSkillForgeEvaluationOnHostStore(noSkillStore, noSkillEvaluation);
    persistSkillForgeEvaluationOnHostStore(noSkillStore, noSkillEvaluation);
    expect(noSkillStore.snapshot().forgeActionEvents).toHaveLength(1);
    expect(noSkillStore.snapshot().forgeActionEvents[0]).toMatchObject({
      actionKind: "no-skill",
      actorId: ACTOR,
      sessionId: SESSION,
      reason: "No repeatable workflow was learned."
    });
  });

  // w7-echo-followups. The not-found refusal used to repeat the caller-supplied recommendation id;
  // the CLI and MCP print it verbatim. Unknown and out-of-scope ids get one id-free answer. The
  // stale-revision error still names the id: that recommendation exists in the caller's scope.
  it.each([
    ["an id that does not exist", "forge_never_created", PROJECT],
    ["an id that exists in another project", "forge_other_project", "proj_avenoxos"]
  ])("refuses %s without repeating the id and records nothing", (_label, recommendationId, projectId) => {
    const dataset = createDemoDataset();
    dataset.skillForgeClusters = [forgeCluster("forge_other_project", "create-umbrella-skill")];
    const store = new InMemoryHubStore(dataset);
    let thrown: unknown;
    try {
      createForgeActionEvent({
        dataset: store.snapshot(),
        workspaceId: WORKSPACE,
        projectId,
        actionKind: "create",
        decisionIdentity: "not-found-attempt",
        recommendationId,
        reason: "This decision names a recommendation the caller cannot read.",
        now: NOW
      });
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(Error);
    expect((thrown as Error).message).toBe("Forge recommendation was not found in this scope.");
    expect((thrown as Error).message).not.toContain(recommendationId);
    expect(store.snapshot().forgeActionEvents).toHaveLength(0);

    const staleId = "forge_other_project";
    expect(() => createForgeActionEvent({
      dataset: store.snapshot(),
      workspaceId: WORKSPACE,
      projectId: PROJECT,
      actionKind: "create",
      decisionIdentity: "stale-attempt",
      recommendationId: staleId,
      expectedRecommendationRevision: 4,
      reason: "A readable recommendation at the wrong revision.",
      now: NOW
    })).toThrow(/^Forge recommendation changed before this action completed; refresh and retry\.$/);
    try {
      createForgeActionEvent({
        dataset: store.snapshot(), workspaceId: WORKSPACE, projectId: PROJECT,
        actionKind: "create", decisionIdentity: "stale-no-echo", recommendationId: staleId,
        expectedRecommendationRevision: 4, reason: "No caller input in the error.", now: NOW
      });
    } catch (error) {
      expect((error as Error).message).not.toContain(staleId);
    }
  });

  it("keeps the write path dark and non-failing when forge_action_events is absent", async () => {
    const dataset = createDemoDataset();
    const event = createForgeActionEvent({
      dataset,
      workspaceId: WORKSPACE,
      projectId: PROJECT,
      actionKind: "no-skill",
      decisionIdentity: { sessionId: SESSION },
      actorId: ACTOR,
      sessionId: SESSION,
      reason: "No reusable procedure.",
      now: NOW
    });
    let attempts = 0;
    const ctx = {
      client: {
        from: (table: string) => ({
          upsert: async () => {
            if (table === "forge_action_events") attempts += 1;
            return {
              data: null,
              error: table === "forge_action_events"
                ? { code: "PGRST205", message: "Could not find forge_action_events in the schema cache" }
                : null
            };
          }
        })
      },
      resolveScope: async () => ({
        workspaceId: "00000000-0000-4000-8000-000000000101",
        projectId: "00000000-0000-4000-8000-000000000102",
        ownerId: "00000000-0000-4000-8000-000000000103",
        scope: "project"
      }),
      resolveOptionalActorId: async () => null,
      resolveAlias: (value: string) => value,
      resolvePersistedReceiptId: () => undefined,
      recordStoreWrite: () => undefined,
      isMissingTableError: (error: unknown) => {
        if (!error || typeof error !== "object" || !("code" in error)) return false;
        return error.code === "PGRST205";
      }
    } as unknown as SupabaseStoreContext;

    await expect(persistForgeActionEvent(ctx, event)).resolves.toBeUndefined();
    expect(attempts).toBe(1);

    const mutationStore = new InMemoryHubStore(createDemoDataset());
    recordSkillForgeEvaluationAction(mutationStore, evaluateSkillForge({
      dataset: mutationStore.snapshot(),
      workspaceId: WORKSPACE,
      projectId: PROJECT,
      actorId: ACTOR,
      surface: "codex",
      sessionId: "session_dark_table",
      toolCallCount: 0,
      declaredNoSkillReason: "Dark ledger must not block closeout."
    }));
    expect(mutationStore.snapshot().forgeActionEvents).toHaveLength(1);
  });

  it("redacts and bounds secret-shaped Forge ledger persistence failures", async () => {
    const dataset = createDemoDataset();
    const event = createForgeActionEvent({
      dataset,
      workspaceId: WORKSPACE,
      projectId: PROJECT,
      actionKind: "no-skill",
      decisionIdentity: { sessionId: SESSION },
      actorId: ACTOR,
      sessionId: SESSION,
      reason: "No reusable procedure.",
      now: NOW
    });
    const secret = ["sk", "-FAKE_TEST_FORGE_TOKEN_xxxxxxxxxxxxxxxxxxxxx"].join("");
    const unsafeMessage = `database rejected credential ${secret} ${"q".repeat(1_200)}`;
    const ctx = {
      client: {
        from: () => ({
          upsert: async () => ({ data: null, error: { message: unsafeMessage } })
        })
      },
      resolveScope: async () => ({
        workspaceId: "00000000-0000-4000-8000-000000000101",
        projectId: "00000000-0000-4000-8000-000000000102",
        ownerId: "00000000-0000-4000-8000-000000000103",
        scope: "project"
      }),
      resolveOptionalActorId: async () => null,
      resolveAlias: (value: string) => value,
      resolvePersistedReceiptId: () => undefined,
      recordStoreWrite: () => undefined,
      isMissingTableError: () => false
    } as unknown as SupabaseStoreContext;

    const failure = await persistForgeActionEvent(ctx, event).catch((error: unknown) => error);

    expect(failure).toBeInstanceOf(Error);
    const message = (failure as Error).message;
    expect(message).toContain("forge_action_events insert failed:");
    expect(message).toMatch(/\[(?:REDACTED:[^\]]+|redacted)\]/);
    expect(message).not.toContain(secret);
    expect(message).toContain("...[truncated]");
    expect(message.length).toBeLessThan(900);
  });

  it("classifies shadow agreement and divergence without inferring missing history", () => {
    const dataset = createDemoDataset();
    const update = authoredSkill("skill_shadow_update", "Shadow update", "update-existing-skill");
    const create = authoredSkill("skill_shadow_create", "Shadow create", "create-umbrella-skill");
    dataset.skills = [update, create];
    const updateEvent = createForgeActionEvent({
      dataset,
      workspaceId: WORKSPACE,
      projectId: PROJECT,
      actionKind: "update",
      decisionIdentity: "shadow-update",
      targetSkillId: update.id,
      reason: "Updated the existing skill.",
      now: NOW
    });
    const createEvent = createForgeActionEvent({
      dataset,
      workspaceId: WORKSPACE,
      projectId: PROJECT,
      actionKind: "create",
      decisionIdentity: "shadow-create",
      candidateId: create.id,
      reason: "Created the umbrella skill.",
      now: NOW
    });

    expect(compareForgeActionLedgerToCandidateProjection({
      ledgerEvents: [updateEvent, createEvent],
      candidates: dataset.skills
    })).toMatchObject({
      classification: "agreement",
      ledgerCounts: { create: 1, update: 1, merge: 0, abandon: 0, "no-skill": 0 },
      candidateProjectionCounts: { create: 1, update: 1, merge: 0, abandon: 0, "no-skill": 0 }
    });

    expect(compareForgeActionLedgerToCandidateProjection({
      ledgerEvents: [],
      candidates: dataset.skills
    })).toMatchObject({
      classification: "divergence",
      ledgerCounts: { create: 0, update: 0, merge: 0, abandon: 0, "no-skill": 0 },
      delta: { create: -1, update: -1, merge: 0, abandon: 0, "no-skill": 0 }
    });
  });

  it("leaves the authoritative candidate-evidence adoption projection unchanged", () => {
    const dataset: HubDataset = createDemoDataset();
    dataset.skills = [authoredSkill("skill_projection", "Projection", "update-loaded-skill")];
    const before = computeSkillAdoptionFromDataset(dataset, {
      workspaceId: WORKSPACE,
      projectId: PROJECT
    }, { now: NOW });
    dataset.forgeActionEvents.push(createForgeActionEvent({
      dataset,
      workspaceId: WORKSPACE,
      projectId: PROJECT,
      actionKind: "merge",
      decisionIdentity: "shadow-only-event",
      sourceSkillIds: [dataset.skills[0]!.id],
      reason: "Shadow-only evidence must not cut over the reader.",
      now: NOW
    }));
    const after = computeSkillAdoptionFromDataset(dataset, {
      workspaceId: WORKSPACE,
      projectId: PROJECT
    }, { now: NOW });

    expect(after).toEqual(before);
    expect(after.forgeActivity).toMatchObject({
      basis: "candidate-evidence",
      actionBreakdown: { "update-loaded-skill": 1 },
      updateActions: 1,
      createActions: 0
    });
  });
});
