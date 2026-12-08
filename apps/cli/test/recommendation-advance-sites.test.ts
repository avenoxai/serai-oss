import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  createDemoDataset,
  createSkillCandidate,
  InMemoryHubStore,
  JsonlHubStore,
  SqliteHubStore,
  type HubDataset,
  type ImportSurface,
  type SkillForgeCluster
} from "@serai/core";
import { cliProblemFromPayload } from "../src/cli-problem.js";
import { handleSkillsCommand, type SkillsCommandInput } from "../src/handlers/skills.js";

// w12-reco-cas-rest. The CLI twins of the governed native executors: `hub add-skill`,
// `hub record-contribution`, `hub skill-merge` and `hub skill-forge-dismiss` each advanced the
// recommendation they answer by checking a snapshot and then writing the whole cluster row, so a
// second writer holding the same revision overwrote the first one's recorded action and nobody was
// told. `hub skill save` already goes through the store's compare-and-set; these now do too.

const WS = "ws_demo";
const PROJECT = "proj_serai";
const ACTOR = "agent_codex";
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
  directory ??= mkdtempSync(join(tmpdir(), "serai-cli-recommendation-advance-sites-"));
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

function commandInput(store: InMemoryHubStore, command: string, flags: Record<string, unknown>): SkillsCommandInput {
  return {
    command,
    flags: { surface: "codex", ...flags },
    runtimeStore: store,
    workspaceId: WS,
    projectId: PROJECT,
    actorId: ACTOR,
    argv: [],
    requireActorForCommand: (value) => value,
    assertImportSurface: (value) => value as ImportSurface,
    persistSkillForgeEvaluation: (evaluation) => evaluation,
    flushRuntimeStore: async () => undefined
  };
}

async function run(store: InMemoryHubStore, command: string, flags: Record<string, unknown>): Promise<Record<string, unknown>> {
  return (await handleSkillsCommand(commandInput(store, command, flags))) as Record<string, unknown>;
}

const GATE = { recommendationId: RECOMMENDATION, expectedRevision: 0 };

/** The three verbs whose own write lands before the advance and is not undone. */
const landedVerbs = [
  {
    verb: "add-skill",
    action: "hub_propose_skill",
    landed: /^The skill proposal was recorded, but recommendation /,
    flags: {
      name: "w12 lane teardown ordering",
      description: "Tear a lane worktree down only after its push is confirmed on the remote.",
      triggerReason: "Repeated teardown-before-confirm mistakes."
    },
    wrote: (dataset: HubDataset) => dataset.skills.some((skill) => skill.name === "w12 lane teardown ordering")
  },
  {
    verb: "record-contribution",
    action: "hub_record_skill_contribution",
    landed: /^The skill contribution was recorded, but recommendation /,
    flags: {
      name: "w12 gate log capture",
      triggerReason: "Gate runs lost their exit code behind a pipe.",
      content: "# w12 gate log capture\n\nGive every gate run its own log and read the exit code first."
    },
    wrote: (dataset: HubDataset) => dataset.forgeActionEvents.some((event) => event.recommendationId === RECOMMENDATION)
  },
  {
    verb: "skill-merge",
    action: "hub_merge_skills",
    landed: /^The skills were merged, but recommendation /,
    flags: {
      targets: "skill_w12_alpha,skill_w12_beta",
      name: "w12 rollout runbook",
      description: "One rollout runbook covering the alpha and beta paths.",
      content: "# w12 rollout runbook\n\nUse the combined, verified rollout path for both rings."
    },
    wrote: (dataset: HubDataset) => dataset.skills.some((skill) => skill.name === "w12 rollout runbook")
  }
] as const;

const DISMISS_FLAGS = { reason: "not-useful", signalKind: "tool-sequence" };

function actionNames(row: SkillForgeCluster | undefined): unknown[] {
  const actions = Array.isArray(row?.metadata?.actions) ? row.metadata.actions as Array<Record<string, unknown>> : [];
  return actions.map((entry) => entry.action);
}

describe.each(backends)("CLI recommendation advance sites on the %s store", (_backend, prepare) => {
  it.each(landedVerbs)(
    "hub $verb: an uncontended write advances the recommendation once and says nothing extra",
    async ({ verb, flags, action, wrote }) => {
      const race = prepare();

      const output = await run(race.writer, verb, { ...flags, ...GATE });

      expect(output.recommendationAdvance).toBeUndefined();
      expect(output.status).not.toBe("stale_recommendation");
      expect(wrote(race.durableDataset())).toBe(true);
      expect(race.durable()?.revision).toBe(1);
      expect(actionNames(race.durable())).toEqual([action]);
    }
  );

  it.each(landedVerbs)(
    "hub $verb: a peer that answers first keeps its action, and the landed write says its advance was lost",
    async ({ verb, flags, landed, wrote }) => {
      const race = prepare();
      race.writer.afterWrite = race.peerAnswers;

      const output = await run(race.writer, verb, { ...flags, ...GATE });

      expect(race.writer.afterWrite).toBeUndefined();
      // No lost update: the durable row is the peer's, at the peer's revision.
      expect(race.durable()?.revision).toBe(1);
      expect(race.durable()?.metadata?.actions).toEqual([PEER_ACTION]);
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
      // The write happened, so the answer must not be shaped like a refusal (which exits 1).
      expect(cliProblemFromPayload(output)).toBeUndefined();
    }
  );

  it("hub skill-forge-dismiss: an uncontended dismissal advances once, with its feedback row and abandon event", async () => {
    const race = prepare();

    const output = await run(race.writer, "skill-forge-dismiss", { ...DISMISS_FLAGS, ...GATE });

    expect(output).toMatchObject({ dismissed: true, recommendationId: RECOMMENDATION });
    const durable = race.durableDataset();
    expect(race.durable()?.revision).toBe(1);
    expect(actionNames(race.durable())).toEqual(["hub_dismiss_forge_recommendation"]);
    expect(durable.skillForgeFeedback.filter((row) => row.clusterId === RECOMMENDATION)).toHaveLength(1);
    const abandons = durable.forgeActionEvents.filter((event) => event.recommendationId === RECOMMENDATION);
    expect(abandons).toHaveLength(1);
    expect(abandons[0]).toMatchObject({ actionKind: "abandon", recommendationRevision: 0 });
  });

  it("hub skill-forge-dismiss: a dismissal that lost the race is refused and writes nothing", async () => {
    const race = prepare();
    race.peerAnswers();

    const output = await run(race.writer, "skill-forge-dismiss", { ...DISMISS_FLAGS, ...GATE });

    const durable = race.durableDataset();
    expect(race.durable()?.revision).toBe(1);
    expect(race.durable()?.metadata?.actions).toEqual([PEER_ACTION]);
    expect(output).toMatchObject({ status: "stale_recommendation", expectedRevision: 0, actualRevision: 1 });
    expect(output.dismissed).toBeUndefined();
    expect(durable.skillForgeFeedback.filter((row) => row.clusterId === RECOMMENDATION)).toEqual([]);
    expect(durable.forgeActionEvents.filter((event) => event.recommendationId === RECOMMENDATION)).toEqual([]);
  });
});
