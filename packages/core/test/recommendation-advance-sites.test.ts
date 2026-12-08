import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createDemoDataset } from "../src/fixtures.js";
import { createSkillCandidate } from "../src/skills.js";
import { advanceRecommendationRevisionCas, recommendationAdvanceNotice } from "../src/skill-forge/index.js";
import { InMemoryHubStore, JsonlHubStore } from "../src/store.js";
import { SqliteHubStore } from "../src/store/sqlite.js";
import { handleSkills } from "../src/tool-executors/native-handlers/skills.js";
import type { ToolExecutionInput } from "../src/tool-executors.js";
import type { HubDataset, SkillForgeCluster, ToolCatalogEntry } from "../src/types.js";

// w12-reco-cas-rest. `hub skill save` advances a recommendation through the store's
// compare-and-set; the other writes that answer a recommendation (bodyless propose, record
// contribution, merge, dismiss) still checked a snapshot and then wrote the whole cluster row.
// Two writers that both read revision N then both "advanced" it: the later one overwrote the
// earlier one's recorded action, and neither was told. These drive the governed native executors
// (what MCP calls) against every local backend.

const WS = "ws_demo";
const PROJECT = "proj_serai";
const ACTOR = "agent_codex";
const SESSION = "session_w12_reco_cas";
const RECOMMENDATION = "cluster_w12_advance_site";
const PEER_ACTION = { action: "peer_answer", targetId: "skill_peer" };

function cluster(overrides: Partial<SkillForgeCluster> = {}): SkillForgeCluster {
  return {
    id: RECOMMENDATION,
    workspaceId: WS,
    projectId: PROJECT,
    scope: "project",
    revision: 0,
    workflowFingerprint: "fp_w12_advance_site",
    observationIds: [],
    observationCount: 2,
    sessionCount: 2,
    actorIds: [ACTOR],
    signalKinds: ["tool-sequence"],
    recommendedAction: "create-umbrella-skill",
    confidence: 0.9,
    createdAt: "2026-07-05T02:00:00.000Z",
    updatedAt: "2026-07-05T02:00:00.000Z",
    metadata: {},
    ...overrides
  };
}

function mergeTarget(id: string, name: string): ReturnType<typeof createSkillCandidate> {
  return createSkillCandidate({
    id,
    workspaceId: WS,
    projectId: PROJECT,
    actorId: ACTOR,
    name,
    description: `${name} description`,
    triggerReason: `${name} trigger`,
    status: "active",
    origin: "agent",
    sourceReceiptIds: [],
    draftContent: `# ${name}\n\nBody of ${name}.`,
    evidence: { sourceReceiptIds: [] }
  });
}

/** Every instance of a file-backed store opens on the same seed, as two processes would. */
function seedDataset(): HubDataset {
  const dataset = createDemoDataset();
  dataset.skills = [mergeTarget("skill_w12_alpha", "w12 alpha rollout"), mergeTarget("skill_w12_beta", "w12 beta rollout")];
  dataset.skillUsage = [];
  dataset.skillSyncStates = [];
  dataset.skillForgeClusters = [];
  dataset.skillForgeFeedback = [];
  dataset.forgeActionEvents = [];
  return dataset;
}

// A mixin base must be typed with an `any[]` rest parameter; TypeScript accepts nothing narrower.
type StoreConstructor = new (...args: any[]) => InMemoryHubStore;

/**
 * A store that lets a test run a peer AFTER the write a site performs and BEFORE that site
 * advances the recommendation, which is the window the compare-and-set closes. `frozenClusters`
 * additionally pins the cluster list `snapshot()` returns, the shape of a backend whose cached
 * snapshot lags the durable row (the in-memory stand-in for a second process).
 */
function racing<T extends StoreConstructor>(Base: T) {
  return class RacingStore extends Base {
    afterWrite: (() => void) | undefined;
    frozenClusters: SkillForgeCluster[] | undefined;

    fire(): void {
      const hook = this.afterWrite;
      this.afterWrite = undefined;
      hook?.();
    }

    override snapshot(): HubDataset {
      const live = super.snapshot();
      return this.frozenClusters ? { ...live, skillForgeClusters: this.frozenClusters } : live;
    }

    durableClusters(): SkillForgeCluster[] {
      return super.snapshot().skillForgeClusters;
    }

    override mergeSkills(input: Parameters<InMemoryHubStore["mergeSkills"]>[0]) {
      const result = super.mergeSkills(input);
      this.fire();
      return result;
    }

    override recordSkillContribution(input: Parameters<InMemoryHubStore["recordSkillContribution"]>[0]) {
      const result = super.recordSkillContribution(input);
      this.fire();
      return result;
    }

    override addAgentSkill(input: Parameters<InMemoryHubStore["addAgentSkill"]>[0]) {
      const result = super.addAgentSkill(input);
      this.fire();
      return result;
    }
  };
}

const RacingInMemory = racing(InMemoryHubStore);
const RacingJsonl = racing(JsonlHubStore);
const RacingSqlite = racing(SqliteHubStore);
type RacingStore = InstanceType<typeof RacingInMemory>;

interface Race {
  /** The writer under test; it read the recommendation at revision 0. */
  writer: RacingStore;
  /** Another writer answers the recommendation, moving it to revision 1. */
  peerAnswers(): void;
  /** The durable cluster row as a fresh reader sees it. */
  durable(): SkillForgeCluster | undefined;
  durableDataset(): HubDataset;
}

let directory: string | undefined;
const opened: InMemoryHubStore[] = [];

afterEach(() => {
  for (const store of opened.splice(0)) if (store instanceof SqliteHubStore) store.close();
  if (directory) rmSync(directory, { recursive: true, force: true });
  directory = undefined;
});

function track<T extends InMemoryHubStore>(store: T): T {
  opened.push(store);
  return store;
}

function tempPath(name: string): string {
  directory ??= mkdtempSync(join(tmpdir(), "serai-recommendation-advance-sites-"));
  return join(directory, name);
}

function peerCluster(): SkillForgeCluster {
  return cluster({ revision: 1, updatedAt: "2026-07-05T02:30:00.000Z", metadata: { actions: [PEER_ACTION] } });
}

function fileRace(open: () => RacingStore): Race {
  track(open()).appendSkillForgeCluster(cluster());
  // Two processes that both read revision 0 before either wrote.
  const writer = track(open());
  const peer = track(open());
  return {
    writer,
    peerAnswers: () => { peer.appendSkillForgeCluster(peerCluster()); },
    durable: () => track(open()).snapshot().skillForgeClusters.find((item) => item.id === RECOMMENDATION),
    durableDataset: () => track(open()).snapshot()
  };
}

const backends: ReadonlyArray<readonly [string, () => Race]> = [
  ["in-memory", () => {
    const dataset = seedDataset();
    dataset.skillForgeClusters = [cluster()];
    const writer = new RacingInMemory(dataset);
    // The writer keeps seeing revision 0 after the peer moved the durable row.
    writer.frozenClusters = structuredClone(writer.durableClusters());
    return {
      writer,
      peerAnswers: () => { writer.appendSkillForgeCluster(peerCluster()); },
      durable: () => writer.durableClusters().find((item) => item.id === RECOMMENDATION),
      durableDataset: () => ({ ...writer.snapshot(), skillForgeClusters: writer.durableClusters() })
    };
  }],
  ["jsonl", () => {
    const path = tempPath("store.jsonl");
    const seed = seedDataset();
    return fileRace(() => new RacingJsonl(structuredClone(seed), path));
  }],
  ["sqlite", () => {
    const path = tempPath("store.sqlite");
    const seed = seedDataset();
    return fileRace(() => new RacingSqlite(structuredClone(seed), path));
  }]
];

function executionInput(store: InMemoryHubStore, toolName: string): ToolExecutionInput {
  const dataset = store.snapshot();
  const row = dataset.tools.find((tool: ToolCatalogEntry) => tool.name === "hub.propose_skill");
  if (!row) throw new Error("demo catalog is missing hub.propose_skill");
  return {
    dataset,
    store,
    workspaceId: WS,
    projectId: PROJECT,
    actorId: ACTOR,
    surface: "mcp",
    sessionId: SESSION,
    // The executor switch reads only the tool NAME.
    tool: { ...row, name: toolName },
    executorBackend: "direct"
  };
}

async function run(store: InMemoryHubStore, toolName: string, toolInput: Record<string, unknown>): Promise<Record<string, unknown>> {
  return (await handleSkills(executionInput(store, toolName), toolInput)) as Record<string, unknown>;
}

const GATE = { recommendationId: RECOMMENDATION, expectedRevision: 0 };

/** The three sites whose own write lands before the advance and is not undone. */
const landedSites = [
  {
    site: "bodyless propose",
    toolName: "hub.propose_skill",
    action: "hub_propose_skill",
    landed: /^The skill proposal was recorded, but recommendation /,
    toolInput: {
      name: "w12 lane teardown ordering",
      description: "Tear a lane worktree down only after its push is confirmed on the remote.",
      triggerReason: "Repeated teardown-before-confirm mistakes."
    },
    wrote: (dataset: HubDataset) => dataset.skills.some((skill) => skill.name === "w12 lane teardown ordering")
  },
  {
    site: "record contribution",
    toolName: "hub.record_skill_contribution",
    action: "hub_record_skill_contribution",
    landed: /^The skill contribution was recorded, but recommendation /,
    toolInput: {
      name: "w12 gate log capture",
      triggerReason: "Gate runs lost their exit code behind a pipe.",
      content: "# w12 gate log capture\n\nGive every gate run its own log and read the exit code first."
    },
    wrote: (dataset: HubDataset) => dataset.forgeActionEvents.some((event) => event.recommendationId === RECOMMENDATION)
  },
  {
    site: "merge",
    toolName: "hub.merge_skills",
    action: "hub_merge_skills",
    landed: /^The skills were merged, but recommendation /,
    toolInput: {
      targetIds: ["skill_w12_alpha", "skill_w12_beta"],
      name: "w12 rollout runbook",
      description: "One rollout runbook covering the alpha and beta paths.",
      content: "# w12 rollout runbook\n\nUse the combined, verified rollout path for both rings."
    },
    wrote: (dataset: HubDataset) => dataset.skills.some((skill) => skill.name === "w12 rollout runbook")
  }
] as const;

const DISMISS_INPUT = { reason: "not-useful", signalKind: "tool-sequence" };

function actionNames(row: SkillForgeCluster | undefined): unknown[] {
  const actions = Array.isArray(row?.metadata?.actions) ? row.metadata.actions as Array<Record<string, unknown>> : [];
  return actions.map((entry) => entry.action);
}

describe.each(backends)("recommendation advance sites on the %s store", (_backend, prepare) => {
  it.each(landedSites)(
    "$site: an uncontended write advances the recommendation once and says nothing extra",
    async ({ toolName, toolInput, action, wrote }) => {
      const race = prepare();

      const output = await run(race.writer, toolName, { ...toolInput, ...GATE });

      expect(output.recommendationAdvance).toBeUndefined();
      expect(output.status).not.toBe("stale_recommendation");
      expect(wrote(race.durableDataset())).toBe(true);
      expect(race.durable()?.revision).toBe(1);
      expect(actionNames(race.durable())).toEqual([action]);
    }
  );

  it.each(landedSites)(
    "$site: a peer that answers first keeps its action, and the landed write says its advance was lost",
    async ({ toolName, toolInput, landed, wrote }) => {
      const race = prepare();
      race.writer.afterWrite = race.peerAnswers;

      const output = await run(race.writer, toolName, { ...toolInput, ...GATE });

      // The hook ran, so the peer really did answer between the site's write and its advance.
      expect(race.writer.afterWrite).toBeUndefined();
      // No lost update: the durable row is the peer's, at the peer's revision.
      expect(race.durable()?.revision).toBe(1);
      expect(race.durable()?.metadata?.actions).toEqual([PEER_ACTION]);
      // The site's own write is not undone and is still reported as its own answer.
      expect(wrote(race.durableDataset())).toBe(true);
      expect(output.status).not.toBe("stale_recommendation");
      expect(output.recommendation).toBeUndefined();
      expect(output.recommendationAdvance).toEqual({
        status: "stale_recommendation",
        recommendationId: RECOMMENDATION,
        expectedRevision: 0,
        actualRevision: 1,
        message: expect.stringMatching(landed)
      });
    }
  );

  it("dismiss: an uncontended dismissal advances once, with its feedback row and abandon event", async () => {
    const race = prepare();

    const output = await run(race.writer, "hub.dismiss_forge_recommendation", { ...DISMISS_INPUT, ...GATE });

    expect(output).toMatchObject({ dismissed: true, recommendationId: RECOMMENDATION });
    const durable = race.durableDataset();
    expect(race.durable()?.revision).toBe(1);
    expect(actionNames(race.durable())).toEqual(["hub_dismiss_forge_recommendation"]);
    expect(durable.skillForgeFeedback.filter((row) => row.clusterId === RECOMMENDATION)).toHaveLength(1);
    const abandons = durable.forgeActionEvents.filter((event) => event.recommendationId === RECOMMENDATION);
    expect(abandons).toHaveLength(1);
    // The ledger row records the revision the dismissal answered, not the one it produced.
    expect(abandons[0]).toMatchObject({ actionKind: "abandon", recommendationRevision: 0 });
  });

  it("dismiss: a dismissal that lost the race is refused and writes nothing", async () => {
    const race = prepare();
    race.peerAnswers();

    const output = await run(race.writer, "hub.dismiss_forge_recommendation", { ...DISMISS_INPUT, ...GATE });

    const durable = race.durableDataset();
    expect(race.durable()?.revision).toBe(1);
    expect(race.durable()?.metadata?.actions).toEqual([PEER_ACTION]);
    expect(output).toMatchObject({ status: "stale_recommendation", expectedRevision: 0, actualRevision: 1 });
    expect(output.dismissed).toBeUndefined();
    expect(durable.skillForgeFeedback.filter((row) => row.clusterId === RECOMMENDATION)).toEqual([]);
    expect(durable.forgeActionEvents.filter((event) => event.recommendationId === RECOMMENDATION)).toEqual([]);
  });
});

describe("advanceRecommendationRevisionCas dismissal ledger", () => {
  const SCOPE = { workspaceId: WS, projectId: PROJECT };

  function storeAt(revision: number): InMemoryHubStore {
    const dataset = seedDataset();
    dataset.skillForgeClusters = [cluster({ revision })];
    return new InMemoryHubStore(dataset);
  }

  function abandons(store: InMemoryHubStore) {
    return store.snapshot().forgeActionEvents.filter((event) => event.recommendationId === RECOMMENDATION);
  }

  it.each([
    ["with the revision the caller read", 3],
    ["without a revision gate", undefined]
  ])("writes exactly one abandon event for a won dismissal %s", async (_label, expectedRevision) => {
    const store = storeAt(3);

    const outcome = await advanceRecommendationRevisionCas(store, {
      ...SCOPE, recommendationId: RECOMMENDATION, expectedRevision, action: "hub_dismiss_forge_recommendation", reason: "not-useful"
    });

    expect(outcome.status).toBe("ok");
    expect(store.snapshot().skillForgeClusters[0]?.revision).toBe(4);
    expect(abandons(store)).toHaveLength(1);
    expect(abandons(store)[0]).toMatchObject({ actionKind: "abandon", recommendationRevision: 3, reason: "not-useful" });
  });

  it("writes no abandon event for an action that is not a dismissal", async () => {
    const store = storeAt(3);
    await advanceRecommendationRevisionCas(store, {
      ...SCOPE, recommendationId: RECOMMENDATION, expectedRevision: 3, action: "hub_merge_skills"
    });
    expect(store.snapshot().skillForgeClusters[0]?.revision).toBe(4);
    expect(abandons(store)).toEqual([]);
  });

  it("writes no abandon event when the store refuses the compare-and-set", async () => {
    class RefusingStore extends InMemoryHubStore {
      override async compareAndSetSkillForgeCluster(): Promise<boolean> {
        return false;
      }
    }
    const dataset = seedDataset();
    dataset.skillForgeClusters = [cluster({ revision: 3 })];
    const store = new RefusingStore(dataset);

    const outcome = await advanceRecommendationRevisionCas(store, {
      ...SCOPE, recommendationId: RECOMMENDATION, expectedRevision: 3, action: "hub_dismiss_forge_recommendation", reason: "not-useful"
    });

    expect(outcome).toMatchObject({ status: "stale_recommendation", expectedRevision: 3, actualRevision: 4 });
    expect(abandons(store)).toEqual([]);
    expect(store.snapshot().skillForgeClusters[0]?.revision).toBe(3);
  });
});

describe("recommendationAdvanceNotice wording per write", () => {
  const stale = {
    status: "stale_recommendation" as const,
    recommendation: cluster({ id: "cluster_notice", revision: 3 }),
    expectedRevision: 2,
    actualRevision: 3
  };

  it.each([
    [undefined, "The skill was saved, but recommendation cluster_notice moved past revision 2 while the save ran, so this save is not recorded as its answer. Read the recommendation again before acting on it."],
    ["save", "The skill was saved, but recommendation cluster_notice moved past revision 2 while the save ran, so this save is not recorded as its answer. Read the recommendation again before acting on it."],
    ["proposal", "The skill proposal was recorded, but recommendation cluster_notice moved past revision 2 while the proposal ran, so this proposal is not recorded as its answer. Read the recommendation again before acting on it."],
    ["contribution", "The skill contribution was recorded, but recommendation cluster_notice moved past revision 2 while the contribution ran, so this contribution is not recorded as its answer. Read the recommendation again before acting on it."],
    ["merge", "The skills were merged, but recommendation cluster_notice moved past revision 2 while the merge ran, so this merge is not recorded as its answer. Read the recommendation again before acting on it."]
  ] as const)("names what landed for %s", (write, message) => {
    const notice = recommendationAdvanceNotice(stale, write);
    expect(notice).toEqual({
      status: "stale_recommendation", recommendationId: "cluster_notice", expectedRevision: 2, actualRevision: 3, message
    });
  });

  it("stays silent for every write when the advance was not lost", () => {
    for (const write of ["save", "proposal", "contribution", "merge"] as const) {
      expect(recommendationAdvanceNotice({ status: "ok" }, write)).toBeUndefined();
    }
  });
});
