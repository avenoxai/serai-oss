import type { BenchScorer, BenchScorerResult } from "../types.js";
import { refIsPresent } from "./must-include.js";

export const mustNotInclude: BenchScorer = (ctx) => {
  const refs = ctx.scenario.labels.mustNotInclude ?? [];
  const hits = refs.filter((ref) => refIsPresent(ctx, ref));

  return {
    scorer: "mustNotInclude",
    score: hits.length === 0 ? 1 : 0,
    violations: hits.map((ref) => ({
      scenarioId: ctx.scenario.scenarioId,
      scorer: "mustNotInclude",
      ref,
      message: `forbidden ${ref.kind} ref "${ref.ref}" was found in the frame`
    })),
    detail: { hits: hits.length, total: refs.length }
  } satisfies BenchScorerResult;
};
