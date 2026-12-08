import { describe, expect, it } from "vitest";
import { measureTokenMicroBench } from "../../src/micro/token.js";
import { measureLatencyMicroBench } from "../../src/micro/latency.js";
import { measureL1MicroBench, measureL1WiringMicroBench } from "../../src/micro/l1.js";
import { computeSystemEval } from "../../src/system-eval/score.js";

const CALIBRATION_TIMEOUT_MS = 60_000;

/**
 * Phase-0 calibration + guards for the SystemEval micro-benches.
 * Dumps the real token/latency numbers (used to freeze the spec baselines) and
 * pins determinism + the must-survive floor.
 */
describe("SystemEval micro-bench calibration", () => {
  it("token micro-bench is deterministic and survives the must-include floor", () => {
    const a = measureTokenMicroBench();
    const b = measureTokenMicroBench();

    // eslint-disable-next-line no-console
    console.log(
      "TOKEN_MICRO " +
        JSON.stringify({
          meanTokens: Math.round(a.meanTokens),
          medianTokens: Math.round(a.medianTokens),
          p90Tokens: Math.round(a.p90Tokens),
          maxTokens: a.maxTokens,
          meanKtok: Number(a.meanKtok.toFixed(3)),
          medianKtok: Number(a.medianKtok.toFixed(3)),
          perTask: a.perTask.map((t) => ({
            id: t.id,
            tokens: t.bodyTokens,
            retrieval: t.retrievalItemCount,
            contract: t.contractPresent,
            survived: t.survived
          }))
        })
    );

    // Determinism: byte-identical token counts across independent runs.
    expect(a.perTask.map((t) => t.bodyTokens)).toEqual(b.perTask.map((t) => t.bodyTokens));

    // Must-survive floor: no essential context dropped on any task.
    const violations = a.perTask.flatMap((t) => t.violations);
    expect(violations).toEqual([]);
    expect(a.allSurvived).toBe(true);

    expect(a.meanTokens).toBeGreaterThan(0);
    expect(a.meanTokens).toBeLessThan(2_100);
    expect(a.taskCount).toBeGreaterThanOrEqual(10);
  }, CALIBRATION_TIMEOUT_MS);

  it("scores tokens from the bench-owned body (un-gameable) with byte + diagnostics cross-checks", () => {
    const r = measureTokenMicroBench();
    for (const t of r.perTask) {
      // The scored count is computed in-bench from the serialized body; today it
      // agrees with core's self-reported diagnostics (divergence would flag tampering).
      if (t.diagnosticsTokens !== null) expect(t.bodyTokens).toBe(t.diagnosticsTokens);
      // Multiplier-immune byte count tracks tokens (a real shrink reduces both).
      expect(t.bodyBytes).toBeGreaterThan(t.bodyTokens);
    }
    expect(r.meanBytes).toBeGreaterThan(r.meanTokens);
  });

  it("latency micro-bench produces a sane p50/p95", () => {
    const r = measureLatencyMicroBench({ iterations: 120, warmup: 30 });
    // eslint-disable-next-line no-console
    console.log(
      "LATENCY_MICRO " +
        JSON.stringify({
          p50Ms: Number(r.p50Ms.toFixed(4)),
          p95Ms: Number(r.p95Ms.toFixed(4)),
          p99Ms: Number(r.p99Ms.toFixed(4)),
          meanMs: Number(r.meanMs.toFixed(4)),
          minMs: Number(r.minMs.toFixed(4)),
          maxMs: Number(r.maxMs.toFixed(4))
        })
    );
    expect(r.p50Ms).toBeGreaterThan(0);
    expect(r.p95Ms).toBeGreaterThanOrEqual(r.p50Ms);
    expect(r.iterations).toBe(120);
  }, CALIBRATION_TIMEOUT_MS);

  it("L1 wiring still collects decision traces deterministically from frame builds", () => {
    const a = measureL1WiringMicroBench();
    const b = measureL1WiringMicroBench();

    expect(JSON.stringify(a.metrics)).toEqual(JSON.stringify(b.metrics));
    expect(a.traceCount).toBeGreaterThan(0);
    expect(a.byKind["retrieval.rank"]).toBeGreaterThan(0);
    expect(a.byKind["hints.skills"]).toBeGreaterThan(0);
    expect(a.byKind["frame.compile"]).toBeGreaterThan(0);
    expect(a.metrics.laterFetchedRate).toBeUndefined();
    expect(a.metrics.recallOfRegretRate).toBeUndefined();
  });

  it("L1 rich replay fixture gives hint/usefulness floors real signal", () => {
    const a = measureL1MicroBench();
    const b = measureL1MicroBench();

    // eslint-disable-next-line no-console
    console.log(
      "L1_RICH " +
        JSON.stringify({
          traceCount: a.traceCount,
          byKind: a.byKind,
          rankObservations: a.rankCandidateObservations,
          selectedObservations: a.selectedItemObservations,
          rates: {
            laterFetched: a.metrics.laterFetchedRate,
            neverUsed: a.metrics.neverUsedRate,
            hintHit: a.metrics.hintHitRate,
            badHint: a.metrics.badHintRate,
            recallOfRegret: a.metrics.recallOfRegretRate
          },
          signalCoverage: a.metrics.signalCoverage
        })
    );

    expect(JSON.stringify(a.metrics)).toEqual(JSON.stringify(b.metrics));
    expect(a.metrics.neverUsedRate).toBe(0);
    expect(a.metrics.hintHitRate).toBe(1);
    expect(a.metrics.badHintRate).toBe(0);
    expect(a.metrics.recallOfRegretRate).toBeUndefined();
    expect(a.metrics.signalCoverage.usageSignals).toBeGreaterThan(0);
    expect(a.metrics.signalCoverage.skillSignals).toBeGreaterThan(0);
  });

  it("scorer returns ~0 at baseline and rewards improvement on a present axis", () => {
    // Only the warm-hook axis present, at baseline → progress 0 → score 0.
    const atBaseline = computeSystemEval({ cli_hook_warm_p50: 239 });
    expect(atBaseline.presentAxisCount).toBe(1);
    expect(Math.abs(atBaseline.score)).toBeLessThan(1e-9);

    // Improve it halfway to utopia (239 → ~149.5, utopia 60) → progress ~0.5.
    const improved = computeSystemEval({ cli_hook_warm_p50: 149.5 });
    expect(improved.score).toBeGreaterThan(0.4);
    expect(improved.worstAxisKey).toBe("cli_hook_warm_p50");

    // A regression below baseline tanks the score (worst-axis guard).
    const regressed = computeSystemEval({ cli_hook_warm_p50: 300 });
    expect(regressed.score).toBeLessThan(0);

    // Floor enforcement: success below +8 fails; at/above holds.
    expect(computeSystemEval({ l2_delta_success_pp: 5 }).floorsOk).toBe(false);
    expect(computeSystemEval({ l2_delta_success_pp: 9 }).floorsOk).toBe(true);
    // A missing floor is reported, not failed.
    expect(computeSystemEval({ cli_hook_warm_p50: 239 }).floorsOk).toBe(true);
  });
});
