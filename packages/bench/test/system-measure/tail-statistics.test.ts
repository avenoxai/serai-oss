import { describe, expect, it } from "vitest";
import { compareTailSeries, summarizeTail, TAIL_INFERENCE } from "../../src/system-measure/tail-statistics.js";

describe("cold/tail inference", () => {
  it("detects the slowest-tenth fixture at the shipped default and minimum, but rejects 192 waves", () => {
    const compare = (samples: number) => {
      const baseline = Array.from({ length: samples }, (_, index) => index % 10 === 0 ? 12 : 10);
      return compareTailSeries(baseline, baseline.map(value => value === 12 ? 40 : value));
    };
    expect(TAIL_INFERENCE.minimumSamples).toBe(256);
    expect(compare(256).verdict).toBe("REGRESSED");
    expect(compare(192).verdict).toBe("INSUFFICIENT");
    expect(summarizeTail(Array(256).fill(1)).undetectableTailShare).toBeLessThan(0.1);
  });
  it("detects a slowdown confined to the slowest tenth while the median stays fixed", () => {
    const baseline = Array.from({ length: 512 }, (_, index) => index % 10 === 0 ? 12 : 10);
    const candidate = baseline.map(value => value === 12 ? 40 : value);
    const comparison = compareTailSeries(baseline, candidate);
    expect(comparison.before.p50Ms).toBe(10);
    expect(comparison.after.p50Ms).toBe(10);
    expect(comparison.verdict).toBe("REGRESSED");
    expect(comparison.after.p95Interval.lowerMs!).toBeGreaterThan(comparison.before.p95Interval.upperMs! + comparison.practicalEffectMs!);
  });

  it("does not turn bounded scheduling jitter or rare outliers into a functional timing gate", () => {
    for (let seed = 1; seed <= 100; seed++) {
      let state = seed;
      const scheduling = () => {
        state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
        return 10 + (state % 1000) / 1000;
      };
      const baseline = Array.from({ length: 256 }, scheduling);
      const candidate = Array.from({ length: 256 }, scheduling);
      // One scheduler stall does not establish a shift in the population's p95.
      candidate[seed % candidate.length] = 100;
      expect(compareTailSeries(baseline, candidate).verdict).toBe("NO_SIGNAL");
    }
  });

  it("keeps descriptive p99 separate from p95 inference", () => {
    const baseline = Array<number>(512).fill(10);
    const candidate = baseline.map((value, index) => index < 8 ? 100 : value);
    const comparison = compareTailSeries(baseline, candidate);
    expect(comparison.after.p99Ms).toBe(100);
    expect(comparison.after.p95Ms).toBe(10);
    expect(comparison.verdict).toBe("NO_SIGNAL");
  });

  it("retains insufficient samples and unbounded intervals without substituting zero", () => {
    expect(summarizeTail([])).toMatchObject({ samples: 0, p95Ms: null, sufficient: false,
      p95Interval: { lowerMs: null, upperMs: null } });
    expect(summarizeTail(Array<number>(20).fill(10))).toMatchObject({ sufficient: false, p95Interval: { upperMs: null } });
    expect(compareTailSeries(Array<number>(20).fill(10), Array<number>(20).fill(100)).verdict).toBe("INSUFFICIENT");
    expect(summarizeTail(Array<number>(256).fill(10)).sufficient).toBe(true);
  });

  it("uses binomial order-statistic coverage with familywise error allocation", () => {
    const n = 256;
    const familySize = 4;
    const summary = summarizeTail(Array.from({ length: n }, (_, index) => index), familySize);
    // Independent reference calculation using log-factorials, not the collector's
    // mode-scaled recurrence. Bound event probabilities directly, not sampled clocks.
    const logFactorial = (value: number) => Array.from({ length: value }, (_, index) => Math.log(index + 1)).reduce((a, b) => a + b, 0);
    const pmf = (k: number) => Math.exp(logFactorial(n) - logFactorial(k) - logFactorial(n - k) +
      k * Math.log(0.95) + (n - k) * Math.log(0.05));
    const mass = Array.from({ length: n + 1 }, (_, index) => pmf(index));
    const lowerError = mass.slice(0, summary.p95Interval.lowerRank).reduce((a, b) => a + b, 0);
    const upperError = mass.slice(summary.p95Interval.upperRank).reduce((a, b) => a + b, 0);
    expect(lowerError + upperError).toBeLessThanOrEqual(TAIL_INFERENCE.familyError / (2 * familySize));
    expect(lowerError + mass[summary.p95Interval.lowerRank]!).toBeGreaterThan(TAIL_INFERENCE.familyError / (4 * familySize));
    expect(upperError + mass[summary.p95Interval.upperRank - 1]!).toBeGreaterThan(TAIL_INFERENCE.familyError / (4 * familySize));
    const one = summarizeTail(Array.from({ length: n }, (_, index) => index), 1);
    expect(summary.p95Interval.lowerRank).toBeLessThanOrEqual(one.p95Interval.lowerRank);
    expect(summary.p95Interval.upperRank).toBeGreaterThanOrEqual(one.p95Interval.upperRank);
  });

  it("requires a practical effect even when constant samples have disjoint intervals", () => {
    const baseline = Array<number>(256).fill(10);
    expect(compareTailSeries(baseline, Array<number>(256).fill(12)).verdict).toBe("NO_SIGNAL");
    expect(compareTailSeries(baseline, Array<number>(256).fill(13)).verdict).toBe("REGRESSED");
    expect(compareTailSeries(Array<number>(256).fill(0.1), Array<number>(256).fill(0.9)).verdict).toBe("NO_SIGNAL");
  });

  it("rejects non-finite, negative, unbounded or malformed inputs", () => {
    for (const value of [-1, Number.NaN, Number.POSITIVE_INFINITY]) expect(() => summarizeTail([value])).toThrow();
    for (const familySize of [0, 1.5, 1001]) expect(() => summarizeTail([1], familySize)).toThrow();
    expect(() => summarizeTail(Array<number>(4097).fill(1))).toThrow();
  });
});
