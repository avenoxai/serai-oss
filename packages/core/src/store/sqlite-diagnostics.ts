import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { SQLITE_SCHEMA_VERSION } from "./sqlite-schema.js";
import { runSqliteDiagnosticWorker } from "./sqlite-diagnostics-worker.js";

export type SqliteDiagnosticCategory =
  | "missing_file" | "unsafe_path" | "wrong_file" | "engine_corruption"
  | "unsupported_schema" | "migration_required" | "identity_mismatch"
  | "identity_unavailable" | "busy_lock" | "lock_inspection_unavailable"
  | "database_budget_exceeded" | "wal_budget_exceeded" | "scan_budget_exceeded"
  | "wal_requires_snapshot" | "journal_requires_recovery" | "source_changed"
  | "deadline_exceeded" | "io_error";

export interface SqliteDiagnosticFinding {
  category: SqliteDiagnosticCategory;
  severity: "warning" | "error";
  message: string;
  action: string;
}

export interface SqliteDiagnosticOptions {
  /** Hard child-process deadline, including startup and native SQLite work. Default: 5 seconds. */
  deadlineMs?: number;
  /** Alarm threshold for the main file; inspection never reclaims bytes. Default: 1 GiB. */
  maxDatabaseBytes?: number;
  /** Alarm threshold for WAL growth. Default: 256 MiB. */
  maxWalBytes?: number;
  /** Maximum bytes copied into private scratch for an engine check. Default: 64 MiB. */
  maxScanBytes?: number;
  /** Optional operator-held metadata comparisons; neither hash is a unique store identity. */
  expectedSeedHash?: string;
  expectedImportManifestHash?: string;
}

export interface SqliteDiagnosticLimits {
  deadlineMs: number;
  maxDatabaseBytes: number;
  maxWalBytes: number;
  maxScanBytes: number;
}

export interface SqliteDiagnosticFile {
  /** null means no filesystem evidence was obtained, for example after the deadline. */
  present: boolean | null;
  bytes?: number;
  modifiedAt?: string;
}

export interface SqliteDiagnosticResult {
  version: 1;
  source: string;
  status: "ok" | "warning" | "blocked";
  inspectedAt: string;
  durationMs: number;
  limits: SqliteDiagnosticLimits;
  files: Record<"database" | "wal" | "shm" | "journal", SqliteDiagnosticFile>;
  header?: { pageSize: number; pageCount: number; schemaVersion: number; journalMode: "wal" | "rollback" };
  schema: { status: "supported" | "migration_required" | "unsupported" | "unknown"; supportedVersion: number; version?: number };
  engine: { status: "ok" | "failed" | "not_checked"; scope: "isolated_copy" | "none"; check: "integrity_check" | "none" };
  identity: {
    status: "recorded" | "matched" | "mismatch" | "unavailable";
    evidence: "unverified_metadata";
    seedHash?: string;
    importManifestHash?: string;
  };
  locks: { status: "writer_observed" | "no_writer_observed" | "unavailable"; evidence: "linux_proc_locks" | "none" };
  applicationVerification: {
    status: "not_run";
    requiresIsolatedRuntimeOpen: true;
    action: string;
  };
  /** This is an inspection report, never authorization or proof for switching the live path. */
  readyForCutover: false;
  sourceWritesAttempted: false;
  sourceOpenedBySqlite: false;
  isolatedEngineCheckMayWriteScratch: true;
  findings: SqliteDiagnosticFinding[];
}

export interface SqliteDiagnosticWorkerInput {
  source: string;
  scratchDirectory: string;
  sqliteModulePath: string;
  limits: SqliteDiagnosticLimits;
  expectedSeedHash?: string;
  expectedImportManifestHash?: string;
  supportedSchemaVersion: number;
}

function integerOption(value: number | undefined, fallback: number, maximum: number): number {
  const result = value ?? fallback;
  if (!Number.isSafeInteger(result) || result < 1 || result > maximum) {
    throw new Error("SQLite diagnostic budgets must be positive integers within the supported limits.");
  }
  return result;
}

function hashOption(value: string | undefined): string | undefined {
  if (value !== undefined && !/^[a-f0-9]{64}$/.test(value)) {
    throw new Error("SQLite diagnostic expected identities must be SHA-256 hex digests.");
  }
  return value;
}

/**
 * Inspect only the selected file. The worker never opens the source through SQLite: even a
 * readonly WAL connection can create/rebuild SHM. Engine work happens on a bounded private
 * copy only when WAL and rollback-journal content are absent and the captured file set stays
 * unchanged. A live WAL requires an online snapshot/rehearsal; it is never silently ignored.
 * store-verify deliberately remains a separate, potentially mutating runtime-open check.
 */
export async function inspectSqliteStore(
  sourcePath: string,
  options: SqliteDiagnosticOptions = {}
): Promise<SqliteDiagnosticResult> {
  if (typeof sourcePath !== "string" || !sourcePath.trim() || sourcePath.includes("\0")) {
    throw new Error("SQLite diagnostics require an explicit local file path.");
  }
  const source = resolve(sourcePath);
  const limits: SqliteDiagnosticLimits = {
    deadlineMs: integerOption(options.deadlineMs, 5_000, 60_000),
    maxDatabaseBytes: integerOption(options.maxDatabaseBytes, 1_073_741_824, Number.MAX_SAFE_INTEGER),
    maxWalBytes: integerOption(options.maxWalBytes, 268_435_456, Number.MAX_SAFE_INTEGER),
    maxScanBytes: integerOption(options.maxScanBytes, 67_108_864, 1_073_741_824)
  };
  const expectedSeedHash = hashOption(options.expectedSeedHash);
  const expectedImportManifestHash = hashOption(options.expectedImportManifestHash);
  const startedAt = Date.now();
  let scratchDirectory: string | undefined;
  // A self-contained function survives CLI bundling. A relative worker URL would instead
  // point beside the CLI bundle, where core's emitted worker is not installed.
  // tsx's source-mode transform adds __name annotations to nested declarations. They affect
  // display names only; supplying the identity helper keeps that transformed body standalone.
  const workerProgram = `const __name = (value) => value; (${runSqliteDiagnosticWorker.toString()})(require);`;
  const workerArgs = ["--max-old-space-size=128", "--input-type=commonjs", "--eval", workerProgram];
  const fallback = (category: "deadline_exceeded" | "io_error"): SqliteDiagnosticResult => ({
    version: 1, source, status: "blocked", inspectedAt: new Date(startedAt).toISOString(), durationMs: Date.now() - startedAt, limits,
    files: { database: { present: null }, wal: { present: null }, shm: { present: null }, journal: { present: null } },
    schema: { status: "unknown", supportedVersion: SQLITE_SCHEMA_VERSION },
    engine: { status: "not_checked", scope: "none", check: "none" },
    identity: { status: "unavailable", evidence: "unverified_metadata" },
    locks: { status: "unavailable", evidence: "none" },
    applicationVerification: {
      status: "not_run", requiresIsolatedRuntimeOpen: true,
      action: "Use restore rehearsal on an isolated snapshot for store-verify and application recovery proof."
    },
    readyForCutover: false, sourceWritesAttempted: false, sourceOpenedBySqlite: false, isolatedEngineCheckMayWriteScratch: true,
    findings: [{ category, severity: "error",
      message: category === "deadline_exceeded" ? "Inspection exceeded its hard deadline; incomplete checks are unknown." : "The isolated inspection worker could not complete; incomplete checks are unknown.",
      action: "Preserve the selected file and its sidecars. Check local access and disk capacity, then inspect an isolated online snapshot with a suitable bounded budget." }]
  });
  try {
    scratchDirectory = mkdtempSync(join(tmpdir(), `serai-sqlite-inspect-${process.pid}-`));
    const input: SqliteDiagnosticWorkerInput = {
      source, scratchDirectory, limits, supportedSchemaVersion: SQLITE_SCHEMA_VERSION,
      sqliteModulePath: createRequire(import.meta.url).resolve("better-sqlite3"),
      ...(expectedSeedHash ? { expectedSeedHash } : {}),
      ...(expectedImportManifestHash ? { expectedImportManifestHash } : {})
    };
    return await new Promise<SqliteDiagnosticResult>((complete) => {
      // Inherited NODE_OPTIONS can execute code before the worker. No credentials or runtime
      // store-selection settings are needed for this explicit filesystem-only operation.
      const child = spawn(process.execPath, workerArgs, {
        stdio: ["pipe", "pipe", "ignore"],
        env: {
          NODE_ENV: "production",
          ...(process.platform === "win32" && process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {})
        }
      });
      let output = "";
      let aborted: "deadline_exceeded" | "io_error" | undefined;
      let completed = false;
      const finish = (result: SqliteDiagnosticResult): void => {
        if (completed) return;
        completed = true;
        clearTimeout(timer);
        complete(result);
      };
      const timer = setTimeout(() => {
        aborted = "deadline_exceeded";
        child.kill("SIGKILL");
      }, limits.deadlineMs);
      child.stdout.setEncoding("utf8");
      child.stdout.on("data", (chunk: string) => {
        output += chunk;
        if (output.length > 65_536) { aborted = "io_error"; child.kill("SIGKILL"); }
      });
      child.on("error", () => finish(fallback("io_error")));
      child.stdin.on("error", () => { /* a killed worker may close stdin before reading input */ });
      child.on("close", (code) => {
        if (aborted || code !== 0) return finish(fallback(aborted ?? "io_error"));
        try {
          const result = JSON.parse(output) as SqliteDiagnosticResult;
          if (result.version !== 1 || result.source !== source || result.sourceOpenedBySqlite !== false || !Array.isArray(result.findings)) {
            return finish(fallback("io_error"));
          }
          result.durationMs = Date.now() - startedAt;
          finish(result);
        } catch { finish(fallback("io_error")); }
      });
      child.stdin.end(JSON.stringify(input));
    });
  } catch {
    return fallback("io_error");
  } finally {
    // Parent owns cleanup so hard termination cannot strand copied credentials or records.
    if (scratchDirectory) rmSync(scratchDirectory, { recursive: true, force: true });
  }
}
