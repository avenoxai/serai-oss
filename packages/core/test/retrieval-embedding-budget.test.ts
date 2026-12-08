import { describe, expect, it } from "vitest";

import { planRetrievalEmbeddingTokenBudget } from "../src/supabase-store.js";

describe("planRetrievalEmbeddingTokenBudget", () => {
  it("takes leading candidates while the cumulative cost stays within the budget", () => {
    expect(planRetrievalEmbeddingTokenBudget([100, 200, 300], 600)).toBe(3);
    expect(planRetrievalEmbeddingTokenBudget([100, 200, 300], 599)).toBe(2);
    expect(planRetrievalEmbeddingTokenBudget([100, 200, 300], 300)).toBe(2);
    expect(planRetrievalEmbeddingTokenBudget([100, 200, 300], 299)).toBe(1);
  });

  it("is a strict ceiling: a zero budget takes nothing and an oversized first chunk is deferred", () => {
    expect(planRetrievalEmbeddingTokenBudget([100, 200], 0)).toBe(0);
    expect(planRetrievalEmbeddingTokenBudget([1_000_000, 10], 500)).toBe(0);
  });

  it.each([
    ["empty queue", [], 100, 0],
    ["zero budget takes nothing even for zero-cost chunks", [0, 0, 0], 0, 0],
    ["NaN cost treated as zero", [Number.NaN, 50], 50, 2],
    ["negative cost treated as zero", [-10, 50], 50, 2]
  ])("handles malformed counts (%s)", (_label, counts, budget, expected) => {
    expect(planRetrievalEmbeddingTokenBudget(counts as number[], budget as number)).toBe(expected);
  });

  it.each([Number.NaN, Number.NEGATIVE_INFINITY, Number.POSITIVE_INFINITY, -1])(
    "treats malformed or non-positive budget %s as zero",
    (budget) => {
      expect(planRetrievalEmbeddingTokenBudget([0, 1], budget)).toBe(0);
    }
  );
});
