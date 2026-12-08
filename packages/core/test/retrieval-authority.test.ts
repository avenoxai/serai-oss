import { describe, expect, it, vi } from "vitest";
import { createDemoDataset } from "../src/fixtures.js";
import { applyAuthorityDemotion } from "../src/retrieval/engine.js";
import {
  buildSearchableRecords,
  retrieveForContext,
  retrieveForContextFromSqlRows
} from "../src/retrieval.js";
import { DEFAULT_TUNING } from "../src/tuning/index.js";
import type { HubTuning } from "../src/tuning/index.js";
import type { HubDataset, RetrievalItem } from "../src/types.js";

const NOW = new Date("2026-07-11T10:00:00.000Z");

function authorityTuning(enabled: number): HubTuning {
  const knob = DEFAULT_TUNING.knobs["retrieval.authorityContextEnabled"]!;
  return {
    tuningVersion: `${DEFAULT_TUNING.tuningVersion}+authority.${enabled}`,
    knobs: {
      ...DEFAULT_TUNING.knobs,
      "retrieval.authorityContextEnabled": { ...knob, value: enabled }
    }
  };
}

function item(
  sourceId: string,
  score: number,
  metadata: Record<string, unknown> = {},
  // authorityScoreFactor matches a retired id against BOTH the record id and the source id, so the
  // override exists to exercise the record-id leg without colliding source ids.
  id = `item_${sourceId}`
): RetrievalItem {
  return {
    id,
    workspaceId: "ws_demo",
    projectId: "proj_serai",
    scope: "project",
    sourceKind: "memories",
    sourceId,
    title: sourceId,
    content: sourceId,
    score,
    tokenCount: 1,
    citationId: `citation_${sourceId}`,
    scopePath: `facts/${sourceId}`,
    semanticPath: sourceId,
    redactedForEmbedding: false,
    metadata
  };
}

function authorityDataset(): HubDataset {
  const dataset = createDemoDataset();
  dataset.facts = [
    {
      id: "fact_old",
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      scope: "project",
      entityType: "authority",
      entityId: "setting",
      predicate: "value",
      value: "authorityprobe canonical value",
      source: "human",
      confidence: 1,
      createdAt: NOW.toISOString()
    },
    {
      id: "fact_new",
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      scope: "project",
      entityType: "authority",
      entityId: "setting",
      predicate: "value",
      value: "authorityprobe canonical value",
      source: "human",
      confidence: 1,
      supersedes: ["fact_old"],
      createdAt: NOW.toISOString()
    },
    {
      id: "fact_fresh",
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      scope: "project",
      entityType: "authority",
      entityId: "other",
      predicate: "value",
      value: "authorityprobe canonical value",
      source: "human",
      confidence: 1,
      createdAt: NOW.toISOString()
    }
  ];
  return dataset;
}

describe("authority-aware retrieval demotion", () => {
  it("is a same-reference no-op while the knob is disabled", () => {
    const items = [item("fact_old", 1)];
    expect(applyAuthorityDemotion(items, authorityDataset(), authorityTuning(0), NOW)).toBe(items);
  });

  it("hands back the SAME array when the knob is on and nothing carries authority state", () => {
    // The knob-on path must be a no-op, not a re-ranking, on candidates with no supersedes edge,
    // no low confidence, and no inferred provenance: `applyAuthorityDemotionToRankedRecords`'s
    // unconditional re-sort dropped `rankRecords`'s exactPriority primary key and reordered a list
    // it had not changed a single score in (FW-F4; see retrieval-authority-noop.test.ts for the
    // end-to-end pin and the bench scenario it regressed).
    const items = [item("fact_fresh", 1), item("fact_unrelated", 0.5, { confidence: 1 })];
    expect(applyAuthorityDemotion(items, authorityDataset(), authorityTuning(1), NOW)).toBe(items);
  });

  it("composes the retired and low-confidence score factors", () => {
    const dataset = authorityDataset();
    const ranked = applyAuthorityDemotion([
      item("fact_old", 1),
      item("low", 1, { confidence: 0.5 }),
      item("live", 1, { confidence: 1 }),
      // Retired by RECORD id rather than source id, and low-confidence: both legs compose.
      item("composed", 1, { confidence: 0.4 }, "fact_old")
    ], dataset, authorityTuning(1), NOW);

    expect(Object.fromEntries(ranked.map((entry) => [entry.sourceId, entry.score]))).toEqual({
      live: 1,
      low: 0.5,
      fact_old: 0.15,
      composed: 0.075
    });
    // Ordering, not just arithmetic: the composed row sinks below every single-factor demotion.
    expect(ranked.map((entry) => entry.sourceId)).toEqual(["live", "low", "fact_old", "composed"]);
  });

  it("never scores an inferred fact, because record assembly withholds it first (INV1)", () => {
    // The demotion pass used to carry a `provenance === "inferred"` 0.7x leg. Facts are the only
    // record kind that writes metadata.provenance, and an inferred one never reaches ranking, so
    // that leg could not fire. This pins the reason the leg is gone rather than the leg itself.
    const dataset = authorityDataset();
    dataset.facts.push({
      id: "fact_guess",
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      scope: "project",
      entityType: "authority",
      entityId: "guess",
      predicate: "value",
      value: "authorityprobe canonical value",
      source: "agent",
      confidence: 1,
      provenance: "inferred",
      createdAt: NOW.toISOString()
    });

    const records = buildSearchableRecords(dataset, {
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: "codex"
    }, NOW);

    expect(records.some((record) => record.sourceId === "fact_guess")).toBe(false);
    expect(records.some((record) => record.metadata?.provenance === "inferred")).toBe(false);
    // Falsification: the confirmed twin of that fact DOES survive, so the filter keys on
    // provenance and is not a blanket drop of the authority fixture's facts.
    expect(records.some((record) => record.sourceId === "fact_fresh")).toBe(true);
    expect(records.find((record) => record.sourceId === "fact_fresh")?.metadata?.provenance).toBe("confirmed");
  });

  it("ignores supersedes edges from superseders whose invalidAt is past", () => {
    const dataset = authorityDataset();
    dataset.facts.find((fact) => fact.id === "fact_new")!.invalidAt = "2026-07-11T09:59:59.000Z";
    expect(applyAuthorityDemotion([item("fact_old", 1)], dataset, authorityTuning(1), NOW)[0]!.score).toBe(1);
  });

  it("re-sorts descending while preserving prior order on score ties", () => {
    const ranked = applyAuthorityDemotion([
      item("fact_old", 1),
      item("tie_first", 0.4),
      item("tie_second", 0.4),
      item("leader", 0.9)
    ], authorityDataset(), authorityTuning(1), NOW);
    expect(ranked.map((entry) => entry.sourceId)).toEqual(["leader", "tie_first", "tie_second", "fact_old"]);
  });

  it("demotes a superseded item below its live sibling when authority context is enabled", () => {
    const dataset = authorityDataset();
    const candidates = [item("fact_old", 0.9), item("fact_new", 0.2)];

    expect(applyAuthorityDemotion(candidates, dataset, authorityTuning(0), NOW)
      .map((entry) => entry.sourceId)).toEqual(["fact_old", "fact_new"]);
    expect(applyAuthorityDemotion(candidates, dataset, authorityTuning(1), NOW)
      .map((entry) => entry.sourceId)).toEqual(["fact_new", "fact_old"]);
  });

  it("carries non-empty supersedes edges into fact and memory metadata only", () => {
    const dataset = authorityDataset();
    dataset.memories[0]!.supersedes = ["memory_prior"];
    dataset.memories[1]!.supersedes = [];
    const records = buildSearchableRecords(dataset, {
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: "codex"
    }, NOW);

    expect(records.find((record) => record.sourceId === "fact_new")?.metadata?.supersedes).toEqual(["fact_old"]);
    expect(records.find((record) => record.sourceId === dataset.memories[0]!.id)?.metadata?.supersedes).toEqual(["memory_prior"]);
    expect(records.find((record) => record.sourceId === dataset.memories[1]!.id)?.metadata).not.toHaveProperty("supersedes");
  });

  it("demotes a superseded fact below unrelated fresh records end to end", () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    try {
      const dataset = authorityDataset();
      const baseInput = {
        workspaceId: "ws_demo",
        projectId: "proj_serai",
        actorId: "agent_codex",
        surface: "codex" as const,
        task: "authority setting canonical value",
        forceRefresh: true
      };
      const off = retrieveForContext(dataset, { ...baseInput, tuning: authorityTuning(0) }, NOW);
      const on = retrieveForContext(dataset, { ...baseInput, tuning: authorityTuning(1) }, NOW);
      const order = (result: typeof off) => result.items.map((entry) => entry.sourceId);

      expect(order(off).indexOf("fact_old")).toBeLessThan(order(off).indexOf("fact_fresh"));
      const freshIndex = order(on).indexOf("fact_fresh");
      const retiredIndex = order(on).indexOf("fact_old");
      expect(freshIndex).toBeGreaterThanOrEqual(0);
      // A tight resolved budget may drop the retired row entirely; if it still fits, it must
      // never outrank the fresh alternative after authority shaping.
      expect(retiredIndex === -1 || retiredIndex > freshIndex).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it("demotes authority before a tight SQL retrieval budget discards the fresh alternative", () => {
    const dataset = authorityDataset();
    const input = {
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: "codex" as const,
      task: "authority setting canonical value",
      budget: {
        tier: "custom" as const,
        maxItems: 1,
        maxTokens: 2_000,
        perSourceSoftCap: 1,
        budgetMode: "wire" as const
      },
      forceRefresh: true
    };
    const recordIds = new Map(
      buildSearchableRecords(dataset, input, NOW).map((record) => [record.sourceId, record.id])
    );
    const rows = [
      {
        id: "00000000-0000-4000-8000-000000000401",
        source_metadata: { retrievalRecordId: recordIds.get("fact_old")! },
        lexical_score: 1,
        semantic_score: 0,
        fused_relevance: 100
      },
      {
        id: "00000000-0000-4000-8000-000000000402",
        source_metadata: { retrievalRecordId: recordIds.get("fact_fresh")! },
        lexical_score: 1,
        semantic_score: 0,
        fused_relevance: 20
      }
    ];

    const off = retrieveForContextFromSqlRows(
      dataset,
      { ...input, tuning: authorityTuning(0) },
      rows,
      NOW
    );
    const on = retrieveForContextFromSqlRows(
      dataset,
      { ...input, tuning: authorityTuning(1) },
      rows,
      NOW
    );

    expect(off.items.map((entry) => entry.sourceId)).toEqual(["fact_old"]);
    expect(on.items.map((entry) => entry.sourceId)).toEqual(["fact_fresh"]);
    expect(on.summary.droppedRelevantCount).toBe(1);
  });
});
