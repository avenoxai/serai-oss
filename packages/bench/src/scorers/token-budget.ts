import type { BenchScorer, BenchScorerResult } from "../types.js";

export const tokenBudget: BenchScorer = (ctx) => {
  const actual = ctx.frame.diagnostics.bodyTokens;
  const ceiling = ctx.scenario.labels.maxTokens ?? ctx.scenario.request.maxFrameTokens ?? ctx.frame.diagnostics.budget?.maxTokens;
  const overBudget = ceiling !== undefined && actual > ceiling;

  return {
    scorer: "tokenBudget",
    score: overBudget ? 0 : 1,
    violations: overBudget
      ? [{
          scenarioId: ctx.scenario.scenarioId,
          scorer: "tokenBudget",
          message: `frame used ${actual} body tokens, exceeding ceiling ${ceiling}`
        }]
      : [],
    detail: { actual, ceiling }
  } satisfies BenchScorerResult;
};
