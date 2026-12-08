import { readFileSync } from "node:fs";
import { collectPerfEvidence } from "./perf/collectors/index.js";
import { measureLatencyMicroBench } from "../micro/latency.js";
import { microDataset } from "../micro/tasks.js";
import { MICRO_FROZEN_NOW, withFrozenClock } from "../micro/clock.js";
import { hashMeasurementFiles } from "../measurement-identity.js";
import { captureTokenizerInterpretation } from "./tokenizer-interpretation.js";
import { mapColdStartReport, mapHookLatencyReport } from "./measurements-map.js";
import { measurementSemanticsDigestV2 } from "./history-contract.js";
import type { PathInput, StageInput } from "./attribution-types.js";

/**
 * attribution-bridge — the LIVE INPUT BOUNDARY for the delay-attribution layer.
 *
 * The attribution ENGINE (attribution.ts) is pure and well-tested; this module
 * is what feeds it REAL probe numbers instead of frozen hand-copied constants.
 * `buildLivePaths` runs the same in-process probes the harness already owns —
 * the latency micro-bench p50 and the perf collectors' `*.ms_estimate` metrics —
 * and (optionally) ingests the EXTERNAL big-path report TOTALS (cold-start warm
 * p50, hook warm p50) the same way `measure-all` ingests them. Every emitted ms
 * is tagged `source: "measured" | "estimate"` so the ledger never silently
 * presents a hand-split as a measurement.
 *
 * Honesty rules baked in:
 *   - Only timed milliseconds are `source: "measured"`. Byte/operation-count
 *     proxies retain their values but carry `source: "estimate"`.
 *   - A trim_tokenizations COUNT is carried as a NOTE, never converted to ms
 *     (a count is not a duration).
 *   - The external big-path TOTAL is `measured` (it's a real p50); the sub-stage
 *     SPLIT is `estimate` (the decomposition is not independently measured), and
 *     every fabricated sub-row is visibly marked.
 *   - A missing or garbled report omits its path; the bridge NEVER throws on it.
 *
 * Injectable for tests (mirrors measure-all.ts's deps pattern): pass synthetic
 * `perf` / `latency` / `readJson` to make the output fully deterministic.
 */

export interface BuildLivePathsOptions {
  /** Repo root the perf collectors read fixtures/source from. */
  root: string;
  /** Path to a bench-cold-start report (warm p50 → session-start total). */
  coldStartPath?: string;
  /** Path to a bench-hook-latency report (warm p50 → hook-warm total). */
  hookLatencyPath?: string;
}

export interface BuildLivePathsDeps {
  /** Perf evidence collector — defaults to the real collectPerfEvidence(root). */
  perf?: (root: string) => ReturnType<typeof collectPerfEvidence>;
  /** Latency micro-bench — defaults to the real measureLatencyMicroBench(). */
  latency?: () => { p50Ms: number };
  /** JSON reader for external report files — defaults to fs readFileSync+parse. */
  readJson?: (path: string) => unknown;
}

/** Which live inputs actually contributed to the produced paths. */
export interface BuildLivePathsSources {
  /** Perf-derived estimates contributed at least one stage. */
  perf: boolean;
  /** A finite measured latency contributed a stage. */
  latency: boolean;
  /** A cold-start report supplied a measured session-start total. */
  coldStart: boolean;
  /** A hook-latency report supplied a measured hook-warm total. */
  hookLatency: boolean;
}

export interface BuildLivePathsResult {
  paths: PathInput[];
  sources: BuildLivePathsSources;
}

/** Reviewed input recipe; changing an estimator or fixture makes a named history break. */
const ATTRIBUTION_WORKLOAD_FILES = Object.freeze([
  "packages/core/src/tokenizer.ts",
  "packages/bench/src/micro/tasks.ts",
  "packages/bench/src/micro/latency.ts",
  "packages/bench/src/micro/clock.ts",
  "packages/bench/src/system-eval/attribution-bridge.ts",
  "packages/bench/src/system-eval/tokenizer-interpretation.ts",
  "packages/bench/src/system-eval/perf/microbenches.ts",
  "packages/bench/src/system-eval/perf/collectors/context.ts",
  "packages/bench/src/system-eval/perf/collectors/local-io.ts"
]);

export const ATTRIBUTION_LIVE_SOURCE_CONTRACTS: Readonly<Record<string, string>> = Object.freeze({
  latency: "context.bundle-frame/warm-p50/linear-interpolation/1000-samples/100-warmup.v1",
  context: "source-bytes-div-50000-ms-estimate.v1",
  localIo: "operation-count-div-1000-ms-estimate.v1"
});

/** Hash deterministic fixture/harness inputs without executing an additional measurement. */
export function captureAttributionWorkloadDigest(root: string): { digest: string | null; errors: string[] } {
  const files = hashMeasurementFiles(root, ATTRIBUTION_WORKLOAD_FILES);
  if (!files.digest) return files;
  try {
    return {
      digest: measurementSemanticsDigestV2({
        recipe: "serai.attribution-workload.v2",
        files: files.digest,
        microFixture: withFrozenClock(MICRO_FROZEN_NOW, () => microDataset()),
        tokenizer: captureTokenizerInterpretation()
      }),
      errors: []
    };
  } catch {
    return { digest: null, errors: ["Attribution workload identity unavailable"] };
  }
}

function defaultReadJson(path: string): unknown {
  return JSON.parse(readFileSync(path, "utf8")) as unknown;
}

/** Coerce to a finite, non-negative number, else undefined. */
function finiteMs(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value) && value >= 0) return value;
  return undefined;
}

/**
 * Proportional split helper: distribute `total` across `weights` (summing the
 * weights), returning ms per slot. Pure. When the weights sum to ~0 it splits
 * evenly so we never divide by zero or drop the total.
 */
function splitProportional(total: number, weights: number[]): number[] {
  const sum = weights.reduce((a, b) => a + b, 0);
  if (!(sum > 0)) {
    const even = weights.length > 0 ? total / weights.length : 0;
    return weights.map(() => even);
  }
  return weights.map((w) => (w / sum) * total);
}

/**
 * Build in-process paths from the timed latency p50 and the perf collectors'
 * byte/operation-count estimates. Missing values stay absent, including latency.
 */
function buildInProcessPaths(
  perfMetrics: Record<string, number>,
  latencyP50Ms: number | undefined
): PathInput[] {
  const paths: PathInput[] = [];

  // ── bundle-frame: the context.bundle-frame hot path ──────────────────────
  const compileMs = finiteMs(perfMetrics["context.compile.ms_estimate"]);
  const trimCount = finiteMs(perfMetrics["context.frame.trim_tokenizations"]);
  const bundleStages: StageInput[] = latencyP50Ms === undefined ? [] : [
    {
      stage: "context.bundle-frame build",
      cause: "context.bundle-frame build",
      ms: latencyP50Ms,
      source: "measured",
      // A COUNT is not a duration — carry trim tokenizations as a NOTE only.
      ...(trimCount !== undefined ? { note: `${trimCount} trim tokenization pass(es)` } : {})
    }
  ];
  if (compileMs !== undefined) {
    bundleStages.push({
      stage: "frame compile serialize",
      cause: "frame compile serialize",
      ms: compileMs,
      source: "estimate",
      note: "source bytes / 50,000; not timed milliseconds"
    });
  }
  if (bundleStages.length > 0) paths.push({ path: "bundle-frame", stages: bundleStages });

  // ── local-io: the cheap local IO microbench ms_estimates ─────────────────
  const localStages: StageInput[] = [];
  const frameCacheMs = finiteMs(perfMetrics["local_io.frame_cache.ms_estimate"]);
  const outboxMs = finiteMs(perfMetrics["local_io.outbox.ms_estimate"]);
  const refreshMs = finiteMs(perfMetrics["local_io.refresh_structure.ms_estimate"]);
  if (frameCacheMs !== undefined) {
    localStages.push({ stage: "frame cache", cause: "frame cache write", ms: frameCacheMs, source: "estimate", note: "operation count / 1,000; not timed milliseconds" });
  }
  if (outboxMs !== undefined) {
    localStages.push({ stage: "outbox", cause: "outbox append", ms: outboxMs, source: "estimate", note: "operation count / 1,000; not timed milliseconds" });
  }
  if (refreshMs !== undefined) {
    localStages.push({ stage: "refresh structure", cause: "refresh structure", ms: refreshMs, source: "estimate", note: "operation count / 1,000; not timed milliseconds" });
  }
  if (localStages.length > 0) paths.push({ path: "local-io", stages: localStages });

  return paths;
}

/**
 * Decompose a measured session-start warm p50 TOTAL into named sub-stages. The
 * TOTAL is measured; the SPLIT is an estimate (proportional, not independently
 * timed). SessionStart now compiles the delivered frame once and reuses bundle
 * hashes for hook metadata, so the estimate carries a single frame compile stage.
 */
function coldStartNodeCoreImportP50(report: unknown): number | undefined {
  if (!report || typeof report !== "object" || Array.isArray(report)) return undefined;
  const breakdown = (report as { breakdown?: unknown }).breakdown;
  if (!breakdown || typeof breakdown !== "object" || Array.isArray(breakdown)) return undefined;
  return finiteMs((breakdown as { nodeCoreImportP50Ms?: unknown }).nodeCoreImportP50Ms);
}

function decomposeSessionStart(totalMs: number, report?: unknown): PathInput {
  const measuredImportMs = coldStartNodeCoreImportP50(report);
  // Weights grounded in the harness's known shape: node+core import floor,
  // hydrate reads, one delivered frame compile, and output serialization.
  const weightedLabels: Array<{ stage: string; cause: string; weight: number; note?: string }> = [
    { stage: "hydrate reads", cause: "hydrate reads", weight: 520 },
    { stage: "session-start frame compile", cause: "frame compile", weight: 210 },
    { stage: "serialize frame", cause: "serialize NKB", weight: 60 }
  ];
  if (measuredImportMs === undefined || measuredImportMs >= totalMs) {
    const fallbackLabels = [
      { stage: "node+core import", cause: "node+@serai/core import floor", weight: 200 },
      ...weightedLabels
    ];
    const fallbackSplit = splitProportional(totalMs, fallbackLabels.map((l) => l.weight));
    return {
      path: "session-start",
      stages: fallbackLabels.map((l, i) => ({
        stage: l.stage,
        cause: l.cause,
        ms: fallbackSplit[i]!,
        source: "estimate",
        ...(l.note !== undefined ? { note: l.note } : {})
      }))
    };
  }

  const remainingMs = Math.max(0, totalMs - measuredImportMs);
  const split = splitProportional(remainingMs, weightedLabels.map((l) => l.weight));
  const stages: StageInput[] = [{
    stage: "node+core import",
    cause: "node+@serai/core import floor",
    ms: measuredImportMs,
    source: "measured",
    note: "bench-cold-start breakdown"
  }, ...weightedLabels.map((l, i) => ({
    stage: l.stage,
    cause: l.cause,
    ms: split[i]!,
    source: "estimate" as const,
    ...(l.note !== undefined ? { note: l.note } : {})
  }))];
  return { path: "session-start", stages };
}

/**
 * Decompose a measured hook warm p50 TOTAL into named sub-stages. TOTAL
 * measured, split estimated.
 */
function decomposeHookWarm(totalMs: number): PathInput {
  const labels: Array<{ stage: string; cause: string; weight: number }> = [
    { stage: "node+core import", cause: "node+@serai/core import floor", weight: 200 },
    { stage: "hook dispatch", cause: "hook dispatch + decision", weight: 39 }
  ];
  const split = splitProportional(totalMs, labels.map((l) => l.weight));
  const stages: StageInput[] = labels.map((l, i) => ({
    stage: l.stage,
    cause: l.cause,
    ms: split[i]!,
    source: "estimate"
  }));
  return { path: "hook-warm", stages };
}

/**
 * Produce attribution PathInput[] from current probes and estimates. When a cold-start / hook-latency
 * report is supplied, ALSO emits the corresponding big-path with a measured
 * total + estimate split. Never throws on a missing/garbled report — that path
 * is simply omitted.
 */
export function buildLivePaths(
  options: BuildLivePathsOptions,
  deps: BuildLivePathsDeps = {}
): BuildLivePathsResult {
  const perfFn = deps.perf ?? collectPerfEvidence;
  const latencyFn = deps.latency ?? measureLatencyMicroBench;
  const readJson = deps.readJson ?? defaultReadJson;

  const perf = perfFn(options.root);
  const perfMetrics: Record<string, number> = {};
  if (perf && typeof perf.metrics === "object" && perf.metrics !== null) {
    for (const [k, v] of Object.entries(perf.metrics)) {
      if (typeof v === "number") perfMetrics[k] = v;
    }
  }
  const latency = latencyFn();
  const latencyP50 = finiteMs(latency?.p50Ms);

  const paths: PathInput[] = buildInProcessPaths(perfMetrics, latencyP50);
  const sources: BuildLivePathsSources = {
    perf: ["context.compile.ms_estimate", "local_io.frame_cache.ms_estimate", "local_io.outbox.ms_estimate", "local_io.refresh_structure.ms_estimate"]
      .some((key) => finiteMs(perfMetrics[key]) !== undefined),
    latency: latencyP50 !== undefined,
    coldStart: false,
    hookLatency: false
  };

  // ── External big-path totals (optional, defensively read) ────────────────
  if (options.coldStartPath) {
    const report = readReport(readJson, options.coldStartPath);
    const total = report === undefined ? undefined : mappedReportTotal(report, mapColdStartReport, "cli_cold_start_p50");
    if (total !== undefined) {
      paths.push(decomposeSessionStart(total, report));
      sources.coldStart = true;
    }
  }
  if (options.hookLatencyPath) {
    const total = readReportTotal(readJson, options.hookLatencyPath, mapHookLatencyReport, "cli_hook_warm_p50");
    if (total !== undefined) {
      paths.push(decomposeHookWarm(total));
      sources.hookLatency = true;
    }
  }

  return { paths, sources };
}

/**
 * Defensively read a report file and extract one measured total via an existing
 * measurements-map mapper. Returns undefined (never throws) on a missing file,
 * unreadable JSON, or an absent/garbled field — the caller then omits the path.
 */
function readReportTotal(
  readJson: (path: string) => unknown,
  path: string,
  mapper: (report: unknown) => Record<string, number | boolean>,
  key: string
): number | undefined {
  const report = readReport(readJson, path);
  return report === undefined ? undefined : mappedReportTotal(report, mapper, key);
}

function readReport(readJson: (path: string) => unknown, path: string): unknown | undefined {
  try {
    return readJson(path);
  } catch {
    return undefined;
  }
}

function mappedReportTotal(
  report: unknown,
  mapper: (report: unknown) => Record<string, number | boolean>,
  key: string
): number | undefined {
  let mapped: Record<string, number | boolean>;
  try {
    mapped = mapper(report);
  } catch {
    return undefined;
  }
  return finiteMs(mapped[key]);
}
