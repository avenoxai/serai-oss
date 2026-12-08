import { describe, expect, it } from "vitest";
import type {
  BenchRankedCandidate,
  BenchRetrievalRankPayload,
  BenchTraceDecisionKind,
  BenchTracePayload,
  BenchTraceRecord,
  RetrievalUsageRecord,
  SkillUsageRecord,
  ToolCallReceipt
} from "@serai/core";
import { computeL1Metrics, type BenchSessionBundle } from "../src/l1.js";
import { computeSystemEval } from "../src/system-eval/score.js";

function trace<TPayload extends BenchTracePayload>(
  decisionKind: BenchTraceDecisionKind,
  payload: TPayload,
  at: string,
  id = `${decisionKind}-${at}`
): BenchTraceRecord {
  return {
    id,
    at,
    workspaceId: "ws_demo",
    projectId: "proj_serai",
    actorId: "agent_codex",
    surface: "codex",
    sessionRef: "session_l1_test",
    decisionKind,
    inputsRef: {},
    payload,
    timingMs: 1,
    tuningVersion: "default",
    codeVersion: "test"
  };
}

function ranked(overrides: Partial<BenchRankedCandidate> & Pick<BenchRankedCandidate, "recordId" | "sourceId" | "sourceKind" | "selected">): BenchRankedCandidate {
  return {
    lexicalScore: 0,
    semanticScore: 0,
    exactMatch: false,
    fusedScore: 0,
    finalScore: 0,
    ...overrides
  };
}

function retrievalTrace(at: string, candidates: BenchRankedCandidate[]): BenchTraceRecord {
  const payload: BenchRetrievalRankPayload = {
    kind: "retrieval.rank",
    arm: "in-memory",
    queryHash: "sha256:l1-query",
    cacheStatus: "miss",
    maxItems: 3,
    sourceWeights: {},
    pureSemantic: false,
    exactMatch: false,
    appliedResourceLinkCount: 0,
    candidates
  };
  return trace("retrieval.rank", payload, at);
}

function usage(sourceId: string, lastUsedAt: string): RetrievalUsageRecord {
  return {
    id: `usage_${sourceId}`,
    workspaceId: "ws_demo",
    projectId: "proj_serai",
    scope: "project",
    sourceKind: "docs",
    sourceId,
    useCount: 1,
    lastUsedAt,
    createdAt: "2026-06-12T00:00:00.000Z",
    updatedAt: lastUsedAt
  };
}

function skillUsage(
  name: string,
  helped: number,
  lastUsedAt?: string,
  outcomes: Partial<SkillUsageRecord["outcomes"]> = {}
): SkillUsageRecord {
  return {
    id: `skill_usage_${name.toLowerCase().replace(/[^a-z0-9]+/g, "_")}`,
    workspaceId: "ws_demo",
    projectId: "proj_serai",
    scope: "project",
    skillId: `skill_${name.toLowerCase().replace(/[^a-z0-9]+/g, "_")}`,
    name,
    origin: "agent",
    lifecycleState: "active",
    agentCreated: true,
    pinned: false,
    viewCount: 0,
    useCount: 1,
    patchCount: 0,
    outcomes: { helped, neutral: 0, misled: outcomes.misled ?? 0, stale: outcomes.stale ?? 0 },
    createdAt: "2026-06-12T00:00:00.000Z",
    updatedAt: lastUsedAt ?? "2026-06-12T00:00:00.000Z",
    lastUsedAt
  };
}

function receipt(status: ToolCallReceipt["status"], startedAt: string, completedAt = startedAt): ToolCallReceipt {
  return {
    id: `receipt_${status}_${startedAt}`,
    workspaceId: "ws_demo",
    projectId: "proj_serai",
    actorId: "agent_codex",
    toolName: "github.push_branch",
    riskLevel: "write",
    inputHash: "input_hash",
    outputHash: "output_hash",
    status,
    startedAt,
    completedAt
  };
}

function bundle(overrides: Partial<BenchSessionBundle>): BenchSessionBundle {
  return {
    sessionRef: "session_l1_test",
    traces: [],
    retrievalUsage: [],
    skillUsage: [],
    receipts: [],
    ...overrides
  };
}

describe("computeL1Metrics", () => {
  it("computes known rates from a synthetic session", () => {
    const traces = [
      retrievalTrace("2026-06-12T00:00:00.000Z", [
        ranked({ recordId: "retr_doc_a", sourceId: "doc_a", sourceKind: "docs", selected: true }),
        ranked({ recordId: "retr_doc_b", sourceId: "doc_b", sourceKind: "docs", selected: false }),
        ranked({ recordId: "retr_mem_regret", sourceId: "mem_regret", sourceKind: "memories", selected: false })
      ]),
      trace("hints.skills", {
        kind: "hints.skills",
        limit: 2,
        candidates: [
          { id: "skill_a", ref: "suite-author", totalScore: 10, selected: true },
          { id: "skill_b", ref: "unused-skill", totalScore: 9, selected: true },
          { id: "skill_c", ref: "below", totalScore: 1, selected: false }
        ]
      }, "2026-06-12T00:02:00.000Z"),
      retrievalTrace("2026-06-12T00:03:00.000Z", [
        ranked({ recordId: "retr_mem_context", sourceId: "mem_context", sourceKind: "memories", selected: true }),
        ranked({ recordId: "retr_doc_never", sourceId: "doc_never", sourceKind: "docs", selected: true })
      ])
    ];

    const metrics = computeL1Metrics(bundle({
      traces,
      retrievalUsage: [
        usage("doc_a", "2026-06-12T00:01:00.000Z"),
        usage("mem_context", "2026-06-12T00:04:00.000Z"),
        usage("doc_b", "2026-06-12T00:05:00.000Z"),
        usage("doc_x", "2026-06-12T00:06:00.000Z")
      ],
      skillUsage: [
        skillUsage("Suite Author", 1, "2026-06-12T00:02:30.000Z"),
        skillUsage("unused-skill", 0, "2026-06-12T00:02:30.000Z", { stale: 1 }),
        skillUsage("Outside Window", 1, "2026-06-12T00:05:00.000Z")
      ],
      receipts: [receipt("failed", "2026-06-12T00:04:00.000Z")]
    }));

    expect(metrics.laterFetchedRate).toBe(1 / 4);
    expect(metrics.neverUsedRate).toBe(1 / 3);
    expect(metrics.hintHitRate).toBe(1 / 2);
    expect(metrics.badHintRate).toBe(1 / 2);
    expect(metrics.recallOfRegretRate).toBe(1);
    expect(metrics.counts).toEqual({
      laterFetchedNumerator: 1,
      laterFetchedDenominator: 4,
      neverUsedNumerator: 1,
      neverUsedDenominator: 3,
      hintHitNumerator: 1,
      hintHitDenominator: 2,
      badHintNumerator: 1,
      badHintDenominator: 2,
      recallOfRegretNumerator: 1,
      recallOfRegretDenominator: 1
    });
    expect(metrics.signalCoverage).toEqual({
      usageSignals: 4,
      skillSignals: 3,
      failureSignals: 1,
      antiPatternCandidates: 1
    });
  });

  it("reports every empty-bundle rate as insufficient data and never satisfies an atMost:0 floor", () => {
    const metrics = computeL1Metrics(bundle({}));

    expect([
      metrics.laterFetchedRate,
      metrics.neverUsedRate,
      metrics.hintHitRate,
      metrics.badHintRate,
      metrics.recallOfRegretRate
    ].every((value) => value === undefined)).toBe(true);
    expect(metrics.counts).toEqual({
      laterFetchedNumerator: 0,
      laterFetchedDenominator: 0,
      neverUsedNumerator: 0,
      neverUsedDenominator: 0,
      hintHitNumerator: 0,
      hintHitDenominator: 0,
      badHintNumerator: 0,
      badHintDenominator: 0,
      recallOfRegretNumerator: 0,
      recallOfRegretDenominator: 0
    });

    const evaluated = computeSystemEval({ l1_never_used_rate: metrics.neverUsedRate });
    expect(evaluated.floors.find((floor) => floor.key === "l1_never_used_rate")).toMatchObject({
      outcome: "insufficient-data",
      ok: false
    });
    expect(evaluated.insufficientDataFloors).toContain("l1_never_used_rate");
    expect(evaluated.floorsOk).toBe(false);
  });

  it("treats selected sources as never-used when no usage signals exist", () => {
    const metrics = computeL1Metrics(bundle({
      traces: [
        retrievalTrace("2026-06-12T00:00:00.000Z", [
          ranked({ recordId: "retr_doc_a", sourceId: "doc_a", sourceKind: "docs", selected: true })
        ])
      ]
    }));

    expect(metrics.laterFetchedRate).toBeUndefined();
    expect(metrics.counts.laterFetchedDenominator).toBe(0);
    expect(metrics.neverUsedRate).toBe(1);
    expect(metrics.counts.neverUsedDenominator).toBe(1);
  });

  it("returns no-data hint rates when there are no selected hints", () => {
    const metrics = computeL1Metrics(bundle({
      traces: [
        trace("hints.skills", {
          kind: "hints.skills",
          limit: 1,
          candidates: [{ id: "skill_a", ref: "suite-author", totalScore: 10, selected: false }]
        }, "2026-06-12T00:00:00.000Z")
      ],
      skillUsage: [skillUsage("Suite Author", 1, "2026-06-12T00:00:00.000Z")]
    }));

    expect(metrics.hintHitRate).toBeUndefined();
    expect(metrics.counts.hintHitDenominator).toBe(0);
    expect(metrics.badHintRate).toBeUndefined();
    expect(metrics.counts.badHintDenominator).toBe(0);
  });

  it("tracks stale or misled selected hints separately from helped hits", () => {
    const metrics = computeL1Metrics(bundle({
      traces: [
        trace("hints.skills", {
          kind: "hints.skills",
          limit: 1,
          candidates: [{ id: "skill_a", ref: "mixed-history-skill", totalScore: 10, selected: true }]
        }, "2026-06-12T00:00:00.000Z")
      ],
      skillUsage: [
        skillUsage("mixed-history-skill", 1, "2026-06-12T00:00:00.000Z", { stale: 1 })
      ]
    }));

    expect(metrics.hintHitRate).toBe(1);
    expect(metrics.badHintRate).toBe(1);
    expect(metrics.counts.badHintNumerator).toBe(1);
    expect(metrics.counts.badHintDenominator).toBe(1);
  });

  it("returns zero never-used rate when every selected source has usage", () => {
    const metrics = computeL1Metrics(bundle({
      traces: [
        retrievalTrace("2026-06-12T00:00:00.000Z", [
          ranked({ recordId: "retr_doc_a", sourceId: "doc_a", sourceKind: "docs", selected: true }),
          ranked({ recordId: "retr_doc_b", sourceId: "doc_b", sourceKind: "docs", selected: true })
        ])
      ],
      retrievalUsage: [
        usage("doc_a", "2026-06-12T00:01:00.000Z"),
        usage("doc_b", "2026-06-12T00:01:00.000Z")
      ]
    }));

    expect(metrics.neverUsedRate).toBe(0);
    expect(metrics.counts.neverUsedNumerator).toBe(0);
    expect(metrics.counts.neverUsedDenominator).toBe(2);
  });

  it("keeps recall-of-regret at zero when failures have no dropped memory candidate", () => {
    const metrics = computeL1Metrics(bundle({
      traces: [
        retrievalTrace("2026-06-12T00:00:00.000Z", [
          ranked({ recordId: "retr_doc_a", sourceId: "doc_a", sourceKind: "docs", selected: false })
        ])
      ],
      receipts: [receipt("failed", "2026-06-12T00:01:00.000Z")]
    }));

    expect(metrics.recallOfRegretRate).toBe(0);
    expect(metrics.counts.recallOfRegretDenominator).toBe(1);
    expect(metrics.signalCoverage.antiPatternCandidates).toBe(0);
  });

  // skills.continuous-learning.v1 — D4 measurement gate: hintHitRate / badHintRate must be
  // computed from skillUsage.outcomes (helped vs misled/stale), NOT from hint counts or scores,
  // so a before/after comparison across a D1+D2 embedding change is meaningful. These pin the
  // outcomes-source directly: with the SAME hinted skill, flipping only the outcomes flips the
  // metric, and each bad channel (misled, stale) is captured independently.
  describe("hint metrics are outcomes-sourced (D4 measurement gate)", () => {
    const hintTrace = trace("hints.skills", {
      kind: "hints.skills",
      limit: 1,
      candidates: [{ id: "skill_a", ref: "outcome-driven-skill", totalScore: 10, selected: true }]
    }, "2026-06-12T00:00:00.000Z");

    it("derives hintHitRate from outcomes.helped, holding the hint fixed", () => {
      const noHelp = computeL1Metrics(bundle({ traces: [hintTrace], skillUsage: [skillUsage("outcome-driven-skill", 0, "2026-06-12T00:00:00.000Z")] }));
      expect(noHelp.hintHitRate).toBe(0);
      expect(noHelp.counts.hintHitDenominator).toBe(1);

      const helped = computeL1Metrics(bundle({ traces: [hintTrace], skillUsage: [skillUsage("outcome-driven-skill", 2, "2026-06-12T00:00:00.000Z")] }));
      expect(helped.hintHitRate).toBe(1);
      // Same hint, same denominator — only the outcomes moved the numerator.
      expect(helped.counts.hintHitDenominator).toBe(1);
    });

    it("derives badHintRate from outcomes.misled independently of outcomes.stale", () => {
      const misledOnly = computeL1Metrics(bundle({ traces: [hintTrace], skillUsage: [skillUsage("outcome-driven-skill", 1, "2026-06-12T00:00:00.000Z", { misled: 1 })] }));
      expect(misledOnly.badHintRate).toBe(1);
      expect(misledOnly.counts.badHintNumerator).toBe(1);

      const clean = computeL1Metrics(bundle({ traces: [hintTrace], skillUsage: [skillUsage("outcome-driven-skill", 1, "2026-06-12T00:00:00.000Z")] }));
      expect(clean.badHintRate).toBe(0);
      expect(clean.counts.badHintNumerator).toBe(0);
    });
  });
});
