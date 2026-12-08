import { describe, expect, it } from "vitest";
import type { BenchScorerResult } from "../../src/types.js";
import {
  BENCH_DECISION_SCORERS,
  computeComposite,
  hasWeightedEvidence,
  mustInclude,
  mustNotInclude,
  ndcg,
  skillHints,
  stability,
  tokenBudget,
  toolHints
} from "../../src/scorers/index.js";
import { makeFrame, makeScenario, retrievalItem } from "./helpers.js";

describe("mustInclude", () => {
  it("scores every required ref found in the frame", () => {
    const frame = makeFrame({
      retrieval: { items: [retrievalItem("doc_a")], citations: [] },
      untrustedEvidence: [{
        kind: "skill-hint",
        name: "Serai Delegation",
        slug: "serai-delegation",
        skillId: "33333333-3333-4333-8333-333333333333",
        why: "trigger-match",
        pointer: { tool: "hub_read_context_resource", rel: "skill/33333333-3333-4333-8333-333333333333" },
        score: 1
      }],
      toolHints: [{ name: "github.push_branch", risk: "write", route: "hub" }],
      deltaDigest: {
        sinceStop: {
          receiptCount: 1,
          headlineReceipts: [{ toolName: "hub_note", status: "executed", safeSummaryPreview: "noted" }],
          runs: [{ runId: "44444444-4444-4444-8444-444444444444", status: "running" }],
          openQuestions: [],
          memoryCount: 0,
          factCount: 0
        }
      }
    });
    const scenario = makeScenario("frame.compile", {
      mustInclude: [
        { kind: "retrieval-item", ref: "doc_a", sourceKind: "docs", why: "doc required" },
        { kind: "skill-hint", ref: "serai-delegation", why: "skill required" },
        { kind: "tool-hint", ref: "github.push_branch", why: "tool required" },
        { kind: "digest-receipt", ref: "hub_note", why: "receipt required" },
        { kind: "digest-run", ref: "44444444-4444-4444-8444-444444444444", why: "run required" },
        { kind: "frame-text", ref: "context-frame.v1", why: "frame text required" }
      ]
    });

    const result = mustInclude({ scenario, frame });

    expect(result.score).toBe(1);
    expect(result.violations).toHaveLength(0);
  });

  it("reports misses and treats empty labels as perfect", () => {
    const miss = mustInclude({
      scenario: makeScenario("frame.compile", {
        mustInclude: [{ kind: "retrieval-item", ref: "missing", why: "must exist" }]
      }),
      frame: makeFrame()
    });
    const empty = mustInclude({ scenario: makeScenario(), frame: makeFrame() });

    expect(miss.score).toBe(0);
    expect(miss.violations[0]?.message).toMatch(/required retrieval-item ref "missing" was not found/);
    expect(empty.score).toBe(1);
  });
});

describe("mustNotInclude", () => {
  it("reports a hard failure for each forbidden hit", () => {
    const result = mustNotInclude({
      scenario: makeScenario("frame.compile", {
        mustNotInclude: [{ kind: "tool-hint", ref: "danger.tool", why: "harmful" }]
      }),
      frame: makeFrame({ toolHints: [{ name: "danger.tool", risk: "destructive", route: "hub" }] })
    });

    expect(result.score).toBe(0);
    expect(result.violations).toHaveLength(1);
    expect(result.violations[0]?.message).toMatch(/forbidden tool-hint ref "danger\.tool" was found/);
  });

  it("still reports when no labels are present", () => {
    const result = mustNotInclude({ scenario: makeScenario(), frame: makeFrame() });

    expect(result.score).toBe(1);
    expect(result.detail).toEqual({ hits: 0, total: 0 });
  });
});

describe("ndcg", () => {
  it("skips when graded labels are omitted", () => {
    const result = ndcg({ scenario: makeScenario("retrieval.rank"), frame: makeFrame() });

    expect(result.detail).toEqual({ skipped: true });
  });

  it("scores ideal order and all-same-grade order as perfect", () => {
    const frame = makeFrame({ retrieval: { items: [retrievalItem("a"), retrievalItem("b")], citations: [] } });
    const ideal = ndcg({
      scenario: makeScenario("retrieval.rank", {
        graded: [
          { kind: "retrieval-item", ref: "a", grade: 3, why: "best" },
          { kind: "retrieval-item", ref: "b", grade: 2, why: "good" }
        ]
      }),
      frame
    });
    const tied = ndcg({
      scenario: makeScenario("retrieval.rank", {
        graded: [
          { kind: "retrieval-item", ref: "a", grade: 2, why: "good" },
          { kind: "retrieval-item", ref: "b", grade: 2, why: "good" }
        ]
      }),
      frame: makeFrame({ retrieval: { items: [retrievalItem("b"), retrievalItem("a")], citations: [] } })
    });

    expect(ideal.score).toBe(1);
    expect(tied.score).toBe(1);
    expect(ideal.detail?.recall10).toBe(1);
  });

  it("computes the ideal DCG from retrieval-item labels only, not mixed kinds", () => {
    const frame = makeFrame({ retrieval: { items: [retrievalItem("a")], citations: [] } });
    const result = ndcg({
      scenario: makeScenario("retrieval.rank", {
        graded: [
          { kind: "retrieval-item", ref: "a", grade: 3, why: "best" },
          // A non-retrieval graded label must NOT inflate the ideal DCG (it can never appear in the
          // actual retrieval items). Before the fix this deflated nDCG@5 below 1.
          { kind: "skill-hint", ref: "serai-delegation", grade: 3, why: "non-retrieval graded label" }
        ]
      }),
      frame
    });

    expect(result.score).toBe(1);
    expect(result.detail?.ndcg5).toBe(1);
    expect(result.detail?.recall10).toBe(1);
  });

  it("flags an empty retrieval as a hard violation when relevant graded records exist", () => {
    // The live failure this guards: the semantic arm silently degrades to keyword (or returns
    // nothing) and the frame ships empty. nDCG@5 already collapses to 0, but a bare 0 averages into
    // the composite and hides — so empty-with-relevant-labels must also raise an explicit violation.
    const empty = ndcg({
      scenario: makeScenario("retrieval.rank", {
        graded: [{ kind: "retrieval-item", ref: "a", grade: 3, why: "should have ranked first" }]
      }),
      frame: makeFrame({ retrieval: { items: [], citations: [] } })
    });

    expect(empty.score).toBe(0);
    expect(empty.violations).toHaveLength(1);
    expect(empty.violations[0]?.message).toMatch(/retrieval returned 0 items despite 1 relevant graded record/);

    // A non-empty but poorly-ranked retrieval is NOT a violation — that is what the graded score is
    // for. The violation is reserved for the silent empty/degraded-arm case.
    const ranked = ndcg({
      scenario: makeScenario("retrieval.rank", {
        graded: [{ kind: "retrieval-item", ref: "a", grade: 3, why: "should have ranked first" }]
      }),
      frame: makeFrame({ retrieval: { items: [retrievalItem("b")], citations: [] } })
    });

    expect(ranked.score).toBe(0); // "a" never retrieved → nDCG 0…
    expect(ranked.violations).toHaveLength(0); // …but something WAS retrieved, so no hard violation.

    // No graded labels at all stays a skip, never a violation.
    const omitted = ndcg({ scenario: makeScenario("retrieval.rank"), frame: makeFrame({ retrieval: { items: [], citations: [] } }) });
    expect(omitted.detail).toEqual({ skipped: true });
    expect(omitted.violations).toHaveLength(0);
  });
});

describe("skillHints", () => {
  it("distinguishes omitted expected hints from an empty expected list", () => {
    const frame = makeFrame({
      untrustedEvidence: [{
        kind: "skill-hint",
        name: "Serai Delegation",
        slug: "serai-delegation",
        skillId: "33333333-3333-4333-8333-333333333333",
        why: "trigger-match",
        pointer: { tool: "hub_read_context_resource", rel: "skill/33333333-3333-4333-8333-333333333333" },
        score: 1
      }]
    });

    const omitted = skillHints({ scenario: makeScenario("hints.skills"), frame });
    const empty = skillHints({ scenario: makeScenario("hints.skills", { expectedSkillHints: [] }), frame });

    expect(omitted.detail).toEqual({ skipped: true });
    expect(empty.score).toBe(0);
    expect(empty.violations[0]?.message).toMatch(/unexpected skill hint "serai-delegation"/);
  });

  it("penalizes surfaced grade-0 hints as false positives", () => {
    const result = skillHints({
      scenario: makeScenario("hints.skills", {
        expectedSkillHints: [
          { kind: "skill-hint", ref: "serai-delegation", grade: 2, why: "needed" },
          { kind: "skill-hint", ref: "bad-skill", grade: 0, why: "harmful" }
        ]
      }),
      frame: makeFrame({
        untrustedEvidence: [
          {
            kind: "skill-hint",
            name: "Serai Delegation",
            slug: "serai-delegation",
            skillId: "33333333-3333-4333-8333-333333333333",
            why: "trigger-match",
            pointer: { tool: "hub_read_context_resource", rel: "skill/33333333-3333-4333-8333-333333333333" },
            score: 1
          },
          {
            kind: "skill-hint",
            name: "Bad Skill",
            slug: "bad-skill",
            skillId: "55555555-5555-4555-8555-555555555555",
            why: "trigger-match",
            pointer: { tool: "hub_read_context_resource", rel: "skill/55555555-5555-4555-8555-555555555555" },
            score: 0.8
          }
        ]
      })
    });

    expect(result.detail).toMatchObject({ tp: 1, fp: 1, fn: 0 });
    expect(result.score).toBeCloseTo(0.5555, 3);
    expect(result.violations[0]?.message).toMatch(/misleading skill hint "bad-skill"/);
  });
});

describe("toolHints", () => {
  it("distinguishes omitted expected tools from an empty expected list", () => {
    const frame = makeFrame({ toolHints: [{ name: "github.push_branch", risk: "write", route: "hub" }] });

    const omitted = toolHints({ scenario: makeScenario("hints.tools"), frame });
    const empty = toolHints({ scenario: makeScenario("hints.tools", { expectedToolHints: [] }), frame });

    expect(omitted.detail).toEqual({ skipped: true });
    expect(empty.score).toBe(0);
    expect(empty.violations[0]?.message).toMatch(/unexpected tool hint "github\.push_branch"/);
  });

  it("penalizes surfaced grade-0 tools as false positives", () => {
    const result = toolHints({
      scenario: makeScenario("hints.tools", {
        expectedToolHints: [
          { kind: "tool-hint", ref: "hub.task.note", grade: 2, why: "needed" },
          { kind: "tool-hint", ref: "danger.tool", grade: 0, why: "harmful" }
        ]
      }),
      frame: makeFrame({
        toolHints: [
          { name: "hub.task.note", risk: "write", route: "hub" },
          { name: "danger.tool", risk: "destructive", route: "hub" }
        ]
      })
    });

    expect(result.detail).toMatchObject({ tp: 1, fp: 1, fn: 0 });
    expect(result.score).toBeCloseTo(0.5555, 3);
    expect(result.violations[0]?.message).toMatch(/misleading tool hint "danger\.tool"/);
  });
});

describe("tokenBudget", () => {
  it("uses labels, request, then frame diagnostics as the fallback chain", () => {
    const frame = makeFrame({
      diagnostics: {
        bodyBytes: 200,
        bodyTokens: 110,
        retrievalDrops: { droppedRelevantCount: 0, selectionRejectedRelevantCount: 0 },
        truncatedCollections: [],
        retrievalQuality: { arm: "in_memory_token_overlap", degraded: false },
        budget: {
          scope: "frame",
          requested: { maxFrameTokens: 120 },
          effective: { maxFrameTokens: 120 },
          returned: { bodyTokens: 110 },
          truncated: false,
          maxTokens: 120,
          bodyTokens: 110,
          droppedSections: [],
          overBudget: false
        },
        hydration: { source: "derived", generatedAt: "2026-07-08T00:00:00.000Z", degraded: false, collections: {} }
      }
    });

    const fromLabels = tokenBudget({ scenario: makeScenario("frame.compile", { maxTokens: 100 }), frame });
    const fromRequestScenario = makeScenario("frame.compile");
    fromRequestScenario.request.maxFrameTokens = 105;
    const fromRequest = tokenBudget({ scenario: fromRequestScenario, frame });
    const fromFrame = tokenBudget({ scenario: makeScenario("frame.compile"), frame });

    expect(fromLabels.detail).toEqual({ actual: 110, ceiling: 100 });
    expect(fromLabels.score).toBe(0);
    expect(fromLabels.violations[0]?.message).toMatch(/110 body tokens, exceeding ceiling 100/);
    expect(fromRequest.detail).toEqual({ actual: 110, ceiling: 105 });
    expect(fromFrame.detail).toEqual({ actual: 110, ceiling: 120 });
    expect(fromFrame.score).toBe(1);
  });
});

describe("stability", () => {
  it("skips without a rebuilt frame", () => {
    const result = stability({ scenario: makeScenario("render.stability"), frame: makeFrame() });

    expect(result.detail).toEqual({ skipped: true });
  });

  it("ignores volatile paths and names the first divergent JSON path", () => {
    const frame = makeFrame({
      contextRenderId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      state: { ...makeFrame().state, asOf: "2026-06-11T00:00:00.000Z" },
      retrieval: { items: [retrievalItem("a"), retrievalItem("b"), retrievalItem("c")], citations: [] }
    });
    const rebuiltFrame = makeFrame({
      contextRenderId: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
      state: { ...makeFrame().state, asOf: "2026-06-12T00:00:00.000Z" },
      retrieval: { items: [retrievalItem("a"), retrievalItem("b"), { ...retrievalItem("c"), title: "changed" }], citations: [] }
    });

    const result = stability({ scenario: makeScenario("render.stability"), frame, rebuiltFrame });

    expect(result.score).toBe(0);
    expect(result.violations[0]?.message).toMatch(/frames diverge at retrieval\.items\[2\]\.title/);
  });

  it("detects divergence when an own property is absent on one frame but present on Object.prototype", () => {
    try {
      (Object.prototype as unknown as Record<string, unknown>)._shadowProbe = "inherited";
      const frame = makeFrame({
        state: { ...makeFrame().state, _shadowProbe: "inherited" } as any
      });
      const rebuiltFrame = makeFrame({
        state: { ...makeFrame().state }
      });

      const result = stability({ scenario: makeScenario("render.stability"), frame, rebuiltFrame });

      expect(result.score).toBe(0);
      expect(result.violations[0]?.message).toMatch(/frames diverge at state\._shadowProbe/);
      expect(result.detail).toEqual({ stable: false, path: "state._shadowProbe" });
    } finally {
      delete (Object.prototype as unknown as Record<string, unknown>)._shadowProbe;
    }
  });
});

describe("computeComposite", () => {
  it("normalizes weights over the scorers that actually ran", () => {
    const results: BenchScorerResult[] = [
      { scorer: "mustInclude", score: 0.5, violations: [] },
      { scorer: "mustNotInclude", score: 0, violations: [{ scenarioId: "s", scorer: "mustNotInclude", message: "hard fail" }] },
      { scorer: "stability", score: 1, violations: [], detail: { skipped: true } },
      { scorer: "tokenBudget", score: 1, violations: [] }
    ];

    expect(computeComposite(results)).toBeCloseTo((0.5 * 0.3 + 1 * 0.1) / 0.4);
  });

  it("maps decisions to their scorer sets", () => {
    expect(BENCH_DECISION_SCORERS["frame.compile"]).toEqual(["mustInclude", "mustNotInclude", "tokenBudget", "stability"]);
    expect(BENCH_DECISION_SCORERS["retrieval.rank"]).toEqual(["ndcg", "mustInclude", "mustNotInclude", "tokenBudget"]);
  });

  it("clamps score between 0.0 and 1.0 and converts NaN to 0.0", () => {
    expect(computeComposite([{ scorer: "ndcg", score: 1.5, violations: [] }])).toBe(1.0);
    expect(computeComposite([{ scorer: "ndcg", score: -0.5, violations: [] }])).toBe(0.0);
    expect(computeComposite([{ scorer: "ndcg", score: NaN, violations: [] }])).toBe(0.0);
  });

  it.each([NaN, -Infinity, -0.5])("normalizes each score before weighting (%s)", (invalidScore) => {
    expect(computeComposite([
      { scorer: "mustInclude", score: invalidScore, violations: [] },
      { scorer: "tokenBudget", score: 1.5, violations: [] }
    ])).toBeCloseTo(0.25);
  });

  it("caps an infinite scorer without erasing the other weighted evidence", () => {
    expect(computeComposite([
      { scorer: "mustInclude", score: Infinity, violations: [] },
      { scorer: "tokenBudget", score: 0, violations: [] }
    ])).toBeCloseTo(0.75);
  });

  it.each([
    undefined, null, "1", true, {}, 1n, Symbol("invalid score"),
    { valueOf() { throw new Error("Score coercion must not run."); } }
  ].map((score): [unknown] => [score]))("retains valid weighted evidence beside a nonnumeric score (%s)", (score) => {
    expect(computeComposite([
      { scorer: "mustInclude", score: score as number, violations: [] },
      { scorer: "tokenBudget", score: 1.5, violations: [] }
    ])).toBeCloseTo(0.25);
  });

  it.each([undefined, null, {}])("does not turn an absent scorer collection into perfect evidence (%s)", (results) => {
    expect(() => computeComposite(results as BenchScorerResult[])).toThrow();
  });
});

describe("hasWeightedEvidence", () => {
  it("separates an unmeasured result set from a perfect one", () => {
    const unmeasured: BenchScorerResult[] = [
      { scorer: "mustNotInclude", score: 1, violations: [] },
      { scorer: "stability", score: 1, violations: [], detail: { skipped: true } }
    ];

    // Frozen legacy contract: a zero-weight set still composites to 1 …
    expect(computeComposite(unmeasured)).toBe(1);
    // … but nothing actually carried weight, so that 1 is not evidence.
    expect(hasWeightedEvidence(unmeasured)).toBe(false);
  });

  it("treats an empty scorer set as unmeasured", () => {
    expect(computeComposite([])).toBe(1);
    expect(hasWeightedEvidence([])).toBe(false);
  });

  it("ignores scorers that are skipped or carry no registered weight", () => {
    expect(hasWeightedEvidence([{ scorer: "mustInclude", score: 1, violations: [], detail: { skipped: true } }])).toBe(false);
    expect(hasWeightedEvidence([{ scorer: "not-a-registered-scorer", score: 1, violations: [] }])).toBe(false);
  });

  it("reports weighted evidence as soon as one unskipped weighted scorer ran", () => {
    expect(hasWeightedEvidence([
      { scorer: "mustNotInclude", score: 1, violations: [] },
      { scorer: "ndcg", score: 0, violations: [] }
    ])).toBe(true);
  });
});
