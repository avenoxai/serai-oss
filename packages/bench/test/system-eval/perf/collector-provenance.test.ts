import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { SDK_CAPABILITY_TEMPLATE_DISPOSITIONS } from "@serai/core";
import { createPerfCapture } from "../../../src/system-eval/perf/capture.js";
import { comparePerfCaptures } from "../../../src/system-eval/perf/compare.js";
import { readPerfGoal } from "../../../src/system-eval/perf/goal.js";
import { collectContextMetrics } from "../../../src/system-eval/perf/collectors/context.js";
import { collectDatabaseMetrics } from "../../../src/system-eval/perf/collectors/database.js";
import { collectLocalIoMetrics } from "../../../src/system-eval/perf/collectors/local-io.js";
import { collectQualityMetrics } from "../../../src/system-eval/perf/collectors/quality.js";
import { collectTransportMetrics } from "../../../src/system-eval/perf/collectors/transport.js";
import { collectPerfEvidence } from "../../../src/system-eval/perf/collectors/index.js";
import { weakestProvenance, validatePerfCollectorResult, type PerfCollectorResult } from "../../../src/system-eval/perf/collectors/types.js";
import { PERF_WEB_METRIC_KEY, type PerfCapture, type PerfGoal } from "../../../src/system-eval/perf/types.js";

const repoRoot = fileURLToPath(new URL("../../../../../", import.meta.url));
const v2Path = fileURLToPath(new URL("../../../goals/serai-perf.v2.json", import.meta.url));
const HYDRATION_READS = "context.mcp.hydration_reads";

/**
 * The live v2 goal minus the certified web metric. `web.first_load_js_kb` crosses the
 * artifact boundary and needs a real Next.js build plus a trusted certification context
 * (certification.test.ts owns that path); every other v2 metric, collector, quality floor
 * and protected-artifact pin is exercised here exactly as shipped.
 */
function collectorGoal(): PerfGoal {
  const v2 = readPerfGoal(v2Path);
  return { ...v2, metrics: v2.metrics.filter((metric) => metric.key !== PERF_WEB_METRIC_KEY) };
}

/** l2_delta_success_pp is a periodic truth-run floor, injected rather than collected. */
const injectedTruthFloor = {
  floors: { l2_delta_success_pp: 8 },
  signals: { l2_delta_success_pp: 8 }
};

// The live collectors do real work (corpus scoring, microbenches, fixture hashing), so
// each distinct collection is computed once and cloned per case. Every capture below is
// still a REAL capture of this repo; only the explicit per-case edits differ.
const collectorCache = new Map<string, PerfCollectorResult>();
function collected(name: keyof typeof collectorFns): PerfCollectorResult {
  const cached = collectorCache.get(name);
  if (cached) return cached;
  const result = collectorFns[name]();
  collectorCache.set(name, result);
  return result;
}

const collectorFns = {
  database: () => collectDatabaseMetrics(repoRoot),
  context: () => collectContextMetrics(repoRoot),
  "local-io": () => collectLocalIoMetrics(repoRoot),
  transport: () => collectTransportMetrics(repoRoot),
  quality: () => collectQualityMetrics(repoRoot)
} as const;

let cachedGoal: PerfGoal | undefined;
function liveGoal(): PerfGoal {
  cachedGoal ??= collectorGoal();
  return cachedGoal;
}

let cachedCapture: PerfCapture | undefined;
function liveCapture(ref: string, mutate?: (capture: PerfCapture) => void): PerfCapture {
  cachedCapture ??= createPerfCapture({
    goal: liveGoal(),
    ref: "captured",
    profile: "fast",
    root: repoRoot,
    quality: injectedTruthFloor
  });
  const capture = structuredClone(cachedCapture);
  capture.ref = ref;
  mutate?.(capture);
  return capture;
}

/** Declares the primary hydration count as a live measurement, as W-36-4 wires it. */
function declareMeasuredReads(reads: number) {
  return (capture: PerfCapture) => {
    capture.metrics[HYDRATION_READS] = reads;
    (capture.metricProvenance ??= {})[HYDRATION_READS] = "measured";
  };
}

describe("collector provenance declarations (W-36-3)", () => {
  it.each(Object.keys(collectorFns) as (keyof typeof collectorFns)[])(
    "%s declares a provenance for every metric it emits",
    (name) => {
      const result = collected(name);
      expect(Object.keys(result.metricProvenance).sort()).toEqual(Object.keys(result.metrics).sort());
      for (const [key, provenance] of Object.entries(result.metricProvenance)) {
        expect(["measured", "structural"], `${name}.${key}`).toContain(provenance);
      }
      // The collector's own claim can never be stronger than its weakest metric.
      expect(result.evidence.provenance).toBe(weakestProvenance(result.metricProvenance));
    }
  );

  it.each([
    ["database", "web.agents_overview.query_count"],
    ["database", "web.agents_overview.serial_awaits"],
    ["transport", "web.command_center.dashboard_queries"],
    ["transport", "transport.command_center_source_bytes"],
    ["context", "context.refresh.reads_by_facet"],
    ["context", "context.mcp.hydration_reads_structural"]
  ] as const)("declares %s.%s structural because it is a source-text count", (name, key) => {
    expect(collected(name).metricProvenance[key]).toBe("structural");
  });

  it.each([
    ["quality", "quality.l0_composite"],
    ["quality", "quality.l1_trace_count"],
    ["local-io", "local_io.frame_cache.bytes"],
    ["local-io", "local_io.outbox.bytes"]
  ] as const)("declares %s.%s measured because it is executed", (name, key) => {
    expect(collected(name).metricProvenance[key]).toBe("measured");
  });

  it("carries a provenance for every metric through collectPerfEvidence", () => {
    const evidence = collectPerfEvidence(repoRoot);
    expect(Object.keys(evidence.metricProvenance).sort()).toEqual(Object.keys(evidence.metrics).sort());
    // Without a live trace the primary hydration count is the structural estimate, and
    // it says so instead of self-reporting "ok".
    expect(evidence.metricProvenance[HYDRATION_READS]).toBe("structural");
    expect(evidence.collectors.context?.provenance).toBe("structural");
    expect(evidence.collectors.quality?.provenance).toBe("measured");
  });
});

describe("validatePerfCollectorResult", () => {
  it("succeeds when all metric keys have declared provenance", () => {
    const validResult: PerfCollectorResult = {
      collector: "test-collector",
      evidence: { enabled: true, status: "ok", provenance: "measured" },
      metrics: { "test.metric_a": 10, "test.metric_b": 20 },
      metricProvenance: { "test.metric_a": "measured", "test.metric_b": "structural" }
    };
    expect(() => validatePerfCollectorResult(validResult)).not.toThrow();
  });

  it("throws a collector bug error when a metric key is missing from metricProvenance", () => {
    const invalidResult = {
      collector: "buggy-collector",
      evidence: { enabled: true, status: "ok", provenance: "measured" },
      metrics: { "test.metric_a": 10, "test.metric_b": 20 },
      metricProvenance: { "test.metric_a": "measured" }
    } as unknown as PerfCollectorResult;

    expect(() => validatePerfCollectorResult(invalidResult)).toThrow(
      "Collector bug in 'buggy-collector': missing provenance for metric key(s): test.metric_b"
    );
  });

  it("throws a collector bug error when metricProvenance is completely undefined", () => {
    const invalidResult = {
      collector: "broken-collector",
      evidence: { enabled: true, status: "ok", provenance: "measured" },
      metrics: { "test.metric_a": 10 }
    } as unknown as PerfCollectorResult;

    expect(() => validatePerfCollectorResult(invalidResult)).toThrow(
      "Collector bug in 'broken-collector': missing provenance for metric key(s): test.metric_a"
    );
  });
});

describe("weakestProvenance", () => {
  it.each([
    [{ a: "measured", b: "measured" }, "measured"],
    [{ a: "measured", b: "structural" }, "structural"],
    [{ a: "structural" }, "structural"],
    // A collector that emitted nothing measured nothing: an empty set is not a pass.
    [{}, "structural"]
  ] as const)("reduces %o to %s", (map, expected) => {
    expect(weakestProvenance({ ...map })).toBe(expected);
  });
});

describe("structural values cannot satisfy a measured-required goal metric (W-36-3)", () => {
  it("invalidates a comparison whose hydration_reads is only a structural estimate", () => {
    const goal = liveGoal();
    expect(goal.metrics.find((metric) => metric.key === HYDRATION_READS)?.requiredProvenance).toBe("measured");

    const verdict = comparePerfCaptures(goal, liveCapture("baseline"), liveCapture("candidate"));

    expect(verdict.verdict).toBe("INVALID");
    expect(verdict.evidenceComplete).toBe(false);
    expect(verdict.missingEvidence).toEqual(expect.arrayContaining([
      { path: `baseline.metricProvenance.${HYDRATION_READS}`, reason: "required metric provenance must be measured, got structural; capture a traced baseline with --profile truth --measurements <path> containing measuredReadCount from a live hydration trace" },
      { path: `candidate.metricProvenance.${HYDRATION_READS}`, reason: "required metric provenance must be measured, got structural; capture a traced candidate with --profile truth --measurements <path> containing measuredReadCount from a live hydration trace" }
    ]));
    // Nothing ELSE about a live repo-root capture pair is missing: the structural
    // provenance is the only reason this comparison is invalid.
    expect(verdict.missingEvidence).toHaveLength(2);
  });

  it("accepts the same capture pair once the metric is declared measured", () => {
    const verdict = comparePerfCaptures(
      liveGoal(),
      liveCapture("baseline", declareMeasuredReads(14)),
      liveCapture("candidate", declareMeasuredReads(11))
    );

    expect(verdict.missingEvidence).toEqual([]);
    expect(verdict.evidenceComplete).toBe(true);
    expect(verdict.verdict).toBe("ACCEPT");
    expect(verdict.outcome).toBe("IMPROVEMENT");
  });

  it("carries a caller-declared provenance through createPerfCapture, defaulting overrides to structural", () => {
    const capture = createPerfCapture({
      goal: liveGoal(),
      ref: "candidate",
      profile: "fast",
      root: repoRoot,
      quality: injectedTruthFloor,
      metrics: { [HYDRATION_READS]: 11, "web.agents_overview.query_count": 3 },
      metricProvenance: { [HYDRATION_READS]: "measured" }
    });

    expect(capture.metrics[HYDRATION_READS]).toBe(11);
    expect(capture.metricProvenance?.[HYDRATION_READS]).toBe("measured");
    // An undeclared raw override has unknown provenance and is recorded as structural.
    expect(capture.metricProvenance?.["web.agents_overview.query_count"]).toBe("structural");
  });

  it("treats an undeclared provenance as unproven rather than as a pass", () => {
    const candidate = liveCapture("candidate", declareMeasuredReads(11));
    delete candidate.metricProvenance;

    const verdict = comparePerfCaptures(liveGoal(), liveCapture("baseline", declareMeasuredReads(14)), candidate);

    expect(verdict.verdict).toBe("INVALID");
    expect(verdict.missingEvidence).toContainEqual({
      path: `candidate.metricProvenance.${HYDRATION_READS}`,
      reason: "required metric provenance is not declared; capture a traced candidate with --profile truth --measurements <path> containing measuredReadCount from a live hydration trace"
    });
  });

  it("stays INVALID when a required collector is deleted, provenance or not", () => {
    const candidate = liveCapture("candidate", (capture) => {
      declareMeasuredReads(11)(capture);
      delete capture.collectors.database;
    });

    const verdict = comparePerfCaptures(liveGoal(), liveCapture("baseline", declareMeasuredReads(14)), candidate);

    expect(verdict.verdict).toBe("INVALID");
    expect(verdict.missingEvidence).toContainEqual({
      path: "candidate.collectors.database",
      reason: "required collector missing"
    });
  });
});

describe("SDK-impact classification for the capture schema change (W-36-3)", () => {
  it("keeps perf capture provenance runtime-only under benchTrace", () => {
    const decision = SDK_CAPABILITY_TEMPLATE_DISPOSITIONS.benchTrace;
    expect(decision.disposition).toBe("runtime-only");
    expect(decision.reason).toMatch(/measured-versus-structural provenance/i);
  });
});
