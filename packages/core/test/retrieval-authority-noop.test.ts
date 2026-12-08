import { describe, expect, it } from "vitest";
import { createDemoDataset } from "../src/fixtures.js";
import { buildSearchableRecords, retrieveForContext, retrieveForContextFromSqlRows } from "../src/retrieval.js";
import { AUTHORITY_DEMOTION_KNOB } from "../src/retrieval/records.js";
import { DEFAULT_TUNING } from "../src/tuning/index.js";
import type { HubTuning } from "../src/tuning/index.js";
import type { ContextBundleInput, HubDataset, MemoryRecord, RetrievalItem } from "../src/types.js";

/**
 * FW-F4. `applyAuthorityDemotionToRankedRecords` used to re-sort the ranked list whenever the
 * demotion knob was on — even when NO candidate carried a supersedes edge, an invalidAt stamp,
 * a low confidence, or an inferred provenance, so every score factor was exactly 1 and nothing
 * had moved. That re-sort was not a no-op, because `rankRecords` does not order by finalScore
 * alone: `exactPriority` (an exact anchor match that the negation regex did not penalize) is its
 * PRIMARY key. Sorting the untouched list by finalScore therefore discarded the exact-anchor
 * hoist and swapped rows the pass had never scored.
 *
 * The measured cost was the public bench scenario `negated-decoy-current-value`
 * (packages/bench/corpus/public/negated-decoy-current-value.json), which fell 1.000 -> 0.858 with
 * demotion on although its overlay carries zero authority state. The overlay below is derived
 * from that scenario so the regression is pinned here, in the package that owns the ranking, and
 * not only in the offline corpus.
 */
const NOW = new Date("2026-06-12T00:00:00.000Z");

const SCOPE = {
  workspaceId: "ws_demo",
  projectId: "proj_serai",
  actorId: "agent_codex",
  surface: "codex"
} as const satisfies Pick<ContextBundleInput, "workspaceId" | "projectId" | "actorId" | "surface">;

function demotionTuning(enabled: number): HubTuning {
  const knob = DEFAULT_TUNING.knobs[AUTHORITY_DEMOTION_KNOB]!;
  return {
    tuningVersion: `${DEFAULT_TUNING.tuningVersion}+demotion.${enabled}`,
    knobs: { ...DEFAULT_TUNING.knobs, [AUTHORITY_DEMOTION_KNOB]: { ...knob, value: enabled } }
  };
}

const DEMOTION_OFF = demotionTuning(0);
const DEMOTION_ON = demotionTuning(1);
/** Wide enough for the retired row AND its live replacement to share one frame. */
const WIDE_WINDOW = 12;

function memory(overrides: Partial<MemoryRecord> & Pick<MemoryRecord, "id" | "subject" | "content">): MemoryRecord {
  return {
    workspaceId: SCOPE.workspaceId,
    projectId: SCOPE.projectId,
    scope: "project",
    namespace: "runtime.iris",
    source: "human",
    confidence: 1,
    createdAt: "2026-06-11T00:00:00.000Z",
    ...overrides
  } as MemoryRecord;
}

/**
 * The two `negated-decoy-current-value` overlay rows, verbatim in substance: an affirmative
 * current-value memory and a lexically near-identical deprecated decoy. Neither carries any
 * authority state, so every authority score factor over this dataset is exactly 1.
 */
function zeroAuthorityDataset(): HubDataset {
  const dataset = createDemoDataset();
  dataset.memories = [
    ...dataset.memories,
    memory({
      id: "memory_iris_current",
      subject: "IRIS-12 current production endpoint",
      content: "IRIS-12 current production endpoint is https://iris-active.serai.internal/api. This is the active endpoint for live traffic."
    }),
    memory({
      id: "memory_iris_negated_decoy",
      subject: "IRIS-12 deprecated DR endpoint",
      content: "IRIS-12 DR endpoint is https://iris-dr-old.example/api and is deprecated. Do not use the DR endpoint for current production traffic."
    })
  ];
  return dataset;
}

/**
 * The same dataset plus ONE durable supersedes edge, on a pair that has nothing to do with the
 * IRIS rows above. This is the falsification twin: it proves the deep-equal legs below are pinning
 * "nothing to demote", not "the knob does nothing".
 *
 * The two rows carry DIFFERENT namespace/subject pairs on purpose. `suppressNearDuplicateMemories`
 * clusters memories on `namespace:subject` and drops the weaker near-identical twin before the
 * budget walk, so a same-subject pair never reaches ranking together and could not show a demotion
 * at all.
 */
function oneRetiredEdgeDataset(): HubDataset {
  const dataset = zeroAuthorityDataset();
  dataset.memories = [
    ...dataset.memories,
    memory({
      id: "memory_gateway_retired",
      namespace: "runtime.gateway.v1",
      subject: "IRIS-12 current production endpoint retry budget",
      content: "IRIS-12 current production endpoint retry budget is three attempts. Do not exceed the current production retry budget for the IRIS-12 endpoint."
    }),
    memory({
      id: "memory_gateway_current",
      namespace: "runtime.gateway.v2",
      subject: "IRIS-12 endpoint retry ceiling",
      content: "IRIS-12 endpoint retry ceiling is five attempts.",
      supersedes: ["memory_gateway_retired"]
    })
  ];
  return dataset;
}

function retrievalInput(tuning: HubTuning, maxItems: number): ContextBundleInput {
  return {
    ...SCOPE,
    task: "IRIS-12 current production endpoint, do not use DR",
    budget: { tier: "custom", maxItems, maxTokens: 4_000, budgetMode: "wire" },
    forceRefresh: true,
    tuning
  };
}

function rankedShape(items: RetrievalItem[]): Array<[string, number]> {
  return items.map((item) => [item.sourceId, item.score]);
}

/** maxItems 5 mirrors the corpus scenario's budget; the wider window is for the demotion legs,
 * where a 5-item frame is too small to hold the retired row and its live replacement at once. */
function retrieve(dataset: HubDataset, tuning: HubTuning, maxItems = 5): RetrievalItem[] {
  return retrieveForContext(dataset, retrievalInput(tuning, maxItems), NOW).items;
}

describe("authority demotion on zero-authority data", () => {
  it("returns a ranking byte-identical to the knob-off path — ids, order, and scores", () => {
    const off = retrieve(zeroAuthorityDataset(), DEMOTION_OFF);
    const on = retrieve(zeroAuthorityDataset(), DEMOTION_ON);

    // Guards the guard: an empty result would make every comparison below vacuous.
    expect(off.length).toBeGreaterThan(1);
    expect(rankedShape(on)).toEqual(rankedShape(off));
  });

  it("keeps the exact-anchor winner at rank 1, which is what the unconditional re-sort broke", () => {
    // `memory_iris_current` wins on exactPriority, not on finalScore: an unrelated demo
    // resource-version row (`ver_workflow_skeleton_v1`) scores HIGHER on this fixture and took
    // rank 1 the moment the demotion pass re-sorted the list on finalScore alone. Asserted as a
    // RELATION, not a literal score, so a new demo fixture row cannot rot it.
    for (const tuning of [DEMOTION_OFF, DEMOTION_ON]) {
      const items = retrieve(zeroAuthorityDataset(), tuning);
      expect(items[0]?.sourceId).toBe("memory_iris_current");
      const decoyIndex = items.findIndex((item) => item.sourceId === "memory_iris_negated_decoy");
      expect(decoyIndex === -1 || decoyIndex > 0).toBe(true);
    }
  });

  it("still demotes a real supersedes edge, so the no-op guard is a precondition and not a bypass", () => {
    const dataset = oneRetiredEdgeDataset();
    const off = retrieve(dataset, DEMOTION_OFF, WIDE_WINDOW);
    const on = retrieve(dataset, DEMOTION_ON, WIDE_WINDOW);

    const rank = (items: RetrievalItem[], sourceId: string) => items.findIndex((item) => item.sourceId === sourceId);
    // Precondition: with the knob off the retired row outranks its live replacement.
    expect(rank(off, "memory_gateway_retired")).toBeGreaterThanOrEqual(0);
    expect(rank(off, "memory_gateway_retired")).toBeLessThan(
      rank(off, "memory_gateway_current") === -1 ? Number.POSITIVE_INFINITY : rank(off, "memory_gateway_current")
    );

    // With the knob on the retired row is demoted: either it falls behind its replacement or the
    // budget drops it outright. The invariant reads the same for both outcomes.
    const retiredOn = rank(on, "memory_gateway_retired");
    const currentOn = rank(on, "memory_gateway_current");
    expect(currentOn).toBeGreaterThanOrEqual(0);
    expect(retiredOn === -1 || retiredOn > currentOn).toBe(true);
    // And the ranking genuinely moved, so this dataset is not silently taking the no-op path.
    expect(rankedShape(on)).not.toEqual(rankedShape(off));
  });

  it("does not reorder the candidates it never demoted while demoting one that it did", () => {
    const dataset = oneRetiredEdgeDataset();
    const off = retrieve(dataset, DEMOTION_OFF, WIDE_WINDOW);
    const on = retrieve(dataset, DEMOTION_ON, WIDE_WINDOW);

    // Everything except the one retired row must keep BOTH its score and its relative order:
    // demotion is an edit to a ranking, never a re-ranking of the rows it left alone. Membership
    // legitimately differs at the budget edge (demoting a row frees a slot for the next
    // candidate), so the invariant is pinned over the rows the two frames SHARE.
    const shared = new Set(off.map((item) => item.sourceId).filter((sourceId) =>
      sourceId !== "memory_gateway_retired" && on.some((item) => item.sourceId === sourceId)));
    const subsequence = (items: RetrievalItem[]) =>
      items.filter((item) => shared.has(item.sourceId)).map((item) => [item.sourceId, item.score]);

    expect(shared.size).toBeGreaterThan(2);
    expect(subsequence(on)).toEqual(subsequence(off));
    // The exact-anchor rows are part of that shared set, which is what makes the leg bite: they
    // are the rows the finalScore-only re-sort used to push below a higher-scoring neighbour.
    expect(shared.has("memory_iris_current")).toBe(true);
    expect(shared.has("ver_workflow_skeleton_v1")).toBe(true);
  });

  /**
   * The SQL arm materializes its ranked list with a DIFFERENT comparator from the in-memory one:
   * `finalScore` then record id, with no `exactPriority` key. So the demotion pass cannot assume
   * its own comparator matches the order it was handed — on zero-authority data it must return the
   * list untouched rather than re-sort it into the in-memory arm's shape. This leg is what the
   * nothing-to-demote early return protects; the comparator alone cannot.
   */
  it("leaves the SQL arm's ranking untouched when no candidate carries authority state", () => {
    const dataset = zeroAuthorityDataset();
    const input = retrievalInput(DEMOTION_OFF, WIDE_WINDOW);
    const recordIds = new Map(buildSearchableRecords(dataset, input, NOW).map((record) => [record.sourceId, record.id]));
    // An exact-anchor memory whose fused relevance sits BELOW a plain resource-version row: the
    // SQL arm ranks the version first, and only an exactPriority-aware re-sort would flip them.
    // `exact_score` is what makes the memory an exact match on this arm (the RPC supplies it).
    const rows = [
      { sourceId: "memory_iris_current", fused: 20, exact: 1 },
      { sourceId: "ver_workflow_skeleton_v1", fused: 100, exact: 0 }
    ].map(({ sourceId, fused, exact }, index) => ({
      id: `00000000-0000-4000-8000-00000000090${index}`,
      source_metadata: { retrievalRecordId: recordIds.get(sourceId)! },
      lexical_score: 1,
      semantic_score: 0,
      exact_score: exact,
      fused_relevance: fused
    }));
    expect(rows.every((row) => typeof row.source_metadata.retrievalRecordId === "string")).toBe(true);

    const off = retrieveForContextFromSqlRows(dataset, retrievalInput(DEMOTION_OFF, WIDE_WINDOW), rows, NOW);
    const on = retrieveForContextFromSqlRows(dataset, retrievalInput(DEMOTION_ON, WIDE_WINDOW), rows, NOW);

    expect(rankedShape(off.items).map(([sourceId]) => sourceId)).toEqual([
      "ver_workflow_skeleton_v1",
      "memory_iris_current"
    ]);
    expect(rankedShape(on.items)).toEqual(rankedShape(off.items));
  });
  it.each([0, 1])("preserves unaffected SQL neighbors during demotion with lexical IDF=%s", (lexicalIdfEnabled) => {
    const dataset = zeroAuthorityDataset();
    const lowId = "memory_iris_low_confidence";
    dataset.memories.push(memory({
      id: lowId, namespace: "runtime.iris.low", subject: "IRIS-12 provisional timeout",
      content: "IRIS-12 provisional timeout estimate is five seconds.", confidence: 0.2
    }));
    const input = (base: HubTuning): ContextBundleInput => ({
      ...retrievalInput(base, 100),
      budget: { tier: "custom", maxItems: 100, maxTokens: 20000, perSourceSoftCap: 1 },
      tuning: { ...base, knobs: { ...base.knobs, "retrieval.lexicalIdfEnabled": {
        ...DEFAULT_TUNING.knobs["retrieval.lexicalIdfEnabled"]!, value: lexicalIdfEnabled
      } } }
    });
    const ids = new Map(buildSearchableRecords(dataset, input(DEMOTION_OFF), NOW).map((record) => [record.sourceId, record.id]));
    const rows = [
      { sourceId: "memory_iris_current", fused: 20, exact: 1 },
      { sourceId: "ver_workflow_skeleton_v1", fused: 100, exact: 0 },
      { sourceId: lowId, fused: 10, exact: 0 }
    ].map(({ sourceId, fused, exact }, index) => ({
      id: `00000000-0000-4000-8000-00000000080${index}`,
      source_metadata: { retrievalRecordId: ids.get(sourceId)! },
      lexical_score: 1, semantic_score: 0, exact_score: exact, fused_relevance: fused
    }));
    expect(rows.every((row) => typeof row.source_metadata.retrievalRecordId === "string")).toBe(true);
    const off = retrieveForContextFromSqlRows(dataset, input(DEMOTION_OFF), rows, NOW).items;
    const on = retrieveForContextFromSqlRows(dataset, input(DEMOTION_ON), rows, NOW).items;
    const healthy = (items: RetrievalItem[]) => rankedShape(items.filter((item) =>
      item.sourceId === "memory_iris_current" || item.sourceId === "ver_workflow_skeleton_v1"));
    expect(healthy(off)).toHaveLength(2);
    if (lexicalIdfEnabled === 0) {
      expect(healthy(off).map(([id]) => id)).toEqual(["ver_workflow_skeleton_v1", "memory_iris_current"]);
    } else {
      // SQL input may be re-ranked by rankRecords under IDF; its exact-anchor hoist remains authoritative.
      expect(healthy(off)[0]![0]).toBe("memory_iris_current");
    }
    expect(healthy(on)).toEqual(healthy(off));
    const before = off.find((item) => item.sourceId === lowId);
    const after = on.find((item) => item.sourceId === lowId);
    expect(before).toBeDefined();
    expect(after).toBeDefined();
    expect(after!.score).toBeLessThan(before!.score);
  });

});
