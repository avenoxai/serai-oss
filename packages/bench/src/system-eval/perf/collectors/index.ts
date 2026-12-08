import { collectContextMetrics } from "./context.js";
import { collectDatabaseMetrics } from "./database.js";
import { collectExecutedDatabaseMetricsSync } from "./database-execution-sync.js";
import { collectLocalIoMetrics } from "./local-io.js";
import { collectQualityMetrics } from "./quality.js";
import { collectTransportMetrics } from "./transport.js";
import { validatePerfFixtures } from "../fixtures.js";
import type { PerfCollectorEvidence, PerfMetricProvenance, PerfQualityEvidence } from "../types.js";
import { validatePerfCollectorResult, type PerfCollectionOptions, type PerfCollectionResult, type PerfCollectorResult } from "./types.js";

function mergeQuality(target: Partial<PerfQualityEvidence>, source: Partial<PerfQualityEvidence> | undefined) {
  if (!source) return;
  if (source.l0DiagnosticCoverage) target.l0DiagnosticCoverage = source.l0DiagnosticCoverage;
  target.floors = { ...(target.floors ?? {}), ...(source.floors ?? {}) };
  target.signals = { ...(target.signals ?? {}), ...(source.signals ?? {}) };
  target.invariants = { ...(target.invariants ?? {}), ...(source.invariants ?? {}) };
  target.coverage = { ...(target.coverage ?? {}), ...(source.coverage ?? {}) };
}

export function collectPerfEvidence(root = process.cwd(), options: PerfCollectionOptions = {}): PerfCollectionResult {
  const fixtures = validatePerfFixtures(root);
  const fixtureFailures = fixtures.flatMap((fixture) => fixture.mismatches.map((mismatch) => `${fixture.fixtureId}/${mismatch.path}: ${mismatch.reason}`));
  const database = options.databaseFixture ? collectExecutedDatabaseMetricsSync(root) : undefined;
  const results: PerfCollectorResult[] = [
    collectDatabaseMetrics(root),
    ...(database ? [database] : []),
    collectContextMetrics(root, {
      measuredReadCount: options.measuredReadCount,
      requireMeasuredRuntimeEvidence: options.requireMeasuredRuntimeEvidence
    }),
    collectLocalIoMetrics(root),
    collectTransportMetrics(root),
    collectQualityMetrics(root)
  ];
  if (fixtureFailures.length > 0) {
    const quality = results.find((result) => result.collector === "quality");
    // Preserve the collector's declared provenance while flipping it to failed.
    if (quality) quality.evidence = { ...quality.evidence, enabled: true, status: "failed", reason: fixtureFailures.join("; ") };
  }

  const metrics: Record<string, number> = {};
  const metricProvenance: Record<string, PerfMetricProvenance> = {};
  const quality: Partial<PerfQualityEvidence> = { floors: {}, signals: {}, invariants: {}, coverage: {} };
  const collectors: Record<string, PerfCollectorEvidence> = {};
  const artifactPaths = new Set<string>();
  for (const result of results) {
    validatePerfCollectorResult(result);
    Object.assign(metrics, result.metrics);
    Object.assign(metricProvenance, result.metricProvenance);
    mergeQuality(quality, result.quality);
    collectors[result.collector] = result.evidence;
    for (const artifactPath of result.artifactPaths ?? []) artifactPaths.add(artifactPath);
  }
  for (const fixture of fixtures) artifactPaths.add(`packages/bench/corpus/perf/${fixture.fixtureId}/manifest.json`);

  return { metrics, metricProvenance, quality, collectors, artifactPaths: [...artifactPaths].sort(),
    ...(database ? { databaseExecution: database.execution } : {}) };
}

export * from "./types.js";
export * from "./context.js";
export * from "./database.js";
export * from "./database-execution.js";
export * from "./local-io.js";
export * from "./quality.js";
export * from "./transport.js";
