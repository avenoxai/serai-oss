import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createDemoDataset } from "../src/fixtures.js";
import { evaluateHookEvent } from "../src/harness.js";
import { createSkillForgeObservation } from "../src/skill-forge.js";
import {
  cosineSimilarity,
  defaultSkillForgeEmbeddingProvider,
  guardedCosineSimilarity,
  resolveSkillForgeDedupThresholds,
  SKILL_FORGE_CLUSTER_EVIDENCE_FLOOR,
  skillForgeEmbeddingMetadata,
  type SkillForgeEmbeddingProvider
} from "../src/skill-forge/embeddings.js";
import { sha256 } from "../src/receipt.js";
import { skillForgeAggregateWatermark, stampSkillForgeAggregateProvenance } from "../src/skill-forge/provenance.js";
import { createSkillCandidate, isNoiseSkillCandidateName, slugifySkillName } from "../src/skills.js";
import { evaluateFirstMintBackpressure } from "../src/skill-forge/decision.js";
import { excludeBenchSkills } from "../src/skill-telemetry-scope.js";
import { InMemoryHubStore } from "../src/store.js";
import type {
  HookEvaluationInput,
  HubDataset,
  SkillCandidate,
  SkillForgeCluster,
  SkillForgeObservation,
  SkillForgeRecommendedAction
} from "../src/types.js";
import {
  CROSS_ACTOR_RECOMMENDATION_TOOL_NAME,
  aggregateSkillForgeObservations,
  emitCrossActorClusterRecommendationsOnStore,
  suppressedLowSignalObservationCount
} from "../src/skill-forge-aggregation.js";

function fakeEmbeddingProvider(vectors: Record<string, number[]>) {
  return {
    embedText(value: string) {
      return vectors[value] ?? [1, 0];
    }
  };
}

function observation(overrides: Partial<ReturnType<typeof createSkillForgeObservation>> = {}) {
  return {
    ...createSkillForgeObservation({
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      sessionId: "session_a",
      surface: "codex",
      eventName: "PostToolUse",
      task: "repeatable repo verification",
      toolName: "pnpm.test",
      signalKinds: ["tool-sequence"],
      sourceReceiptIds: ["receipt_context"],
      embeddingProvider: fakeEmbeddingProvider({})
    }),
    ...overrides
  };
}

describe("Skill Forge aggregate provenance membership", () => {
  it("indexes a 1k-id aggregate before selecting provenance from 10k observations", () => {
    const dataset = createDemoDataset();
    dataset.skills = [];
    dataset.skillForgeClusters = [];
    dataset.skillForgeObservations = Array.from({ length: 1_000 }, (_, index) =>
      observation({
        id: `obs_provenance_${String(index).padStart(5, "0")}`,
        workflowFingerprint: "wf_provenance_membership",
        sessionId: `session_${index}`,
        summary: "repeatable indexed provenance verification",
        embedding: [1, 0],
        createdAt: `2026-05-20T12:${String(Math.floor(index / 60)).padStart(2, "0")}:${String(index % 60).padStart(2, "0")}.000Z`
      })
    );
    const cluster = aggregateSkillForgeObservations({
      dataset,
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      now: "2026-05-21T00:00:00.000Z",
      minObservationCount: 1,
      minSessionCount: 1,
      maxObservationsPerGroup: 1_000
    })[0]!;
    const allObservations = [
      ...dataset.skillForgeObservations,
      ...Array.from({ length: 9_000 }, (_, offset) =>
        observation({
          id: `obs_unrelated_${String(offset).padStart(5, "0")}`,
          workflowFingerprint: "wf_unrelated",
          sessionId: `unrelated_session_${offset}`,
          embedding: [0, 1]
        })
      )
    ];
    const nativeIncludes = Array.prototype.includes;
    let clusterMembershipScans = 0;
    const includesSpy = vi.spyOn(Array.prototype, "includes").mockImplementation(function (this: unknown[], searchElement: unknown, fromIndex?: number) {
      if (this === cluster.observationIds) clusterMembershipScans += 1;
      return nativeIncludes.call(this, searchElement, fromIndex);
    });

    try {
      const stamped = stampSkillForgeAggregateProvenance(cluster, allObservations);

      expect(cluster.observationIds).toHaveLength(1_000);
      expect(allObservations).toHaveLength(10_000);
      expect(stamped.metadata?.aggregateWatermark).toEqual(cluster.metadata?.aggregateWatermark);
      expect(stamped.metadata?.observationProvenance).toEqual(cluster.metadata?.observationProvenance);
      expect(clusterMembershipScans).toBe(0);
    } finally {
      includesSpy.mockRestore();
    }
  });

  it("orders observations by instant across timezone offsets when grouping and pruning", () => {
    const dataset = createDemoDataset();
    dataset.skills = [];
    dataset.skillForgeClusters = [];
    const early = observation({
      id: "obs_early",
      workflowFingerprint: "wf_offset",
      sessionId: "session_1",
      summary: "repeatable offset verification",
      embedding: [1, 0],
      createdAt: "2026-06-12T13:00:00+03:00"
    });
    const late = observation({
      id: "obs_late",
      workflowFingerprint: "wf_offset",
      sessionId: "session_2",
      summary: "repeatable offset verification",
      embedding: [1, 0],
      createdAt: "2026-06-12T11:00:00.000Z"
    });
    dataset.skillForgeObservations = [early, late];

    const clusters = aggregateSkillForgeObservations({
      dataset,
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      minObservationCount: 1,
      minSessionCount: 1,
      maxObservationsPerGroup: 1
    });

    expect(clusters).toHaveLength(1);
    expect(clusters[0]!.observationIds).toEqual(["obs_late"]);
  });
});

// Maintainer follow-up: the Set lookup must select, and refuse, exactly what includes() did.
describe("Skill Forge aggregate provenance selection", () => {
  const at = (second: number) => `2026-05-20T12:00:${String(second).padStart(2, "0")}.000Z`;
  const obs = (id: string, second: number) => observation({ id, createdAt: at(second) });
  const cluster = (observationIds: string[]): HubDataset["skillForgeClusters"][number] => ({
    id: "cluster_selection",
    workspaceId: "ws_demo",
    projectId: "proj_serai",
    scope: "project",
    workflowFingerprint: "wf_selection",
    observationIds,
    observationCount: observationIds.length,
    sessionCount: 1,
    actorIds: ["agent_codex"],
    signalKinds: ["tool-sequence"],
    recommendedAction: "create-umbrella-skill",
    confidence: 0.9,
    createdAt: at(0),
    updatedAt: at(0)
  });

  it("stamps the same watermark whatever order the observations and the ids arrive in", () => {
    const rows = [obs("obs_c", 3), obs("obs_x", 9), obs("obs_a", 1), obs("obs_b", 2)];
    const forward = stampSkillForgeAggregateProvenance(cluster(["obs_a", "obs_b", "obs_c"]), rows);
    const reversed = stampSkillForgeAggregateProvenance(cluster(["obs_c", "obs_b", "obs_a"]), [...rows].reverse());

    expect(forward.metadata?.aggregateWatermark).toEqual({
      schemaVersion: "serai.skill-forge-aggregate-watermark.v2",
      firstAt: at(1),
      throughAt: at(3),
      firstObservationId: "obs_a",
      throughObservationId: "obs_c",
      observationCount: 3,
      observationHash: sha256(["serai.skill-forge-aggregate-watermark.v2", ["obs_a", "obs_b", "obs_c"]])
    });
    expect(reversed.metadata?.aggregateWatermark).toEqual(forward.metadata?.aggregateWatermark);
    expect(forward.metadata?.observationProvenance).toEqual({ ids: ["obs_a", "obs_b", "obs_c"], hash: sha256(["obs_a", "obs_b", "obs_c"]) });
    expect(forward.observationIds).toEqual(["obs_a", "obs_b", "obs_c"]);
  });

  it("determines firstAt and throughAt across differing timezone offsets without string compare inversion", () => {
    const early = { ...obs("obs_early", 1), createdAt: "2026-06-12T13:00:00+03:00" };
    const late = { ...obs("obs_late", 2), createdAt: "2026-06-12T11:00:00.000Z" };
    const watermark = skillForgeAggregateWatermark([late, early]);
    const stamped = stampSkillForgeAggregateProvenance(cluster(["obs_early", "obs_late"]), [late, early]);
    expect(stamped.metadata?.aggregateWatermark).toEqual(watermark);

    expect(watermark?.firstObservationId).toBe("obs_early");
    expect(watermark?.firstAt).toBe("2026-06-12T13:00:00+03:00");
    expect(watermark?.throughObservationId).toBe("obs_late");
    expect(watermark?.throughAt).toBe("2026-06-12T11:00:00.000Z");
  });

  it.each([
    { label: "an id has no observation", ids: ["obs_a", "obs_gone"], rows: [obs("obs_a", 1)] },
    { label: "no id has an observation", ids: ["obs_gone"], rows: [obs("obs_a", 1)] },
    { label: "the cluster lists no ids", ids: [], rows: [obs("obs_a", 1)] },
    { label: "the cluster repeats an id", ids: ["obs_a", "obs_a"], rows: [obs("obs_a", 1)] },
    { label: "an observation row is repeated", ids: ["obs_a"], rows: [obs("obs_a", 1), obs("obs_a", 1)] }
  ])("refuses incomplete provenance when $label", ({ ids, rows }) => {
    expect(() => stampSkillForgeAggregateProvenance(cluster(ids), rows))
      .toThrow(/^Skill Forge cluster cluster_selection does not have complete observation provenance\.$/);
  });
});

describe("aggregateSkillForgeObservations low-signal suppression", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-05-20T12:00:00.000Z"));
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("suppresses otherwise eligible clusters made only from legacy untitled-task template noise", () => {
    const dataset = createDemoDataset();
    dataset.skillForgeObservations = Array.from({ length: 23 }, (_, index) =>
      observation({
        id: `obs_noise_${index}`,
        eventName: "Stop",
        workflowFingerprint: "wf_noise",
        sessionId: index % 2 === 0 ? "session_noise_a" : "session_noise_b",
        summary: "Session stopped for untitled task",
        signalKinds: ["receipt-threshold"],
        embedding: [1, 0],
        createdAt: `2026-05-20T12:${String(index).padStart(2, "0")}:00.000Z`
      })
    );

    const clusters = aggregateSkillForgeObservations({
      dataset,
      workspaceId: "ws_demo",
      projectId: "proj_serai"
    });

    expect(clusters).toHaveLength(0);
    expect(clusters.suppressedLowSignal).toBe(23);
    expect(suppressedLowSignalObservationCount(clusters)).toBe(23);
  });

  it("does not fabricate session diversity from sessionless observation ids", () => {
    const dataset = createDemoDataset();
    dataset.skillForgeObservations = ["a", "b", "c"].map((suffix, index) =>
      observation({
        id: `obs_sessionless_${suffix}`,
        sessionId: undefined,
        workflowFingerprint: "wf_sessionless",
        summary: "meaningful repeatable sessionless verification workflow",
        embedding: [1, 0],
        createdAt: `2026-05-20T12:0${index}:00.000Z`
      })
    );

    expect(aggregateSkillForgeObservations({
      dataset,
      workspaceId: "ws_demo",
      projectId: "proj_serai"
    })).toHaveLength(0);
  });

  // Updated for FORGE-NOISE-0925: this used to pin `create-umbrella-skill` with the candidate slug
  // `stop-task-harden-observation-summaries-session-tools-pnpm-test`, i.e. the hook-summary name
  // shape that leaked into the live inbox. The low-signal invariant it guards is unchanged: task-
  // bearing summaries are real evidence and are NOT suppressed. They just cannot name a new skill.
  it("keeps task-bearing hook summaries as unsuppressed evidence without proposing a skill named after them", () => {
    const dataset = createDemoDataset();
    dataset.skillForgeObservations = [
      observation({ id: "obs_meaningful_a", workflowFingerprint: "wf_meaningful", sessionId: "session_a", summary: "Stop task harden observation summaries session tools pnpm.test", embedding: [1, 0] }),
      observation({ id: "obs_meaningful_b", workflowFingerprint: "wf_meaningful", sessionId: "session_b", summary: "PreCompact task harden observation summaries session tools pnpm.typecheck", embedding: [1, 0] }),
      observation({ id: "obs_meaningful_c", workflowFingerprint: "wf_meaningful", sessionId: "session_b", summary: "Stop task harden observation summaries session tools pnpm.build", embedding: [1, 0] })
    ];

    const clusters = aggregateSkillForgeObservations({
      dataset,
      workspaceId: "ws_demo",
      projectId: "proj_serai"
    });

    expect(clusters).toHaveLength(1);
    expect(suppressedLowSignalObservationCount(clusters)).toBe(0);
    expect(clusters[0]?.observationIds).toEqual(["obs_meaningful_a", "obs_meaningful_b", "obs_meaningful_c"]);
    expect(clusters[0]?.recommendedAction).toBe("record-no-skill");
    expect(clusters[0]?.metadata?.candidateSlug).toBeUndefined();
  });

  it("preserves review revision and action metadata when fresh evidence refreshes a cluster", () => {
    const dataset = createDemoDataset();
    dataset.skillForgeObservations = [
      observation({ id: "obs_revision_a", workflowFingerprint: "wf_revision", sessionId: "session_a", summary: "repeatable release verification", embedding: [1, 0] }),
      observation({ id: "obs_revision_b", workflowFingerprint: "wf_revision", sessionId: "session_b", summary: "repeatable release verification", embedding: [1, 0] }),
      observation({ id: "obs_revision_c", workflowFingerprint: "wf_revision", sessionId: "session_b", summary: "repeatable release verification", embedding: [1, 0] })
    ];
    const first = aggregateSkillForgeObservations({
      dataset,
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      now: "2026-08-06T10:00:00.000Z"
    })[0]!;
    dataset.skillForgeClusters = [{
      ...first,
      revision: 4,
      metadata: {
        ...(first.metadata ?? {}),
        actions: [{ action: "hub_propose_skill", at: "2026-08-06T10:05:00.000Z" }]
      }
    }];
    dataset.skillForgeObservations.push(
      observation({ id: "obs_revision_d", workflowFingerprint: "wf_revision", sessionId: "session_c", summary: "repeatable release verification", embedding: [1, 0] })
    );

    const refreshed = aggregateSkillForgeObservations({
      dataset,
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      now: "2026-08-06T11:00:00.000Z"
    })[0]!;

    expect(refreshed.id).toBe(first.id);
    expect(refreshed.revision).toBe(4);
    expect(refreshed.createdAt).toBe("2026-08-06T10:00:00.000Z");
    expect(refreshed.updatedAt).toBe("2026-08-06T11:00:00.000Z");
    expect(refreshed.observationCount).toBe(4);
    expect(refreshed.metadata?.actions).toEqual([
      { action: "hub_propose_skill", at: "2026-08-06T10:05:00.000Z" }
    ]);
  });
});

describe("emitCrossActorClusterRecommendationsOnStore — cross-actor actuation (D5)", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-07-05T12:00:00.000Z"));
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("receipts a multi-actor cluster's shared-skill recommendation with the materialized shared path", () => {
    const dataset = createDemoDataset();
    dataset.skillForgeClusters = [];
    dataset.receipts = [];
    dataset.skillForgeObservations = [
      observation({ id: "obs_ca1", actorId: "agent_codex", workflowFingerprint: "wf_shared", sessionId: "session_a", summary: "shared cross actor deploy verify harden pnpm.test", embedding: [1, 0] }),
      observation({ id: "obs_ca2", actorId: "agent_readonly", workflowFingerprint: "wf_shared", sessionId: "session_b", summary: "shared cross actor deploy verify harden pnpm.typecheck", embedding: [1, 0] }),
      observation({ id: "obs_ca3", actorId: "agent_readonly", workflowFingerprint: "wf_shared", sessionId: "session_b", summary: "shared cross actor deploy verify harden pnpm.build", embedding: [1, 0] })
    ];
    const clusters = aggregateSkillForgeObservations({ dataset, workspaceId: "ws_demo", projectId: "proj_serai" });
    expect(clusters).toHaveLength(1);
    expect(clusters[0]?.recommendedAction).toBe("create-cross-actor-skill");

    const store = new InMemoryHubStore(dataset);
    for (const cluster of clusters) store.appendSkillForgeCluster(cluster);
    const emitted = emitCrossActorClusterRecommendationsOnStore(store, {
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex"
    });

    expect(emitted).toHaveLength(1);
    expect(emitted[0]?.clusterId).toBe(clusters[0]?.id);
    const receipts = store.snapshot().receipts.filter((receipt) => receipt.toolName === CROSS_ACTOR_RECOMMENDATION_TOOL_NAME);
    expect(receipts).toHaveLength(1);
    expect(receipts[0]?.metadata?.sharedPath).toBe(emitted[0]?.artifact.sharedPath);
    expect(receipts[0]?.metadata?.verdict).toBeNull();
  });

  it("orders actual producer cluster UUIDs identically in either insertion order without changing receipt authority", () => {
    const dataset = createDemoDataset();
    dataset.skills = [];
    dataset.skillForgeClusters = [];
    dataset.skillForgeObservations = [];
    dataset.receipts = [];
    const producer = new InMemoryHubStore(dataset);
    for (const workflow of ["release verification", "database recovery"]) {
      for (let index = 0; index < 3; index++) {
        producer.appendSkillForgeObservation(createSkillForgeObservation({
          workspaceId: "ws_demo", projectId: "proj_serai",
          actorId: index === 0 ? "agent_codex" : "agent_readonly",
          sessionId: `session_${index}`, surface: "codex", eventName: "PostToolUse",
          task: workflow, summary: `${workflow} durable procedure verification`,
          signalKinds: ["tool-sequence"], sourceReceiptIds: [],
          embeddingProvider: { embedText: (text) => text.includes("release") ? [1, 0] : [0, 1] }
        }));
      }
    }
    const clusters = aggregateSkillForgeObservations({
      dataset: producer.snapshot(), workspaceId: "ws_demo", projectId: "proj_serai"
    });
    expect(clusters).toHaveLength(2);
    expect(clusters.map((cluster) => cluster.recommendedAction)).toEqual(["create-cross-actor-skill", "create-cross-actor-skill"]);
    const expected = clusters.map((cluster) => cluster.id).sort();
    expect(expected.every((id) => /^[0-9a-f-]+$/.test(id))).toBe(true);
    for (const order of [clusters, [...clusters].reverse()]) {
      const store = new InMemoryHubStore(structuredClone(producer.snapshot()));
      for (const cluster of order) store.appendSkillForgeCluster(cluster);
      const scope = { workspaceId: "ws_demo", projectId: "proj_serai", actorId: "agent_codex" };
      const emitted = emitCrossActorClusterRecommendationsOnStore(store, scope);
      expect(emitted.map((record) => record.clusterId)).toEqual(expected);
      const receipts = store.snapshot().receipts;
      expect(receipts).toHaveLength(2);
      for (const receipt of receipts) expect(receipt.metadata).toMatchObject({
        verdict: null, modelAuthority: "hub-records-state-only", hubGeneratesSkillBody: false
      });
      expect(emitCrossActorClusterRecommendationsOnStore(store, scope)).toEqual([]);
      expect(store.snapshot().receipts).toHaveLength(2);
    }
  });

  it("does not receipt a single-actor cluster", () => {
    const dataset = createDemoDataset();
    dataset.skillForgeClusters = [];
    dataset.receipts = [];
    dataset.skillForgeObservations = [
      observation({ id: "obs_solo1", actorId: "agent_codex", workflowFingerprint: "wf_solo", sessionId: "session_a", summary: "solo actor deploy verify harden pnpm.test", embedding: [1, 0] }),
      observation({ id: "obs_solo2", actorId: "agent_codex", workflowFingerprint: "wf_solo", sessionId: "session_b", summary: "solo actor deploy verify harden pnpm.typecheck", embedding: [1, 0] }),
      observation({ id: "obs_solo3", actorId: "agent_codex", workflowFingerprint: "wf_solo", sessionId: "session_b", summary: "solo actor deploy verify harden pnpm.build", embedding: [1, 0] })
    ];
    const clusters = aggregateSkillForgeObservations({ dataset, workspaceId: "ws_demo", projectId: "proj_serai" });
    expect(clusters).toHaveLength(1);
    expect(clusters[0]?.recommendedAction).not.toBe("create-cross-actor-skill");

    const store = new InMemoryHubStore(dataset);
    for (const cluster of clusters) store.appendSkillForgeCluster(cluster);
    const emitted = emitCrossActorClusterRecommendationsOnStore(store, {
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex"
    });

    expect(emitted).toHaveLength(0);
    expect(store.snapshot().receipts.filter((receipt) => receipt.toolName === CROSS_ACTOR_RECOMMENDATION_TOOL_NAME)).toHaveLength(0);
  });

  // FORGE-NOISE-0925: the two live `create-cross-actor-skill` clusters were last aggregated on
  // 2026-07-02 under the name `stop`; all 12 live cross-actor receipts recommend a hook-summary
  // shared skill (`.agents/skills/stop`, `posttooluse-tool-bash`), and every daily gardener pass
  // still counts two such recommendations. A persisted cluster is never re-named by aggregation
  // once it leaves the observation window, so the emitter judges the name itself.
  function persistedCrossActorCluster(id: string, metadata: Record<string, unknown>, workflowFingerprint = sha256(`wf_${id}`)) {
    return {
      id,
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      scope: "project" as const,
      workflowFingerprint,
      observationIds: [`${id}_1`, `${id}_2`, `${id}_3`],
      observationCount: 168,
      sessionCount: 20,
      actorIds: ["agent_codex", "agent_readonly"],
      signalKinds: ["receipt-threshold" as const],
      recommendedAction: "create-cross-actor-skill" as const,
      confidence: 0.98,
      createdAt: "2026-07-02T20:07:57.120Z",
      updatedAt: "2026-07-02T20:07:57.120Z",
      metadata
    };
  }

  it.each([
    ["the live `stop` name", { candidateSlug: "stop" }],
    ["a hook summary name", { candidateSlug: "posttooluse-tool-mcp-serai-hub-load-tools" }],
    ["no name at all (the fingerprint fallback)", {}]
  ])("receipts no shared-skill recommendation for a persisted cluster with %s", (_label, metadata) => {
    const dataset = createDemoDataset();
    dataset.receipts = [];
    dataset.skillForgeObservations = [];
    dataset.skillForgeClusters = [
      persistedCrossActorCluster("cluster_noise", metadata),
      persistedCrossActorCluster("cluster_release", { candidateSlug: "serai-release-deploy" })
    ];
    const store = new InMemoryHubStore(dataset);

    const emitted = emitCrossActorClusterRecommendationsOnStore(store, { workspaceId: "ws_demo", projectId: "proj_serai", actorId: "agent_codex" });

    expect(emitted.map((record) => record.artifact.sharedPath)).toEqual([".agents/skills/serai-release-deploy"]);
    const receipts = store.snapshot().receipts.filter((receipt) => receipt.toolName === CROSS_ACTOR_RECOMMENDATION_TOOL_NAME);
    expect(receipts.map((receipt) => receipt.metadata?.clusterId)).toEqual(["cluster_release"]);
    // SEC-ISO-2c: the receipt carries the converging actor count, never the actor ids.
    expect(receipts[0]?.metadata?.actorCount).toBe(2);
    expect(receipts[0]?.metadata).not.toHaveProperty("actorIds");
  });

  // Review F3: the `workflow <fingerprint[0..12]>` fallback is refused by construction, not by the
  // name heuristic, which lets a letter-led hex prefix through (~1 in 3,500 fingerprints).
  it("receipts nothing for a nameless persisted cluster, whatever its fingerprint", () => {
    const dataset = createDemoDataset();
    dataset.receipts = [];
    dataset.skillForgeObservations = [];
    const fingerprints = [
      ...["fbbaecec6528", "ecdaecedbd12", "6103eaafbedc", "bbafbbed0727"].map((prefix) => `${prefix}${"0".repeat(52)}`),
      ...Array.from({ length: 500 }, (_, index) => sha256(`wf_nameless_shared_${index}`))
    ];
    dataset.skillForgeClusters = fingerprints.map((fingerprint, index) =>
      persistedCrossActorCluster(`cluster_nameless_${index}`, {}, fingerprint)
    );
    const store = new InMemoryHubStore(dataset);

    expect(emitCrossActorClusterRecommendationsOnStore(store, { workspaceId: "ws_demo", projectId: "proj_serai", actorId: "agent_codex" })).toEqual([]);
    expect(store.snapshot().receipts.filter((receipt) => receipt.toolName === CROSS_ACTOR_RECOMMENDATION_TOOL_NAME)).toEqual([]);
  });
});

// FORGE-NOISE-0925 — a cluster's candidate name is slugged from an observation summary, and a hook
// observation summarizes itself as `<Event> · task <prompt> · tool <tool>`. On 2026-09-25 the
// production gardener aggregated 43 such clusters, all `create-umbrella-skill`, and projected 25
// into the inbox as `posttooluse-tool-bash`, `stop`, `userpromptsubmit-task-task-notification-…`.
describe("aggregateSkillForgeObservations candidate names (FORGE-NOISE-0925)", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-09-25T09:00:00.000Z"));
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  /** The observation the REAL hook path mints, so the summary shape cannot drift from production. */
  function hookObservation(input: Partial<HookEvaluationInput> & Pick<HookEvaluationInput, "eventName" | "sessionId">): SkillForgeObservation {
    const observation = evaluateHookEvent(createDemoDataset(), {
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: "claude-code",
      ...input
    }).skillForgeObservation;
    if (!observation) throw new Error(`the ${input.eventName} hook minted no Skill Forge observation`);
    return observation;
  }

  function aggregate(observations: SkillForgeObservation[], mutate?: (dataset: ReturnType<typeof createDemoDataset>) => void) {
    const dataset = createDemoDataset();
    dataset.skillForgeClusters = [];
    dataset.receipts = [];
    dataset.skillForgeObservations = observations;
    mutate?.(dataset);
    return { dataset, clusters: aggregateSkillForgeObservations({ dataset, workspaceId: "ws_demo", projectId: "proj_serai" }) };
  }

  const bashUse = (sessionId: string) => hookObservation({
    eventName: "PostToolUse",
    sessionId,
    toolName: "Bash",
    toolInput: { command: "pnpm test" },
    toolOutput: { ok: true }
  });

  it("keeps raw PostToolUse telemetry as cluster evidence but proposes no skill named after it", () => {
    const observations = [bashUse("session_live_a"), bashUse("session_live_b"), bashUse("session_live_c")];
    // The producer's summary really is the live shape, and it really slugs to the live name.
    expect(observations[0]?.summary).toBe("PostToolUse · tool Bash");

    const { clusters } = aggregate(observations);

    expect(clusters).toHaveLength(1);
    const [cluster] = clusters;
    // Evidence survives: the counts, sessions and signal kinds are still recorded…
    expect(cluster?.observationCount).toBe(3);
    expect(cluster?.sessionCount).toBe(3);
    expect(cluster?.signalKinds).toEqual(["tool-sequence"]);
    expect(suppressedLowSignalObservationCount(clusters)).toBe(0);
    // …but it proposes no new skill and carries no name for one.
    expect(cluster?.recommendedAction).toBe("record-no-skill");
    expect(cluster?.metadata?.candidateSlug).toBeUndefined();
    expect(cluster?.metadata?.noSkillReason).toMatch(/hook event|tool name|prompt text|identifier/);
  });

  it("refuses a name slugged from a real UserPromptSubmit task-notification prompt", () => {
    const task = "<task-notification>\n<task-id>bq4x7zk2c</task-id>\n<tool-use-id>toolu_FAKE</tool-use-id>\n<summary>Background command completed</summary>\n</task-notification>";
    const observations = ["session_tn_a", "session_tn_b", "session_tn_b"].map((sessionId) =>
      hookObservation({ eventName: "UserPromptSubmit", sessionId, task })
    );
    expect(observations[0]?.summary.startsWith("UserPromptSubmit · task <task-notification>")).toBe(true);

    const { clusters } = aggregate(observations);

    expect(clusters).toHaveLength(1);
    expect(clusters[0]?.recommendedAction).toBe("record-no-skill");
    expect(clusters[0]?.metadata?.candidateSlug).toBeUndefined();
  });

  // The Stop/PreCompact/UserPromptSubmit summary shapes `observationForHook` builds (harness.ts),
  // each a shape that once produced a noisy inbox name.
  it.each([
    ["Stop", "Stop", ["receipt-threshold"]],
    ["Stop with session tools", "Stop · session tools Bash, Edit, Read", ["receipt-threshold"]],
    ["PreCompact", "PreCompact", ["receipt-threshold"]],
    ["a short prompt", "UserPromptSubmit · task continue", ["workflow-correction"]],
    ["a pasted lane prompt", "UserPromptSubmit · task You are a review agent. The full instructions follow.", ["workflow-correction"]],
    ["an MCP tool use", "PostToolUse · tool mcp__serai__hub_find_tools", ["tool-sequence"]]
  ] as const)("records %s telemetry without proposing a skill", (_label, summary, signalKinds) => {
    const observations = ["session_s_a", "session_s_b", "session_s_c"].map((sessionId, index) =>
      observation({ id: `obs_shape_${index}`, sessionId, workflowFingerprint: "wf_shape", summary, signalKinds: [...signalKinds], embedding: [1, 0] })
    );

    const { clusters } = aggregate(observations);

    expect(clusters).toHaveLength(1);
    expect(clusters[0]?.recommendedAction).toBe("record-no-skill");
    expect(clusters[0]?.metadata?.candidateSlug).toBeUndefined();
  });

  it("does not turn a cross-actor telemetry cluster into a shared-skill recommendation", () => {
    const observations = [
      observation({ id: "obs_xa_1", actorId: "agent_codex", sessionId: "session_xa_a", workflowFingerprint: "wf_xa", summary: "Stop", signalKinds: ["receipt-threshold"], embedding: [1, 0] }),
      observation({ id: "obs_xa_2", actorId: "agent_readonly", sessionId: "session_xa_b", workflowFingerprint: "wf_xa", summary: "Stop", signalKinds: ["receipt-threshold"], embedding: [1, 0] }),
      observation({ id: "obs_xa_3", actorId: "agent_readonly", sessionId: "session_xa_b", workflowFingerprint: "wf_xa", summary: "Stop", signalKinds: ["receipt-threshold"], embedding: [1, 0] })
    ];
    const { dataset, clusters } = aggregate(observations);

    expect(clusters).toHaveLength(1);
    expect(clusters[0]?.metadata?.crossActor).toBe(true);
    expect(clusters[0]?.recommendedAction).toBe("record-no-skill");

    const store = new InMemoryHubStore(dataset);
    for (const cluster of clusters) store.appendSkillForgeCluster(cluster);
    expect(emitCrossActorClusterRecommendationsOnStore(store, { workspaceId: "ws_demo", projectId: "proj_serai", actorId: "agent_codex" })).toEqual([]);
  });

  it("names a mixed cluster from its first usable summary, skipping the telemetry before it", () => {
    const observations = [
      observation({ id: "obs_mix_1", sessionId: "session_mix_a", workflowFingerprint: "wf_mix", summary: "PostToolUse · tool Bash", embedding: [1, 0] }),
      observation({ id: "obs_mix_2", sessionId: "session_mix_b", workflowFingerprint: "wf_mix", summary: "serai release deploy", embedding: [1, 0] }),
      observation({ id: "obs_mix_3", sessionId: "session_mix_b", workflowFingerprint: "wf_mix", summary: "PostToolUse · tool Edit", embedding: [1, 0] })
    ];

    const { clusters } = aggregate(observations);

    expect(clusters).toHaveLength(1);
    expect(clusters[0]?.metadata?.candidateSlug).toBe("serai-release-deploy");
    expect(clusters[0]?.recommendedAction).toBe("create-umbrella-skill");
    expect(clusters[0]?.metadata?.noSkillReason).toBeUndefined();
  });

  it.each(["serai-release-deploy", "supabase migration review"])(
    "keeps a legitimate summary (%s) eligible for a new umbrella skill",
    (summary) => {
      const observations = ["session_ok_a", "session_ok_b", "session_ok_b"].map((sessionId, index) =>
        observation({ id: `obs_ok_${index}`, sessionId, workflowFingerprint: "wf_ok", summary, embedding: [1, 0] })
      );

      const { clusters } = aggregate(observations);

      expect(clusters).toHaveLength(1);
      expect(clusters[0]?.recommendedAction).toBe("create-umbrella-skill");
      expect(isNoiseSkillCandidateName(String(clusters[0]?.metadata?.candidateSlug))).toBe(false);
    }
  );

  it("still lets telemetry that matches a real skill recommend updating it, by the skill's own id", () => {
    const summary = "PostToolUse · tool Bash";
    const observations = ["session_up_a", "session_up_b", "session_up_b"].map((sessionId, index) =>
      observation({ id: `obs_up_${index}`, sessionId, workflowFingerprint: "wf_up", summary, embedding: [1, 0] })
    );
    const dataset = createDemoDataset();
    dataset.skillForgeClusters = [];
    dataset.skillForgeObservations = observations;
    dataset.skills = [{
      id: "skill_release_deploy",
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      scope: "project",
      name: "serai-release-deploy",
      description: summary,
      triggerReason: summary,
      status: "approved",
      origin: "agent",
      sourceReceiptIds: [],
      evidence: {},
      createdAt: "2026-07-30T00:00:00.000Z",
      updatedAt: "2026-07-30T00:00:00.000Z"
    }];

    const clusters = aggregateSkillForgeObservations({
      dataset,
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      embeddingProvider: fakeEmbeddingProvider({ [summary]: [1, 0], [`serai-release-deploy ${summary} ${summary}`]: [1, 0] })
    });

    expect(clusters).toHaveLength(1);
    expect(clusters[0]?.recommendedAction).toBe("update-existing-skill");
    expect(clusters[0]?.recommendedSkillId).toBe("skill_release_deploy");
    expect(clusters[0]?.metadata?.candidateSlug).toBeUndefined();
  });

  it("drops the noise name and action a cluster persisted before this fix carried", () => {
    const observations = [bashUse("session_old_a"), bashUse("session_old_b"), bashUse("session_old_b")];
    const first = aggregate(observations).clusters[0]!;
    const { clusters } = aggregate(observations, (dataset) => {
      dataset.skillForgeClusters = [{
        ...first,
        recommendedAction: "create-umbrella-skill",
        metadata: { ...(first.metadata ?? {}), candidateSlug: "posttooluse-tool-bash", actions: [{ action: "hub_propose_skill" }] }
      }];
    });

    expect(clusters[0]?.id).toBe(first.id);
    expect(clusters[0]?.recommendedAction).toBe("record-no-skill");
    expect(clusters[0]?.metadata?.candidateSlug).toBeUndefined();
    // Unrelated carried metadata still survives the refresh.
    expect(clusters[0]?.metadata?.actions).toEqual([{ action: "hub_propose_skill" }]);
  });

  it("clears the refusal once a usable summary joins the cluster", () => {
    const telemetry = [
      observation({ id: "obs_join_1", sessionId: "session_join_a", workflowFingerprint: "wf_join", summary: "Stop", embedding: [1, 0] }),
      observation({ id: "obs_join_2", sessionId: "session_join_b", workflowFingerprint: "wf_join", summary: "Stop", embedding: [1, 0] }),
      observation({ id: "obs_join_3", sessionId: "session_join_b", workflowFingerprint: "wf_join", summary: "Stop", embedding: [1, 0] })
    ];
    const refused = aggregate(telemetry).clusters[0]!;
    expect(refused.recommendedAction).toBe("record-no-skill");

    const { clusters } = aggregate([
      ...telemetry,
      observation({ id: "obs_join_4", sessionId: "session_join_c", workflowFingerprint: "wf_join", summary: "supabase migration review", embedding: [1, 0] })
    ], (dataset) => {
      dataset.skillForgeClusters = [refused];
    });

    expect(clusters[0]?.id).toBe(refused.id);
    expect(clusters[0]?.recommendedAction).toBe("create-umbrella-skill");
    expect(clusters[0]?.metadata?.candidateSlug).toBe("supabase-migration-review");
    expect(clusters[0]?.metadata?.noSkillReason).toBeUndefined();
  });
});

// SKR-5 — bench-fixture quarantine in the dedup corpus. The `bench-l2` golden corpus seeds
// `bench-*` skills into the SAME workspace real skills live in, so a fixture that happens to sit
// near a genuine cluster's centroid would retarget the cluster's recommendedSkillId at a synthetic
// row — the agent would be told to "update" a bench fixture instead of authoring a real skill.
describe("aggregateSkillForgeObservations — bench-fixture quarantine (SKR-5)", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-09-05T12:00:00.000Z"));
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  const SUMMARY = "run the release nightly checklist";

  function datasetWithSkills(skills: Array<{ id: string; name: string; metadata?: Record<string, unknown> }>) {
    const dataset = createDemoDataset();
    dataset.skills = skills.map((skill) => ({
      id: skill.id,
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      scope: "project" as const,
      name: skill.name,
      description: SUMMARY,
      triggerReason: SUMMARY,
      status: "approved" as const,
      origin: "agent" as const,
      sourceReceiptIds: [],
      evidence: {},
      metadata: skill.metadata,
      createdAt: "2026-07-30T00:00:00.000Z",
      updatedAt: "2026-07-30T00:00:00.000Z"
    }));
    dataset.skillForgeObservations = Array.from({ length: 4 }, (_, index) =>
      observation({
        id: `obs_bench_dedup_${index}`,
        workflowFingerprint: "wf_release_nightly",
        sessionId: index % 2 === 0 ? "session_bench_a" : "session_bench_b",
        summary: SUMMARY,
        embedding: [1, 0],
        createdAt: `2026-09-05T11:0${index}:00.000Z`
      })
    );
    dataset.skillForgeClusters = [];
    return dataset;
  }

  // The fake provider maps the skill's `name description triggerReason` text onto the same vector
  // as the observation centroid, so similarity is 1 — above the duplicate threshold on any tuning.
  function providerFor(skillNames: string[]) {
    const vectors: Record<string, number[]> = { [SUMMARY]: [1, 0] };
    for (const name of skillNames) vectors[`${name} ${SUMMARY} ${SUMMARY}`] = [1, 0];
    return fakeEmbeddingProvider(vectors);
  }

  it("never recommends updating a bench fixture — the cluster falls back to creating a real skill", () => {
    const dataset = datasetWithSkills([
      { id: "skill_bench_nightly", name: "bench-release-nightly" },
      { id: "skill_bench_stamped", name: "l2-seeded-ritual", metadata: { bench: true, source: "bench" } }
    ]);

    const clusters = aggregateSkillForgeObservations({
      dataset,
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      embeddingProvider: providerFor(["bench-release-nightly", "l2-seeded-ritual"])
    });

    expect(clusters).toHaveLength(1);
    expect(clusters[0]?.recommendedAction).toBe("create-umbrella-skill");
    expect(clusters[0]?.recommendedSkillId).toBeUndefined();
    expect(clusters[0]?.metadata?.similarity).toBe(0);
  });

  it("still recommends updating a REAL skill that matches the same centroid", () => {
    const dataset = datasetWithSkills([
      { id: "skill_real_nightly", name: "release-nightly" },
      { id: "skill_bench_nightly", name: "bench-release-nightly" }
    ]);

    const clusters = aggregateSkillForgeObservations({
      dataset,
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      embeddingProvider: providerFor(["release-nightly", "bench-release-nightly"])
    });

    expect(clusters).toHaveLength(1);
    expect(clusters[0]?.recommendedAction).toBe("update-existing-skill");
    expect(clusters[0]?.recommendedSkillId).toBe("skill_real_nightly");
  });

  it("lets bench tooling opt the fixtures back into the dedup corpus", () => {
    const dataset = datasetWithSkills([{ id: "skill_bench_nightly", name: "bench-release-nightly" }]);

    const clusters = aggregateSkillForgeObservations({
      dataset,
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      includeBench: true,
      embeddingProvider: providerFor(["bench-release-nightly"])
    });

    expect(clusters).toHaveLength(1);
    expect(clusters[0]?.recommendedAction).toBe("update-existing-skill");
    expect(clusters[0]?.recommendedSkillId).toBe("skill_bench_nightly");
  });

  it("produces the same clusters when the workspace holds no skills at all", () => {
    const dataset = datasetWithSkills([]);

    const clusters = aggregateSkillForgeObservations({
      dataset,
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      embeddingProvider: providerFor([])
    });

    expect(clusters).toHaveLength(1);
    expect(clusters[0]?.recommendedAction).toBe("create-umbrella-skill");
  });
});

// C-OPT-forge-sparse-cosine — the dense bucket assignment below is a reference copy of
// skill-forge-aggregation.ts as it stood before that optimization: a dense `cosineSimilarity`
// against every bucket centroid, a linear fingerprint scan, and an un-memoized `embedText` per
// observation and per (cluster, skill). The assignment loop, centroid update and recommendation
// are verbatim; scoping and eligibility are restated compactly; only the compared fields are
// built. Whatever the production path does to go faster, it must reproduce these clusters bit
// for bit.
interface ReferenceBucket {
  observations: SkillForgeObservation[];
  vectors: number[][];
  vectorSum: number[];
  vectorCount: number;
  centroid?: number[];
  primaryWorkflowFingerprint: string;
}

interface ReferenceCluster {
  id: string;
  workflowFingerprint: string;
  observationIds: string[];
  observationCount: number;
  sessionCount: number;
  centroidEmbedding?: number[];
  recommendedAction: SkillForgeRecommendedAction;
  recommendedSkillId?: string;
}

interface ReferenceAggregation {
  clusters: ReferenceCluster[];
  suppressedLowSignal: number;
  stats: { buckets: number; fingerprintJoins: number; cosineJoins: number; mismatchedComparisons: number; fingerprintsInSeveralBuckets: number };
}

function referenceMeanEmbedding(vectors: number[][]): number[] | undefined {
  if (!vectors.length) return undefined;
  const dimensions = vectors[0]?.length ?? 0;
  if (!dimensions) return undefined;
  const centroid = Array.from({ length: dimensions }, () => 0);
  for (const vector of vectors) {
    for (let index = 0; index < dimensions; index += 1) {
      centroid[index] = (centroid[index] ?? 0) + (vector[index] ?? 0);
    }
  }
  return centroid.map((value) => value / vectors.length);
}

function referenceAddVectorToBucket(bucket: ReferenceBucket, vector: number[]): void {
  const dimensions = vector.length;
  if (!dimensions) return;
  if (bucket.vectorSum.length !== dimensions || bucket.vectorCount <= 0) {
    const rebuilt = referenceMeanEmbedding(bucket.vectors);
    bucket.vectorCount = bucket.vectors.length;
    bucket.vectorSum = rebuilt ? rebuilt.map((value) => value * bucket.vectorCount) : [];
    bucket.centroid = rebuilt;
    return;
  }
  for (let index = 0; index < dimensions; index += 1) {
    bucket.vectorSum[index] = (bucket.vectorSum[index] ?? 0) + (vector[index] ?? 0);
  }
  bucket.vectorCount += 1;
  bucket.centroid = bucket.vectorSum.map((value) => value / bucket.vectorCount);
}

function referenceRecommendAction(input: {
  centroid?: number[];
  skills: SkillCandidate[];
  embeddingProvider: SkillForgeEmbeddingProvider;
  thresholds: ReturnType<typeof resolveSkillForgeDedupThresholds>;
}): { action: SkillForgeRecommendedAction; skillId?: string; similarity: number } {
  const providerMetadata = skillForgeEmbeddingMetadata({
    provider: input.embeddingProvider.name,
    model: input.embeddingProvider.model,
    inputVersion: input.embeddingProvider.inputVersion,
    dims: input.embeddingProvider.dimensions
  });
  const matches = input.skills
    .map((skill) => {
      const storedComparison = guardedCosineSimilarity({
        left: input.centroid,
        right: skill.embedding,
        leftMetadata: providerMetadata,
        rightMetadata: skill.embeddingMetadata
      });
      if (storedComparison.comparable) return { skill, similarity: storedComparison.similarity };
      const lexicalEmbedding = input.embeddingProvider.embedText([skill.name, skill.description, skill.triggerReason].join(" "));
      const lexicalComparison = guardedCosineSimilarity({
        left: input.centroid,
        right: lexicalEmbedding,
        leftMetadata: providerMetadata,
        rightMetadata: providerMetadata
      });
      return { skill, similarity: lexicalComparison.comparable ? lexicalComparison.similarity : 0 };
    })
    .sort((left, right) => right.similarity - left.similarity);
  const best = matches[0];
  if (!best) return { action: "create-umbrella-skill", similarity: 0 };
  if (best.similarity >= input.thresholds.duplicate) {
    return { action: "update-existing-skill", skillId: best.skill.id, similarity: best.similarity };
  }
  if (best.similarity >= input.thresholds.mergeCandidate) {
    return { action: "merge-into-umbrella", skillId: best.skill.id, similarity: best.similarity };
  }
  return { action: "create-umbrella-skill", similarity: best.similarity };
}

function referenceCandidateSlug(observations: SkillForgeObservation[]): string | undefined {
  const judged = new Set<string>();
  for (const observation of observations) {
    const summary = observation.summary.trim();
    if (!summary || judged.has(summary)) continue;
    judged.add(summary);
    const full = slugifySkillName(summary);
    const slug = full.length > 72 ? full.slice(0, 72).replace(/-+$/g, "") : full;
    if (!isNoiseSkillCandidateName(summary) && !isNoiseSkillCandidateName(slug)) return slug;
  }
  return undefined;
}

function referenceClusterId(seed: string): string {
  const hash = sha256(seed);
  return `${hash.slice(0, 8)}-${hash.slice(8, 12)}-4${hash.slice(13, 16)}-${((parseInt(hash[16] ?? "0", 16) & 0x3) | 0x8).toString(16)}${hash.slice(17, 20)}-${hash.slice(20, 32)}`;
}

function referenceAggregate(input: {
  dataset: HubDataset;
  workspaceId: string;
  projectId?: string;
  embeddingProvider?: SkillForgeEmbeddingProvider;
  similarityThreshold?: number;
  minObservationCount?: number;
  minSessionCount?: number;
}): ReferenceAggregation {
  const provider = input.embeddingProvider ?? defaultSkillForgeEmbeddingProvider;
  const thresholds = resolveSkillForgeDedupThresholds();
  const minObservationCount = input.minObservationCount ?? SKILL_FORGE_CLUSTER_EVIDENCE_FLOOR.minObservationCount;
  const minSessionCount = input.minSessionCount ?? SKILL_FORGE_CLUSTER_EVIDENCE_FLOOR.minSessionCount;
  const similarityThreshold = input.similarityThreshold ?? thresholds.mergeCandidate;
  const inScope = (resource: { workspaceId: string; scope: "global" | "project"; projectId?: string }) =>
    resource.workspaceId === input.workspaceId &&
    (resource.scope === "global" || Boolean(input.projectId && resource.projectId === input.projectId));
  const groupKey = (observation: SkillForgeObservation) =>
    [observation.workspaceId, observation.projectId ?? "global", "none"].join(":");
  const byCreatedAt = (left: SkillForgeObservation, right: SkillForgeObservation) =>
    left.createdAt.localeCompare(right.createdAt) || left.id.localeCompare(right.id);
  const observationsByGroup = new Map<string, SkillForgeObservation[]>();
  for (const observation of input.dataset.skillForgeObservations.filter(inScope).sort(byCreatedAt)) {
    const group = observationsByGroup.get(groupKey(observation)) ?? [];
    group.push(observation);
    observationsByGroup.set(groupKey(observation), group);
  }
  const observations = [...observationsByGroup.values()].flatMap((group) => group.slice(-2_000)).sort(byCreatedAt);
  const groups = new Map<string, ReferenceBucket[]>();
  const stats = { buckets: 0, fingerprintJoins: 0, cosineJoins: 0, mismatchedComparisons: 0, fingerprintsInSeveralBuckets: 0 };

  for (const observation of observations) {
    const key = groupKey(observation);
    const vector = observation.embedding ?? provider.embedText(observation.summary);
    const buckets = groups.get(key) ?? [];
    const bucket = buckets.find((candidate) => {
      const sameFingerprint = candidate.observations.some((item) => item.workflowFingerprint === observation.workflowFingerprint);
      if (!sameFingerprint && candidate.centroid && candidate.centroid.length !== vector.length) stats.mismatchedComparisons += 1;
      return sameFingerprint || cosineSimilarity(vector, candidate.centroid) >= similarityThreshold;
    });
    if (bucket) {
      if (bucket.observations.some((item) => item.workflowFingerprint === observation.workflowFingerprint)) stats.fingerprintJoins += 1;
      else stats.cosineJoins += 1;
      bucket.observations.push(observation);
      bucket.vectors.push(vector);
      referenceAddVectorToBucket(bucket, vector);
    } else {
      buckets.push({
        observations: [observation],
        vectors: [vector],
        vectorSum: [...vector],
        vectorCount: vector.length ? 1 : 0,
        centroid: vector,
        primaryWorkflowFingerprint: observation.workflowFingerprint
      });
    }
    groups.set(key, buckets);
  }

  const bucketsPerFingerprint = new Map<string, number>();
  for (const buckets of groups.values()) {
    stats.buckets += buckets.length;
    for (const bucket of buckets) {
      for (const fingerprint of new Set(bucket.observations.map((observation) => observation.workflowFingerprint))) {
        bucketsPerFingerprint.set(fingerprint, (bucketsPerFingerprint.get(fingerprint) ?? 0) + 1);
      }
    }
  }
  stats.fingerprintsInSeveralBuckets = [...bucketsPerFingerprint.values()].filter((count) => count > 1).length;

  const skills = excludeBenchSkills(input.dataset.skills.filter((skill) => inScope(skill) && skill.status !== "archived"));
  const clusters: ReferenceCluster[] = [];
  let suppressedLowSignal = 0;
  for (const buckets of groups.values()) {
    for (const bucket of buckets) {
      const group = bucket.observations;
      const sessionIds = new Set(group.flatMap((observation) => observation.sessionId ? [observation.sessionId] : []));
      if (group.length < minObservationCount || sessionIds.size < minSessionCount) continue;
      if (group.every((observation) => observation.metadata?.lowSignal === true ||
        /^(Session stopped for|Prompt submitted for|Tool result recorded for|Session compacted for).*\buntitled task$/.test(observation.summary.trim()))) {
        suppressedLowSignal += group.length;
        continue;
      }
      const centroid = bucket.centroid ?? referenceMeanEmbedding(bucket.vectors);
      const recommended = referenceRecommendAction({ centroid, skills, embeddingProvider: provider, thresholds });
      const crossActor = new Set(group.map((observation) => observation.actorId)).size > 1;
      const candidateSlug = referenceCandidateSlug(group);
      const recommendedAction: SkillForgeRecommendedAction = candidateSlug
        ? crossActor ? "create-cross-actor-skill" : recommended.action
        : recommended.action === "create-umbrella-skill" ? "record-no-skill" : recommended.action;
      clusters.push({
        id: referenceClusterId([input.workspaceId, input.projectId ?? "global", bucket.primaryWorkflowFingerprint, "none"].join(":")),
        workflowFingerprint: bucket.primaryWorkflowFingerprint,
        observationIds: group.map((observation) => observation.id),
        observationCount: group.length,
        sessionCount: sessionIds.size,
        centroidEmbedding: centroid,
        recommendedAction,
        recommendedSkillId: recommended.skillId
      });
    }
  }
  return { clusters, suppressedLowSignal, stats };
}

function comparableCluster(cluster: SkillForgeCluster | ReferenceCluster): Omit<ReferenceCluster, "centroidEmbedding"> {
  return {
    id: cluster.id,
    workflowFingerprint: cluster.workflowFingerprint,
    observationIds: cluster.observationIds,
    observationCount: cluster.observationCount,
    sessionCount: cluster.sessionCount,
    recommendedAction: cluster.recommendedAction,
    recommendedSkillId: cluster.recommendedSkillId
  };
}

/** Byte-level float64 equality of two centroids: the bar is bit-identical, not approximately equal. */
function sameFloat64Bits(left: readonly number[] | undefined, right: readonly number[] | undefined): boolean {
  if (!left || !right) return left === right;
  const leftBytes = new Uint8Array(Float64Array.from(left).buffer);
  const rightBytes = new Uint8Array(Float64Array.from(right).buffer);
  return leftBytes.length === rightBytes.length && leftBytes.every((byte, index) => byte === rightBytes[index]);
}

function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let mixed = state;
    mixed = Math.imul(mixed ^ (mixed >>> 15), mixed | 1);
    mixed ^= mixed + Math.imul(mixed ^ (mixed >>> 7), mixed | 61);
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 4294967296;
  };
}

const LIVE_SHAPED_OBSERVATIONS = 1_600;
const LIVE_SHAPED_SUMMARIES = 700;

/**
 * Shaped like the live observation table: hook summaries (`<Event> · task … · tool …`) mixed with
 * plain task phrases, ~700 distinct summaries repeated with a head-heavy skew, almost no stored
 * vectors (a handful of lexical and dense 1536-d ones, two 768-d, one zero, one empty), a coarse
 * fingerprint shared by many dissimilar summaries, project and global scope, sessionless and
 * low-signal rows, createdAt ties, and skills that some clusters duplicate.
 */
function liveShapedDataset(): HubDataset {
  const random = mulberry32(20_261_002);
  const pick = <T,>(items: readonly T[]): T => items[Math.floor(random() * items.length)] as T;
  const events = ["PostToolUse", "PreToolUse", "UserPromptSubmit", "Stop", "SessionStart"];
  const tools = ["Bash", "Edit", "Read", "Grep", "Write", "pnpm.test", "git.commit", "hub_invoke_tool"];
  const verbs = ["fix", "review", "land", "refactor", "verify", "deploy", "measure", "document", "triage", "rebase"];
  const objects = ["skill forge aggregation", "receipt chain", "context compiler", "mcp bundle", "hook closeout",
    "supabase repository", "web approvals page", "cli session start", "backlog sync", "vertical pack installer",
    "memory recall", "tool routing policy"];
  const qualifiers = ["", "regression", "for the night lane", "after the redaction rewrite", "with a pinning test", "under load"];
  const summaries = new Set<string>();
  while (summaries.size < LIVE_SHAPED_SUMMARIES) {
    const task = [pick(verbs), pick(objects), pick(qualifiers)].filter(Boolean).join(" ");
    summaries.add(random() < 0.3 ? task : `${pick(events)} · task ${task} · tool ${pick(tools)}`);
  }
  const pool = [...summaries];
  const denseUnitVector = (seed: number, dimensions: number) => {
    const local = mulberry32(seed);
    const raw = Array.from({ length: dimensions }, () => local() * 2 - 1);
    const norm = Math.sqrt(raw.reduce((sum, value) => sum + value * value, 0));
    return raw.map((value) => value / norm);
  };
  const start = Date.parse("2026-09-01T00:00:00.000Z");
  const dataset = createDemoDataset();
  dataset.skillForgeClusters = [];
  dataset.skillForgeObservations = Array.from({ length: LIVE_SHAPED_OBSERVATIONS }, (_, index) => {
    const summary = index < pool.length ? pool[index]! : pool[Math.floor(random() ** 2 * pool.length)]!;
    const coarse = random() < 0.12;
    const roll = random();
    let embedding: number[] | undefined;
    if (roll < 0.006) embedding = defaultSkillForgeEmbeddingProvider.embedText(summary);
    else if (roll < 0.012) embedding = denseUnitVector(index, 1_536);
    if (index === 40 || index === 41) embedding = denseUnitVector(index, 768);
    if (index === 42) embedding = Array.from({ length: 1_536 }, () => 0);
    if (index === 43) embedding = [];
    const global = random() < 0.15;
    const sessionless = random() < 0.03;
    const session = Math.floor(random() * 80);
    const lowSignal = random() < 0.05;
    return {
      id: `obs_live_${String(index).padStart(5, "0")}`,
      workspaceId: "ws_demo",
      projectId: global ? undefined : "proj_serai",
      scope: global ? "global" : "project",
      actorId: pick(["agent_codex", "agent_claude", "agent_hermes"]),
      sessionId: sessionless ? undefined : `session_live_${session}`,
      surface: "claude-code",
      eventName: "PostToolUse",
      workflowFingerprint: sha256(coarse ? `coarse:${summary.split(" ")[0]}` : `fine:${summary}`),
      summary,
      signalKinds: ["tool-sequence"],
      sourceReceiptIds: [],
      ...(embedding ? { embedding } : {}),
      createdAt: new Date(start + Math.floor(index / 3) * 60_000).toISOString(),
      ...(lowSignal ? { metadata: { lowSignal: true } } : {})
    } satisfies SkillForgeObservation;
  });
  const skill = (id: string, text: string, extra: Partial<SkillCandidate> = {}): SkillCandidate => ({
    id,
    workspaceId: "ws_demo",
    projectId: "proj_serai",
    scope: "project",
    name: slugifySkillName(text),
    description: text,
    triggerReason: text,
    status: "approved",
    origin: "agent",
    sourceReceiptIds: [],
    evidence: {},
    createdAt: "2026-08-01T00:00:00.000Z",
    updatedAt: "2026-08-01T00:00:00.000Z",
    ...extra
  });
  const lexicalText = (text: string) => [slugifySkillName(text), text, text].join(" ");
  dataset.skills.push(
    skill("skill_live_dup_0", pool[0]!),
    skill("skill_live_dup_1", pool[1]!),
    skill("skill_live_stored", pool[2]!, {
      embedding: defaultSkillForgeEmbeddingProvider.embedText(lexicalText(pool[2]!)),
      embeddingMetadata: skillForgeEmbeddingMetadata()
    }),
    skill("skill_live_partial", `${pool[3]!} plus several unrelated words about calendar invites`)
  );
  return dataset;
}

describe("aggregateSkillForgeObservations bucket assignment matches the dense reference", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-10-03T00:00:00.000Z"));
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  const NOW = "2026-10-03T00:00:00.000Z";

  it.each([
    { label: "production evidence floors", options: {} },
    { label: "every bucket as a cluster", options: { minObservationCount: 1, minSessionCount: 1 } },
    { label: "a looser similarity threshold", options: { minObservationCount: 1, minSessionCount: 1, similarityThreshold: 0.5 } }
  ])("reproduces the dense clusters bit for bit on a live-shaped fixture ($label)", ({ options }) => {
    const dataset = liveShapedDataset();
    const input = { dataset, workspaceId: "ws_demo", projectId: "proj_serai", ...options };

    const reference = referenceAggregate(input);
    const clusters = aggregateSkillForgeObservations({ ...input, now: NOW });

    // The fixture must actually exercise every assignment path, or equality proves little.
    expect(reference.stats.buckets).toBeGreaterThan(20);
    expect(reference.stats.fingerprintJoins).toBeGreaterThan(0);
    expect(reference.stats.cosineJoins).toBeGreaterThan(0);
    expect(reference.stats.mismatchedComparisons).toBeGreaterThan(0);
    expect(reference.stats.fingerprintsInSeveralBuckets).toBeGreaterThan(0);
    expect(reference.clusters.length).toBeGreaterThan(0);

    expect(clusters.map(comparableCluster)).toEqual(reference.clusters.map(comparableCluster));
    expect(clusters.suppressedLowSignal).toBe(reference.suppressedLowSignal);
    const driftedCentroids = clusters
      .filter((cluster, index) => !sameFloat64Bits(cluster.centroidEmbedding, reference.clusters[index]?.centroidEmbedding))
      .map((cluster) => cluster.id);
    expect(driftedCentroids).toEqual([]);
  }, 120_000);

  it("covers more than one recommendation on the live-shaped fixture", () => {
    const clusters = aggregateSkillForgeObservations({
      dataset: liveShapedDataset(),
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      now: NOW,
      minObservationCount: 1,
      minSessionCount: 1
    });

    const actions = new Set(clusters.map((cluster) => cluster.recommendedAction));
    expect(actions.has("update-existing-skill")).toBe(true);
    expect(actions.has("record-no-skill")).toBe(true);
    expect(actions.size).toBeGreaterThanOrEqual(3);
  }, 60_000);

  function edgeDataset(rows: Array<{ id: string; fingerprint: string; embedding: number[]; session?: string }>): HubDataset {
    const dataset = createDemoDataset();
    dataset.skills = [];
    dataset.skillForgeClusters = [];
    dataset.skillForgeObservations = rows.map((row, index) =>
      observation({
        id: row.id,
        workflowFingerprint: row.fingerprint,
        sessionId: row.session ?? `session_edge_${index % 2}`,
        summary: `edge workflow ${row.id}`,
        embedding: row.embedding,
        createdAt: `2026-10-02T00:00:${String(index).padStart(2, "0")}.000Z`
      })
    );
    return dataset;
  }

  function clusterMembership(dataset: HubDataset, similarityThreshold?: number) {
    const input = { dataset, workspaceId: "ws_demo", projectId: "proj_serai", minObservationCount: 1, minSessionCount: 1, similarityThreshold };
    const clusters = aggregateSkillForgeObservations({ ...input, now: NOW });
    const reference = referenceAggregate(input);
    expect(clusters.map(comparableCluster)).toEqual(reference.clusters.map(comparableCluster));
    clusters.forEach((cluster, index) => {
      expect(sameFloat64Bits(cluster.centroidEmbedding, reference.clusters[index]?.centroidEmbedding)).toBe(true);
    });
    return clusters.map((cluster) => ({ ids: cluster.observationIds, centroid: cluster.centroidEmbedding }));
  }

  it("never joins a zero vector by similarity, only by fingerprint", () => {
    const dataset = edgeDataset([
      { id: "zero_a", fingerprint: "wf_zero_a", embedding: [0, 0] },
      { id: "unit_b", fingerprint: "wf_unit_b", embedding: [1, 0] },
      { id: "zero_c", fingerprint: "wf_zero_c", embedding: [0, 0] },
      { id: "zero_d", fingerprint: "wf_zero_a", embedding: [0, 0] }
    ]);

    expect(clusterMembership(dataset).map((cluster) => cluster.ids)).toEqual([["zero_a", "zero_d"], ["unit_b"], ["zero_c"]]);
  });

  it("treats a zero-norm similarity of 0 as meeting a threshold of 0, exactly as the dense cosine does", () => {
    const dataset = edgeDataset([
      { id: "zero_a", fingerprint: "wf_zero_a", embedding: [0, 0] },
      { id: "unit_b", fingerprint: "wf_unit_b", embedding: [1, 0] }
    ]);

    expect(clusterMembership(dataset, 0).map((cluster) => cluster.ids)).toEqual([["zero_a", "unit_b"]]);
  });

  it("compares mismatched dimensions over the shared prefix, as the dense cosine does", () => {
    // Over the shared 2-d prefix [1, 0, 5] is identical to [1, 0]; a full-length norm would
    // instead give 1/sqrt(26) and split them.
    const dataset = edgeDataset([
      { id: "short_a", fingerprint: "wf_short_a", embedding: [1, 0] },
      { id: "long_b", fingerprint: "wf_long_b", embedding: [1, 0, 5] },
      { id: "long_c", fingerprint: "wf_long_c", embedding: [0, 1, 0] }
    ]);

    const clusters = clusterMembership(dataset);
    expect(clusters.map((cluster) => cluster.ids)).toEqual([["short_a", "long_b"], ["long_c"]]);
    expect(clusters[0]?.centroid).toEqual([1, 0]);
  });

  it("keeps a single-observation bucket's own vector as its centroid and still attracts aligned vectors", () => {
    const dataset = edgeDataset([
      { id: "single_a", fingerprint: "wf_single_a", embedding: [3, 4] },
      { id: "single_b", fingerprint: "wf_single_b", embedding: [0, 1] },
      { id: "aligned_c", fingerprint: "wf_aligned_c", embedding: [6, 8] }
    ]);

    const clusters = clusterMembership(dataset);
    expect(clusters.map((cluster) => cluster.ids)).toEqual([["single_a", "aligned_c"], ["single_b"]]);
    expect(clusters[0]?.centroid).toEqual([4.5, 6]);
    expect(clusters[1]?.centroid).toEqual([0, 1]);
  });

  it("joins when the similarity equals the threshold exactly and splits one ulp above it", () => {
    const rows = [
      { id: "axis_a", fingerprint: "wf_axis_a", embedding: [1, 0] },
      { id: "angled_b", fingerprint: "wf_angled_b", embedding: [3, 4] }
    ];
    expect(cosineSimilarity([3, 4], [1, 0])).toBe(0.6);

    expect(clusterMembership(edgeDataset(rows), 0.6).map((cluster) => cluster.ids)).toEqual([["axis_a", "angled_b"]]);
    expect(clusterMembership(edgeDataset(rows), 0.6 + Number.EPSILON / 2).map((cluster) => cluster.ids)).toEqual([["axis_a"], ["angled_b"]]);
  });

  it("keeps a non-finite centroid poisoned, as the dense cosine does, even at a threshold of 0", () => {
    // Dense: 0 * Infinity = NaN poisons the dot product, so the similarity is NaN and never meets
    // even a threshold of 0. A sparse dot would skip that entry and return 1 / sqrt(Infinity) = 0.
    const dataset = edgeDataset([
      { id: "infinite_a", fingerprint: "wf_infinite_a", embedding: [Number.POSITIVE_INFINITY, 1] },
      { id: "finite_b", fingerprint: "wf_finite_b", embedding: [0, 1] }
    ]);

    expect(clusterMembership(dataset, 0).map((cluster) => cluster.ids)).toEqual([["infinite_a"], ["finite_b"]]);
  });

  it("computes the exact dense similarity: a threshold equal to it joins, the next double up splits", () => {
    // Pins the similarity value itself, not just the decisions the fixture happens to make: a
    // reordered or re-associated sum drifts in the last bits and flips one of these two outcomes.
    // The probe meets a two-vector mean centroid (anchor and sibling share a fingerprint). Lexical
    // triples come from the live-shaped summaries; dense triples are positive 1536-d stored
    // vectors, where 1536 terms of mixed magnitude make the summation order observable.
    const pool = [...new Set(liveShapedDataset().skillForgeObservations.map((row) => row.summary))];
    const random = mulberry32(1_536);
    const densePositive = () => Array.from({ length: 1_536 }, () => random());
    type Triple = { summaries: [string, string, string]; vectors: [number[], number[], number[]]; stored: boolean };
    const triples: Triple[] = [
      ...Array.from({ length: 40 }, (_, index): Triple => {
        const summaries: [string, string, string] = [pool[index]!, pool[index + 40]!, pool[index + 80]!];
        const [anchor, sibling, probe] = summaries.map((text) => defaultSkillForgeEmbeddingProvider.embedText(text));
        return { summaries, vectors: [anchor!, sibling!, probe!], stored: false };
      }),
      ...Array.from({ length: 10 }, (_, index): Triple => ({
        summaries: [`dense anchor ${index}`, `dense sibling ${index}`, `dense probe ${index}`],
        vectors: [densePositive(), densePositive(), densePositive()],
        stored: true
      }))
    ];
    const nextUp = (value: number) => {
      const bits = new BigInt64Array(Float64Array.of(value).buffer);
      bits[0] = (bits[0] ?? 0n) + 1n;
      return new Float64Array(bits.buffer)[0] ?? Number.NaN;
    };
    const clusterSizes = (triple: Triple, similarityThreshold: number) => {
      const dataset = createDemoDataset();
      dataset.skills = [];
      dataset.skillForgeClusters = [];
      dataset.skillForgeObservations = triple.summaries.map((summary, index): SkillForgeObservation => ({
        id: `obs_exact_${index}`,
        workspaceId: "ws_demo",
        projectId: "proj_serai",
        scope: "project",
        actorId: "agent_codex",
        sessionId: `session_exact_${index}`,
        surface: "claude-code",
        eventName: "PostToolUse",
        workflowFingerprint: index < 2 ? "wf_exact_anchor" : "wf_exact_probe",
        summary,
        signalKinds: ["tool-sequence"],
        sourceReceiptIds: [],
        ...(triple.stored ? { embedding: triple.vectors[index] } : {}),
        createdAt: `2026-10-02T00:00:0${index}.000Z`
      }));
      return aggregateSkillForgeObservations({
        dataset,
        workspaceId: "ws_demo",
        projectId: "proj_serai",
        now: NOW,
        similarityThreshold,
        minObservationCount: 1,
        minSessionCount: 1
      }).map((cluster) => cluster.observationIds.length);
    };

    const probed = { lexical: 0, dense: 0 };
    for (const triple of triples) {
      const [anchor, sibling, probe] = triple.vectors;
      const centroid = anchor.map((value, position) => value + (sibling[position] ?? 0)).map((value) => value / 2);
      const similarity = cosineSimilarity(probe, centroid);
      if (!(similarity > 0 && similarity < 1)) continue;
      probed[triple.stored ? "dense" : "lexical"] += 1;
      expect(clusterSizes(triple, similarity)).toEqual([3]);
      expect(clusterSizes(triple, nextUp(similarity))).toEqual([2, 1]);
    }
    expect(probed.lexical).toBeGreaterThanOrEqual(20);
    expect(probed.dense).toBe(10);
  }, 60_000);

  /** Two summaries x three rows, none with a stored vector (as on ~99% of live rows), counting every `embedText` call. */
  function countingEmbeddingRun() {
    const dataset = createDemoDataset();
    dataset.skillForgeClusters = [];
    dataset.skillForgeObservations = Array.from({ length: 6 }, (_, index) => {
      const row = observation({
        id: `obs_memo_${index}`,
        workflowFingerprint: index % 2 === 0 ? "wf_memo_receipts" : "wf_memo_rebase",
        sessionId: `session_memo_${index % 3}`,
        summary: index % 2 === 0 ? "verify the receipt chain before landing" : "rebase the night lane onto main",
        createdAt: `2026-10-02T00:00:0${index}.000Z`
      });
      delete row.embedding;
      return row;
    });
    const calls = new Map<string, number>();
    const embeddingProvider: SkillForgeEmbeddingProvider = {
      ...defaultSkillForgeEmbeddingProvider,
      embedText(value: string) {
        calls.set(value, (calls.get(value) ?? 0) + 1);
        return defaultSkillForgeEmbeddingProvider.embedText(value);
      }
    };
    const clusters = aggregateSkillForgeObservations({
      dataset,
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      now: NOW,
      embeddingProvider,
      minObservationCount: 1,
      minSessionCount: 1
    });
    return { dataset, calls, clusters };
  }

  it("embeds each distinct observation summary once per aggregation call", () => {
    const { calls, clusters } = countingEmbeddingRun();

    expect(clusters.map((cluster) => cluster.observationIds)).toEqual([
      ["obs_memo_0", "obs_memo_2", "obs_memo_4"],
      ["obs_memo_1", "obs_memo_3", "obs_memo_5"]
    ]);
    expect(calls.get("verify the receipt chain before landing")).toBe(1);
    expect(calls.get("rebase the night lane onto main")).toBe(1);
  });

  it("embeds each skill's dedup text once per aggregation call, however many clusters compare against it", () => {
    const { dataset, calls, clusters } = countingEmbeddingRun();
    // The demo skills carry no stored vector, so every cluster's dedup pass needs their lexical one.
    const skillTexts = dataset.skills
      .filter((skill) => skill.workspaceId === "ws_demo" && (skill.scope === "global" || skill.projectId === "proj_serai"))
      .filter((skill) => skill.status !== "archived" && !skill.embedding)
      .map((skill) => [skill.name, skill.description, skill.triggerReason].join(" "));

    expect(clusters).toHaveLength(2);
    expect(skillTexts.length).toBeGreaterThan(0);
    expect(skillTexts.map((text) => calls.get(text))).toEqual(skillTexts.map(() => 1));
  });
});

describe("next-wave Forge aggregation and first-mint bounds", () => {
  const scope = { workspaceId: "ws_demo", projectId: "proj_serai" };
  beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(new Date("2026-09-20T12:00:00Z")); });
  afterEach(() => vi.useRealTimers());

  function populated(count: number) {
    const dataset = createDemoDataset();
    dataset.skills = [];
    dataset.skillForgeClusters = [];
    dataset.skillForgeObservations = [];
    const store = new InMemoryHubStore(dataset);
    for (let index = 0; index < count; index++) {
      store.appendSkillForgeObservation(observation({
        id: `obs_cap_${String(index).padStart(5, "0")}`,
        sessionId: `session_cap_${index}`,
        workflowFingerprint: "wf_next_wave_release_verification",
        summary: "Repeatable release verification with durable receipt evidence",
        createdAt: new Date(Date.UTC(2026, 8, 20, 0, 0, index)).toISOString(),
        embedding: [1, 0]
      }));
    }
    expect(store.snapshot().skillForgeObservations).toHaveLength(count);
    return store.snapshot();
  }

  function aggregate(dataset: HubDataset, maxObservationsPerGroup?: number) {
    return aggregateSkillForgeObservations({
      dataset, ...scope, maxObservationsPerGroup, now: new Date().toISOString(),
      minObservationCount: 1, minSessionCount: 1, embeddingProvider: fakeEmbeddingProvider({})
    });
  }

  it.each([NaN, Infinity])("uses the real default2000 cap for nonfinite limit %s without losing or unbounding evidence", (limit) => {
    const dataset = populated(2_001);
    const expected = dataset.skillForgeObservations.slice(1).map((row) => row.id);
    const omitted = aggregate(dataset);
    const invalid = aggregate(dataset, limit);
    expect(omitted).toHaveLength(1);
    expect(omitted[0]?.observationIds).toEqual(expected);
    expect(invalid).toHaveLength(1);
    expect(invalid[0]?.observationCount).toBe(2_000);
    expect(invalid[0]?.observationIds).toEqual(expected);
    expect(dataset.skillForgeObservations).toHaveLength(2_001);
  });

  it.each([0, -1, 2.9])("preserves the documented finite group limit %s", (limit) => {
    const dataset = populated(4);
    const result = aggregate(dataset, limit);
    if (limit <= 0) expect(result).toEqual([]);
    else {
      expect(result).toHaveLength(1);
      expect(result[0]?.observationIds).toEqual(["obs_cap_00002", "obs_cap_00003"]);
    }
  });

  it("retains the same binary-ID observation at a tied cap boundary in either store order", () => {
    const dataset = populated(2);
    const [first, second] = dataset.skillForgeObservations;
    if (!first || !second) throw new Error("Missing populated observations");
    const upper = { ...first, id: "A_observation", createdAt: "2026-09-20T00:00:00.000500Z" };
    const lower = { ...second, id: "a_observation", createdAt: upper.createdAt };
    for (const order of [[upper, lower], [lower, upper]]) {
      dataset.skillForgeObservations = order;
      const result = aggregate(dataset, 1);
      expect(result).toHaveLength(1);
      expect(result[0]?.observationIds).toEqual([lower.id]);
    }
  });

  function candidates() {
    const dataset = createDemoDataset();
    dataset.skills = [];
    const store = new InMemoryHubStore(dataset);
    for (const suffix of ["alpha", "beta"]) store.appendSkillCandidate(createSkillCandidate({
      ...scope, actorId: "agent_codex", id: `candidate_${suffix}`, name: `Release verification ${suffix}`,
      description: "Durable release verification checklist", triggerReason: "Release verification needs repeatable checks", status: "candidate"
    }));
    return store.snapshot();
  }

  it.each([
    { label: "Unicode names", rows: [
      { id: "candidate_a", name: "Release verification ä" },
      { id: "candidate_z", name: "Release verification z" }
    ], expected: ["candidate_z", "candidate_a"] },
    { label: "equal-name IDs", rows: [
      { id: "a_candidate", name: "Release verification checklist", projectId: undefined },
      { id: "A_candidate", name: "Release verification checklist", projectId: "proj_serai" }
    ], expected: ["A_candidate", "a_candidate"] },
    { label: "name priority over ID", rows: [
      { id: "A_candidate", name: "Release verification beta" },
      { id: "z_candidate", name: "Release verification alpha" }
    ], expected: ["z_candidate", "A_candidate"] }
  ])("orders first-mint $label by binary name then ID in either producer insertion order", ({ rows, expected }) => {
    for (const order of [rows, [...rows].reverse()]) {
      const dataset = createDemoDataset();
      dataset.skills = [];
      const store = new InMemoryHubStore(dataset);
      for (const row of order) store.appendSkillCandidate(createSkillCandidate({
        ...scope, actorId: "agent_codex", ...row,
        description: "Durable release verification checklist", triggerReason: "Release verification needs repeatable checks"
      }));
      const snapshot = store.snapshot();
      const persistedIds = snapshot.skills.map((skill) => skill.id);
      expect(persistedIds).toEqual(order.map((row) => row.id));
      for (const maxCandidatesPerTrigger of [2, 3]) {
        const result = evaluateFirstMintBackpressure({
          dataset: snapshot, ...scope, task: "Release verification", maxCandidatesPerTrigger
        });
        expect(result).toMatchObject({
          candidateIds: expected, candidateCount: 2, maxCandidatesPerTrigger,
          blocked: maxCandidatesPerTrigger === 2, sharedTokens: ["release", "verification"]
        });
        expect(snapshot.skills.map((skill) => skill.id)).toEqual(persistedIds);
      }
    }
  });

  it.each([NaN, Infinity])("keeps first-mint backpressure binding under nonfinite cap %s", (maxCandidatesPerTrigger) => {
    const result = evaluateFirstMintBackpressure({ dataset: candidates(), ...scope, task: "Release verification", maxCandidatesPerTrigger });
    expect(result).toMatchObject({ blocked: true, candidateCount: 2, maxCandidatesPerTrigger: 2 });
    expect(result.candidateIds).toHaveLength(2);
  });

  it.each([0, -1, 1.9])("keeps the existing finite first-mint clamp for cap %s", (maxCandidatesPerTrigger) => {
    expect(evaluateFirstMintBackpressure({ dataset: candidates(), ...scope, task: "Release verification", maxCandidatesPerTrigger }))
      .toMatchObject({ blocked: true, candidateCount: 2, maxCandidatesPerTrigger: 1 });
  });
});
