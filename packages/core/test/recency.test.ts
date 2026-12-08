import { describe, expect, it } from "vitest";
import {
  finalRetrievalScore,
  recencyFactor,
  RECENCY_CONFIGS,
  workspaceRecencyHalfLifeOverrides
} from "../src/recency.js";
import { createDemoDataset } from "../src/fixtures.js";
import { retrieveForContext, retrieveForContextFromSqlRows } from "../src/retrieval.js";
import { DEFAULT_TUNING } from "../src/tuning/defaults.js";
import { applyTuningOverrides } from "../src/tuning/validate.js";

describe("recency scoring", () => {
  it("uses the locked receipt half-life/floor/strength after fusion", () => {
    const sevenDayReceipt = finalRetrievalScore({ sourceKind: "receipts", fusedRelevance: 0.5, ageDays: 7 });
    const thirtyDayReceipt = finalRetrievalScore({ sourceKind: "receipts", fusedRelevance: 0.7, ageDays: 30 });

    expect(Number(sevenDayReceipt.toFixed(3))).toBe(0.211);
    expect(Number(thirtyDayReceipt.toFixed(3))).toBe(0.039);
    expect(sevenDayReceipt).toBeGreaterThan(thirtyDayReceipt);
  });

  it("keeps repo code on relative recency instead of exponential decay", () => {
    expect(finalRetrievalScore({ sourceKind: "repo_code", fusedRelevance: 0.4, recencyPercentile: 1 })).toBeCloseTo(0.424);
    expect(RECENCY_CONFIGS.repo_code.mode).toBe("relative_capped");
  });

  it("reads recency knobs from the tuning snapshot used for this retrieval", () => {
    const tuning = applyTuningOverrides(DEFAULT_TUNING, {
      "retrieval.recencyHalfLifeDays.receipts": 365,
      "retrieval.recencyRepoCodeMaxBoost": 0.2
    }, 1);

    const defaultReceipt = finalRetrievalScore({ sourceKind: "receipts", fusedRelevance: 0.7, ageDays: 30 });
    const tunedReceipt = finalRetrievalScore(
      { sourceKind: "receipts", fusedRelevance: 0.7, ageDays: 30 },
      tuning
    );
    expect(tunedReceipt).toBeGreaterThan(defaultReceipt * 5);
    expect(finalRetrievalScore(
      { sourceKind: "repo_code", fusedRelevance: 0.4, recencyPercentile: 1 },
      tuning
    )).toBeCloseTo(0.48);
  });

  it("leaves the default knobs in force for a caller that passes no snapshot, or the default one", () => {
    for (const input of [
      { sourceKind: "receipts" as const, fusedRelevance: 0.7, ageDays: 30 },
      { sourceKind: "repo_code" as const, fusedRelevance: 0.4, recencyPercentile: 0.5 }
    ]) {
      expect(finalRetrievalScore(input, DEFAULT_TUNING)).toBe(finalRetrievalScore(input));
    }
  });

  it("lets the per-workspace half-life override win over the snapshot's knob", () => {
    const tuning = applyTuningOverrides(DEFAULT_TUNING, { "retrieval.recencyHalfLifeDays.receipts": 365 }, 1);
    const input = { sourceKind: "receipts" as const, fusedRelevance: 0.7, ageDays: 30, halfLifeDaysOverride: 3 };
    expect(finalRetrievalScore(input, tuning)).toBe(finalRetrievalScore(input));
  });

  describe("ranking under a tuning snapshot", () => {
    const NOW = new Date("2026-07-18T12:00:00.000Z");
    const INPUT = {
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: "codex" as const,
      task: "recencyprobe canonical evidence",
      forceRefresh: true,
      budget: { tier: "custom" as const, maxItems: 20, maxTokens: 20_000 }
    };
    const slowMemories = applyTuningOverrides(DEFAULT_TUNING, { "retrieval.recencyHalfLifeDays.memories": 3650 }, 1);

    function agedDataset() {
      const dataset = createDemoDataset();
      dataset.memories = [{
        id: "recencyprobe_memory",
        workspaceId: "ws_demo",
        projectId: "proj_serai",
        scope: "project",
        namespace: "recencyprobe",
        subject: "aged",
        content: "recencyprobe canonical evidence aged memory",
        source: "human",
        confidence: 1,
        createdAt: "2025-07-18T12:00:00.000Z"
      }];
      return dataset;
    }

    function scoreOf(items: ReadonlyArray<{ sourceId: string; score: number }>): number {
      const item = items.find((candidate) => candidate.sourceId === "recencyprobe_memory");
      expect(item).toBeDefined();
      return item!.score;
    }

    it("decays a year-old memory by the snapshot's half-life in the in-memory ranker", () => {
      const byDefault = scoreOf(retrieveForContext(agedDataset(), INPUT, NOW).items);
      const tuned = scoreOf(retrieveForContext(agedDataset(), { ...INPUT, tuning: slowMemories }, NOW).items);
      expect(tuned).toBeGreaterThan(byDefault);
    });

    it("decays it the same way when the candidates arrive as SQL rows", () => {
      const row = {
        id: "embedding_recencyprobe", source_metadata: { retrievalRecordId: "retr_memory_recencyprobe_memory" },
        exact_score: 1, lexical_score: 1, semantic_score: 1, fused_relevance: 1, has_exact_anchor: true
      };
      const byDefault = scoreOf(retrieveForContextFromSqlRows(agedDataset(), INPUT, [row], NOW).items);
      const tuned = scoreOf(retrieveForContextFromSqlRows(agedDataset(), { ...INPUT, tuning: slowMemories }, [row], NOW).items);
      expect(tuned).toBeGreaterThan(byDefault);
    });
  });

  it("never drops exponential sources below their configured floor", () => {
    expect(recencyFactor(RECENCY_CONFIGS.docs, 10_000)).toBeGreaterThanOrEqual(0.75);
  });

  // P2.A6: per-workspace half-life overrides (workspaces.settings.retrieval).
  describe("workspace half-life overrides (P2.A6)", () => {
    it("an override slows the decay: a 30-day receipt scores far higher under a 365-day half-life", () => {
      const base = finalRetrievalScore({ sourceKind: "receipts", fusedRelevance: 0.7, ageDays: 30 });
      const slowed = finalRetrievalScore({ sourceKind: "receipts", fusedRelevance: 0.7, ageDays: 30, halfLifeDaysOverride: 365 });
      expect(slowed).toBeGreaterThan(base * 5);
      // Fresh items are unaffected by the half-life — only decay speed changes.
      expect(finalRetrievalScore({ sourceKind: "receipts", fusedRelevance: 0.7, ageDays: 0, halfLifeDaysOverride: 365 }))
        .toBeCloseTo(finalRetrievalScore({ sourceKind: "receipts", fusedRelevance: 0.7, ageDays: 0 }), 10);
    });

    it("parses overrides from the settings jsonb, only for exponential source kinds", () => {
      const overrides = workspaceRecencyHalfLifeOverrides({
        retrieval: { recencyHalfLifeDays: { receipts: 30, memories: 365, repo_code: 99, telepathy: 5 } }
      });
      expect(overrides).toEqual({ receipts: 30, memories: 365 });
    });

    it("clamps out-of-range values and drops non-numeric ones", () => {
      const overrides = workspaceRecencyHalfLifeOverrides({
        retrieval: { recencyHalfLifeDays: { receipts: 0, docs: 1_000_000, memories: "soon", chats: Number.NaN } }
      });
      expect(overrides).toEqual({ receipts: 1, docs: 3650 });
    });

    it("returns no overrides for missing or malformed settings — tuning can never break retrieval", () => {
      expect(workspaceRecencyHalfLifeOverrides(undefined)).toEqual({});
      expect(workspaceRecencyHalfLifeOverrides({})).toEqual({});
      expect(workspaceRecencyHalfLifeOverrides({ retrieval: "yes" })).toEqual({});
      expect(workspaceRecencyHalfLifeOverrides({ retrieval: { recencyHalfLifeDays: [7] } })).toEqual({});
    });
  });
});
