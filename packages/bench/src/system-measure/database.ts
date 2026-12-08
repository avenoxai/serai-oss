import {
  databaseExecutionSourceDigest, databasePanelChecks,
  DATABASE_EXECUTION_LIMITS, DATABASE_EXECUTION_METRICS, DATABASE_EXECUTION_PATHS, type DatabaseExecutionEvidence, type DatabaseExecutionPath
} from "../system-eval/perf/collectors/database-execution.js";
import {
  databaseFixtureDigest, databaseFixtureExpectations, DATABASE_FIXTURE, DATABASE_SCOPE,
  type DatabasePathObservation
} from "../system-eval/perf/collectors/database-fixture.js";
import { collectExecutedDatabaseMetricsBounded } from "../system-eval/perf/collectors/database-execution-sync.js";
import { metric, type MeasureProbe } from "./report.js";
import type { SystemMeasureProbeContract } from "./contract.js";

export { databaseExecutionSourceDigest };

export function databaseExecutionContract(): SystemMeasureProbeContract {
  return {
    id: "database.execution", estimator: "executed-dao-pglite-request-trace.v1",
    boundary: "real-dao-reads-local-fixture-transport-single-postgres-connection",
    fixtureDigest: databaseFixtureDigest(), cohort: [...DATABASE_EXECUTION_PATHS],
    metrics: DATABASE_EXECUTION_PATHS.flatMap(path => DATABASE_EXECUTION_METRICS.map(([id, , unit, direction]) => {
      const { value, ...descriptor } = metric(path + "." + id, 0, unit, direction, 1);
      void value;
      return descriptor;
    }))
  };
}

export async function measureDatabaseExecution(root: string): Promise<MeasureProbe> {
  const result = await collectExecutedDatabaseMetricsBounded(root);
  return {
    id: "database.execution", fixtureDigest: result.execution.fixtureDigest,
    status: result.evidence.status === "ok" ? "PASS" : result.evidence.status === "failed" ? "FAIL" : "UNAVAILABLE",
    metrics: result.execution.paths.flatMap(path => path.observation
      ? DATABASE_EXECUTION_METRICS.map(([id, field, unit, direction]) =>
        metric(path.id + "." + id, path.observation![field], unit, direction, 1))
      : []),
    evidence: { execution: result.execution, provenance: result.evidence.provenance }
  };
}

function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}
function sameRecord(left: unknown, right: Record<string, unknown>): boolean {
  return record(left) && Object.keys(left).length === Object.keys(right).length &&
    Object.entries(right).every(([key, value]) => left[key] === value);
}
function peak(intervals: Array<[number, number]>): number {
  const events = intervals.flatMap(([start, end]) => [[start, 1], [end, -1]] as Array<[number, number]>)
    .sort((left, right) => left[0] - right[0] || left[1] - right[1]);
  let active = 0;
  let maximum = 0;
  for (const [, change] of events) { active += change; maximum = Math.max(maximum, active); }
  return maximum;
}
function close(left: number, right: number): boolean { return Math.abs(left - right) < 1e-7; }

function validateTrace(trace: DatabasePathObservation, path: string): string[] {
  const invalid = ["DATABASE_TRACE_INVALID"];
  if (!record(trace) || trace.path !== path || !Array.isArray(trace.queries) || trace.queries.length < 1 ||
      trace.queries.length > 64 || !DATABASE_EXECUTION_METRICS.every(([, field]) =>
        typeof trace[field] === "number" && Number.isFinite(trace[field]) && trace[field] >= 0)) return invalid;
  let rows = 0;
  let bytes = 0;
  let sqlMs = 0;
  let queueMs = 0;
  const requests: Array<[number, number]> = [];
  const engines: Array<[number, number]> = [];
  for (const query of trace.queries) {
    if (!record(query) || !["GET", "HEAD"].includes(query.method) ||
        !["agent_identities", "approval_requests", "tool_call_receipts"].includes(query.target) ||
        !/^[a-f0-9]{64}$/.test(query.sqlDigest) ||
        ![query.requestStartMs, query.queuedAtMs, query.sqlStartMs, query.sqlEndMs, query.requestEndMs,
          query.wallMs, query.sqlMs, query.queueMs].every(value => typeof value === "number" && Number.isFinite(value) && value >= 0) ||
        query.requestStartMs > query.queuedAtMs || query.queuedAtMs > query.sqlStartMs ||
        query.sqlStartMs > query.sqlEndMs || query.sqlEndMs > query.requestEndMs ||
        query.requestEndMs > trace.wallMs || !close(query.wallMs, query.requestEndMs - query.requestStartMs) ||
        !close(query.sqlMs, query.sqlEndMs - query.sqlStartMs) || !close(query.queueMs, query.sqlStartMs - query.queuedAtMs)) return invalid;
    let body: unknown = [];
    if (query.method === "HEAD") { if (query.responseBody !== null) return invalid; }
    else {
      if (typeof query.responseBody !== "string" || Buffer.byteLength(query.responseBody) > 128 * 1024) return invalid;
      try { body = JSON.parse(query.responseBody); } catch { return invalid; }
    }
    if (!Array.isArray(body) || !body.every(record) || query.rows !== body.length ||
        query.jsonBytes !== (query.responseBody === null ? 0 : Buffer.byteLength(query.responseBody))) return invalid;
    if (query.contentRange !== null) {
      if (typeof query.contentRange !== "string" || !/^(?:\*|0-\d+)\/\d+$/.test(query.contentRange)) return invalid;
      const total = Number(query.contentRange.split("/")[1]);
      if (!Number.isSafeInteger(total) || total < query.rows ||
          query.contentRange !== (query.rows ? "0-" + (query.rows - 1) : "*") + "/" + total) return invalid;
    } else if (query.method === "HEAD") return invalid;
    rows += query.rows;
    bytes += query.jsonBytes;
    sqlMs += query.sqlMs;
    queueMs += query.queueMs;
    requests.push([query.requestStartMs, query.requestEndMs]);
    engines.push([query.sqlStartMs, query.sqlEndMs]);
  }
  return trace.requests === trace.queries.length && trace.sqlExecutions === trace.queries.length &&
    trace.returnedRows === rows && trace.jsonBytes === bytes && close(trace.sqlMs, sqlMs) && close(trace.queueMs, queueMs) &&
    trace.peakRequestedConcurrency === peak(requests) && trace.peakEngineConcurrency === peak(engines) &&
    trace.peakEngineConcurrency === 1 ? [] : invalid;
}

/** A correct-looking projection cannot borrow rows/counts from outside this path. */
function responseSupportsProjection(path: DatabaseExecutionPath): boolean {
  const expected = databaseFixtureExpectations(path.id.endsWith(".project") ? DATABASE_SCOPE.projectId : undefined);
  const groups: Array<{ table: string; rows: Array<Record<string, unknown>>; total?: number }> = [];
  if (path.id === "actor-index") groups.push({ table: "agent_identities", rows: expected.actorInputRows });
  if (path.id.startsWith("receipts.") || path.id === "queues.project") {
    groups.push({ table: "tool_call_receipts", rows: expected.receiptInputRows, total: expected.receiptTotal });
  }
  if (path.id.startsWith("approvals.") || path.id === "queues.project") {
    groups.push({ table: "approval_requests", rows: expected.approvalInputRows, total: expected.pendingTotal });
  }
  return groups.every(group => {
    const queries = path.observation!.queries.filter(query => query.target === group.table);
    const rows: Array<Record<string, unknown>> = queries.flatMap(query => query.responseBody === null ? [] : JSON.parse(query.responseBody));
    return group.rows.every(expectedRow => rows.some(row => Object.entries(expectedRow).every(([key, value]) => row[key] === value))) &&
      (group.total === undefined || queries.some(query => query.contentRange?.split("/")[1] === String(group.total)));
  });
}

function projectionChecks(path: DatabaseExecutionPath): Record<string, boolean> {
  const value = path.projection;
  if (!record(value)) throw new Error("missing fixture projection");
  const projectId = path.id.endsWith(".project") ? DATABASE_SCOPE.projectId : undefined;
  if (path.id === "actor-index") {
    const expected = databaseFixtureExpectations().actorRows;
    const actors = value.actors;
    return { exactActorProjection: Array.isArray(actors) && actors.length === expected.length &&
      new Set(actors.map(row => row.id)).size === actors.length &&
      expected.every(row => actors.some(actual => sameRecord(actual, row))) };
  }
  if (path.id.startsWith("receipts.")) return databasePanelChecks("receipts", value.receipts!, projectId);
  if (path.id.startsWith("approvals.")) return databasePanelChecks("approvals", value.approvals!, projectId);
  return {
    ...Object.fromEntries(Object.entries(databasePanelChecks("approvals", value.approvals!, projectId)).map(([key, result]) => ["approvals." + key, result])),
    ...Object.fromEntries(Object.entries(databasePanelChecks("receipts", value.receipts!, projectId)).map(([key, result]) => ["receipts." + key, result]))
  };
}

/**
 * Recomputes counts, bytes, concurrency and fixture checks from bounded raw observations.
 * This is internal consistency/current-input admission, not authenticity of an arbitrary file.
 * The caller may supply a separately observed current DAO digest for freshness verification.
 */
export function validateDatabaseExecutionObservation(
  probe: MeasureProbe, options: { expectedDatabaseSourceDigest?: string } = {}
): string[] {
  if (probe.id !== "database.execution" || !record(probe.evidence) || !Array.isArray(probe.metrics) ||
      !probe.metrics.every(record)) return ["DATABASE_EXECUTION_SHAPE_INVALID"];
  const value = probe.evidence.execution;
  if (!record(value) || value.schemaVersion !== "serai.database-execution.v1" ||
      value.fixtureDigest !== databaseFixtureDigest() || probe.fixtureDigest !== value.fixtureDigest ||
      !sameRecord(value.fixture, DATABASE_FIXTURE) || !record(value.engine) ||
      value.engine.implementation !== "PGlite PostgreSQL" || value.engine.connections !== 1 || !Array.isArray(value.paths) ||
      !value.paths.every(path => record(path) && typeof path.id === "string") ||
      ![value.sourceDigest, value.sourceDigestAfter].every(digest => digest === null || typeof digest === "string" && /^[a-f0-9]{64}$/.test(digest)) ||
      !(value.engine.version === null || typeof value.engine.version === "string") ||
      !Array.isArray(value.limits) || value.limits.length !== DATABASE_EXECUTION_LIMITS.length ||
      value.limits.some((limit, index) => limit !== DATABASE_EXECUTION_LIMITS[index])) {
    return ["DATABASE_EXECUTION_SHAPE_INVALID"];
  }
  const execution = value as unknown as DatabaseExecutionEvidence;
  const issues: string[] = [];
  if (execution.paths.length !== DATABASE_EXECUTION_PATHS.length ||
      new Set(execution.paths.map(path => path.id)).size !== DATABASE_EXECUTION_PATHS.length ||
      DATABASE_EXECUTION_PATHS.some(id => !execution.paths.some(path => path.id === id))) issues.push("DATABASE_PATH_ROSTER_MISMATCH");
  const measured = execution.paths.some(path => path.observation !== undefined);
  if (measured && (!/^[a-f0-9]{64}$/.test(execution.sourceDigest ?? "") ||
      execution.sourceDigest !== execution.sourceDigestAfter || typeof execution.engine.version !== "string" ||
      !execution.engine.version.includes("PGlite 0.5.8"))) issues.push("DATABASE_INPUT_IDENTITY_INVALID");
  if (options.expectedDatabaseSourceDigest !== undefined && (measured || execution.sourceDigest !== null) &&
      execution.sourceDigest !== options.expectedDatabaseSourceDigest) {
    issues.push("DATABASE_CURRENT_SOURCE_MISMATCH");
  }
  const expectedMetrics = new Map<string, ReturnType<typeof metric>>();
  for (const path of execution.paths) {
    if (!record(path) || !["PASS", "FAIL", "UNAVAILABLE"].includes(path.status)) {
      issues.push("DATABASE_EXECUTION_SHAPE_INVALID"); continue;
    }
    if (!path.observation) {
      if (path.status === "PASS" || typeof path.reason !== "string") issues.push("DATABASE_EXECUTION_SHAPE_INVALID");
      continue;
    }
    issues.push(...validateTrace(path.observation, path.id));
    try {
      const checks = projectionChecks(path);
      // Failed projections retain their observed failure, even when their rows are wrong.
      if (Object.values(checks).every(Boolean) && !responseSupportsProjection(path)) {
        issues.push("DATABASE_RESPONSE_SUPPORT_MISMATCH");
      }
      const nonProjectionFailure = path.status === "FAIL" && ["fixture-cleanup-failed", "dao-inputs-changed-during-execution"].includes(path.reason ?? "");
      if (!sameRecord(path.checks, checks) || ((path.status === "PASS") !== Object.values(checks).every(Boolean) && !nonProjectionFailure) ||
          path.status === "UNAVAILABLE") issues.push("DATABASE_PROJECTION_MISMATCH");
    } catch { issues.push("DATABASE_PROJECTION_MISMATCH"); }
    for (const [id, field, unit, direction] of DATABASE_EXECUTION_METRICS) {
      const observed = path.observation[field];
      if (!Number.isFinite(observed)) continue;
      expectedMetrics.set(path.id + "." + id, metric(path.id + "." + id, observed, unit, direction, 1));
    }
  }
  const status = execution.paths.some(path => path.status === "FAIL") ? "FAIL"
    : execution.paths.some(path => path.status === "UNAVAILABLE") ? "UNAVAILABLE" : "PASS";
  if (probe.status !== status) issues.push("DATABASE_STATUS_CONTRADICTION");
  if (probe.metrics.length !== expectedMetrics.size || new Set(probe.metrics.map(item => item.id)).size !== probe.metrics.length ||
      probe.metrics.some(item => {
        const expected = expectedMetrics.get(item.id);
        return !expected || item.value !== expected.value || item.unit !== expected.unit ||
          item.direction !== expected.direction || item.samples !== 1 ||
          !sameRecord(item.tolerance, expected.tolerance);
      })) issues.push("DATABASE_METRIC_MISMATCH");
  return [...new Set(issues)];
}
