import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, linkSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, truncateSync, utimesSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";

import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { createDemoDataset } from "../src/fixtures.js";
import { sha256 } from "../src/receipt.js";
import { createEmptyDataset } from "../src/store/in-memory.js";
import { inspectSqliteStore, type SqliteDiagnosticResult } from "../src/store/sqlite-diagnostics.js";
import { SQLITE_SCHEMA_VERSION } from "../src/store/sqlite-schema.js";
import { SqliteHubStore } from "../src/store/sqlite.js";

let directory: string;
const sources: Database.Database[] = [];

beforeEach(() => { directory = realpathSync(mkdtempSync(join(tmpdir(), "serai-diagnostic-test-"))); });
afterEach(() => {
  for (const source of sources.splice(0)) source.close();
  rmSync(directory, { recursive: true, force: true });
});

function createStore(seed = createDemoDataset()): string {
  const path = join(directory, "hub.sqlite");
  const store = new SqliteHubStore(seed, path);
  store.close();
  return path;
}

function fileSet(path: string) {
  return ["", "-wal", "-shm", "-journal"].map((suffix) => {
    const file = path + suffix;
    if (!existsSync(file)) return null;
    const stat = statSync(file);
    return { suffix, bytes: stat.size, mtime: stat.mtimeMs, ctime: stat.ctimeMs, digest: createHash("sha256").update(readFileSync(file)).digest("hex") };
  });
}

function liveFileSet(path: string): ReturnType<typeof fileSet> {
  // POSIX locks belong to a process: closing ANY fd for its database inode drops that
  // process's SQLite locks. Hash active-writer fixtures from a separate observer instead.
  const program = `
    const fs = require('node:fs'); const crypto = require('node:crypto');
    const result = ['', '-wal', '-shm', '-journal'].map((suffix) => {
      const file = process.argv[1] + suffix;
      if (!fs.existsSync(file)) return null;
      const stat = fs.statSync(file);
      return { suffix, bytes: stat.size, mtime: stat.mtimeMs, ctime: stat.ctimeMs,
        digest: crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex') };
    });
    process.stdout.write(JSON.stringify(result));
  `;
  const observer = spawnSync(process.execPath, ["--input-type=commonjs", "--eval", program, path], { encoding: "utf8", timeout: 5_000 });
  if (observer.status !== 0) throw new Error("Fixture file observer failed.");
  return JSON.parse(observer.stdout) as ReturnType<typeof fileSet>;
}

function categories(result: SqliteDiagnosticResult): string[] { return result.findings.map((finding) => finding.category); }

describe("bounded source-read-only SQLite inspection", () => {
  it("checks a closed schema-6 seeded file in isolation without runtime/projection writes", async () => {
    const seed = createDemoDataset();
    const path = createStore(seed);
    const before = fileSet(path);
    const result = await inspectSqliteStore(path, { expectedSeedHash: sha256(seed) });
    expect(result.engine).toEqual({ status: "ok", scope: "isolated_copy", check: "integrity_check" });
    expect(result.schema).toEqual({ status: "supported", version: SQLITE_SCHEMA_VERSION, supportedVersion: SQLITE_SCHEMA_VERSION });
    expect(result.identity).toEqual({ status: "matched", evidence: "unverified_metadata", seedHash: sha256(seed) });
    expect(result.applicationVerification.status).toBe("not_run");
    expect(result.applicationVerification.requiresIsolatedRuntimeOpen).toBe(true);
    expect(result.readyForCutover).toBe(false);
    expect(result.sourceOpenedBySqlite).toBe(false);
    expect(result.sourceWritesAttempted).toBe(false);
    expect(fileSet(path)).toEqual(before);
  });

  it("reports older schema compatibility without applying schema 6", async () => {
    const path = createStore();
    const database = new Database(path);
    database.exec("DROP TABLE store_import_rows; DROP TABLE store_import_archive; DROP TABLE store_import_manifest; DELETE FROM schema_migrations WHERE version = 6; PRAGMA user_version = 5;");
    database.close();
    const before = fileSet(path);
    const result = await inspectSqliteStore(path);
    expect(result.engine.status).toBe("ok");
    expect(result.schema).toEqual({ status: "migration_required", version: 5, supportedVersion: SQLITE_SCHEMA_VERSION });
    expect(categories(result)).toContain("migration_required");
    expect(fileSet(path)).toEqual(before);
  });

  it("distinguishes unsupported future schema from a damaged engine", async () => {
    const path = createStore();
    const database = new Database(path);
    database.pragma(`user_version = ${SQLITE_SCHEMA_VERSION + 1}`);
    database.close();
    const before = fileSet(path);
    const result = await inspectSqliteStore(path);
    expect(result.status).toBe("blocked");
    expect(result.engine.status).toBe("ok");
    expect(result.schema.status).toBe("unsupported");
    expect(categories(result)).toContain("unsupported_schema");
    expect(fileSet(path)).toEqual(before);
  });

  it("refuses a mismatching expected identity without treating seed metadata as a unique store ID", async () => {
    const path = createStore();
    const before = fileSet(path);
    const result = await inspectSqliteStore(path, { expectedSeedHash: "0".repeat(64) });
    expect(result.identity.status).toBe("mismatch");
    expect(result.identity.evidence).toBe("unverified_metadata");
    expect(categories(result)).toContain("identity_mismatch");
    expect(result.readyForCutover).toBe(false);
    expect(fileSet(path)).toEqual(before);
  });

  it("separates unverified import manifest metadata from store-verify's application proof", async () => {
    const path = createStore(createEmptyDataset());
    const database = new Database(path);
    // A digest-shaped stored manifest is metadata, even when its payload has not been proven.
    database.prepare("INSERT INTO store_import_manifest(singleton, payload_json, payload_hash) VALUES (1, ?, ?)").run("{}", "a".repeat(64));
    database.close();
    const before = fileSet(path);
    const result = await inspectSqliteStore(path, { expectedImportManifestHash: "a".repeat(64) });
    expect(result.identity).toMatchObject({ status: "matched", importManifestHash: "a".repeat(64), evidence: "unverified_metadata" });
    expect(result.applicationVerification.status).toBe("not_run");
    expect(result.applicationVerification.action).toContain("store-verify");
    expect(result.readyForCutover).toBe(false);
    expect(fileSet(path)).toEqual(before);
  });

  it("reports a renamed selected file and preserves orphaned sidecars instead of creating a store", async () => {
    const path = createStore();
    const moved = join(directory, "renamed.sqlite");
    renameSync(path, moved);
    writeFileSync(`${path}-wal`, Buffer.from("synthetic remaining WAL"));
    const movedBefore = fileSet(moved);
    const sidecarsBefore = fileSet(path);
    const result = await inspectSqliteStore(path);
    expect(categories(result)).toEqual(["missing_file"]);
    expect(result.files.database.present).toBe(false);
    expect(result.files.wal.present).toBe(true);
    expect(existsSync(path)).toBe(false);
    expect(fileSet(path)).toEqual(sidecarsBefore);
    expect(fileSet(moved)).toEqual(movedBefore);
  });

  it("refuses unrelated SQLite and non-SQLite files without quoting stored data", async () => {
    const unrelated = join(directory, "other.sqlite");
    const database = new Database(unrelated);
    database.exec("CREATE TABLE unrelated(value TEXT); PRAGMA user_version = 6;");
    database.close();
    expect(categories(await inspectSqliteStore(unrelated))).toContain("wrong_file");
    const text = join(directory, "other.data");
    const secret = ["sk", "FAKE_TEST_TOKEN_diagnostics_not_a_database"].join("-");
    writeFileSync(text, secret);
    const result = await inspectSqliteStore(text);
    expect(categories(result)).toContain("wrong_file");
    expect(JSON.stringify(result)).not.toContain(secret);
    expect(readFileSync(text, "utf8")).toBe(secret);
  });

  it("detects damaged SQLite btrees without changing damaged bytes", async () => {
    const path = createStore();
    const bytes = readFileSync(path);
    bytes.fill(0, 100, Math.min(bytes.length, 4096));
    writeFileSync(path, bytes);
    const before = fileSet(path);
    const result = await inspectSqliteStore(path);
    expect(categories(result)).toContain("engine_corruption");
    expect(result.engine.status).toBe("failed");
    expect(fileSet(path)).toEqual(before);
  });

  it("runs real CHECK-constraint verification only on the private copy and redacts failures", async () => {
    const path = createStore();
    const secret = ["sk", "FAKE_TEST_TOKEN_diagnostics_bad_identity"].join("-");
    const database = new Database(path);
    database.pragma("ignore_check_constraints = ON");
    database.prepare("UPDATE store_seed_identity SET seed_hash = ? WHERE singleton = 1").run(secret);
    database.close();
    const before = fileSet(path);
    const result = await inspectSqliteStore(path);
    expect(categories(result)).toContain("engine_corruption");
    expect(result.engine.scope).toBe("isolated_copy");
    expect(JSON.stringify(result)).not.toContain(secret);
    expect(fileSet(path)).toEqual(before);
  });

  it("reports live WAL growth and leaves database, WAL, and SHM byte-for-byte unchanged", async () => {
    const path = createStore();
    const writer = new Database(path); sources.push(writer);
    writer.pragma("wal_autocheckpoint = 0");
    writer.exec("CREATE TABLE diagnostic_fixture(value TEXT); INSERT INTO diagnostic_fixture(value) VALUES ('committed only in WAL');");
    expect(statSync(`${path}-wal`).size).toBeGreaterThan(0);
    const before = liveFileSet(path);
    const result = await inspectSqliteStore(path, { maxWalBytes: 1 });
    expect(categories(result)).toContain("wal_budget_exceeded");
    expect(categories(result)).toContain("wal_requires_snapshot");
    expect(result.engine.status).toBe("not_checked");
    expect(result.schema.status).toBe("unknown");
    expect(result.identity.status).toBe("unavailable");
    expect(liveFileSet(path)).toEqual(before);
  });

  it("observes an actual exclusive SQLite writer lock without opening or unblocking its source", async () => {
    const path = createStore();
    const writer = new Database(path); sources.push(writer);
    writer.pragma("journal_mode = DELETE");
    writer.exec("BEGIN EXCLUSIVE");
    try {
      const before = liveFileSet(path);
      const result = await inspectSqliteStore(path);
      if (process.platform === "linux" && result.locks.evidence === "linux_proc_locks") {
        expect(result.locks.status).toBe("writer_observed");
        expect(categories(result)).toContain("busy_lock");
        expect(result.engine.status).toBe("not_checked");
      } else {
        expect(result.locks.status).toBe("unavailable");
        expect(categories(result)).toContain("lock_inspection_unavailable");
      }
      expect(writer.inTransaction).toBe(true);
      expect(liveFileSet(path)).toEqual(before);
    } finally { writer.exec("ROLLBACK"); }
  });

  it("preserves an active rollback journal without hidden recovery", async () => {
    const path = createStore();
    const writer = new Database(path); sources.push(writer);
    writer.pragma("journal_mode = DELETE");
    writer.exec("BEGIN IMMEDIATE; CREATE TABLE diagnostic_uncommitted(value TEXT);");
    try {
      expect(statSync(`${path}-journal`).size).toBeGreaterThan(0);
      const before = liveFileSet(path);
      const result = await inspectSqliteStore(path);
      expect(categories(result)).toContain("journal_requires_recovery");
      expect(result.engine.status).toBe("not_checked");
      expect(liveFileSet(path)).toEqual(before);
      expect(writer.inTransaction).toBe(true);
    } finally { writer.exec("ROLLBACK"); }
  });

  it("bounds oversized sparse-file inspection without scanning or allocating its full size", async () => {
    const path = createStore();
    truncateSync(path, 32 * 1024 * 1024);
    const before = statSync(path);
    const result = await inspectSqliteStore(path, { maxScanBytes: 1_024, maxDatabaseBytes: 1_024 });
    expect(categories(result)).toContain("database_budget_exceeded");
    expect(categories(result)).toContain("scan_budget_exceeded");
    expect(result.engine.status).toBe("not_checked");
    expect(result.files.database.bytes).toBe(32 * 1024 * 1024);
    const after = statSync(path);
    expect({ size: after.size, mtime: after.mtimeMs, ctime: after.ctimeMs }).toEqual({ size: before.size, mtime: before.mtimeMs, ctime: before.ctimeMs });
  });

  it("refuses source, parent, sidecar symlinks and hard-linked aliases", async () => {
    const path = createStore();
    const sourceAlias = join(directory, "alias.sqlite");
    symlinkSync(path, sourceAlias);
    expect(categories(await inspectSqliteStore(sourceAlias))).toContain("unsafe_path");
    const parentAlias = join(directory, "alias-directory");
    symlinkSync(directory, parentAlias, "dir");
    expect(categories(await inspectSqliteStore(join(parentAlias, "hub.sqlite")))).toContain("unsafe_path");
    symlinkSync(join(directory, "missing-sidecar"), `${path}-wal`);
    expect(categories(await inspectSqliteStore(path))).toContain("unsafe_path");
    rmSync(`${path}-wal`);
    const hardAlias = join(directory, "hard.sqlite");
    linkSync(path, hardAlias);
    expect(categories(await inspectSqliteStore(hardAlias))).toContain("unsafe_path");
    expect(statSync(path).nlink).toBe(2);
  });

  it("hard-terminates inspection and cleans its private scratch while keeping skipped checks unknown", async () => {
    const path = createStore();
    const before = fileSet(path);
    const result = await inspectSqliteStore(path, { deadlineMs: 1 });
    expect(categories(result)).toEqual(["deadline_exceeded"]);
    expect(result.files.database.present).toBeNull();
    expect(result.engine.status).toBe("not_checked");
    expect(result.durationMs).toBeLessThan(5_000);
    expect(fileSet(path)).toEqual(before);
    expect(readdirSync(tmpdir()).filter((entry) => entry.startsWith(`serai-sqlite-inspect-${process.pid}-`))).toEqual([]);
  });

  it("invalidates the copied view when the original changes during a bounded scan", async () => {
    const path = createStore();
    truncateSync(path, 64 * 1024 * 1024);
    let tick = Date.now();
    const writer = setInterval(() => { tick += 2; utimesSync(path, tick / 1000, tick / 1000); }, 1);
    try {
      const result = await inspectSqliteStore(path, { deadlineMs: 10_000, maxScanBytes: 64 * 1024 * 1024 });
      expect(categories(result)).toContain("source_changed");
      expect(result.engine.status).toBe("not_checked");
      expect(result.schema.status).toBe("unknown");
      expect(result.identity.status).toBe("unavailable");
    } finally { clearInterval(writer); }
  });

  it("rejects invalid budgets and digest inputs without starting an inspection", async () => {
    const path = join(directory, "missing.sqlite");
    await expect(inspectSqliteStore(path, { maxScanBytes: -1 })).rejects.toThrow("budgets");
    await expect(inspectSqliteStore(path, { deadlineMs: 60_001 })).rejects.toThrow("budgets");
    await expect(inspectSqliteStore(path, { expectedSeedHash: "not-a-digest" })).rejects.toThrow("digests");
    expect(readdirSync(directory)).toEqual([]);
  });

  it("runs the actual worker from a minified built consumer without relative worker assets", async () => {
    const path = createStore();
    const bundle = join(directory, "consumer.mjs");
    const require = createRequire(import.meta.url);
    const esbuild = require("../../../apps/cli/node_modules/esbuild") as { build(options: Record<string, unknown>): Promise<void> };
    await esbuild.build({
      stdin: {
        contents: 'import { inspectSqliteStore } from "./src/store/sqlite-diagnostics.ts"; console.log(JSON.stringify(await inspectSqliteStore(process.argv[2])));',
        resolveDir: process.cwd(), sourcefile: "diagnostic-consumer.ts", loader: "ts"
      },
      outfile: bundle, bundle: true, minify: true, platform: "node", format: "esm", target: "node22",
      external: ["better-sqlite3", "gpt-tokenizer", "@cedar-policy/cedar-wasm", "@supabase/supabase-js"],
      banner: { js: `import { createRequire as __diagnosticRequire } from 'node:module'; const require = __diagnosticRequire(${JSON.stringify(import.meta.url)});` },
      logLevel: "silent"
    });
    // The bundled program requires only its external installed native driver. Put its normal
    // node_modules resolution beside the artifact; no source worker file is copied there.
    symlinkSync(join(process.cwd(), "node_modules"), join(directory, "node_modules"), "dir");
    const before = fileSet(path);
    const run = spawnSync(process.execPath, [bundle, path], { encoding: "utf8", timeout: 10_000 });
    expect(run.status, run.stderr).toBe(0);
    const result = JSON.parse(run.stdout) as SqliteDiagnosticResult;
    expect(result.engine.status).toBe("ok");
    expect(result.schema.status).toBe("supported");
    expect(result.sourceOpenedBySqlite).toBe(false);
    expect(fileSet(path)).toEqual(before);
  });
});
