import {
  BENCH_PROXY_WEIGHTS,
  type BenchDecision,
  type BenchScorer,
  type BenchScorerResult
} from "../types.js";
import { mustInclude } from "./must-include.js";
import { mustNotInclude } from "./must-not-include.js";
import { ndcg } from "./ndcg.js";
import { skillHints } from "./skill-hints.js";
import { stability } from "./stability.js";
import { tokenBudget } from "./token-budget.js";
import { toolHints } from "./tool-hints.js";

export { mustInclude } from "./must-include.js";
export { mustNotInclude } from "./must-not-include.js";
export { ndcg } from "./ndcg.js";
export { skillHints } from "./skill-hints.js";
export { stability } from "./stability.js";
export { tokenBudget } from "./token-budget.js";
export { toolHints } from "./tool-hints.js";

export const allScorers: Record<string, BenchScorer> = {
  mustInclude,
  mustNotInclude,
  ndcg,
  skillHints,
  toolHints,
  tokenBudget,
  stability
};

export const BENCH_DECISION_SCORERS: Record<BenchDecision, string[]> = {
  "frame.compile": ["mustInclude", "mustNotInclude", "tokenBudget", "stability"],
  "hints.skills": ["skillHints", "mustNotInclude", "stability"],
  "hints.tools": ["toolHints", "mustNotInclude", "stability"],
  "retrieval.rank": ["ndcg", "mustInclude", "mustNotInclude", "tokenBudget"],
  "digest.delta": ["mustInclude", "mustNotInclude"],
  "render.stability": ["stability", "mustNotInclude"]
};

/** Weight a scorer contributes to the composite; 0 when skipped or unweighted. */
export function scorerWeight(result: BenchScorerResult): number {
  if (result.detail?.skipped === true) return 0;
  return BENCH_PROXY_WEIGHTS[result.scorer] ?? 0;
}

export function computeComposite(results: BenchScorerResult[]): number {
  let weightedScore = 0;
  let totalWeight = 0;

  for (const result of results) {
    const weight = scorerWeight(result);
    if (weight <= 0) continue;
    // Normalize before weighting so one malformed score cannot erase other evidence.
    const score = typeof result.score !== "number" || Number.isNaN(result.score)
      ? 0 : Math.max(0, Math.min(1, result.score));
    weightedScore += score * weight;
    totalWeight += weight;
  }

  // Frozen legacy contract: a zero-weight set composites to 1. Callers that need to
  // tell "perfect" from "unmeasured" must read hasWeightedEvidence, not this number.
  let composite = totalWeight === 0 ? 1 : weightedScore / totalWeight;
  if (Number.isNaN(composite)) composite = 0;
  return Math.max(0, Math.min(1, composite));
}

/**
 * True when at least one scorer that actually ran carried weight — the sibling
 * decision `computeComposite` cannot express because its 1-on-zero-weight return
 * is frozen (W-37-1).
 */
export function hasWeightedEvidence(results: BenchScorerResult[]): boolean {
  return results.some((result) => scorerWeight(result) > 0);
}
