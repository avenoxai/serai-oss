import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import type { SupabaseClient } from "@supabase/supabase-js";
import { hashMeasurementFiles } from "../../../measurement-identity.js";
import {
  createExecutedDatabaseFixture, databaseFixtureDigest, databaseFixtureExpectations,
  DATABASE_FIXTURE, DATABASE_SCOPE, UnsupportedDatabaseFixtureQuery, type DatabasePathObservation
} from "./database-fixture.js";
import { provenanceFor, type PerfCollectorResult } from "./types.js";

export const DATABASE_EXECUTION_PATHS = [
  "actor-index", "receipts.project", "receipts.workspace",
  "approvals.project", "approvals.workspace", "queues.project"
] as const;
export const DATABASE_DAO_INPUTS = [
  "apps/web/lib/dao/control-plane-overview.ts",
  "apps/web/lib/dao/control-plane-overview-reads.ts",
  "apps/web/lib/dao/scope-kit.ts", "apps/web/lib/scope-refs.ts"
] as const;
export const DATABASE_EXECUTION_INPUTS = [
  ...DATABASE_DAO_INPUTS,
  "packages/bench/src/system-eval/perf/collectors/database-execution.ts",
  "packages/bench/src/system-eval/perf/collectors/database-fixture.ts",
  "packages/bench/src/system-eval/perf/collectors/database-execution-sync.ts",
  "packages/bench/src/system-eval/perf/collectors/database-execution-worker.ts"
] as const;
export const DATABASE_EXECUTION_METRICS = [
  ["query_count", "sqlExecutions", "count", "lower"],
  ["request_count", "requests", "count", "lower"],
  ["returned_rows", "returnedRows", "count", "informational"],
  ["json_bytes", "jsonBytes", "bytes", "informational"],
  ["request_concurrency", "peakRequestedConcurrency", "count", "informational"],
  ["engine_concurrency", "peakEngineConcurrency", "count", "informational"],
  ["wall", "wallMs", "ms", "informational"],
  ["sql", "sqlMs", "ms", "informational"],
  ["queue", "queueMs", "ms", "informational"]
] as const;
export const DATABASE_EXECUTION_LIMITS = [
  "Supabase-js builds real DAO requests; the closed local fetch adapter executes supported SQL against disposable PGlite PostgreSQL.",
  "One measured query means one db.query execution, not internal SQL/function statements or physical rows scanned.",
  "Returned rows and UTF-8 JSON response body bytes exclude headers, wire traffic, server scan work and application output bytes.",
  "Requested fanout and serialized single-connection engine activity are separate; this is not multi-session PostgreSQL contention.",
  "Wall/SQL/queue times are one-shot diagnostics including fixture transport and serialization; no latency regression or production network claim.",
  "The explicit read fixture does not apply canonical migrations or test RLS, GoTrue, PostgREST service behavior, summary RPCs, or live Supabase.",
  "Fixture setup and actor-index preparation for panel-only paths are excluded from path timing and query counts.",
  "The shared worker is capped at 60 seconds and 2 MiB stdout/stderr; a timeout or failed worker is UNAVAILABLE with no invented samples."
] as const;

type Index = Map<string, { surface: string; displayName: string }>;
type ReceiptPanel = { rows: Array<Record<string, unknown>>; total: number };
type ApprovalPanel = { rows: Array<Record<string, unknown>>; pendingCount: number };
export interface DatabaseFixtureReaders {
  buildActorIndex(client: SupabaseClient, workspaceId: string): Promise<Index>;
  fetchReceipts(client: SupabaseClient, workspaceId: string, projectId: string | undefined, actors: Index | Promise<Index>): Promise<ReceiptPanel>;
  fetchApprovalQueue(client: SupabaseClient, workspaceId: string, projectId: string | undefined, actors: Index | Promise<Index>): Promise<ApprovalPanel>;
  fetchQueuePanels(client: SupabaseClient, workspaceId: string, projectId: string | undefined, actors: Index | Promise<Index>): Promise<[ApprovalPanel, ReceiptPanel]>;
}

export async function loadDatabaseFixtureReaders(root: string): Promise<DatabaseFixtureReaders> {
  const { register } = await import("tsx/esm/api");
  const loader = register({ namespace: "database-fixture-" + randomUUID(), tsconfig: false });
  try {
    return await loader.import(pathToFileURL(join(root, "apps/web/lib/dao/control-plane-overview-reads.ts")).href, import.meta.url) as DatabaseFixtureReaders;
  } finally { await loader.unregister(); }
}

export interface DatabaseExecutionPath {
  id: typeof DATABASE_EXECUTION_PATHS[number];
  status: "PASS" | "FAIL" | "UNAVAILABLE";
  observation?: DatabasePathObservation;
  checks?: Record<string, boolean>;
  projection?: { actors?: Array<{ id: string; surface: string; displayName: string }>; receipts?: ReceiptPanel; approvals?: ApprovalPanel };
  reason?: string;
}

export interface DatabaseExecutionEvidence {
  schemaVersion: "serai.database-execution.v1";
  fixtureDigest: string;
  sourceDigest: string | null;
  sourceDigestAfter: string | null;
  fixture: typeof DATABASE_FIXTURE;
  engine: { implementation: "PGlite PostgreSQL"; version: string | null; connections: 1 };
  paths: DatabaseExecutionPath[];
  limits: readonly string[];
}

export interface ExecutedDatabaseCollectorResult extends PerfCollectorResult {
  execution: DatabaseExecutionEvidence;
}

function rowsMatch(rows: Array<Record<string, unknown>>, expected: Array<Record<string, unknown>>): boolean {
  return rows.length === expected.length && expected.every((row, index) =>
    Object.entries(row).every(([key, value]) => rows[index]?.[key] === value));
}

export function databasePanelChecks(kind: "receipts" | "approvals", value: ReceiptPanel | ApprovalPanel, projectId?: string): Record<string, boolean> {
  const expected = databaseFixtureExpectations(projectId);
  if (kind === "receipts") return {
    exactTotal: (value as ReceiptPanel).total === expected.receiptTotal,
    orderedProjection: rowsMatch(value.rows, expected.receiptRows)
  };
  return {
    exactTotal: (value as ApprovalPanel).pendingCount === expected.pendingTotal,
    orderedProjection: rowsMatch(value.rows, expected.approvalRows)
  };
}

export function databaseExecutionSourceDigest(root: string): string {
  const source = hashMeasurementFiles(root, DATABASE_DAO_INPUTS);
  if (!source.digest) throw new Error("Database DAO inputs are missing, changed or unsafe");
  return source.digest;
}

export async function collectExecutedDatabaseMetrics(root = process.cwd()): Promise<ExecutedDatabaseCollectorResult> {
  const execution: DatabaseExecutionEvidence = {
    schemaVersion: "serai.database-execution.v1", fixtureDigest: databaseFixtureDigest(), sourceDigest: null, sourceDigestAfter: null,
    fixture: DATABASE_FIXTURE, engine: { implementation: "PGlite PostgreSQL", version: null, connections: 1 },
    paths: [], limits: DATABASE_EXECUTION_LIMITS
  };
  let fixture: Awaited<ReturnType<typeof createExecutedDatabaseFixture>> | undefined;
  let executing = false;
  try {
    execution.sourceDigest = databaseExecutionSourceDigest(root);
    const readers = await loadDatabaseFixtureReaders(root);
    fixture = await createExecutedDatabaseFixture();
    execution.engine.version = fixture.engineVersion;
    const workspaceId = DATABASE_SCOPE.workspaceId;
    executing = true;
    const actorRead = await fixture.measure("actor-index", client => readers.buildActorIndex(client, workspaceId));
    const expected = databaseFixtureExpectations();
    const actorChecks = { exactActorProjection: actorRead.result.size === expected.actors &&
      expected.actorRows.every(row => actorRead.result.get(row.id)?.surface === row.surface &&
        actorRead.result.get(row.id)?.displayName === row.displayName) };
    execution.paths.push({ id: "actor-index", status: Object.values(actorChecks).every(Boolean) ? "PASS" : "FAIL",
      observation: actorRead.observation, checks: actorChecks,
      projection: { actors: [...actorRead.result].map(([id, row]) => ({ id, ...row })) } });
    for (const id of DATABASE_EXECUTION_PATHS.slice(1)) {
      const projectId = id.endsWith(".project") ? DATABASE_SCOPE.projectId : undefined;
      try {
        let checks: Record<string, boolean>;
        let projection: DatabaseExecutionPath["projection"];
        const measured = await fixture.measure(id, async client => {
          if (id.startsWith("receipts.")) {
            const result = await readers.fetchReceipts(client, workspaceId, projectId, actorRead.result);
            checks = databasePanelChecks("receipts", result, projectId);
            projection = { receipts: result };
          } else if (id.startsWith("approvals.")) {
            const result = await readers.fetchApprovalQueue(client, workspaceId, projectId, actorRead.result);
            checks = databasePanelChecks("approvals", result, projectId);
            projection = { approvals: result };
          } else {
            const [approvals, receipts] = await readers.fetchQueuePanels(client, workspaceId, projectId, actorRead.result);
            projection = { approvals, receipts };
            checks = { ...Object.fromEntries(Object.entries(databasePanelChecks("approvals", approvals, projectId)).map(([key, value]) => ["approvals." + key, value])),
              ...Object.fromEntries(Object.entries(databasePanelChecks("receipts", receipts, projectId)).map(([key, value]) => ["receipts." + key, value])) };
          }
        });
        execution.paths.push({ id, status: Object.values(checks!).every(Boolean) ? "PASS" : "FAIL",
          observation: measured.observation, checks: checks!, projection: projection! });
      } catch (error) {
        execution.paths.push({ id, status: error instanceof UnsupportedDatabaseFixtureQuery ? "UNAVAILABLE" : "FAIL",
          reason: error instanceof UnsupportedDatabaseFixtureQuery ? "unsupported-fixture-query" : "executed-path-failed" });
      }
    }
  } catch (error) {
    // Missing engine, source or actor dependency cannot masquerade as a zero-query success.
    if (executing && !execution.paths.some(path => path.id === "actor-index")) execution.paths.push({ id: "actor-index",
      status: error instanceof UnsupportedDatabaseFixtureQuery ? "UNAVAILABLE" : "FAIL",
      reason: error instanceof UnsupportedDatabaseFixtureQuery ? "unsupported-fixture-query" : "executed-path-failed" });
    for (const id of DATABASE_EXECUTION_PATHS) if (!execution.paths.some(path => path.id === id)) {
      execution.paths.push({ id, status: "UNAVAILABLE", reason: "fixture-or-reader-unavailable" });
    }
  } finally {
    try { await fixture?.close(); }
    catch { execution.paths[0] = { ...execution.paths[0]!, status: "FAIL", reason: "fixture-cleanup-failed" }; }
    try { execution.sourceDigestAfter = databaseExecutionSourceDigest(root); }
    catch { /* Missing current source remains unavailable identity. */ }
    if (execution.sourceDigest && execution.sourceDigest !== execution.sourceDigestAfter) {
      execution.paths[0] = { ...execution.paths[0]!, status: "FAIL", reason: "dao-inputs-changed-during-execution" };
    }
  }
  const metrics = Object.fromEntries(execution.paths.flatMap(path => path.observation
    ? DATABASE_EXECUTION_METRICS.map(([id, field]) => ["database.execution." + path.id + "." + id, path.observation![field]])
    : []));
  const status = execution.paths.some(path => path.status === "FAIL") ? "failed"
    : execution.paths.some(path => path.status === "UNAVAILABLE") ? "skipped" : "ok";
  return {
    collector: "database-execution",
    evidence: { enabled: true, status, provenance: Object.keys(metrics).length ? "measured" : "structural",
      reason: status === "ok" ? "executed DAO read fixture; one-connection PGlite PostgreSQL with local fixture transport" :
        status === "skipped" ? "database execution unavailable; no structural value substitutes for it" : "executed DAO fixture contract failed" },
    metrics, metricProvenance: provenanceFor(metrics, "measured"), artifactPaths: [...DATABASE_EXECUTION_INPUTS], execution
  };
}
