import { BENCH_HINT_FBETA } from "../types.js";
import type { BenchGradedRef, BenchScorer, BenchScorerResult, BenchViolation } from "../types.js";

function fbeta(tp: number, fp: number, fn: number): number {
  const betaSquared = BENCH_HINT_FBETA ** 2;
  const numerator = (1 + betaSquared) * tp;
  const denominator = numerator + betaSquared * fn + fp;
  return denominator === 0 ? 1 : numerator / denominator;
}

function matchesHint(label: BenchGradedRef, hint: { slug: string; name: string }): boolean {
  return label.kind === "skill-hint" && (hint.slug === label.ref || hint.name === label.ref);
}

export const skillHints: BenchScorer = (ctx) => {
  const expected = ctx.scenario.labels.expectedSkillHints;
  if (expected === undefined) {
    return {
      scorer: "skillHints",
      score: 1,
      violations: [],
      detail: { skipped: true }
    } satisfies BenchScorerResult;
  }

  if (expected.length === 0) {
    const violations = ctx.frame.untrustedEvidence.map((hint) => ({
      scenarioId: ctx.scenario.scenarioId,
      scorer: "skillHints",
      message: `unexpected skill hint "${hint.slug}" surfaced when no hints were expected`
    }));
    return {
      scorer: "skillHints",
      score: violations.length === 0 ? 1 : 0,
      violations,
      detail: { tp: 0, fp: violations.length, fn: 0, fbeta: violations.length === 0 ? 1 : 0 }
    } satisfies BenchScorerResult;
  }

  const positive = expected.filter((label) => label.grade >= 2);
  const truePositiveRefs = new Set<string>();
  const violations: BenchViolation[] = [];
  let fp = 0;

  for (const hint of ctx.frame.untrustedEvidence) {
    const matches = expected.filter((label) => matchesHint(label, hint));
    if (matches.some((label) => label.grade >= 2)) {
      for (const label of matches.filter((item) => item.grade >= 2)) truePositiveRefs.add(`${label.kind}:${label.ref}`);
      continue;
    }
    if (matches.some((label) => label.grade === 0) || matches.length === 0) {
      fp += 1;
      violations.push({
        scenarioId: ctx.scenario.scenarioId,
        scorer: "skillHints",
        message: `misleading skill hint "${hint.slug}" surfaced`
      });
    }
  }

  const tp = truePositiveRefs.size;
  const fn = positive.filter((label) => !ctx.frame.untrustedEvidence.some((hint) => matchesHint(label, hint))).length;
  const score = fbeta(tp, fp, fn);

  return {
    scorer: "skillHints",
    score,
    violations,
    detail: { tp, fp, fn, fbeta: score }
  } satisfies BenchScorerResult;
};
