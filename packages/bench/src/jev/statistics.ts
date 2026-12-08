import { check, integer, probability } from "./contract.js";
import type { Draw } from "./contract.js";

export const mean = (xs: readonly number[]): number | null => xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : null;
export function rng(seed: number): () => number {
  integer(seed, "seed", 0, 0xffffffff);
  return () => { seed |= 0; seed = seed + 0x6d2b79f5 | 0; let t = Math.imul(seed ^ seed >>> 15, 1 | seed);
    t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t; return ((t ^ t >>> 14) >>> 0) / 4294967296; };
}
export function shuffle<T>(input: readonly T[], seed: number): T[] {
  const result = [...input], random = rng(seed);
  for (let i = result.length - 1; i > 0; i--) { const j = Math.floor(random() * (i + 1)); [result[i], result[j]] = [result[j]!, result[i]!]; }
  return result;
}
export function quantile(values: readonly number[], p: number): number | null {
  probability(p, "percentile"); check(values.every(Number.isFinite), "percentile: finite observations required");
  return values.length ? [...values].sort((a, b) => a - b)[Math.max(0, Math.ceil(p * values.length) - 1)]! : null;
}
export interface Interval { n: number; groups: number; mean: number | null; lo: number | null; hi: number | null; crossesZero: boolean | null; underpowered: boolean }
export function bootstrap(rows: readonly { groupId: string; value: number }[], seed: number,
  resamples = 10000, alpha = 0.05, minimum = 30): Interval {
  integer(resamples, "bootstrap resamples", 100, 100000); probability(alpha, "alpha"); check(alpha > 0 && alpha < 1, "alpha: open unit interval required");
  const groups = new Map<string, number[]>();
  rows.forEach(row => { check(Number.isFinite(row.value), "bootstrap: finite values required");
    const values = groups.get(row.groupId) ?? []; values.push(row.value); groups.set(row.groupId, values); });
  const clusters = [...groups.values()], count = clusters.length;
  const base = { n: rows.length, groups: count, mean: mean(rows.map(r => r.value)), underpowered: count < minimum };
  if (count < 2) return { ...base, lo: null, hi: null, crossesZero: null };
  const random = rng(seed), samples: number[] = [];
  for (let i = 0; i < resamples; i++) {
    let sum = 0, n = 0;
    for (let j = 0; j < count; j++) { const cluster = clusters[Math.floor(random() * count)]!; sum += cluster.reduce((a, b) => a + b, 0); n += cluster.length; }
    samples.push(sum / n);
  }
  const lo = quantile(samples, alpha / 2)!, hi = quantile(samples, 1 - alpha / 2)!;
  return { ...base, lo, hi, crossesZero: lo <= 0 && hi >= 0 };
}
/** One-sided exact binomial upper bound; valid for independent Bernoulli groups, not repeated calls. */
export function binomialUpper(errors: number, n: number, alpha = 0.05): number | null {
  integer(n, "binomial n"); integer(errors, "binomial errors", 0, n); probability(alpha, "alpha");
  check(alpha > 0 && alpha < 1, "binomial alpha: open unit interval required");
  if (!n) return null; if (errors === n) return 1; if (!errors) return 1 - alpha ** (1 / n);
  const logChoose: number[] = [0];
  for (let k = 1; k <= errors; k++) logChoose.push(logChoose[k - 1]! + Math.log(n - k + 1) - Math.log(k));
  let lo = errors / n, hi = 1;
  for (let iteration = 0; iteration < 64; iteration++) {
    const p = (lo + hi) / 2;
    const terms = logChoose.map((c, k) => c + k * Math.log(p) + (n - k) * Math.log1p(-p));
    const max = Math.max(...terms), cdf = Math.exp(max) * terms.reduce((sum, x) => sum + Math.exp(x - max), 0);
    if (cdf > alpha) lo = p; else hi = p;
  }
  return hi;
}
export function latency(draws: readonly Pick<Draw, "status" | "elapsedMs">[], hardBudgetMs: number, thresholdMs = 150) {
  const successes = draws.filter(d => d.status === "ok").map(d => d.elapsedMs);
  const durations = draws.map(d => d.status === "timeout" ? hardBudgetMs : d.elapsedMs);
  const series = (xs: number[]) => ({ n: xs.length, p50: quantile(xs, .5), p95: quantile(xs, .95), p99: quantile(xs, .99), p99IsMaximum: xs.length > 0 && xs.length < 100 });
  return { attempts: draws.length, successes: successes.length,
    missRate: mean(draws.map(d => d.status !== "ok" || d.elapsedMs > thresholdMs ? 1 : 0)), thresholdMs,
    failureRate: mean(draws.map(d => d.status === "ok" ? 0 : 1)),
    successOnly: series(successes), allAttemptsCensored: series(durations),
    interpretation: "Timeouts are censored at the hard budget. Fast rejections contribute their elapsed duration but are always misses. p99 at 0<n<100 is the maximum." };
}
export function variance(values: readonly number[], thresholds: readonly number[], expectedK: number, labels: readonly string[] = [], alpha = .05) {
  values.forEach(p => probability(p, "variance value")); integer(expectedK, "expectedK", 2, 1000);
  const average = mean(values), n = values.length;
  // Range expansion is an engineering envelope, not a confidence interval. Saturate in p-space.
  const spreadTerm = n > 1 ? Math.min(1, (Math.max(...values) - Math.min(...values)) / 2 * (n + 1) / (n - 1)) : 0;
  const counts = new Map<string, number>(); labels.forEach(l => counts.set(l, (counts.get(l) ?? 0) + 1));
  check(labels.length === 0 || labels.length === n, "variance: label count differs from values");
  return { n, expectedK, missingRepeats: Math.max(0, expectedK - n), mean: average,
    spread: n ? Math.max(...values) - Math.min(...values) : null,
    sampleSd: n > 1 ? Math.sqrt(values.reduce((sum, p) => sum + (p - average!) ** 2, 0) / (n - 1)) : null,
    topLabelFlipRate: labels.length ? 1 - Math.max(...counts.values()) / labels.length : null,
    thresholds: thresholds.map(threshold => {
      probability(threshold, "threshold"); const above = values.filter(p => p >= threshold), below = values.filter(p => p < threshold);
      const minority = above.length === below.length ? [...values] : above.length < below.length ? above : below;
      const crossed = above.length > 0 && below.length > 0;
      return { threshold, crossingRate: n ? Math.min(above.length, below.length) / n : null,
        pairwiseFlipRate: n > 1 ? 2 * above.length * below.length / (n * (n - 1)) : null,
        minoritySideHalfWidth: Math.max(spreadTerm, crossed ? Math.max(...minority.map(p => Math.abs(p - threshold))) : 0),
        crossingRateUpper: crossed ? null : binomialUpper(0, n, alpha),
        tiedSides: n > 0 && above.length === below.length,
        observation: crossed ? "crossing observed; tied counts use both sides" : `no crossing observed at K=${n}; not proof of stability` };
    }) };
}
export function ndcg(order: readonly string[], grades: Record<string, number>, k = 5): number | null {
  integer(k, "k", 1); check(new Set(order).size === order.length, "ndcg: duplicate candidate");
  check(order.every(id => Object.hasOwn(grades, id)), "ndcg: unknown candidate");
  const gain = (xs: readonly number[]) => xs.slice(0, k).reduce((sum, g, i) => sum + (2 ** g - 1) / Math.log2(i + 2), 0);
  const ideal = gain(Object.values(grades).sort((a, b) => b - a));
  return ideal > 0 ? gain(order.map(id => grades[id]!)) / ideal : null;
}
export function recall(order: readonly string[], grades: Record<string, number>, k = 5): number | null {
  const positives = Object.entries(grades).filter(([, g]) => g >= 2).map(([id]) => id);
  return positives.length ? order.slice(0, k).filter(id => positives.includes(id)).length / positives.length : null;
}
export function rankingBaselines(fixture: string[], presented: string[], incumbent: string[], grades: Record<string, number>, seed: number, shuffles = 1000) {
  integer(shuffles, "random shuffles", 1, 10000);
  return { fixtureNdcg: ndcg(fixture, grades), presentationNdcg: ndcg(presented, grades), incumbentNdcg: ndcg(incumbent, grades),
    randomMeanNdcg: mean(Array.from({ length: shuffles }, (_, i) => ndcg(shuffle(fixture, (seed + i) >>> 0), grades)).filter((x): x is number => x !== null)),
    randomShuffles: shuffles, nullShortlist: Object.values(grades).every(g => g === 0) };
}
export interface ProbabilityRow {
  workspaceId: string; groupId: string; itemId: string; p: number; y: 0 | 1;
  primitive: "noul" | "choice" | "score"; model: string; questionHash: string;
  split: "development" | "calibration" | "validation" | "heldout"; adjudicated: boolean;
}
export function reliability(rows: readonly ProbabilityRow[], seed: number, bins = 10, alpha = .05, simulations = 1000) {
  integer(bins, "reliability bins", 2, 100); integer(simulations, "noise simulations", 100, 100000);
  rows.forEach(r => { probability(r.p, "reliability p"); check(r.y === 0 || r.y === 1, "reliability: binary gold required"); });
  const groups = Array.from({ length: bins }, (_, i) => rows.filter(r => Math.min(bins - 1, Math.floor(r.p * bins)) === i));
  const eceOf = (ys: number[][]) => groups.reduce((sum, bucket, i) => sum + (bucket.length ? bucket.length / rows.length * Math.abs(mean(bucket.map(r => r.p))! - mean(ys[i]!)!) : 0), 0);
  const random = rng(seed), noise: number[] = [];
  if (rows.length) for (let iteration = 0; iteration < simulations; iteration++)
    noise.push(eceOf(groups.map(bucket => bucket.map(r => random() < r.p ? 1 : 0))));
  return { n: rows.length, groups: new Set(rows.map(r => r.groupId)).size,
    positiveRate: mean(rows.map(r => r.y)),
    brier: mean(rows.map(r => (r.p - r.y) ** 2)),
    logLoss: mean(rows.map(r => -Math.log(Math.max(1e-15, r.y ? r.p : 1 - r.p)))),
    ece: rows.length ? eceOf(groups.map(bucket => bucket.map(r => r.y))) : null,
    noiseFloor: { meanEce: mean(noise), upper: quantile(noise, 1 - alpha), simulations,
      assumption: "Independent Bernoulli labels conditional on each p. Diagnostic floor only; clustered or noisy labels can raise it." },
    bins: groups.map((bucket, index) => {
      const byGroup = new Map<string, number[]>();
      bucket.forEach(r => { const values = byGroup.get(r.groupId) ?? []; values.push(r.y - r.p); byGroup.set(r.groupId, values); });
      const bias = mean([...byGroup.values()].map(xs => mean(xs)!));
      const halfWidth = byGroup.size ? Math.min(1, Math.abs(bias!) + Math.sqrt(2 * Math.log(2 / alpha) / byGroup.size)) : null;
      return { lower: index / bins, upper: (index + 1) / bins, n: bucket.length, groups: byGroup.size,
        predicted: mean(bucket.map(r => r.p)), observed: mean(bucket.map(r => r.y)),
        groupResidualBias: bias, calibrationHalfWidth: halfWidth, underpowered: byGroup.size < 30 };
    }),
    intervalAssumption: "Hoeffding bound on equal-weight independent leakage-group residuals in [-1,1]; not a guarantee under shift." };
}
export function riskCoverage(rows: readonly { groupId: string; p: number; y: 0 | 1; incumbent: boolean; halfWidth: number }[], threshold: number, fpCost: number, fnCost: number, alpha = .05) {
  probability(threshold, "operating threshold");
  const accepted = rows.filter(r => r.p - r.halfWidth >= threshold || r.p + r.halfWidth < threshold);
  // Only positive findings can be added. Abstention and negative predictions leave the incumbent untouched.
  const acted = rows.map(r => ({ ...r, positive: r.incumbent || r.p - r.halfWidth >= threshold }));
  const bad = new Set(acted.filter(r => r.positive && !r.incumbent && !r.y).map(r => r.groupId));
  const added = new Set(acted.filter(r => r.positive && !r.incumbent).map(r => r.groupId));
  const cost = (positive: boolean, y: number) => positive && !y ? fpCost : !positive && y ? fnCost : 0;
  return { threshold, n: rows.length, coverage: rows.length ? accepted.length / rows.length : null,
    selectiveRisk: accepted.length ? accepted.filter(r => Number(r.p >= threshold) !== r.y).length / accepted.length : null,
    addedGroups: added.size, falsePositiveGroups: bad.size, addedRiskUpper: binomialUpper(bad.size, added.size, alpha),
    incumbentCost: mean(rows.map(r => cost(r.incumbent, r.y))), candidateCost: mean(acted.map(r => cost(r.positive, r.y))),
    gainRows: acted.map(r => ({ groupId: r.groupId, value: cost(r.incumbent, r.y) - cost(r.positive, r.y) })),
    authority: "annotation only; negatives and abstentions fall back to incumbent" };
}
