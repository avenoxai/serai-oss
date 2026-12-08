import { describe, expect, it } from "vitest";
import { SYSTEM_EVAL_SPEC } from "../../src/system-eval/spec.js";

/**
 * The SystemEval spec is the SACROSANCT REWARD for the overnight optimization
 * run. Per Karpathy's auto-research rule the eval is frozen and unreachable by
 * the optimizing agent. These pins make any change to a baseline / utopia /
 * weight / floor fail CI loudly — updating them must be a deliberate, reviewed
 * act (e.g. a Phase-0 baseline fill), never a silent edit by an optimization lane.
 */
describe("SystemEval spec immutability — no silent reward edits", () => {
  it("pins the composite parameters", () => {
    expect(SYSTEM_EVAL_SPEC.version).toBe("system-eval.v1");
    expect(SYSTEM_EVAL_SPEC.rho).toBe(0.05);
    expect(SYSTEM_EVAL_SPEC.noiseBand).toBe(0.01);
  });

  it("pins every push axis (key, type, baseline, utopia, weight, pending)", () => {
    const axes = SYSTEM_EVAL_SPEC.axes.map((a) => [a.key, a.type, a.baseline, a.utopia, a.weight, a.pending ?? false]);
    expect(axes).toEqual([
      ["token_micro_mean", "minimize", 2670.4, 900, 0.26, false],
      ["token_micro_median", "minimize", 2822.5, 800, 0.1, false],
      ["l2_ktok_uncached", "minimize", 20.71, 1.2, 0.14, false],
      ["l2_u", "maximize", -11.78, 9, 0.14, false],
      ["web_first_load_js_kb", "minimize", 841, 300, 0.13, false],
      ["web_lcp_p50", "minimize", 72, 50, 0.05, false],
      ["web_ttfb_p50", "minimize", 15, 8, 0.03, false],
      ["latency_micro_p50", "minimize", 28, 8, 0.04, false],
      ["cli_cold_start_p50", "minimize", 1200, 300, 0.02, false],
      ["cli_hook_warm_p50", "minimize", 239, 60, 0.02, false],
      ["cli_hook_hotpath_p50", "minimize", 2.64, 0.6, 0.01, false],
      ["latency_bundle_frame_avg", "minimize", 40.9, 5, 0.01, false]
    ]);
  });

  it("pins every floor (key, direction, threshold, pending)", () => {
    const floors = SYSTEM_EVAL_SPEC.floors.map((f) => [f.key, f.direction, f.threshold, f.pending ?? false]);
    expect(floors).toEqual([
      ["l2_delta_success_pp", "atLeast", 8, false],
      ["l0_composite", "atLeast", 1, false],
      ["token_micro_survived", "boolean", 1, false],
      ["l1_never_used_rate", "atMost", 0, false],
      ["l1_hint_hit_rate", "atLeast", 1, false],
      ["l1_bad_hint_rate", "atMost", 0, false]
    ]);
  });

  it("is DEEPLY frozen — axes, floors, and their entries are immutable at runtime", () => {
    expect(Object.isFrozen(SYSTEM_EVAL_SPEC)).toBe(true);
    expect(Object.isFrozen(SYSTEM_EVAL_SPEC.axes)).toBe(true);
    expect(Object.isFrozen(SYSTEM_EVAL_SPEC.floors)).toBe(true);
    expect(Object.isFrozen(SYSTEM_EVAL_SPEC.axes[0])).toBe(true);
    expect(Object.isFrozen(SYSTEM_EVAL_SPEC.floors[0])).toBe(true);
    // A runtime mutation attempt by a sneaky lane is a no-op (throws in strict mode).
    const before = SYSTEM_EVAL_SPEC.axes[0]!.baseline;
    expect(() => {
      (SYSTEM_EVAL_SPEC.axes[0] as { baseline: number }).baseline = 99999;
    }).toThrow();
    expect(SYSTEM_EVAL_SPEC.axes[0]!.baseline).toBe(before);
  });
});
