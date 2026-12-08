import { execFile, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { metric } from "../../../system-measure/report.js";
import { validateDatabaseExecutionObservation } from "../../../system-measure/database.js";
import {
  databaseExecutionSourceDigest, DATABASE_EXECUTION_INPUTS, DATABASE_EXECUTION_LIMITS,
  DATABASE_EXECUTION_METRICS, DATABASE_EXECUTION_PATHS, type ExecutedDatabaseCollectorResult
} from "./database-execution.js";
import { databaseFixtureDigest, DATABASE_FIXTURE } from "./database-fixture.js";

export const DATABASE_EXECUTION_TIMEOUT_MS = 60_000;

function workerArguments(root: string): string[] {
  const worker = join(dirname(fileURLToPath(import.meta.url)),
    import.meta.url.endsWith(".ts") ? "database-execution-worker.ts" : "database-execution-worker.js");
  return ["--import", "tsx", worker, resolve(root)];
}

function workerOptions(root: string, directory: string, timeout: number) {
  if (!Number.isSafeInteger(timeout) || timeout < 1 || timeout > DATABASE_EXECUTION_TIMEOUT_MS) {
    throw new Error("Database fixture timeout must be between 1 and 60000 ms");
  }
  return {
    cwd: root, encoding: "utf8" as const, timeout, maxBuffer: 2 * 1024 * 1024, killSignal: "SIGKILL" as const,
    env: { PATH: process.env.PATH ?? "", HOME: directory, USERPROFILE: directory, TMPDIR: directory, TZ: "UTC" }
  };
}

function checkedResult(root: string, stdout: string): ExecutedDatabaseCollectorResult {
  const result = JSON.parse(stdout) as ExecutedDatabaseCollectorResult;
  if (result.collector !== "database-execution" || !result.execution || !result.evidence) throw new Error("Invalid database collector result");
  const probe = {
    id: "database.execution", fixtureDigest: result.execution.fixtureDigest,
    status: result.evidence.status === "ok" ? "PASS" as const : result.evidence.status === "failed" ? "FAIL" as const : "UNAVAILABLE" as const,
    metrics: result.execution.paths.flatMap(path => path.observation
      ? DATABASE_EXECUTION_METRICS.map(([id, field, unit, direction]) => metric(path.id + "." + id, path.observation![field], unit, direction, 1)) : []),
    evidence: { execution: result.execution }
  };
  if (validateDatabaseExecutionObservation(probe, { expectedDatabaseSourceDigest: databaseExecutionSourceDigest(root) }).length) {
    throw new Error("Database fixture worker evidence invalid");
  }
  // Rebuild the scalar map from the checked observations, not a second worker claim.
  result.metrics = Object.fromEntries(probe.metrics.map(item => ["database.execution." + item.id, item.value]));
  result.metricProvenance = Object.fromEntries(probe.metrics.map(item => ["database.execution." + item.id, "measured"]));
  return result;
}

function unavailable(): ExecutedDatabaseCollectorResult {
  return {
    collector: "database-execution",
    evidence: { enabled: true, status: "skipped", provenance: "structural", reason: "database fixture worker unavailable; no measured values emitted" },
    metrics: {}, metricProvenance: {}, artifactPaths: [...DATABASE_EXECUTION_INPUTS],
    execution: {
      schemaVersion: "serai.database-execution.v1", fixtureDigest: databaseFixtureDigest(), sourceDigest: null, sourceDigestAfter: null,
      fixture: DATABASE_FIXTURE, engine: { implementation: "PGlite PostgreSQL", version: null, connections: 1 },
      paths: DATABASE_EXECUTION_PATHS.map(id => ({ id, status: "UNAVAILABLE", reason: "fixture-worker-unavailable" })),
      limits: DATABASE_EXECUTION_LIMITS
    }
  };
}

/** Existing synchronous SystemEval entry, supervising the same async DAO worker. */
export function collectExecutedDatabaseMetricsSync(
  root: string, timeoutMs = DATABASE_EXECUTION_TIMEOUT_MS
): ExecutedDatabaseCollectorResult {
  const directory = mkdtempSync(join(tmpdir(), "serai-database-collector-"));
  try {
    const child = spawnSync(process.execPath, workerArguments(root), workerOptions(root, directory, timeoutMs));
    const reported = checkedResult(root, child.stdout);
    if (child.error || child.status !== 0) {
      if (reported.evidence.status !== "failed") throw new Error("Database fixture worker unavailable");
      reported.evidence.reason += child.error ? "; worker terminated after reporting failure" : "; worker exited non-zero after reporting failure";
    }
    return reported;
  } catch { return unavailable(); }
  finally { rmSync(directory, { recursive: true, force: true }); }
}

/** Async measure:system entry; a stuck import, reader, SQL call or cleanup is killed. */
export async function collectExecutedDatabaseMetricsBounded(
  root: string, timeoutMs = DATABASE_EXECUTION_TIMEOUT_MS
): Promise<ExecutedDatabaseCollectorResult> {
  const directory = mkdtempSync(join(tmpdir(), "serai-database-collector-"));
  try {
    const { stdout, error } = await new Promise<{ stdout: string; error: Error | null }>((resolveOutput) => {
      execFile(process.execPath, workerArguments(root), workerOptions(root, directory, timeoutMs), (error, output) => {
        resolveOutput({ stdout: output, error });
      });
    });
    const reported = checkedResult(root, stdout);
    if (error) {
      if (reported.evidence.status !== "failed") throw error;
      reported.evidence.reason += "; worker terminated after reporting failure";
    }
    return reported;
  } catch { return unavailable(); }
  finally { rmSync(directory, { recursive: true, force: true }); }
}
