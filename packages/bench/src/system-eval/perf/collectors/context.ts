import { readFileSync } from "node:fs";
import { join } from "node:path";
import { measureFrameTrimMicroBench } from "../microbenches.js";
import { weakestProvenance, type PerfCollectorResult } from "./types.js";

function has(source: string, needle: string): boolean {
  return source.includes(needle);
}

function countMatches(source: string, pattern: RegExp): number {
  return source.match(pattern)?.length ?? 0;
}

export interface ContextCollectorOptions {
  /**
   * Real, LIVE-measured store-read count captured from a latency trace around an actual
   * session-start hydration (SupabaseHubStore.readCount / a captured `store` span count).
   * When supplied, `context.mcp.hydration_reads` reflects this true number — the structural
   * source heuristic is demoted to the secondary `context.mcp.hydration_reads_structural`
   * smoke signal. When omitted, the collector falls back to the structural estimate so the
   * repo-root structural sweep (collectPerfEvidence) stays self-contained.
   */
  measuredReadCount?: number;
  /**
   * True for capture profiles that must carry live runtime evidence
   * (PERF_RUNTIME_EVIDENCE_PROFILES). With no trace supplied, the collector then emits
   * ONLY the `context.mcp.hydration_reads_structural` smoke signal and leaves the
   * primary `context.mcp.hydration_reads` key absent, so the comparison fails on
   * missing evidence instead of scoring a 1-or-2 heuristic (W-36-4).
   */
  requireMeasuredRuntimeEvidence?: boolean;
}

export function collectContextMetrics(root = process.cwd(), options: ContextCollectorOptions = {}): PerfCollectorResult {
  const serverContextPath = "apps/mcp-server/src/server-context.ts";
  const framePath = "packages/core/src/context/frame.ts";
  const serverContext = readFileSync(join(root, serverContextPath), "utf8");
  const frame = readFileSync(join(root, framePath), "utf8");

  // DEMOTED secondary smoke signal: the old source-string heuristic that returned a literal
  // 1-or-2 and never counted a real DB read (A6). Kept as a structural canary, no longer the
  // primary hydration_reads value.
  const singleHydrationHelperPresent = has(serverContext, "hydrateContextSnapshotOnce") || has(serverContext, "compileContextFromHydratedSnapshot");
  const fallsThroughToGetContextAsync = has(serverContext, "runtimeStore.getContextAsync ? await runtimeStore.getContextAsync(input)");
  const structuralHydrationReads = singleHydrationHelperPresent && !fallsThroughToGetContextAsync ? 1 : 2;
  const hasMeasured = typeof options.measuredReadCount === "number" && Number.isFinite(options.measuredReadCount);
  // PRIMARY: the live measured per-trace read count when a trace is supplied. Without one,
  // the structural estimate stands in ONLY for profiles that do not demand runtime
  // evidence (the repo-root structural sweep); a runtime-evidence profile gets no primary
  // value at all rather than a heuristic dressed up as a measurement.
  const omitPrimary = !hasMeasured && options.requireMeasuredRuntimeEvidence === true;
  const hydrationReads = hasMeasured ? (options.measuredReadCount as number) : structuralHydrationReads;
  const scopedRefreshReads = countMatches(serverContext, /hydrationSectionsForCliCommand\("context"\)/g);
  const refreshFacetReads = countMatches(serverContext, /sections:\s*hydrationSectionsForCliCommand\("context"\)/g);
  const compileBytes = Buffer.byteLength(serverContext) + Buffer.byteLength(frame);
  const binaryTrimPresent = has(frame, "trimRetrievalPrefixByBinarySearch") || has(frame, "largestRetrievalPrefix");
  const trimBench = measureFrameTrimMicroBench();

  const metrics = {
    ...(omitPrimary ? {} : { "context.mcp.hydration_reads": hydrationReads }),
    "context.mcp.hydration_reads_structural": structuralHydrationReads,
    "context.refresh.reads_by_facet": Math.max(1, refreshFacetReads || scopedRefreshReads),
    "context.compile.bytes": compileBytes,
    "context.compile.ms_estimate": Math.round((compileBytes / 50_000) * 100) / 100,
    "context.frame.trim_tokenizations": binaryTrimPresent ? trimBench.operations : 16,
    "context.frame.trim_passes": binaryTrimPresent ? trimBench.operations : 16,
    "context.frame.trim_algorithm_log2": binaryTrimPresent ? 1 : 0
  };
  // hydration_reads is measured ONLY when a live trace was supplied; the `_structural`
  // twin is always the source heuristic. The trim counts come from the frame-trim
  // microbench when the binary-search trim is present, and fall back to a literal 16
  // otherwise — a fallback is structural, not a measurement.
  const metricProvenance = {
    ...(omitPrimary ? {} : { "context.mcp.hydration_reads": hasMeasured ? "measured" as const : "structural" as const }),
    "context.mcp.hydration_reads_structural": "structural" as const,
    "context.refresh.reads_by_facet": "structural" as const,
    "context.compile.bytes": "structural" as const,
    "context.compile.ms_estimate": "structural" as const,
    "context.frame.trim_tokenizations": binaryTrimPresent ? "measured" as const : "structural" as const,
    "context.frame.trim_passes": binaryTrimPresent ? "measured" as const : "structural" as const,
    "context.frame.trim_algorithm_log2": "structural" as const
  };

  return {
    collector: "context",
    evidence: {
      enabled: true,
      status: "ok",
      provenance: weakestProvenance(metricProvenance),
      reason: hasMeasured
        ? "hydration_reads from live trace"
        : omitPrimary
          ? "hydration_reads omitted: profile requires a live trace and none was supplied"
          : "hydration_reads from structural estimate"
    },
    metrics,
    metricProvenance,
    artifactPaths: [serverContextPath, framePath]
  };
}
