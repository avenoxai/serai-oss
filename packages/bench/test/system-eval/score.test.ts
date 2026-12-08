import { describe, expect, it } from "vitest";
import { computeSystemEval } from "../../src/system-eval/score.js";
import type { SystemEvalSpec } from "../../src/system-eval/spec.js";

/**
 * Unit tests for the SystemEval composite scorer over a small synthetic spec
 * (so the math is checkable by hand, independent of the frozen production spec).
 */
const TEST_SPEC: SystemEvalSpec = {
  version: "test.v1",
  rho: 0.05,
  noiseBand: 0.01,
  exchangeNote: "test",
  axes: [
    { key: "min_a", label: "min a", type: "minimize", baseline: 100, utopia: 0, weight: 0.6, harness: "t" },
    { key: "max_b", label: "max b", type: "maximize", baseline: 10, utopia: 110, weight: 0.4, harness: "t" },
    { key: "pend_c", label: "pending c", type: "minimize", baseline: 50, utopia: 0, weight: 0.2, harness: "t", pending: true }
  ],
  floors: [
    { key: "floor_at_least", label: "≥5", direction: "atLeast", threshold: 5, harness: "t" },
    { key: "floor_at_most", label: "≤2", direction: "atMost", threshold: 2, harness: "t" },
    { key: "floor_bool", label: "truthy", direction: "boolean", threshold: 1, harness: "t" },
    { key: "floor_pending", label: "pending", direction: "atLeast", threshold: 1, harness: "t", pending: true }
  ]
};

describe("computeSystemEval — axis progress", () => {
  it("scores 0 at baseline on every present axis", () => {
    const r = computeSystemEval({ min_a: 100, max_b: 10 }, TEST_SPEC);
    expect(r.presentAxisCount).toBe(2);
    expect(Math.abs(r.score)).toBeLessThan(1e-9);
    expect(r.axes.find((a) => a.key === "min_a")?.progress).toBeCloseTo(0, 9);
    expect(r.axes.find((a) => a.key === "max_b")?.progress).toBeCloseTo(0, 9);
  });

  it("computes minimize progress as (B−v)/(B−I)", () => {
    // min_a 100 → 40 ; progress = (100-40)/(100-0) = 0.6
    const r = computeSystemEval({ min_a: 40 }, TEST_SPEC);
    expect(r.axes.find((a) => a.key === "min_a")?.progress).toBeCloseTo(0.6, 9);
    // single present axis → min term = 0.6, augmentation ρ·1·0.6 → score 0.6+0.03
    expect(r.score).toBeCloseTo(0.6 + 0.05 * 0.6, 9);
  });

  it("computes maximize progress as (v−B)/(I−B)", () => {
    // max_b 10 → 60 ; progress = (60-10)/(110-10) = 0.5
    const r = computeSystemEval({ max_b: 60 }, TEST_SPEC);
    expect(r.axes.find((a) => a.key === "max_b")?.progress).toBeCloseTo(0.5, 9);
  });

  it("exposes the 90%-of-impossible target T = B + 0.9·(I−B)", () => {
    const r = computeSystemEval({ min_a: 100, max_b: 10 }, TEST_SPEC);
    expect(r.axes.find((a) => a.key === "min_a")?.target).toBeCloseTo(10, 9); // 100 + 0.9(0-100)
    expect(r.axes.find((a) => a.key === "max_b")?.target).toBeCloseTo(100, 9); // 10 + 0.9(110-10)
  });

  it("tracks the worst axis (anti-Goodhart min term) and tanks on regression", () => {
    // min_a improved to 0.8 progress, max_b regressed below baseline → min picks the regression.
    const r = computeSystemEval({ min_a: 20, max_b: 0 }, TEST_SPEC);
    // max_b progress = (0-10)/100 = -0.1 → worst
    expect(r.worstAxisKey).toBe("max_b");
    expect(r.worstAxisProgress).toBeCloseTo(-0.1, 9);
    expect(r.score).toBeLessThan(0);
  });

  it("clamps per-axis progress to [-1, 1]", () => {
    // min_a way past utopia (v negative) → raw progress > 1, clamped to 1.
    const big = computeSystemEval({ min_a: -200 }, TEST_SPEC);
    expect(big.axes.find((a) => a.key === "min_a")?.progress).toBeGreaterThan(1);
    expect(big.axes.find((a) => a.key === "min_a")?.clampedProgress).toBe(1);
    expect(big.score).toBeCloseTo(1 + 0.05 * 1, 9);
    // catastrophic regression → clamped to -1.
    const bad = computeSystemEval({ min_a: 1000 }, TEST_SPEC);
    expect(bad.axes.find((a) => a.key === "min_a")?.clampedProgress).toBe(-1);
  });

  it("re-normalizes weights over present axes only", () => {
    const r = computeSystemEval({ min_a: 100, max_b: 10 }, TEST_SPEC);
    const a = r.axes.find((x) => x.key === "min_a");
    const b = r.axes.find((x) => x.key === "max_b");
    // 0.6 and 0.4 already sum to 1 here.
    expect(a?.normWeight).toBeCloseTo(0.6, 9);
    expect(b?.normWeight).toBeCloseTo(0.4, 9);
    // With only min_a present, its normWeight is 1.
    const solo = computeSystemEval({ min_a: 100 }, TEST_SPEC);
    expect(solo.axes.find((x) => x.key === "min_a")?.normWeight).toBeCloseTo(1, 9);
  });

  it("excludes pending axes from scoring and reports missing axes", () => {
    const r = computeSystemEval({ min_a: 100, max_b: 10, pend_c: 0 }, TEST_SPEC);
    expect(r.axes.find((a) => a.key === "pend_c")?.present).toBe(false);
    expect(r.presentAxisCount).toBe(2);
    // omitting max_b → reported as missing (not pending).
    const r2 = computeSystemEval({ min_a: 100 }, TEST_SPEC);
    expect(r2.missingAxes).toContain("max_b");
    expect(r2.missingAxes).not.toContain("pend_c");
  });

  it("returns score 0 with no present axes", () => {
    const r = computeSystemEval({}, TEST_SPEC);
    expect(r.presentAxisCount).toBe(0);
    expect(r.score).toBe(0);
    expect(r.worstAxisKey).toBeNull();
  });
});

describe("computeSystemEval — floors", () => {
  it("enforces atLeast / atMost / boolean directions", () => {
    expect(computeSystemEval({ floor_at_least: 5 }, TEST_SPEC).floorsOk).toBe(true);
    expect(computeSystemEval({ floor_at_least: 4.9 }, TEST_SPEC).floorsOk).toBe(false);
    expect(computeSystemEval({ floor_at_most: 2 }, TEST_SPEC).floorsOk).toBe(true);
    expect(computeSystemEval({ floor_at_most: 2.1 }, TEST_SPEC).floorsOk).toBe(false);
    expect(computeSystemEval({ floor_bool: 1 }, TEST_SPEC).floorsOk).toBe(true);
    expect(computeSystemEval({ floor_bool: 0 }, TEST_SPEC).floorsOk).toBe(false);
  });

  it("accepts boolean floors via real booleans", () => {
    expect(computeSystemEval({ floor_bool: true }, TEST_SPEC).floorsOk).toBe(true);
    expect(computeSystemEval({ floor_bool: false }, TEST_SPEC).floorsOk).toBe(false);
  });

  it("reports floor violations by key", () => {
    const r = computeSystemEval({ floor_at_least: 1, floor_at_most: 9 }, TEST_SPEC);
    expect(r.floorViolations).toEqual(["floor_at_least", "floor_at_most"]);
  });

  it.each([
    ["floor_at_least", "atLeast"],
    ["floor_at_most", "atMost"]
  ] as const)("reports explicit no-data for %s (%s) distinctly and never satisfies the floor", (key, _direction) => {
    const r = computeSystemEval({ [key]: undefined }, TEST_SPEC);
    expect(r.floors.find((floor) => floor.key === key)).toMatchObject({
      outcome: "insufficient-data",
      present: false,
      ok: false
    });
    expect(r.insufficientDataFloors).toContain(key);
    expect(r.missingFloors).not.toContain(key);
    expect(r.floorsOk).toBe(false);
    expect(r.commitReady).toBe(false);
  });

  it("treats missing floors as not-failing but reports them", () => {
    const r = computeSystemEval({ min_a: 100 }, TEST_SPEC);
    expect(r.floorsOk).toBe(true);
    expect(r.missingFloors).toEqual(["floor_at_least", "floor_at_most", "floor_bool"]);
    expect(r.missingFloors).not.toContain("floor_pending");
    expect(r.insufficientDataFloors).toEqual([]);
    expect(r.floors.find((floor) => floor.key === "floor_at_most")?.outcome).toBe("missing");
  });

  it("ignores pending floors entirely", () => {
    const r = computeSystemEval({ floor_pending: 0 }, TEST_SPEC);
    expect(r.floors.find((f) => f.key === "floor_pending")?.present).toBe(false);
    expect(r.floorsOk).toBe(true);
  });

  it("commitReady requires axes and floors held across the full non-pending gate", () => {
    // All required axes/floors present + held → commit-ready.
    expect(computeSystemEval({
      min_a: 100,
      max_b: 10,
      floor_at_least: 5,
      floor_at_most: 2,
      floor_bool: 1
    }, TEST_SPEC).commitReady).toBe(true);
    // Floor-only measurements pass floorsOk but are not a full-gate commit.
    const floorOnly = computeSystemEval({ floor_at_least: 5, floor_at_most: 2, floor_bool: 1 }, TEST_SPEC);
    expect(floorOnly.floorsOk).toBe(true);
    expect(floorOnly.missingAxes).toEqual(["min_a", "max_b"]);
    expect(floorOnly.commitReady).toBe(false);
    // A required floor OMITTED → floorsOk is true but commitReady is FALSE (cannot
    // be bypassed by simply not measuring a required floor).
    const omitted = computeSystemEval({ min_a: 100, max_b: 10, floor_at_least: 5 }, TEST_SPEC);
    expect(omitted.floorsOk).toBe(true);
    expect(omitted.commitReady).toBe(false);
    // A present-but-violated floor → not commit-ready.
    expect(computeSystemEval({ floor_at_least: 1, floor_at_most: 2, floor_bool: 1 }, TEST_SPEC).commitReady).toBe(false);
  });
});

describe("computeSystemEval — production spec smoke", () => {
  it("scores the frozen baseline (all push axes at baseline) at ~0 with floors held", () => {
    // Use the real default spec via no-spec call with a baseline measurement.
    const r = computeSystemEval({
      token_micro_mean: 2670.4,
      token_micro_median: 2822.5,
      l2_ktok_uncached: 20.71,
      l2_u: -11.78,
      web_first_load_js_kb: 841,
      web_lcp_p50: 72,
      web_ttfb_p50: 15,
      latency_micro_p50: 28,
      cli_cold_start_p50: 1200,
      cli_hook_warm_p50: 239,
      cli_hook_hotpath_p50: 2.64,
      latency_bundle_frame_avg: 40.9,
      l2_delta_success_pp: 8.93,
      l0_composite: 1,
      token_micro_survived: 1,
      l1_never_used_rate: 0,
      l1_hint_hit_rate: 1,
      l1_bad_hint_rate: 0
    });
    expect(Math.abs(r.score)).toBeLessThan(1e-9);
    expect(r.floorsOk).toBe(true);
    expect(r.commitReady).toBe(true);
  });
});
