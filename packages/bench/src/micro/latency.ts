import {
  buildContextBundle,
  buildContextFrameFromBundle,
  clearRetrievalCache,
  type ContextFrameInclude,
  type HubDataset
} from "@serai/core";
import { microDataset, type MicroFrameInput } from "./tasks.js";
import { MICRO_FROZEN_NOW, withFrozenClock } from "./clock.js";

/**
 * SystemEval LATENCY micro-bench — a fast proxy for the hub's internal
 * `context.bundle-frame` hot path (the CLI's standard latency scenario:
 * `buildContextBundle` + `buildContextFrameFromBundle`, full include, boot,
 * maxFrameTokens 4000). Measures the WARM repeated-build path (retrieval cache
 * populated by a warmup) — the realistic in-session cost.
 *
 * Timing is inherently non-deterministic, so this is a MEASUREMENT tool: its
 * baseline is recorded (not pinned in a unit test). `bench-latency-run` remains
 * the periodic truth gate.
 *
 * FROZEN harness — out of any optimization lane's edit scope.
 */

const LATENCY_INPUT: MicroFrameInput = {
  workspaceId: "ws_demo",
  projectId: "proj_serai",
  actorId: "agent_codex",
  surface: "codex",
  framePurpose: "boot",
  task: "Build the standard boot context frame for the latency hot path.",
  include: ["tools", "memories", "facts", "skills", "receipts", "goals"] as ContextFrameInclude[],
  maxFrameTokens: 4000
};

export interface LatencyMicroBenchResult {
  scenario: "context.bundle-frame";
  iterations: number;
  warmup: number;
  p50Ms: number;
  p95Ms: number;
  p99Ms: number;
  minMs: number;
  maxMs: number;
  meanMs: number;
}

function percentile(sortedAsc: number[], p: number): number {
  if (sortedAsc.length === 0) return 0;
  if (sortedAsc.length === 1) return sortedAsc[0]!;
  const idx = (p / 100) * (sortedAsc.length - 1);
  const lo = Math.floor(idx);
  const hi = Math.ceil(idx);
  const frac = idx - lo;
  return sortedAsc[lo]! * (1 - frac) + sortedAsc[hi]! * frac;
}

function buildOnce(dataset: HubDataset): void {
  const bundle = buildContextBundle(dataset, LATENCY_INPUT);
  buildContextFrameFromBundle(bundle, LATENCY_INPUT);
}

export interface LatencyMicroBenchOptions {
  iterations?: number;
  warmup?: number;
  dataset?: HubDataset;
}

/**
 * Time the `context.bundle-frame` hot path. Default 1000 timed iterations after
 * 100 warmup builds — completes in well under a second.
 */
export function measureLatencyMicroBench(options: LatencyMicroBenchOptions = {}): LatencyMicroBenchResult {
  const iterations = options.iterations ?? 1000;
  const warmup = options.warmup ?? 100;
  const dataset = options.dataset ?? microDataset();
  const perf = globalThis.performance;

  return withFrozenClock(MICRO_FROZEN_NOW, () => {
    // Warm: populate retrieval cache + let the JIT settle (mirrors a live session
    // where the bundle is rebuilt repeatedly against a warm cache).
    clearRetrievalCache();
    for (let i = 0; i < warmup; i += 1) buildOnce(dataset);

    const samples: number[] = new Array(iterations);
    for (let i = 0; i < iterations; i += 1) {
      const start = perf.now();
      buildOnce(dataset);
      samples[i] = perf.now() - start;
    }

    const sorted = [...samples].sort((a, b) => a - b);
    const total = samples.reduce((sum, s) => sum + s, 0);
    return {
      scenario: "context.bundle-frame",
      iterations,
      warmup,
      p50Ms: percentile(sorted, 50),
      p95Ms: percentile(sorted, 95),
      p99Ms: percentile(sorted, 99),
      minMs: sorted[0] ?? 0,
      maxMs: sorted[sorted.length - 1] ?? 0,
      meanMs: samples.length ? total / samples.length : 0
    };
  });
}
