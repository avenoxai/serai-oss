import { describe, expect, it } from "vitest";
import {
  BENCH_DEFAULT_MIN_SCORE,
  BENCH_HINT_FBETA,
  BENCH_PROXY_WEIGHTS,
  BENCH_STABILITY_VOLATILE_PATHS
} from "../src/types.js";
import { L2_PROMOTION_RULE, L2_U_WEIGHTS } from "../src/l2/types.js";

/**
 * ADR §3 / §10: the benchmark's own metric constants are NOT optimizer-mutable, and
 * changing a scorer weight, the U exchange rate, a floor, or the promotion rule is an
 * ADR-level event with a version bump — not a silent edit. These pins make a silent
 * change fail CI loudly; updating them must be a deliberate, reviewed act.
 */
describe("metric immutability — no silent metric edits", () => {
  it("pins the L0 proxy weight vector", () => {
    expect(BENCH_PROXY_WEIGHTS).toEqual({
      mustInclude: 0.3,
      mustNotInclude: 0.0,
      ndcg: 0.25,
      skillHints: 0.2,
      toolHints: 0.1,
      tokenBudget: 0.1,
      stability: 0.05
    });
  });

  it("pins the precision-weighted hint Fβ and the default min composite", () => {
    expect(BENCH_HINT_FBETA).toBe(0.5);
    expect(BENCH_DEFAULT_MIN_SCORE).toBe(0.7);
  });

  it("pins the byte-stability volatile-path allowlist", () => {
    expect(BENCH_STABILITY_VOLATILE_PATHS).toEqual([
      "state.asOf",
      "contextRenderId",
      "retrieval.receiptId",
      "diagnostics.timings"
    ]);
  });

  it("pins the U objective exchange rate (1pp ≈ 1K uncached, 10× cached discount)", () => {
    expect(L2_U_WEIGHTS).toEqual({ uncachedKtok: 1.0, cachedKtok: 0.1 });
  });

  it("pins the L2 promotion rule", () => {
    expect(L2_PROMOTION_RULE).toEqual({ minUPoint: 0, minULo90: -0.5, minDeltaSuccessPp: -0.5 });
  });
});
