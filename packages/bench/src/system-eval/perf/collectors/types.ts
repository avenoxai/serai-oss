import type { PerfCollectorEvidence, PerfMetricProvenance, PerfQualityEvidence } from "../types.js";
import type { DatabaseExecutionEvidence } from "./database-execution.js";

/** A collector result MUST declare provenance; persisted evidence may not (W-36-3). */
export type PerfCollectorEvidenceDeclaration = PerfCollectorEvidence & { provenance: PerfMetricProvenance };

export interface PerfCollectorResult {
  collector: string;
  evidence: PerfCollectorEvidenceDeclaration;
  metrics: Record<string, number>;
  /** Provenance for EVERY key in `metrics`. Missing keys are a collector bug, not a default. */
  metricProvenance: Record<string, PerfMetricProvenance>;
  quality?: Partial<PerfQualityEvidence>;
  artifactPaths?: string[];
}

export interface PerfCollectionResult {
  metrics: Record<string, number>;
  metricProvenance: Record<string, PerfMetricProvenance>;
  quality: Partial<PerfQualityEvidence>;
  collectors: Record<string, PerfCollectorEvidence>;
  artifactPaths: string[];
  databaseExecution?: DatabaseExecutionEvidence;
}

/**
 * A collector is only as trustworthy as its weakest metric: "measured" requires every
 * emitted value to have been executed, never read out of source text. A collector that
 * emitted NO metrics measured nothing, so it cannot claim "measured" either — an empty
 * set must not read as a perfect score.
 */
export function weakestProvenance(map: Record<string, PerfMetricProvenance>): PerfMetricProvenance {
  const declared = Object.values(map);
  return declared.length > 0 && declared.every((provenance) => provenance === "measured") ? "measured" : "structural";
}

/** Declares one provenance for a whole metric block. */
export function provenanceFor(
  metrics: Record<string, number>,
  provenance: PerfMetricProvenance
): Record<string, PerfMetricProvenance> {
  return Object.fromEntries(Object.keys(metrics).map((key) => [key, provenance]));
}

/**
 * Validates that every metric key emitted by a collector has an explicitly declared provenance.
 * Missing metricProvenance keys are considered a collector bug, not a default.
 */
export function validatePerfCollectorResult(result: PerfCollectorResult): void {
  const missingKeys: string[] = [];
  const metricsKeys = Object.keys(result.metrics ?? {});
  const provenanceMap = result.metricProvenance ?? {};

  for (const key of metricsKeys) {
    if (!Object.prototype.hasOwnProperty.call(provenanceMap, key) || provenanceMap[key] === undefined) {
      missingKeys.push(key);
    }
  }

  if (missingKeys.length > 0) {
    const collectorName = result.collector || "unknown";
    throw new Error(
      `Collector bug in '${collectorName}': missing provenance for metric key(s): ${missingKeys.join(", ")}`
    );
  }
}

export interface PerfCollectionOptions {
  /** Explicit opt-in to the same disposable DAO collector used by measure:system. */
  databaseFixture?: boolean;
  /**
   * Real, LIVE-measured store-read count from a hydration trace (SupabaseHubStore
   * readCount). Forwarded to the context collector (W-36-4).
   */
  measuredReadCount?: number;
  /** True for capture profiles in PERF_RUNTIME_EVIDENCE_PROFILES. */
  requireMeasuredRuntimeEvidence?: boolean;
}
