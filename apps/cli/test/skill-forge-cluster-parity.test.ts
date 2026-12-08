import { describe, expect, it } from "vitest";

import {
  createDemoDataset,
  createSkillForgeObservation,
  InMemoryHubStore,
  persistSkillForgeEvaluationOnHostStore,
  runOpportunisticSkillForgeAggregationOnStore,
  SKILL_ACTION_LADDER,
  SKILL_LESSON_LAYER_CONTRACT,
  type ImportSurface
} from "@serai/core";
import { handleSkillsCommand, type SkillsCommandInput } from "../src/handlers/skills.js";
import {
  scopedSkillForgeClusterReadout,
  SKILL_FORGE_CLUSTER_READOUT_LIMIT
} from "../src/handlers/skills.js";

const workspaceId = "ws_demo";
const projectId = "proj_serai";
const actorId = "agent_codex";

function commandInput(store: InMemoryHubStore, verbose = false, persist = true): SkillsCommandInput {
  return {
    command: "skill-forge",
    flags: {
      surface: "codex",
      noSkillReason: "This closeout was a one-off parity check.",
      ...(verbose ? { verbose: true } : {})
    },
    runtimeStore: store,
    workspaceId,
    projectId,
    actorId,
    argv: [],
    requireActorForCommand: (value) => value,
    assertImportSurface: (value) => value as ImportSurface,
    persistSkillForgeEvaluation: persist
      ? (evaluation) => persistSkillForgeEvaluationOnHostStore(store, evaluation)
      : (evaluation) => evaluation,
    flushRuntimeStore: async () => undefined
  };
}

function observation(index: number) {
  return {
    ...createSkillForgeObservation({
      workspaceId,
      projectId,
      actorId,
      sessionId: index < 3 ? "session_cluster_a" : "session_cluster_b",
      surface: "codex",
      eventName: "PostToolUse",
      task: "repeat the cluster parity workflow",
      toolName: "pnpm.test",
      signalKinds: ["tool-sequence"],
      sourceReceiptIds: ["receipt_context"]
    }),
    id: `observation_cluster_parity_${index}`,
    workflowFingerprint: "workflow_cluster_parity",
    embedding: [1, 0],
    createdAt: `2026-08-${String(index + 1).padStart(2, "0")}T00:00:00.000Z`
  };
}

type ClusterPayload = {
  clusterCount: number;
  clustersReturned: number;
  clustersTruncated: boolean;
  clusters: Array<{ id: string; actorCount: number; updatedAt: string }>;
  humanLines: string[];
};

describe("skill-forge cluster readout parity", () => {
  function datasetWithClusterTimes(clusters: Array<{ id: string; updatedAt: string }>) {
    const dataset = createDemoDataset();
    const template = dataset.skillForgeClusters[0];
    if (!template) throw new Error("demo dataset must include a Forge cluster template");
    dataset.skillForgeClusters = clusters.map((cluster) => ({
      ...template,
      workspaceId,
      projectId,
      scope: "project" as const,
      ...cluster
    }));
    return dataset;
  }

  it("lists every scoped cluster persisted by the Stop aggregation in compact and verbose output", async () => {
    const dataset = createDemoDataset();
    dataset.skillForgeClusters = [];
    dataset.skillForgeObservations = Array.from({ length: 6 }, (_unused, index) => observation(index));
    const store = new InMemoryHubStore(dataset);

    const aggregation = runOpportunisticSkillForgeAggregationOnStore(store, {
      workspaceId,
      projectId,
      actorId,
      now: "2026-08-20T01:00:00.000Z"
    });
    expect(aggregation).toMatchObject({ triggered: true });
    const announcedClusterIds = store.snapshot().skillForgeClusters.map((cluster) => cluster.id);
    expect(announcedClusterIds).toHaveLength(aggregation.persisted ?? 0);

    const announced = store.snapshot().skillForgeClusters[0];
    if (!announced) throw new Error("aggregation must persist at least one cluster");
    store.appendSkillForgeCluster({
      ...announced,
      id: "cluster_foreign_project",
      projectId: "proj_other",
      scope: "project",
      updatedAt: "2026-08-20T02:00:00.000Z"
    });

    const compact = await handleSkillsCommand(commandInput(store)) as ClusterPayload;
    const compactIds = compact.clusters.map((cluster) => cluster.id);
    expect(announcedClusterIds.every((id) => compactIds.includes(id))).toBe(true);
    expect(compactIds).not.toContain("cluster_foreign_project");
    expect(compact.clusterCount).toBeGreaterThanOrEqual(compact.clusters.length);
    expect(compact.clustersReturned).toBe(compact.clusters.length);
    expect(compact.clustersTruncated).toBe(false);
    expect(compact.clusters.every((cluster) => typeof cluster.actorCount === "number")).toBe(true);
    expect(compact.clusters.map((cluster) => cluster.updatedAt)).toEqual(
      compact.clusters.map((cluster) => cluster.updatedAt).sort().reverse()
    );
    expect(compact.humanLines.join("\n")).toMatch(/Forge clusters: \d+ scoped; showing \d+ newest/);
    expect(Object.keys(compact)).not.toContain("humanLines");

    const verbose = await handleSkillsCommand(commandInput(store, true)) as ClusterPayload;
    const verboseIds = verbose.clusters.map((cluster) => cluster.id);
    expect(announcedClusterIds.every((id) => verboseIds.includes(id))).toBe(true);
    expect(verboseIds).not.toContain("cluster_foreign_project");
    expect(verbose.clustersReturned).toBe(verbose.clusters.length);
    expect(verbose.humanLines.join("\n")).toContain(announcedClusterIds[0]);
  });

  it("renders an honest empty cluster list", async () => {
    const dataset = createDemoDataset();
    dataset.skillForgeClusters = [];
    const store = new InMemoryHubStore(dataset);

    const result = await handleSkillsCommand(commandInput(store, false, false)) as ClusterPayload;

    expect(result.clusterCount).toBe(0);
    expect(result.clustersReturned).toBe(0);
    expect(result.clustersTruncated).toBe(false);
    expect(result.clusters).toEqual([]);
    expect(result.humanLines).toContain("Forge clusters: none in the current scope.");
  });

  it("caps the newest-first readout and reports the omitted total", () => {
    const dataset = createDemoDataset();
    const template = dataset.skillForgeClusters[0];
    if (!template) throw new Error("demo dataset must include a Forge cluster template");
    dataset.skillForgeClusters = Array.from({ length: SKILL_FORGE_CLUSTER_READOUT_LIMIT + 5 }, (_unused, index) => ({
      ...template,
      id: `cluster_cap_${String(index).padStart(2, "0")}`,
      workspaceId,
      projectId,
      scope: "project" as const,
      updatedAt: `2026-08-${String(index + 1).padStart(2, "0")}T00:00:00.000Z`
    }));

    const readout = scopedSkillForgeClusterReadout(dataset, { workspaceId, projectId });

    expect(readout).toMatchObject({
      total: SKILL_FORGE_CLUSTER_READOUT_LIMIT + 5,
      returned: SKILL_FORGE_CLUSTER_READOUT_LIMIT,
      truncated: true
    });
    expect(readout.items).toHaveLength(SKILL_FORGE_CLUSTER_READOUT_LIMIT);
    expect(readout.items[0]?.id).toBe(`cluster_cap_${SKILL_FORGE_CLUSTER_READOUT_LIMIT + 4}`);
    expect(readout.items.map((cluster) => cluster.id)).not.toContain("cluster_cap_00");
  });

  it("orders offset timestamps by their instant without changing the source dataset", () => {
    const clusters = [
      { id: "cluster_earlier", updatedAt: "2026-10-12T13:00:00+03:00" },
      { id: "cluster_later", updatedAt: "2026-10-12T11:00:00Z" },
      { id: "cluster_latest", updatedAt: "2026-10-12T06:00:00.001-05:00" }
    ];
    const dataset = datasetWithClusterTimes(clusters);

    const readout = scopedSkillForgeClusterReadout(dataset, { workspaceId, projectId });

    expect(readout.items.map((cluster) => cluster.id)).toEqual([
      "cluster_latest", "cluster_later", "cluster_earlier"
    ]);
    expect(dataset.skillForgeClusters.map(({ id, updatedAt }) => ({ id, updatedAt }))).toEqual(clusters);
    expect(readout.items[0]?.updatedAt).toBe(clusters[2]?.updatedAt);
  });

  it("uses cluster ids to break equivalent-instant ties across timestamp spellings", () => {
    const clusters = [
      { id: "cluster_c", updatedAt: "2026-10-12T13:00:00+03:00" },
      { id: "cluster_b", updatedAt: "2026-10-12T10:00:00.000Z" },
      { id: "cluster_a", updatedAt: "2026-10-12T10:00:00Z" }
    ];
    for (const input of [clusters, [...clusters].reverse()]) {
      const readout = scopedSkillForgeClusterReadout(datasetWithClusterTimes(input), { workspaceId, projectId });
      expect(readout.items.map((cluster) => cluster.id)).toEqual(["cluster_a", "cluster_b", "cluster_c"]);
    }
  });

  it("preserves sub-millisecond recency instead of treating distinct instants as id ties", () => {
    const dataset = datasetWithClusterTimes([
      { id: "cluster_a", updatedAt: "2026-10-12T13:00:00.000400+03:00" },
      { id: "cluster_b", updatedAt: "2026-10-12T10:00:00.000500Z" }
    ]);

    const readout = scopedSkillForgeClusterReadout(dataset, { workspaceId, projectId });

    expect(readout.items.map((cluster) => cluster.id)).toEqual(["cluster_b", "cluster_a"]);
  });

  it("keeps the newest instant inside the readout limit despite a smaller timestamp string", () => {
    const dataset = datasetWithClusterTimes([
      ...Array.from({ length: SKILL_FORGE_CLUSTER_READOUT_LIMIT }, (_unused, index) => ({
        id: `cluster_earlier_${String(index).padStart(2, "0")}`,
        updatedAt: "2026-10-12T13:00:00+03:00"
      })),
      { id: "cluster_newest", updatedAt: "2026-10-12T11:00:00Z" }
    ]);

    const readout = scopedSkillForgeClusterReadout(dataset, { workspaceId, projectId });

    expect(readout).toMatchObject({
      total: SKILL_FORGE_CLUSTER_READOUT_LIMIT + 1,
      returned: SKILL_FORGE_CLUSTER_READOUT_LIMIT,
      truncated: true
    });
    expect(readout.items[0]?.id).toBe("cluster_newest");
    expect(readout.items.at(-1)?.id).toBe("cluster_earlier_18");
    expect(readout.items.map((cluster) => cluster.id)).not.toContain("cluster_earlier_19");
  });

  it("places invalid timestamps last with stable id ties and preserves their original values", () => {
    const clusters = [
      { id: "cluster_invalid_b", updatedAt: "not-a-timestamp" },
      { id: "cluster_before_epoch", updatedAt: "1969-12-31T23:59:59Z" },
      { id: "cluster_invalid_a", updatedAt: "" },
      { id: "cluster_epoch", updatedAt: "1970-01-01T00:00:00Z" },
      { id: "cluster_invalid_c", updatedAt: "2026-02-30T00:00:00Z" },
      { id: "cluster_invalid_d", updatedAt: "2026-10-12T11:00:00" }
    ];
    for (const input of [clusters, [...clusters].reverse()]) {
      const readout = scopedSkillForgeClusterReadout(datasetWithClusterTimes(input), { workspaceId, projectId });
      expect(readout.items.map(({ id, updatedAt }) => ({ id, updatedAt }))).toEqual([
        clusters[3], clusters[1], clusters[2], clusters[0], clusters[4], clusters[5]
      ]);
      expect(readout).toMatchObject({ total: 6, returned: 6, truncated: false });
    }
  });

  it.each([false, true])("uses instant ordering in the skill-forge response (verbose=%s)", async (verbose) => {
    const dataset = datasetWithClusterTimes([
      { id: "cluster_earlier", updatedAt: "2026-10-12T13:00:00+03:00" },
      { id: "cluster_later", updatedAt: "2026-10-12T11:00:00Z" }
    ]);
    const result = await handleSkillsCommand(commandInput(new InMemoryHubStore(dataset), verbose, false)) as ClusterPayload;

    expect(result.clusters.map((cluster) => cluster.id)).toEqual(["cluster_later", "cluster_earlier"]);
    const rendered = result.humanLines.filter((line) => line.startsWith("- cluster_"));
    expect(rendered[0]).toContain("cluster_later");
    expect(rendered[1]).toContain("cluster_earlier");
  });
});

/**
 * autoskill-0912 §13 N23 — `skill-forge` used to report the action and the confidence and then
 * leave the agent to invent a body. These cases pin the brief it now ends with: the content
 * contract, the ladder, and the prefilled save for the target the decision already chose.
 */
describe("skill-forge lesson brief", () => {
  function briefCommandInput(store: InMemoryHubStore, flags: Record<string, unknown>): SkillsCommandInput {
    return {
      command: "skill-forge",
      flags: { surface: "codex", ...flags },
      runtimeStore: store,
      workspaceId,
      projectId,
      actorId,
      argv: [],
      requireActorForCommand: (value) => value,
      assertImportSurface: (value) => value as ImportSurface,
      persistSkillForgeEvaluation: (evaluation) => evaluation,
      flushRuntimeStore: async () => undefined
    };
  }

  async function humanLinesFor(flags: Record<string, unknown>): Promise<string[]> {
    const store = new InMemoryHubStore(createDemoDataset());
    const result = await handleSkillsCommand(briefCommandInput(store, flags)) as ClusterPayload;
    return result.humanLines;
  }

  it("renders the contract, the ladder in order, and the prefilled save for the chosen target", async () => {
    const joined = (await humanLinesFor({
      task: "improve the serai-skill-forge closeout",
      loadedSkill: "serai-skill-forge"
    })).join("\n");

    expect(joined).toContain("What a skill is");
    for (const entry of SKILL_LESSON_LAYER_CONTRACT) expect(joined).toContain(entry.rule);

    expect(joined).toContain("Action ladder");
    const rungPositions = SKILL_ACTION_LADDER.map((action) => joined.indexOf(action));
    expect(rungPositions.every((position) => position >= 0)).toBe(true);
    expect([...rungPositions].sort((left, right) => left - right)).toEqual(rungPositions);

    expect(joined).toContain("hub skill get <slug>");
    expect(joined).toContain("hub skill save serai-skill-forge --contentFile -");
  });

  it("renders no brief for a declared no-skill closeout — there is nothing to write", async () => {
    const joined = (await humanLinesFor({ noSkillReason: "This closeout was a one-off parity check." })).join("\n");
    expect(joined).toContain("Skill Forge: action=record-no-skill");
    expect(joined).not.toContain("Action ladder");
    expect(joined).not.toContain("hub skill save");
  });

  it("never prints a scope flag or a stale MCP-era verb in the brief", async () => {
    const joined = (await humanLinesFor({
      task: "improve the serai-skill-forge closeout",
      loadedSkill: "serai-skill-forge"
    })).join("\n");
    for (const forbidden of [
      "--workspace",
      "--project",
      "--actor",
      "hub_propose_skill",
      "hub_record_skill_contribution"
    ]) {
      expect(joined).not.toContain(forbidden);
    }
  });

  it("keeps the brief out of the structured JSON payload", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const result = await handleSkillsCommand(briefCommandInput(store, {
      task: "improve the serai-skill-forge closeout",
      loadedSkill: "serai-skill-forge"
    })) as ClusterPayload;
    // `humanLines` is non-enumerable on purpose: the brief is rendering, not contract payload.
    expect(JSON.stringify(result)).not.toContain("Action ladder");
    expect(Object.keys(result)).not.toContain("humanLines");
  });
});
