import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createDemoDataset } from "../src/fixtures.js";
import { aggregateSkillForgeObservations } from "../src/skill-forge-aggregation.js";
import { buildSkillImprovementQueue } from "../src/skill-gardener.js";
import { planSkillCuration } from "../src/skill-forge/curation.js";
import {
  resolveSkillForgeDedupThresholds,
  skillForgeDedupThresholds,
  skillForgeEmbeddingMetadata,
  type SkillForgeEmbeddingProvider
} from "../src/skill-forge/embeddings.js";
import { createSkillForgeObservation } from "../src/skill-forge/evaluate.js";
import { createSkillCandidate } from "../src/skills.js";
import { applyTuningOverrides, DEFAULT_TUNING } from "../src/tuning/index.js";
import type { SkillUsageRecord } from "../src/types.js";

const NOW = "2026-08-13T12:00:00.000Z";

const tunedDedup = applyTuningOverrides(DEFAULT_TUNING, {
  "skillForge.mergeCandidateThreshold": 0.75,
  "skillForge.duplicateSimilarityThreshold": 0.88
}, 1);

function providerFor(vectors: Record<string, number[]>): SkillForgeEmbeddingProvider {
  return {
    name: "test-lexical",
    model: "test-token-space",
    inputVersion: "test-token-space-v1",
    dimensions: 2,
    embedText(value) {
      return vectors[value] ?? [0, 1];
    }
  };
}

function observation(
  provider: SkillForgeEmbeddingProvider,
  overrides: Partial<ReturnType<typeof createSkillForgeObservation>> = {}
) {
  return {
    ...createSkillForgeObservation({
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      sessionId: "session_a",
      surface: "codex",
      eventName: "PostToolUse",
      task: "release verification workflow",
      summary: "release verification workflow",
      signalKinds: ["tool-sequence"],
      sourceReceiptIds: ["receipt_threshold_space"],
      embeddingProvider: provider
    }),
    ...overrides
  };
}

function usageRecord(input: {
  id: string;
  name: string;
  useCount: number;
}): SkillUsageRecord {
  return {
    id: `usage_${input.id}`,
    workspaceId: "ws_demo",
    projectId: "proj_serai",
    scope: "project",
    skillId: input.id,
    name: input.name,
    origin: "gardener",
    lifecycleState: "active",
    agentCreated: true,
    pinned: false,
    viewCount: 0,
    useCount: input.useCount,
    patchCount: 0,
    createdAt: NOW,
    updatedAt: NOW
  };
}

describe("Skill Forge dedup threshold tuning", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(NOW));
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("resolves per-workspace thresholds without changing the public default values", () => {
    expect(resolveSkillForgeDedupThresholds()).toEqual({
      duplicate: 0.92,
      mergeCandidate: 0.84
    });
    expect(resolveSkillForgeDedupThresholds(tunedDedup)).toEqual({
      duplicate: 0.88,
      mergeCandidate: 0.75
    });
    expect(skillForgeDedupThresholds).toEqual({
      duplicate: 0.92,
      mergeCandidate: 0.84
    });
  });

  it("threads tuning through aggregation action thresholds and clustering defaults", () => {
    const provider = providerFor({});
    const metadata = skillForgeEmbeddingMetadata({
      provider: provider.name,
      model: provider.model,
      inputVersion: provider.inputVersion,
      dims: provider.dimensions
    });
    const dataset = createDemoDataset();
    dataset.skills = [createSkillCandidate({
      id: "skill_threshold_target",
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      name: "Threshold target",
      description: "Threshold target",
      triggerReason: "Threshold target",
      status: "active",
      embedding: [0.9, 0.4358898944],
      embeddingMetadata: metadata
    })];
    dataset.skillForgeObservations = [
      observation(provider, { id: "obs_threshold_a", workflowFingerprint: "wf_threshold", sessionId: "session_a", embedding: [1, 0] }),
      observation(provider, { id: "obs_threshold_b", workflowFingerprint: "wf_threshold", sessionId: "session_b", embedding: [1, 0] }),
      observation(provider, { id: "obs_threshold_c", workflowFingerprint: "wf_threshold", sessionId: "session_b", embedding: [1, 0] })
    ];

    const defaultCluster = aggregateSkillForgeObservations({
      dataset,
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      embeddingProvider: provider
    })[0]!;
    const tunedCluster = aggregateSkillForgeObservations({
      dataset,
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      embeddingProvider: provider,
      tuning: tunedDedup
    })[0]!;

    expect(defaultCluster.recommendedAction).toBe("merge-into-umbrella");
    expect(tunedCluster.recommendedAction).toBe("update-existing-skill");
    expect(tunedCluster.metadata?.threshold).toEqual(resolveSkillForgeDedupThresholds(tunedDedup));
    expect(tunedCluster.metadata?.aggregationSimilarityThreshold).toBe(0.75);
  });

  it("threads tuning through curation merge eligibility", () => {
    const provider = providerFor({
      "Alpha verification": [1, 0],
      "Beta verification": [0.8, 0.6]
    });
    const dataset = createDemoDataset();
    dataset.skills = [];
    dataset.skillUsage = [
      usageRecord({ id: "skill_alpha", name: "Alpha verification", useCount: 4 }),
      usageRecord({ id: "skill_beta", name: "Beta verification", useCount: 1 })
    ];

    const defaultPlan = planSkillCuration({
      dataset,
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      now: NOW,
      embeddingProvider: provider
    });
    const tunedPlan = planSkillCuration({
      dataset,
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      now: NOW,
      embeddingProvider: provider,
      tuning: tunedDedup
    });

    expect(defaultPlan.actions.filter((action) => action.type === "merge-into-umbrella")).toHaveLength(0);
    expect(tunedPlan.actions).toContainEqual(expect.objectContaining({
      type: "merge-into-umbrella",
      skillId: "skill_beta",
      targetSkillId: "skill_alpha"
    }));
  });

  it("threads tuning through gardener staged-candidate near-duplicate detection", () => {
    const alphaText = "Alpha verification Alpha verification Repeated release verification";
    const betaText = "Beta verification Beta verification Repeated release verification";
    const provider = providerFor({
      [alphaText]: [1, 0],
      [betaText]: [0.8, 0.6]
    });
    const dataset = createDemoDataset();
    dataset.skills = [
      createSkillCandidate({
        id: "skill_candidate_alpha",
        workspaceId: "ws_demo",
        projectId: "proj_serai",
        name: "Alpha verification",
        description: "Alpha verification",
        triggerReason: "Repeated release verification",
        origin: "gardener",
        status: "candidate"
      }),
      createSkillCandidate({
        id: "skill_candidate_beta",
        workspaceId: "ws_demo",
        projectId: "proj_serai",
        name: "Beta verification",
        description: "Beta verification",
        triggerReason: "Repeated release verification",
        origin: "gardener",
        status: "candidate"
      })
    ];

    const defaultQueue = buildSkillImprovementQueue(dataset, {
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      now: NOW,
      embeddingProvider: provider
    });
    const tunedQueue = buildSkillImprovementQueue(dataset, {
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      now: NOW,
      embeddingProvider: provider,
      tuning: tunedDedup
    });

    expect(defaultQueue).toHaveLength(0);
    expect(tunedQueue).toHaveLength(2);
    expect(tunedQueue.every((item) => item.sources.some((source) => source.kind === "near-duplicate"))).toBe(true);
  });
});

describe("Skill Forge aggregation embedding-space guard", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(NOW));
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  const remoteMetadata = skillForgeEmbeddingMetadata({
    provider: "gemini",
    model: "gemini-embedding-001",
    inputVersion: "remote-skill-v1",
    dims: 2
  });

  it("does not treat an incomparable stored vector as a similarity match", () => {
    const provider = providerFor({
      "Unrelated billing cleanup Unrelated billing cleanup Billing cleanup": [0, 1]
    });
    const dataset = createDemoDataset();
    dataset.skills = [createSkillCandidate({
      id: "skill_remote_impostor",
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      name: "Unrelated billing cleanup",
      description: "Unrelated billing cleanup",
      triggerReason: "Billing cleanup",
      status: "active",
      embedding: [1, 0],
      embeddingMetadata: remoteMetadata
    })];
    dataset.skillForgeObservations = [
      observation(provider, { id: "obs_space_a", workflowFingerprint: "wf_space", sessionId: "session_a", embedding: [1, 0] }),
      observation(provider, { id: "obs_space_b", workflowFingerprint: "wf_space", sessionId: "session_b", embedding: [1, 0] }),
      observation(provider, { id: "obs_space_c", workflowFingerprint: "wf_space", sessionId: "session_b", embedding: [1, 0] })
    ];

    const cluster = aggregateSkillForgeObservations({
      dataset,
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      embeddingProvider: provider
    })[0]!;

    expect(cluster.recommendedAction).toBe("create-umbrella-skill");
    expect(cluster.recommendedSkillId).toBeUndefined();
    expect(cluster.metadata?.similarity).toBe(0);
  });

  it("falls back to a lexical vector and ranks a near-identical skill above threshold", () => {
    const nearSkillText = "Release verification workflow Release verification workflow Repeat release verification workflow";
    const provider = providerFor({
      [nearSkillText]: [1, 0]
    });
    const dataset = createDemoDataset();
    dataset.skills = [createSkillCandidate({
      id: "skill_near_release_verification",
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      name: "Release verification workflow",
      description: "Release verification workflow",
      triggerReason: "Repeat release verification workflow",
      status: "active",
      embedding: [0, 1],
      embeddingMetadata: remoteMetadata
    })];
    dataset.skillForgeObservations = [
      observation(provider, { id: "obs_fallback_a", workflowFingerprint: "wf_fallback", sessionId: "session_a", embedding: [1, 0] }),
      observation(provider, { id: "obs_fallback_b", workflowFingerprint: "wf_fallback", sessionId: "session_b", embedding: [1, 0] }),
      observation(provider, { id: "obs_fallback_c", workflowFingerprint: "wf_fallback", sessionId: "session_b", embedding: [1, 0] })
    ];

    const cluster = aggregateSkillForgeObservations({
      dataset,
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      embeddingProvider: provider
    })[0]!;

    expect(cluster.recommendedAction).toBe("update-existing-skill");
    expect(cluster.recommendedSkillId).toBe("skill_near_release_verification");
    expect(cluster.metadata?.similarity).toBe(1);
  });
});
