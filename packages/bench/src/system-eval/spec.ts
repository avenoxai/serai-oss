/**
 * SystemEval — the single un-gameable fitness number for the overnight
 * optimization run. Definitions and frozen weights/baselines live here.
 *
 * THIS FILE IS THE SACROSANCT REWARD. It is OUT of every optimization lane's
 * edit scope (a lane may never edit the spec that scores it) and changing any
 * baseline/utopia/weight/floor is a deliberate, reviewed act pinned by
 * `test/system-eval/immutability.test.ts`. Per Karpathy's auto-research rule:
 * the eval is frozen and unreachable by the agent doing the optimizing.
 *
 * Composite = augmented Tchebycheff over per-axis PROGRESS-FROM-BASELINE:
 *   progress p_i = (B_i - v_i)/(B_i - I_i)   for minimize axes
 *                = (v_i - B_i)/(I_i - B_i)   for maximize axes
 *   (0 at baseline, 1 at the impossible ideal I, negative if worse than baseline)
 *   S = min_i(clamp(p_i,-1,1)) + ρ·Σ_i ŵ_i·clamp(p_i,-1,1)
 * The `min` term is the anti-Goodhart worst-axis guard (no axis can be
 * sacrificed to flatter another); the weighted-sum augmentation (ρ small) is a
 * tie-breaker that rewards total progress. S = 0 at baseline by construction.
 *
 * Value axes (task success, L0 quality, L1 recall, must-include survival) are
 * NOT push axes — they are HARD FLOORS (constraints). A candidate that breaks
 * any floor is rejected regardless of S.
 */

export type SystemEvalAxisType = "minimize" | "maximize";

export interface SystemEvalAxis {
  key: string;
  label: string;
  type: SystemEvalAxisType;
  /** Phase-0 frozen start line. */
  baseline: number;
  /** The theoretical impossible ideal `I`. Target T = B + 0.9·(I−B). */
  utopia: number;
  /** Relative attention/priority weight (re-normalized over present axes). */
  weight: number;
  harness: string;
  note?: string;
  /**
   * True while the baseline is not yet captured (e.g. web prod-build, CLI
   * cold-start). Pending axes are excluded from the composite until filled.
   */
  pending?: boolean;
}

export type SystemEvalFloorDirection = "atLeast" | "atMost" | "boolean";

export interface SystemEvalFloor {
  key: string;
  label: string;
  direction: SystemEvalFloorDirection;
  /** atLeast: v ≥ t · atMost: v ≤ t · boolean: v ≥ 1 (truthy). */
  threshold: number;
  harness: string;
  note?: string;
  pending?: boolean;
}

export interface SystemEvalSpec {
  version: string;
  /** Augmentation coefficient for the Tchebycheff tie-breaker term. */
  rho: number;
  /** Min composite gain over baseline to count as real movement (noise band). */
  noiseBand: number;
  axes: SystemEvalAxis[];
  floors: SystemEvalFloor[];
  exchangeNote: string;
}

/**
 * The frozen SystemEval spec. Baselines marked `pending` are filled (and frozen)
 * as Phase 0 captures land; flipping `pending → false` with a real baseline is a
 * Phase-0 act, after which the spec is frozen for the optimization loop.
 *
 * Headline axis = `l2_u` (the L2 hub-lift exchange rate). Lead push axes =
 * token cost + web latency. Inner-loop proxies (`token_micro_*`, `latency_micro_*`)
 * drive the fast loop; the L2/web/CLI truth axes gate periodically.
 */
const SYSTEM_EVAL_AXES: SystemEvalAxis[] = [
    // ── Token cost (lead) ────────────────────────────────────────────────
    {
      key: "token_micro_mean",
      label: "Token micro-bench — mean injected tokens (proxy)",
      type: "minimize",
      baseline: 2670.4,
      utopia: 900,
      weight: 0.26,
      harness: "micro/token measureTokenMicroBench",
      note: "PROXY for L2 ΔktokUncached; deterministic fast inner-loop signal (demo dataset → retrieval-budget levers don't show here; L2 is their truth gate). Captured Phase 0 2026-06-19."
    },
    {
      key: "token_micro_median",
      label: "Token micro-bench — median injected tokens (proxy)",
      type: "minimize",
      baseline: 2822.5,
      utopia: 800,
      weight: 0.1,
      harness: "micro/token measureTokenMicroBench",
      note: "Outlier-robust companion to the mean. Captured Phase 0 2026-06-19."
    },
    {
      key: "l2_ktok_uncached",
      label: "L2 ΔktokUncached (truth)",
      type: "minimize",
      baseline: 20.71,
      utopia: 1.2,
      weight: 0.14,
      harness: "bench-l2 run --live",
      note: "Periodic ground truth. Primary target ≈3.3k; stretch 2.1k."
    },
    {
      key: "l2_u",
      label: "L2 hub-lift exchange rate U (HEADLINE)",
      type: "maximize",
      baseline: -11.78,
      utopia: 9,
      weight: 0.14,
      harness: "bench-l2 run --live",
      note: "U = Δsuccess_pp − 1.0·Δktok_uncached − 0.1·Δktok_cached. Flip to positive."
    },
    // ── Web latency (lead) ───────────────────────────────────────────────
    {
      key: "web_first_load_js_kb",
      label: "Web First-Load JS — /app/layout shared bundle (KiB)",
      type: "minimize",
      baseline: 841,
      utopia: 300,
      weight: 0.13,
      harness: "apps/web check-build-budgets.mjs --json",
      note: "LEAD web axis: /app/layout is shared by every authenticated route (841 KiB, +301 over the 540 budget) — trimming it lifts all routes. Captured Phase 0 2026-06-19 prod build."
    },
    {
      key: "web_lcp_p50",
      label: "Web prod load LCP p50 (ms) — monitor",
      type: "minimize",
      baseline: 72,
      utopia: 50,
      weight: 0.05,
      harness: "bench-frontend-run --webMode build",
      note: "Prod-build page-load LCP is already near-optimal (~72ms); the dev-mode ~1120ms was a dev-server artifact. Low-headroom don't-regress monitor. Captured Phase 0 2026-06-19."
    },
    {
      key: "web_ttfb_p50",
      label: "Web prod load TTFB p50 (ms) — monitor",
      type: "minimize",
      baseline: 15,
      utopia: 8,
      weight: 0.03,
      harness: "bench-frontend-run --webMode build",
      note: "Already near-optimal in prod build (~15ms). Don't-regress monitor. Captured Phase 0 2026-06-19."
    },
    // ── CLI latency ──────────────────────────────────────────────────────
    {
      key: "latency_micro_p50",
      label: "context.bundle-frame micro p50 (ms, proxy)",
      type: "minimize",
      baseline: 28,
      utopia: 8,
      weight: 0.04,
      harness: "micro/latency measureLatencyMicroBench",
      note: "PROXY for the hub internal hot path (warm bundle-frame). Timing axis = noisy; measure only for latency-targeting experiments. Captured Phase 0 2026-06-19 (~28ms this host)."
    },
    {
      key: "cli_cold_start_p50",
      label: "CLI session-start warm-process p50 (ms)",
      type: "minimize",
      baseline: 1200,
      utopia: 300,
      weight: 0.02,
      harness: "apps/cli/scripts/bench-cold-start.mjs --json",
      note: "Full session boot via built dist (node, zero-network demo). Breakdown: ~200ms node+@serai/core barrel-import floor + ~1000ms work (hydrate + frame build + 19.8KB serialize). Noisy axis (±20%) — measure only for CLI-targeting experiments. Captured Phase 0 2026-06-19 (~1183/1218ms two reps)."
    },
    {
      key: "cli_hook_warm_p50",
      label: "CLI warm hook-process p50 (ms)",
      type: "minimize",
      baseline: 239,
      utopia: 60,
      weight: 0.02,
      harness: "bench-hook-latency.mjs"
    },
    {
      key: "cli_hook_hotpath_p50",
      label: "CLI hook hot-path p50 (ms)",
      type: "minimize",
      baseline: 2.64,
      utopia: 0.6,
      weight: 0.01,
      harness: "bench-hook-latency.mjs",
      note: "Already near floor — effectively hold."
    },
    {
      key: "latency_bundle_frame_avg",
      label: "Hub context.bundle-frame avg (ms, truth)",
      type: "minimize",
      baseline: 40.9,
      utopia: 5,
      weight: 0.01,
      harness: "bench-latency-run (demo/in-memory)"
    }
];

const SYSTEM_EVAL_FLOORS: SystemEvalFloor[] = [
    {
      key: "l2_delta_success_pp",
      label: "Task success Δpp (hold)",
      direction: "atLeast",
      threshold: 8,
      harness: "bench-l2 run --live",
      note: "Hold the +8.9pp lift; the cost cuts must not erase it."
    },
    {
      key: "l0_composite",
      label: "L0 context composite (hold = ideal)",
      direction: "atLeast",
      threshold: 1,
      harness: "bench-run"
    },
    {
      key: "token_micro_survived",
      label: "Token micro must-survive (1 = all essential context intact)",
      direction: "boolean",
      threshold: 1,
      harness: "micro/token measureTokenMicroBench"
    },
    {
      key: "l1_never_used_rate",
      label: "L1 never-used rate (rich replay floor)",
      direction: "atMost",
      threshold: 0,
      harness: "micro/l1 measureL1MicroBench (rich frozen replay)",
      note: "Enforced over the sanitized rich L1 replay fixture; the separate wiring microbench keeps the demo trace-emission guard."
    },
    {
      key: "l1_hint_hit_rate",
      label: "L1 hint-hit rate (rich replay floor)",
      direction: "atLeast",
      threshold: 1,
      harness: "micro/l1 measureL1MicroBench (rich frozen replay)",
      note: "Enforced over the sanitized rich L1 replay fixture."
    },
    {
      key: "l1_bad_hint_rate",
      label: "L1 bad-hint rate (rich replay floor)",
      direction: "atMost",
      threshold: 0,
      harness: "micro/l1 measureL1MicroBench (rich frozen replay)",
      note: "Selected hints with stale or misled usage outcomes are not allowed, even if the same hint also has helped history."
    }
];

/** Recursively freeze an object graph so the sacrosanct reward cannot be mutated
 * at runtime (Object.freeze alone is shallow — entries would stay writable). */
function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === "object" && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const key of Object.keys(value as Record<string, unknown>)) {
      deepFreeze((value as Record<string, unknown>)[key]);
    }
  }
  return value;
}

export const SYSTEM_EVAL_SPEC: SystemEvalSpec = deepFreeze({
  version: "system-eval.v1",
  rho: 0.05,
  noiseBand: 0.01,
  exchangeNote:
    "Cost axes (tokens, latency) are push targets. Value axes (success, L0, L1, must-include) are hard floors. Frozen U exchange rate: 1pp success ≈ 1k uncached tokens (L2_U_WEIGHTS). Quality never drops below baseline.",
  axes: SYSTEM_EVAL_AXES,
  floors: SYSTEM_EVAL_FLOORS
});
