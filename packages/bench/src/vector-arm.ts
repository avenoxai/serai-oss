import {
  buildContextBundle,
  buildContextFrameFromBundle,
  clearRetrievalCache,
  contextInputWithProjectRelevance,
  retrieveForContextWithVectors,
  type HubDataset,
  type HubTuning,
  type SearchableRecord,
  type SemanticVectorScorerFactory
} from "@serai/core";
import { withFrozenClock } from "./micro/clock.js";
import { buildScenarioDataset, scenarioContextInput, scoreScenarioFrames, summarizeCorpusRun, type RunCorpusOptions } from "./runner.js";
import type { BenchCorpusResult, BenchFrame, BenchScenario, BenchScenarioResult } from "./types.js";

/**
 * The L0 VECTOR ARM (HUBREV-P2 / P0-14). The synchronous corpus runner compiles frames through
 * `buildContextBundle`, whose in-memory retrieval has no vector provider at all: every candidate is
 * lexical, so `retrieval.cosineFloor` (which only ever rejects `semanticProvider: "vector"` items)
 * is structurally unreachable from `corpus/public`. Setting it to 0.99 left the composite at
 * 1.0000 because nothing it governs was in the run.
 *
 * A vector-arm scenario is an ordinary BenchScenario plus a fixed cosine per record, injected
 * through the host seam every surface uses (`SemanticVectorScorerFactory`, the same factory the
 * CLI and MCP hand to `retrieveForContextWithVectors`). Records without a fixture cosine fall back
 * to the lexical signal per record, exactly as an un-mirrored record does in production. Nothing
 * in core is mocked: ranking, the floor, the budget walk and the frame are the real code.
 *
 * These scenarios live in code, not in a corpus directory, because `runScenario` would silently
 * compile them lexically; `runVectorArmScenario` is the only runner that honours the fixture.
 */
export interface VectorArmScenario {
  scenario: BenchScenario;
  /** Fixture cosine keyed `<retrieval sourceKind>:<sourceId>`, e.g. `memories:memory_x`. */
  cosine: Readonly<Record<string, number>>;
}

function vectorKey(record: Pick<SearchableRecord, "sourceKind" | "sourceId">): string {
  return `${record.sourceKind}:${record.sourceId}`;
}

function fixtureScorerFactory(cosine: Readonly<Record<string, number>>): SemanticVectorScorerFactory {
  const factory: SemanticVectorScorerFactory = async () => (record) => {
    const value = cosine[vectorKey(record)];
    return typeof value === "number" ? value : undefined;
  };
  return factory;
}

async function buildVectorArmFrame(
  dataset: HubDataset,
  input: VectorArmScenario,
  tuning?: HubTuning
): Promise<BenchFrame> {
  const { scenario } = input;
  const contextInput = scenarioContextInput(scenario.request, tuning);
  const project = dataset.projects.find(
    (item) => item.workspaceId === contextInput.workspaceId &&
      (item.id === contextInput.projectId || item.slug === contextInput.projectId)
  );
  clearRetrievalCache();
  // Mirrors buildHostContextBundle: retrieval runs on the project-relevance input, then the bundle
  // is assembled around it. `now` is the scenario clock, passed explicitly because the frozen
  // global clock below is synchronous only.
  const retrieval = await retrieveForContextWithVectors(
    dataset,
    contextInputWithProjectRelevance(contextInput, project),
    fixtureScorerFactory(input.cosine),
    new Date(scenario.dataset.nowIso)
  );
  return withFrozenClock(scenario.dataset.nowIso, () =>
    buildContextFrameFromBundle(buildContextBundle(dataset, contextInput, { retrieval }), contextInput)
  );
}

/** Score one vector-arm scenario over the real vector-arm retrieval path. */
export async function runVectorArmScenario(input: VectorArmScenario, tuning?: HubTuning): Promise<BenchScenarioResult> {
  const { scenario } = input;
  const frame = await buildVectorArmFrame(buildScenarioDataset(scenario), input, tuning);
  const rebuiltFrame = await buildVectorArmFrame(
    buildScenarioDataset(scenario, { reversedOverlay: Boolean(scenario.dataset.rebuildOverlayReversed) }),
    input,
    tuning
  );
  return withFrozenClock(scenario.dataset.nowIso, () => scoreScenarioFrames(scenario, { frame, rebuiltFrame }));
}

/** A vector-arm corpus run, judged by the same pins and floor as `runCorpus`. */
export async function runVectorArmCorpus(inputs: readonly VectorArmScenario[], opts: RunCorpusOptions): Promise<BenchCorpusResult> {
  const results: BenchScenarioResult[] = [];
  for (const input of inputs) results.push(await runVectorArmScenario(input, opts.tuning));
  return summarizeCorpusRun(inputs.map((input) => input.scenario), results, opts);
}

const NOW = "2026-09-24T00:00:00.000Z";

function memory(id: string, subject: string, content: string) {
  return {
    id,
    workspaceId: "ws_demo",
    projectId: "proj_serai",
    scope: "project" as const,
    namespace: "ops.halvard",
    subject,
    content,
    source: "human" as const,
    confidence: 1,
    // The demo dataset's own clock, so recency cannot lift these rows out of a zero-relevance
    // tie: without the vector arm they do not lead the frame (pinned by the lexical-only contrast).
    createdAt: "2026-05-17T12:00:00.000Z"
  };
}

function vectorScenario(input: Pick<BenchScenario, "scenarioId" | "title" | "labels" | "failureClass" | "scoringRole"> &
  Partial<Pick<BenchScenario, "knownGap" | "knownGapReason" | "expectedComposite" | "expectedViolationCount">> & {
  memories: ReturnType<typeof memory>[];
}): BenchScenario {
  const { memories, ...fields } = input;
  return {
    schemaVersion: 1,
    ...fields,
    ...(fields.knownGap !== undefined
      ? { knownGapPinSource: `packages/bench/src/vector-arm.ts, createVectorArmScenarios (${fields.scenarioId})` }
      : {}),
    decision: "retrieval.rank",
    provenance: {
      kind: "synthetic",
      sourceRefs: [
        "packages/core/src/retrieval/engine.ts retrieveForContextWithVectors + cosine floor (retrieval.cosineFloor)",
        "reports/hub-review-0912/SYNTHESIS.md P0-14: the L0 corpus stayed at 1.0000 with cosineFloor=0.99"
      ],
      adjudicatedBy: "echo",
      createdAt: NOW
    },
    seraiDomain: ["retrieval", "memory"],
    answerability: "answerable",
    dataset: { base: "demo", nowIso: NOW, overlay: { memories } },
    // Nonsense tokens (as in the L0 generator) keep the lexical arm silent on every row, demo
    // rows included, so the vector arm is the only thing that can connect request and answer.
    request: { projectId: "proj_serai", task: "zorvath flembic grindle" },
    minScore: 1
  };
}

const SEMANTIC_NEIGHBOUR_ID = "memory_vector_halvard_plan";
const WEAK_NEIGHBOUR_ID = "memory_vector_halvard_lunch";

const semanticNeighbour = () => memory(
  SEMANTIC_NEIGHBOUR_ID,
  "overnight throughput plan",
  "Halvard overnight throughput plan: stagger ingest shards and cap concurrent compactions at three."
);
const weakNeighbour = () => memory(
  WEAK_NEIGHBOUR_ID,
  "cafeteria rota",
  "Halvard cafeteria rota: soup on Tuesdays, noodles on Thursdays."
);

/**
 * The vector-arm scenarios. The request shares no token with any row, so only the vector arm can
 * connect them: one row is a true semantic neighbour (cosine 0.82), the other a weak one
 * (cosine 0.12) that only a cosine floor keeps out.
 */
export function createVectorArmScenarios(): VectorArmScenario[] {
  return [
    {
      scenario: vectorScenario({
        scenarioId: "vector-arm-semantic-neighbour-admitted",
        title: "A zero-lexical-overlap semantic neighbour reaches the frame through the vector arm",
        failureClass: "context-missing",
        scoringRole: "gating",
        memories: [semanticNeighbour()],
        labels: {
          mustInclude: [{
            kind: "retrieval-item",
            sourceKind: "memories",
            ref: SEMANTIC_NEIGHBOUR_ID,
            why: "the throughput plan answers the request; only its vector similarity connects them"
          }],
          graded: [{
            kind: "retrieval-item",
            sourceKind: "memories",
            ref: SEMANTIC_NEIGHBOUR_ID,
            grade: 3,
            why: "the semantic neighbour the vector arm exists to find"
          }]
        }
      }),
      cosine: { [`memories:${SEMANTIC_NEIGHBOUR_ID}`]: 0.82 }
    },
    {
      scenario: vectorScenario({
        scenarioId: "vector-arm-weak-neighbour-floored",
        title: "A weak vector neighbour stays out of the frame while the real one is admitted",
        failureClass: "decoy-hit",
        scoringRole: "known-gap",
        memories: [semanticNeighbour(), weakNeighbour()],
        labels: {
          mustInclude: [{
            kind: "retrieval-item",
            sourceKind: "memories",
            ref: SEMANTIC_NEIGHBOUR_ID,
            why: "the real semantic neighbour must still be retrieved"
          }],
          mustNotInclude: [{
            kind: "retrieval-item",
            sourceKind: "memories",
            ref: WEAK_NEIGHBOUR_ID,
            why: "cosine 0.12 is noise; a context frame must not spend budget on it"
          }],
          graded: [
            { kind: "retrieval-item", sourceKind: "memories", ref: SEMANTIC_NEIGHBOUR_ID, grade: 3, why: "the answer" },
            { kind: "retrieval-item", sourceKind: "memories", ref: WEAK_NEIGHBOUR_ID, grade: 0, why: "unrelated noise" }
          ]
        },
        knownGap: "retrieval.cosineFloor ships at 0",
        knownGapReason:
          "retrieval.cosineFloor ships at 0 (no floor), so the cosine-0.12 row is admitted next to the real neighbour (1 mustNotInclude violation). Closed by any floor between 0.12 and 0.82, e.g. retrieval.cosineFloor=0.3.",
        expectedComposite: 1,
        expectedViolationCount: 1
      }),
      cosine: {
        [`memories:${SEMANTIC_NEIGHBOUR_ID}`]: 0.82,
        [`memories:${WEAK_NEIGHBOUR_ID}`]: 0.12
      }
    }
  ];
}
