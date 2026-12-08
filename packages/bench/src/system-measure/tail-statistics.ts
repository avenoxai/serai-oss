/** Inference is opt-in. No measured wall clock becomes a functional-test assertion. */
export const TAIL_INFERENCE = {
  version: "wave-maximum-p95-order-statistic.v1",
  quantile: 0.95,
  familyError: 0.01,
  minimumSamples: 256,
  absoluteEffectMs: 1,
  relativeEffect: 0.25
} as const;

export interface TailSummary {
  samples: number;
  p50Ms: number | null;
  p95Ms: number | null;
  p99Ms: number | null;
  minMs: number | null;
  maxMs: number | null;
  /** Null bounds are unbounded, not zero-cost observations. Ranks are one-based. */
  p95Interval: { lowerMs: number | null; upperMs: number | null; lowerRank: number; upperRank: number };
  /** Largest upper-tail share that can move without crossing the conservative lower bound. */
  undetectableTailShare: number | null;
  sufficient: boolean;
}

export interface TailSeriesComparison {
  verdict: "REGRESSED" | "NO_SIGNAL" | "INSUFFICIENT";
  before: TailSummary;
  after: TailSummary;
  practicalEffectMs: number | null;
  reason: string;
}

function validateSamples(samples: readonly number[], familySize: number): void {
  if (!Number.isInteger(familySize) || familySize < 1 || familySize > 1000 ||
      samples.length > 4096 || samples.some(value => !Number.isFinite(value) || value < 0)) {
    throw new Error("Tail samples require finite nonnegative observations and a bounded comparison family");
  }
}

function rankValue(sorted: readonly number[], quantile: number): number | null {
  return sorted.length === 0 ? null : sorted[Math.ceil(quantile * sorted.length) - 1]!;
}

/**
 * Binomial masses scaled at the mode avoid underflow at p=.95 and larger N.
 * This is the exact binomial model (to floating-point precision), not a normal
 * approximation or bootstrap over correlated requests.
 */
function binomialMasses(n: number, p: number): number[] {
  const weights = Array<number>(n + 1).fill(0);
  const mode = Math.min(n, Math.floor((n + 1) * p));
  weights[mode] = 1;
  for (let index = mode; index > 0; index--) {
    weights[index - 1] = weights[index]! * index * (1 - p) / ((n - index + 1) * p);
  }
  for (let index = mode; index < n; index++) {
    weights[index + 1] = weights[index]! * (n - index) * p / ((index + 1) * (1 - p));
  }
  const total = weights.reduce((sum, value) => sum + value, 0);
  return weights.map(value => value / total);
}

/**
 * For B~Bin(n,.95), choose l,u so P(B<l) and P(B>=u) are each <= alpha/2.
 * Bonferroni reserves familyError across both artifacts and every selected
 * series. The coverage claim assumes independent identically distributed
 * waves within each artifact; a shared host or temporal drift can violate it.
 */
export function summarizeTail(samples: readonly number[], familySize = 4): TailSummary {
  validateSamples(samples, familySize);
  const sorted = [...samples].sort((left, right) => left - right);
  const n = sorted.length;
  const tailError = TAIL_INFERENCE.familyError / (4 * familySize);
  let lowerRank = 0;
  let upperRank = n + 1;
  if (n > 0) {
    const masses = binomialMasses(n, TAIL_INFERENCE.quantile);
    let cumulative = 0;
    for (let count = 0; count < n; count++) {
      cumulative += masses[count]!;
      if (cumulative <= tailError) lowerRank = count + 1;
    }
    let survival = 0;
    for (let count = n; count > 0; count--) {
      survival += masses[count]!;
      if (survival <= tailError) upperRank = count;
    }
  }
  const lowerMs = lowerRank === 0 ? null : sorted[lowerRank - 1]!;
  const upperMs = upperRank > n ? null : sorted[upperRank - 1]!;
  return {
    samples: n,
    p50Ms: rankValue(sorted, 0.5), p95Ms: rankValue(sorted, 0.95), p99Ms: rankValue(sorted, 0.99),
    minMs: sorted[0] ?? null, maxMs: sorted[n - 1] ?? null,
    p95Interval: { lowerMs, upperMs, lowerRank, upperRank },
    undetectableTailShare: n === 0 || lowerRank === 0 ? null : 1 - lowerRank / n,
    sufficient: n >= TAIL_INFERENCE.minimumSamples && lowerMs !== null && upperMs !== null
  };
}

export function compareTailSeries(before: readonly number[], after: readonly number[], familySize = 4): TailSeriesComparison {
  const old = summarizeTail(before, familySize);
  const next = summarizeTail(after, familySize);
  if (!old.sufficient || !next.sufficient) return {
    verdict: "INSUFFICIENT", before: old, after: next, practicalEffectMs: null,
    reason: "Too few independent complete waves or an unbounded p95 confidence interval"
  };
  const practicalEffectMs = Math.max(TAIL_INFERENCE.absoluteEffectMs, old.p95Interval.upperMs! * TAIL_INFERENCE.relativeEffect);
  const regressed = next.p95Interval.lowerMs! > old.p95Interval.upperMs! + practicalEffectMs;
  return {
    verdict: regressed ? "REGRESSED" : "NO_SIGNAL", before: old, after: next, practicalEffectMs,
    reason: regressed
      ? "Candidate p95 lower confidence bound exceeds baseline upper bound plus the practical effect floor"
      : `The conservative regression condition is not met; up to ${(Math.max(old.undetectableTailShare ?? 1, next.undetectableTailShare ?? 1) * 100).toFixed(1)}% of the upper tail may be undetectable, and this does not establish equivalence`
  };
}
