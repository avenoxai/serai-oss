import { describe, expect, it } from "vitest";
import { ndcg } from "../../src/scorers/ndcg.js";
import type { BenchGradedRef } from "../../src/types.js";
import { makeFrame, makeScenario, retrievalItem } from "./helpers.js";

// loadCorpus refuses any grade outside 0..3, so these labels can only come from a scenario built in
// code; the cast stands in for that caller.
function gradedLabel(ref: string, grade: number): BenchGradedRef {
  return { kind: "retrieval-item", ref, grade: grade as BenchGradedRef["grade"], why: "test" };
}

describe("ndcg scorer non-finite grades", () => {
  const frame = makeFrame({
    retrieval: { items: [retrievalItem("doc-1"), retrievalItem("doc-2"), retrievalItem("doc-3")], citations: [] }
  });
  const finiteLabels = [gradedLabel("doc-2", 3), gradedLabel("doc-3", 1)];
  const baseline = ndcg({ scenario: makeScenario("retrieval.rank", { graded: finiteLabels }), frame });

  it("scores the finite labels the frame retrieved below a perfect rank", () => {
    // doc-2 (grade 3) sits at rank 2, so the baseline is a real ratio strictly between 0 and 1.
    expect(baseline.score).toBeGreaterThan(0);
    expect(baseline.score).toBeLessThan(1);
    expect(baseline.violations).toEqual([]);
  });

  it.each([
    ["Infinity", Number.POSITIVE_INFINITY],
    ["-Infinity", Number.NEGATIVE_INFINITY],
    ["NaN", Number.NaN]
  ])("leaves a %s grade on a retrieved item out of the score and reports it", (_name, grade) => {
    const result = ndcg({
      scenario: makeScenario("retrieval.rank", { graded: [gradedLabel("doc-1", grade), ...finiteLabels] }),
      frame
    });

    expect(Number.isFinite(result.score)).toBe(true);
    expect(result.score).toBe(baseline.score);
    expect(result.detail).toEqual(baseline.detail);
    expect(result.violations).toHaveLength(1);
    expect(result.violations[0]).toMatchObject({ scenarioId: "scorer-test", scorer: "ndcg" });
    expect(result.violations[0]?.message).toMatch(/^1 graded retrieval-item label\(s\) carry a non-finite grade and were not scored$/);
  });

  it("does not let an unretrieved non-finite label zero the score or count as a relevant miss", () => {
    const result = ndcg({
      scenario: makeScenario("retrieval.rank", { graded: [gradedLabel("absent", Number.POSITIVE_INFINITY), ...finiteLabels] }),
      frame
    });

    expect(result.score).toBe(baseline.score);
    expect(result.detail?.recall10).toBe(1);
  });

  it("reports only the non-finite label when nothing was retrieved and no finite label is relevant", () => {
    const result = ndcg({
      scenario: makeScenario("retrieval.rank", { graded: [gradedLabel("doc-1", Number.NaN)] }),
      frame: makeFrame({ retrieval: { items: [], citations: [] } })
    });

    expect(result.score).toBe(1);
    expect(result.violations.map((violation) => violation.message)).toEqual([
      "1 graded retrieval-item label(s) carry a non-finite grade and were not scored"
    ]);
  });

  it("ignores a non-finite grade on a label of another kind, which this scorer never reads", () => {
    const result = ndcg({
      scenario: makeScenario("retrieval.rank", {
        graded: [{ ...gradedLabel("serai-delegation", Number.NaN), kind: "skill-hint" }, ...finiteLabels]
      }),
      frame
    });

    expect(result.score).toBe(baseline.score);
    expect(result.violations).toEqual([]);
  });
});
