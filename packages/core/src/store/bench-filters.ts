import type {
  BenchExperimentEventRecord,
  BenchTraceDecisionKind,
  BenchTraceRecord
} from "../bench-trace/index.js";
import type { LatencySpanQuery, LatencySpanRecord } from "../latency/index.js";
import { compareIsoInstants, isoInstantToEpochNanos } from "../iso-instant.js";
import type { UUID } from "../types.js";

export function benchTraceLimit(limit: number | undefined): number {
  if (limit === undefined) return 200;
  if (!Number.isFinite(limit)) return 200;
  return Math.min(1000, Math.max(0, Math.floor(limit)));
}

const BENCH_SINCE_DATE_ONLY = /^\d{4}-\d{2}-\d{2}$/;

/**
 * Builds the `since` lower-bound test for a bench read. An unparseable bound used to compare as a
 * plain string, so "not-a-date" selected nothing and an offset bound compared wrongly; it now throws.
 * A bare calendar date keeps the meaning the string comparison gave it (UTC midnight), which is also
 * how the hosted store reads it. A time without a zone is refused.
 * A stored row whose own `at` does not parse keeps the old string comparison.
 */
function benchSinceFilter(since: string | undefined): (at: string) => boolean {
  if (!since) return () => true;
  const sinceNanos = isoInstantToEpochNanos(BENCH_SINCE_DATE_ONLY.test(since) ? `${since}T00:00:00Z` : since);
  if (sinceNanos === null) {
    throw new Error(`Bench since must be an ISO-8601 timestamp with a zone, or a YYYY-MM-DD date; got ${JSON.stringify(since)}.`);
  }
  return (at) => {
    const atNanos = isoInstantToEpochNanos(at);
    return atNanos === null ? at >= since : atNanos >= sinceNanos;
  };
}

export function compareBenchRecords(left: { at: string; id: string }, right: { at: string; id: string }): number {
  const byTime = compareIsoInstants(left.at, right.at);
  return byTime === 0 ? left.id.localeCompare(right.id) : byTime;
}

export function filterBenchTraces(
  records: readonly BenchTraceRecord[],
  query: {
    workspaceId: UUID;
    projectId?: UUID;
    sessionRef?: string;
    decisionKind?: BenchTraceDecisionKind;
    since?: string;
    limit?: number;
  }
): BenchTraceRecord[] {
  const limit = benchTraceLimit(query.limit);
  const sinceOk = benchSinceFilter(query.since);
  return records
    .filter((record) => {
      if (record.workspaceId !== query.workspaceId) return false;
      if (query.projectId && record.projectId !== query.projectId) return false;
      if (query.sessionRef && record.sessionRef !== query.sessionRef) return false;
      if (query.decisionKind && record.decisionKind !== query.decisionKind) return false;
      if (!sinceOk(record.at)) return false;
      return true;
    })
    .sort(compareBenchRecords)
    .slice(0, limit);
}

export function filterBenchExperimentEvents(
  records: readonly BenchExperimentEventRecord[],
  query: { workspaceId: UUID; scenarioId?: string; runId?: string; since?: string; limit?: number }
): BenchExperimentEventRecord[] {
  const limit = benchTraceLimit(query.limit);
  const sinceOk = benchSinceFilter(query.since);
  return records
    .filter((record) => {
      if (record.workspaceId !== query.workspaceId) return false;
      if (query.scenarioId && record.scenarioId !== query.scenarioId) return false;
      if (query.runId && record.runId !== query.runId) return false;
      if (!sinceOk(record.at)) return false;
      return true;
    })
    .sort(compareBenchRecords)
    .slice(0, limit);
}

export function filterBenchLatencySpans(records: readonly LatencySpanRecord[], query: LatencySpanQuery): LatencySpanRecord[] {
  const limit = benchTraceLimit(query.limit);
  const sinceOk = benchSinceFilter(query.since);
  return records
    .filter((record) => {
      if (record.workspaceId !== query.workspaceId) return false;
      if (query.projectId && record.projectId !== query.projectId) return false;
      if (query.traceId && record.traceId !== query.traceId) return false;
      if (query.sessionRef && record.sessionRef !== query.sessionRef) return false;
      if (query.unitKind && record.unitKind !== query.unitKind) return false;
      if (query.unitName && record.unitName !== query.unitName) return false;
      if (!sinceOk(record.at)) return false;
      return true;
    })
    .sort(compareBenchRecords)
    .slice(0, limit);
}
