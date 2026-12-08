import { createHash } from "node:crypto";
import { spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { once } from "node:events";
import { appendFileSync, chmodSync, existsSync, linkSync, mkdirSync, mkdtempSync, realpathSync, readdirSync, readFileSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import Database from "better-sqlite3";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createDemoDataset } from "../src/fixtures.js";
import { createReceipt } from "../src/receipt.js";
import { createEmptyDataset } from "../src/store/empty-dataset.js";
import { inspectSqliteBackupPolicy, parseSqliteBackupPolicy, runSqliteBackupPolicy, SqliteBackupPolicyError } from "../src/store/sqlite-backup-policy.js";
import type { SqliteBackupPolicy } from "../src/store/sqlite-backup-policy.js";
import { hashPolicyFile } from "../src/store/sqlite-backup-policy-files.js";
import { captureSqliteRecoveryIdentity } from "../src/store/sqlite-recovery.js";
import { SqliteHubStore } from "../src/store/sqlite.js";
import { importSupabaseToSqlite } from "../src/store/supabase-sqlite-import.js";
import { SUPABASE_IMPORT_DOMAINS } from "../src/supabase/import-domains.js";

const directories: string[] = [];
const stores: SqliteHubStore[] = [];
const children: ChildProcess[] = [];
const packageDirectory = dirname(dirname(fileURLToPath(import.meta.url)));

afterEach(async () => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  for (const child of children.splice(0)) {
    if (child.exitCode === null && child.signalCode === null) {
      const exited = once(child, "exit"); child.kill("SIGKILL"); await exited;
    }
  }
  for (const store of stores.splice(0)) { try { store.close(); } catch { /* already closed */ } }
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

async function fixture(seeded = false) {
  const directory = realpathSync(mkdtempSync(join(tmpdir(), "serai-policy-test-"))); directories.push(directory);
  const source = join(directory, "live.sqlite");
  const seed = seeded ? createDemoDataset() : createEmptyDataset();
  const store = new SqliteHubStore(seed, source); stores.push(store);
  const expectedIdentity = await captureSqliteRecoveryIdentity({ source, seed });
  const policy: SqliteBackupPolicy = { id: "fixture", directory: join(directory, "backups"), maxAgeMs: 60_000, retainedGenerations: 2, diskBudgetBytes: 100_000_000 };
  return { directory, source, seed, store, expectedIdentity, policy };
}
function append(store: SqliteHubStore, tag: string) {
  return store.appendReceipt(createReceipt({ workspaceId: "fixture-workspace", actorId: "fixture-agent", toolName: "fixture.policy", riskLevel: "read", status: "executed", input: { tag } }));
}
function hash(path: string) { return createHash("sha256").update(readFileSync(path)).digest("hex"); }
function manifestPath(directory: string, id: string) { return join(directory, `serai-backup-${id}.manifest.json`); }
function completePath(directory: string, id: string) { return join(directory, `serai-backup-${id}.complete.json`); }
function snapshotPath(directory: string, id: string) { return join(directory, `serai-backup-${id}.sqlite`); }
function startWorker(args: string[], fixtureDirectory: string) {
  const child = spawn(process.execPath, ["--import", "tsx", "test/fixtures/sqlite-backup-policy-worker.ts", ...args], {
    cwd: packageDirectory, env: { PATH: process.env.PATH, HOME: fixtureDirectory, USERPROFILE: fixtureDirectory,
      ...(process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}) }, stdio: ["ignore", "pipe", "pipe"]
  });
  children.push(child); return child;
}

describe("SQLite backup policy and recovery evidence", () => {
  it("requires explicit positive bounded policy fields and refuses unknown options", () => {
    const policy = { id: "operator_daily", directory: "private", maxAgeMs: 1000, retainedGenerations: 1, diskBudgetBytes: 1 };
    expect(parseSqliteBackupPolicy(policy).directory).toBe(join(process.cwd(), "private"));
    for (const invalid of [null, { ...policy, retainedGenerations: 0 }, { ...policy, retainedGenerations: 1001 }, { ...policy, maxAgeMs: NaN }, { ...policy, diskBudgetBytes: -1 }, { ...policy, deleteForeignFiles: true }]) {
      expect(() => parseSqliteBackupPolicy(invalid)).toThrow(/policy requires/u);
    }
  });

  it.skipIf(process.platform === "win32")("uses private rehearsal scratch through a symlinked system temporary directory", async () => {
    const context = await fixture();
    const temporaryAlias = join(context.directory, "temporary-alias");
    symlinkSync(context.directory, temporaryAlias, "dir");
    vi.stubEnv("TMPDIR", temporaryAlias);
    const result = await runSqliteBackupPolicy(context);
    expect(result.status).toBe("completed");
    expect(result.inspection.latestUsable?.recoveryEvidence.drill.persistedReopen).toBe("verified");
    expect(result.inspection.latestUsable?.path).toBe(join(context.policy.directory, result.generation.snapshot.file));
    await expect(runSqliteBackupPolicy({ ...context, policy: { ...context.policy, directory: join(temporaryAlias, "foreign-policy") } }))
      .rejects.toMatchObject({ code: "unsafe_path" });
  });

  it("records a seeded WAL snapshot's application proof, custody limits and conservative capture window", async () => {
    const context = await fixture(true);
    const before = context.store.snapshot().receipts.length;
    const result = await runSqliteBackupPolicy({ ...context, runtimeVersion: "fixture-revision-1", custody: { signing: "retained-separately", encryption: "unknown" },
      onStage(stage) { if (stage === "snapshot-created") append(context.store, "after-snapshot"); } });
    expect(result.status).toBe("completed");
    expect(result.generation.recoveryEvidence.recoveryPoint.receipts).toBe(before);
    expect(context.store.snapshot().receipts).toHaveLength(before + 1);
    expect(result.generation.recoveryEvidence.verification).toMatchObject({ sourceSchema: 6, candidateSchema: 6, engine: "integrity-and-foreign-keys-verified", runtime: "journal-receipts-and-projections-verified", import: null });
    expect(result.generation.recoveryEvidence.drill).toMatchObject({ isolated: true, persistedReopen: "verified", workflowRoundTrip: "claim-complete-reopen-verified" });
    expect(result.generation.recoveryEvidence.custody.signing).toEqual({ declaration: "retained-separately", proof: "unverified" });
    expect(result.inspection, JSON.stringify(result.inspection.generations)).toMatchObject({ status: "ready", concurrentRun: false, latestUsable: { applicationVerification: "recorded_for_identical_bytes", freshness: "fresh" }, inspection: { readOnly: true, complete: true } });
    const point = result.inspection.latestUsable!.path;
    expect(hash(point)).toBe(result.generation.snapshot.sha256);
    expect(statSync(point).size).toBe(result.generation.snapshot.bytes);
    const originalFiles = readdirSync(context.policy.directory).sort();
    const originalHash = hash(point);
    inspectSqliteBackupPolicy(context);
    expect(readdirSync(context.policy.directory).sort()).toEqual(originalFiles);
    expect(hash(point)).toBe(originalHash);
    expect(existsSync(point + "-wal")).toBe(false);
    expect(existsSync(point + "-shm")).toBe(false);
  });

  it("records imported-empty schema-6 verification separately from engine and runtime guarantees", async () => {
    const directory = realpathSync(mkdtempSync(join(tmpdir(), "serai-policy-import-"))); directories.push(directory);
    const source = join(directory, "imported.sqlite");
    const names = [...new Set([...Object.values(SUPABASE_IMPORT_DOMAINS).map((domain) => domain.table), "checkpoint_items", "bench_traces", "bench_experiment_events"])] as string[];
    await importSupabaseToSqlite({ resumeIdentity: "fixture-import-identity", async inventory() { return names.sort().map((name) => ({ name, order: ["id"] })); }, async page() { return { rows: [], hasMore: false }; } }, source);
    const seed = createEmptyDataset(); const expectedIdentity = await captureSqliteRecoveryIdentity({ source, seed });
    const policy = { id: "fixture", directory: join(directory, "backups"), maxAgeMs: 1000, retainedGenerations: 1, diskBudgetBytes: 100_000_000 };
    const result = await runSqliteBackupPolicy({ source, seed, policy, expectedIdentity });
    expect(result.inspection.status).toBe("ready");
    expect(result.generation.identity.importManifestHash).toMatch(/^[a-f0-9]{64}$/u);
    expect(result.generation.recoveryEvidence.verification.import).toMatchObject({ status: "verified", receiptsVerified: 0, currentReceiptsVerified: 0, exclusions: expect.arrayContaining(["auth/storage/platform configuration", "resourceMarkingHorizons"]) });
    expect(result.inspection.limits.some((limit) => limit.includes("not recorded"))).toBe(true);
  });

  it("retains recent generations, rehashes bytes and makes stale or damaged newest points visible", async () => {
    const context = await fixture();
    vi.useFakeTimers({ toFake: ["Date"] }); vi.setSystemTime(new Date("2026-10-09T12:00:00Z"));
    const first = await runSqliteBackupPolicy(context);
    vi.setSystemTime(new Date("2026-10-09T12:00:01Z")); append(context.store, "second");
    const second = await runSqliteBackupPolicy(context);
    vi.setSystemTime(new Date("2026-10-09T12:00:02Z")); append(context.store, "third");
    const third = await runSqliteBackupPolicy(context);
    expect(third.retention.deleted).toEqual([first.generation.generationId]);
    expect(existsSync(first.inspection.latestUsable!.path)).toBe(false);
    expect(existsSync(second.inspection.latestUsable!.path)).toBe(true);
    expect(third.inspection.generations.filter((row) => row.status === "usable")).toHaveLength(2);
    appendFileSync(third.inspection.latestUsable!.path, "damaged fixture bytes");
    const damaged = inspectSqliteBackupPolicy(context);
    expect(damaged.latestUsable!.generationId).toBe(second.generation.generationId);
    expect(damaged.generations.find((row) => row.generationId === third.generation.generationId)?.status).toBe("tampered");
    vi.setSystemTime(new Date("2026-10-09T12:02:00Z"));
    expect(inspectSqliteBackupPolicy(context)).toMatchObject({ status: "stale", latestUsable: { freshness: "stale", ageMs: 119_000 } });
    vi.setSystemTime(new Date("2026-10-09T11:59:00Z"));
    expect(inspectSqliteBackupPolicy(context)).toMatchObject({ status: "stale", latestUsable: { freshness: "clock_skew" } });
  });

  it("never deletes the only usable old point if the completed replacement is damaged before retention", async () => {
    const context = await fixture(); context.policy.retainedGenerations = 1;
    const old = await runSqliteBackupPolicy(context);
    const oldBytes = hash(old.inspection.latestUsable!.path);
    const next = await runSqliteBackupPolicy({ ...context, onStage(stage) {
      if (stage === "retention-started") {
        const newSnapshot = readdirSync(context.policy.directory).find((name) => name.endsWith(".sqlite") && name !== old.generation.snapshot.file)!;
        appendFileSync(join(context.policy.directory, newSnapshot), "damaged replacement");
      }
    } });
    expect(next.retention).toMatchObject({ status: "deferred", deleted: [] });
    expect(hash(old.inspection.latestUsable!.path)).toBe(oldBytes);
    expect(next.inspection.latestUsable!.generationId).toBe(old.generation.generationId);
  });

  it("reports advisory budget pressure while preserving unknown, damaged and last usable generations", async () => {
    const context = await fixture(); context.policy.retainedGenerations = 1; context.policy.diskBudgetBytes = 1;
    const first = await runSqliteBackupPolicy(context);
    const foreign = join(context.policy.directory, "operator-kept.sqlite"); writeFileSync(foreign, "foreign recovery bytes", { mode: 0o600 });
    appendFileSync(first.inspection.latestUsable!.path, "damaged");
    const second = await runSqliteBackupPolicy(context);
    expect(second.retention.deleted).toEqual([]);
    expect(second.inspection.disk).toMatchObject({ budgetMode: "advisory", overBudget: true });
    expect(second.inspection.latestUsable!.generationId).toBe(second.generation.generationId);
    expect(existsSync(first.inspection.latestUsable!.path)).toBe(true);
    expect(readFileSync(foreign, "utf8")).toBe("foreign recovery bytes");
    expect(second.inspection.preservedUnknownEntries).toBe(1);
  });

  it("preserves partial publication, rejects fabricated proof fields and never renders them", async () => {
    const context = await fixture(); const first = await runSqliteBackupPolicy(context);
    const controller = new AbortController();
    await expect(runSqliteBackupPolicy({ ...context, signal: controller.signal, onStage(stage) { if (stage === "manifest-published") controller.abort(); } })).rejects.toMatchObject({ code: "interrupted" });
    let state = inspectSqliteBackupPolicy(context);
    expect(state.latestUsable!.generationId).toBe(first.generation.generationId);
    const partial = state.generations.find((row) => row.status === "incomplete")!;
    expect(existsSync(manifestPath(context.policy.directory, partial.generationId))).toBe(true);
    expect(existsSync(completePath(context.policy.directory, partial.generationId))).toBe(false);
    const manifest = manifestPath(context.policy.directory, first.generation.generationId);
    const body = JSON.parse(readFileSync(manifest, "utf8")) as { recoveryEvidence: Record<string, unknown> };
    body.recoveryEvidence.secretFixture = ["sk", "FAKE_TEST_TOKEN_xxxx"].join("-");
    writeFileSync(manifest, JSON.stringify(body));
    // Even a recomputed unkeyed metadata digest does not make an unknown proof field valid.
    const complete = completePath(context.policy.directory, first.generation.generationId);
    const marker = JSON.parse(readFileSync(complete, "utf8")) as Record<string, unknown>;
    marker.manifestSha256 = hash(manifest); writeFileSync(complete, JSON.stringify(marker));
    state = inspectSqliteBackupPolicy(context);
    expect(state.latestUsable).toBeNull();
    expect(state.generations.find((row) => row.generationId === first.generation.generationId)?.status).toBe("tampered");
    expect(JSON.stringify(state)).not.toContain("FAKE_TEST_TOKEN");
    const retry = await runSqliteBackupPolicy(context);
    expect(retry.retention.deleted).toEqual([]);
    expect(existsSync(manifest)).toBe(true);
    expect(existsSync(snapshotPath(context.policy.directory, partial.generationId))).toBe(true);
  });

  it("rejects unknown nested policy fields even if the metadata digest was recomputed", async () => {
    const context = await fixture(); const completed = await runSqliteBackupPolicy(context);
    const manifest = manifestPath(context.policy.directory, completed.generation.generationId);
    const body = JSON.parse(readFileSync(manifest, "utf8")) as { policy: Record<string, unknown> };
    body.policy.directory = ["sk", "FAKE_TEST_TOKEN_hidden_policy_directory"].join("-");
    writeFileSync(manifest, JSON.stringify(body));
    const markerPath = completePath(context.policy.directory, completed.generation.generationId);
    const marker = JSON.parse(readFileSync(markerPath, "utf8")) as Record<string, unknown>;
    marker.manifestSha256 = hash(manifest); writeFileSync(markerPath, JSON.stringify(marker));
    const result = inspectSqliteBackupPolicy(context);
    expect(result.latestUsable).toBeNull();
    expect(result.generations[0]).toMatchObject({ status: "tampered", reason: "manifest_or_ownership_mismatch" });
    expect(JSON.stringify(result)).not.toContain("FAKE_TEST_TOKEN");
  });

  it("bounds inventory, metadata and hash reads without claiming unchecked recovery points are usable", async () => {
    const context = await fixture(); const created = await runSqliteBackupPolicy(context);
    expect(inspectSqliteBackupPolicy({ ...context, limits: { maxHashBytes: 1 } })).toMatchObject({ status: "limited", latestUsable: null, inspection: { hashedBytes: 0, complete: false } });
    expect(inspectSqliteBackupPolicy({ ...context, limits: { maxEntries: 1 } })).toMatchObject({ status: "limited", inspection: { truncated: true, complete: false } });
    const manifest = manifestPath(context.policy.directory, created.generation.generationId);
    writeFileSync(manifest, "x".repeat(128 * 1024 + 1));
    const inspection = inspectSqliteBackupPolicy(context);
    expect(inspection.latestUsable).toBeNull();
    expect(inspection.generations[0]).toMatchObject({ status: "unverified_limit", reason: "inspection_limit" });
  });

  it("charges an attempted byte scan when the file changes, while early byte-limit refusal reads nothing", async () => {
    const context = await fixture(); const point = await runSqliteBackupPolicy(context);
    const path = point.inspection.latestUsable!.path; const originalBytes = statSync(path).size;
    let charged = 0;
    expect(() => hashPolicyFile(path, originalBytes, (bytes) => { charged += bytes; appendFileSync(path, "changed during verification"); })).toThrow(/changed while it was verified/u);
    expect(charged).toBe(originalBytes);
    let attempted = 0;
    expect(() => hashPolicyFile(path, 1, () => { attempted++; })).toThrow(/byte limit/u);
    expect(attempted).toBe(0);
  });

  it("refuses independently wrong identity, source renames, occupied directories, linked files and unsafe parents", async () => {
    const context = await fixture(); const point = await runSqliteBackupPolicy(context);
    const wrongIdentity = { ...context.expectedIdentity, seedHash: "f".repeat(64) };
    expect(() => inspectSqliteBackupPolicy({ ...context, expectedIdentity: wrongIdentity })).toThrow(/another store or scope/u);
    await expect(runSqliteBackupPolicy({ ...context, expectedIdentity: wrongIdentity })).rejects.toMatchObject({ code: "identity_mismatch" });
    context.store.close();
    const renamed = join(context.directory, "renamed.sqlite"); renameSync(context.source, renamed);
    await expect(runSqliteBackupPolicy({ ...context, source: renamed })).rejects.toMatchObject({ code: "source_changed" });
    const occupied = join(context.directory, "occupied"); mkdirSync(occupied, { mode: 0o700 }); writeFileSync(join(occupied, "keep"), "kept", { mode: 0o600 });
    await expect(runSqliteBackupPolicy({ ...context, source: renamed, policy: { ...context.policy, directory: occupied } })).rejects.toMatchObject({ code: "unowned_directory" });
    expect(readFileSync(join(occupied, "keep"), "utf8")).toBe("kept");
    const hardlink = join(context.directory, "external-reference"); linkSync(point.inspection.latestUsable!.path, hardlink);
    expect(inspectSqliteBackupPolicy(context).generations[0]).toMatchObject({ status: "unavailable", reason: "unsafe_file" });
    expect(existsSync(hardlink)).toBe(true);
    if (process.platform !== "win32") {
      const alias = join(context.directory, "alias"); symlinkSync(context.policy.directory, alias);
      expect(() => inspectSqliteBackupPolicy({ ...context, policy: { ...context.policy, directory: alias } })).toThrow(/no symbolic links/u);
      const publicDirectory = join(context.directory, "public"); mkdirSync(publicDirectory, { mode: 0o755 }); chmodSync(publicDirectory, 0o755);
      await expect(runSqliteBackupPolicy({ ...context, source: renamed, policy: { ...context.policy, directory: publicDirectory } })).rejects.toMatchObject({ code: "unsafe_directory" });
    }
  });

  it("holds one cooperative writer and does not reclaim malformed lock metadata", async () => {
    const context = await fixture();
    let held!: () => void; const reached = new Promise<void>((resolve) => { held = resolve; });
    let continueRun!: () => void; const released = new Promise<void>((resolve) => { continueRun = resolve; });
    const running = runSqliteBackupPolicy({ ...context, async onStage(stage) { if (stage === "locked") { held(); await released; } } });
    await reached;
    try { await expect(runSqliteBackupPolicy(context)).rejects.toMatchObject({ code: "policy_busy" }); }
    finally { continueRun(); }
    await running;
    const lock = join(context.policy.directory, ".serai-backup-policy.lock"); writeFileSync(lock, "{incomplete", { mode: 0o600 });
    await expect(runSqliteBackupPolicy(context)).rejects.toMatchObject({ code: "untrusted_lock" });
    expect(readFileSync(lock, "utf8")).toBe("{incomplete");
  });

  it("does not leak a stored table name from a real SQLite integrity failure", async () => {
    const context = await fixture();
    const fake = ["sk", "FAKE_TEST_TOKEN_policy_error"].join("-");
    const database = new Database(context.source);
    try { database.exec(`CREATE TABLE "${fake}" (value INTEGER CHECK(value>0)); PRAGMA ignore_check_constraints=ON; INSERT INTO "${fake}" VALUES (0);`); }
    finally { database.close(); }
    const failure = await runSqliteBackupPolicy(context).then(() => null, (error: unknown) => error);
    expect(failure).toMatchObject({ name: "SqliteBackupPolicyError", code: "operation_failed", stage: "snapshot", snapshotExists: false, completedEvidenceExists: false });
    expect(String(failure)).not.toContain(fake);
    expect(JSON.stringify(failure)).not.toContain("FAKE_TEST_TOKEN");
    expect(inspectSqliteBackupPolicy(context).latestUsable).toBeNull();
  });

  it("does not trust codes or messages on exported errors forged by a callback or input accessor", async () => {
    const context = await fixture(); const retained = await runSqliteBackupPolicy(context);
    const fake = ["sk", "FAKE_TEST_TOKEN_forged_policy_error"].join("-");
    const callbackFailure = await runSqliteBackupPolicy({ ...context, onStage(stage) {
      if (stage === "manifest-published") throw new SqliteBackupPolicyError(fake, fake);
    } }).then(() => null, (error: unknown) => error);
    expect(callbackFailure).toMatchObject({ name: "SqliteBackupPolicyError", code: "observer_failed", stage: "manifest-publication", snapshotExists: true, completedEvidenceExists: false });
    expect(String(callbackFailure)).not.toContain(fake);
    expect(JSON.stringify(callbackFailure)).not.toContain("FAKE_TEST_TOKEN");
    expect(inspectSqliteBackupPolicy(context).latestUsable!.generationId).toBe(retained.generation.generationId);
    // Accessor failures reach the outer boundary directly, independently of the observer guard.
    for (const code of [fake, "source_changed"]) {
      const failure = await runSqliteBackupPolicy({ ...context, get runtimeVersion(): string { throw new SqliteBackupPolicyError(code, fake); } })
        .then(() => null, (error: unknown) => error);
      expect(failure).toMatchObject({ name: "SqliteBackupPolicyError", code: code === fake ? "operation_failed" : "source_changed", stage: "validate" });
      expect(String(failure)).not.toContain(fake);
      expect(JSON.stringify(failure)).not.toContain("FAKE_TEST_TOKEN");
    }
  });

  it("recovers after a real process dies between manifest and completion, preserving the interrupted generation", async () => {
    const context = await fixture(); context.policy.retainedGenerations = 1;
    const first = await runSqliteBackupPolicy(context);
    context.store.close();
    const identityFile = join(context.directory, "identity.json"); writeFileSync(identityFile, JSON.stringify(context.expectedIdentity), { mode: 0o600 });
    const crashed = startWorker(["crash", context.source, context.policy.directory, identityFile], context.directory);
    let errors = ""; crashed.stderr!.on("data", (chunk) => { errors += String(chunk); });
    const [code, signal] = await once(crashed, "exit");
    expect(code !== 0 || signal !== null, errors).toBe(true);
    const interrupted = inspectSqliteBackupPolicy(context);
    expect(interrupted.generations.some((row) => row.status === "incomplete"), errors).toBe(true);
    const incomplete = interrupted.generations.find((row) => row.status === "incomplete")!;
    expect(interrupted.latestUsable!.generationId).toBe(first.generation.generationId);
    const retry = await runSqliteBackupPolicy(context);
    expect(retry.inspection.latestUsable!.generationId).toBe(retry.generation.generationId);
    expect(existsSync(snapshotPath(context.policy.directory, incomplete.generationId))).toBe(true);
    expect(existsSync(manifestPath(context.policy.directory, incomplete.generationId))).toBe(true);
    expect(existsSync(join(context.policy.directory, ".serai-backup-policy.lock"))).toBe(false);
  }, 30_000);

  it("finishes recovery drills while a separate fixture process keeps committing receipts", async () => {
    const context = await fixture(); context.store.close();
    const writer = startWorker(["writer", context.source], context.directory);
    let errors = ""; writer.stderr!.on("data", (chunk) => { errors += String(chunk); });
    await new Promise<void>((resolveReady, reject) => {
      const timeout = setTimeout(() => reject(new Error(`Fixture writer did not become ready: ${errors}`)), 15_000);
      writer.stdout!.on("data", (chunk) => { if (String(chunk).includes("ready")) { clearTimeout(timeout); resolveReady(); } });
      writer.once("exit", () => { clearTimeout(timeout); reject(new Error(`Fixture writer exited: ${errors}`)); });
    });
    const observer = new Database(context.source, { readonly: true, fileMustExist: true });
    try {
      const before = Number(observer.prepare("SELECT count(*) FROM store_events").pluck().get());
      const result = await runSqliteBackupPolicy(context);
      const after = Number(observer.prepare("SELECT count(*) FROM store_events").pluck().get());
      expect(writer.exitCode, errors).toBeNull();
      expect(after).toBeGreaterThan(before);
      expect(result.generation.recoveryEvidence.recoveryPoint.journalEvents).toBeGreaterThanOrEqual(before);
      expect(result.generation.recoveryEvidence.recoveryPoint.journalEvents).toBeLessThanOrEqual(after);
      expect(result.generation.recoveryEvidence.drill).toMatchObject({ persistedReopen: "verified", workflowRoundTrip: "claim-complete-reopen-verified" });
      expect(result.inspection.latestUsable!.generationId).toBe(result.generation.generationId);
    } finally { observer.close(); }
    const exited = once(writer, "exit"); writer.kill("SIGTERM"); await exited;
  }, 30_000);
});
