import { createHash } from "node:crypto";
import {
  appendFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type {
  BenchExperimentEventRecord,
  BenchTraceRecord
} from "../src/bench-trace/index.js";
import { createReceipt } from "../src/receipt.js";
import type { LatencySpanRecord } from "../src/latency/index.js";
import { createEmptyDataset } from "../src/store/in-memory.js";
import { JsonlHubStore } from "../src/store/jsonl.js";
import type { StoreEvent } from "../src/store/jsonl-events.js";
import {
  jsonlMigrationSourcePaths,
  migrateJsonlToSqlite,
  migrateJsonlToSqliteWithDefaultTarget,
  rollbackSqliteSwitch,
  type CanonicalEventMigrationEnvelope,
  type JsonlToSqliteMigrationTarget,
  type JsonlToSqliteTargetFactory,
  type SqliteMigrationSidecarKind
} from "../src/store/sqlite-migration.js";
import {
  openSqliteDatabase,
  type SqliteDatabase
} from "../src/store/sqlite-schema.js";
import { SqliteHubStore } from "../src/store/sqlite.js";
import type { WorkspaceTuningOverrideRecord } from "../src/tuning/index.js";
import type { HubDataset, ToolCallReceipt } from "../src/types.js";
import { sha256 } from "../src/receipt.js";

const WORKSPACE_ID = "ws-migration";
const PROJECT_ID = "project-migration";
const ACTOR_ID = "actor-migration";
const NOW = "2026-07-13T06:00:00.000Z";

/**
 * Whether this account may create a symbolic link. Windows refuses it with EPERM unless the
 * account holds the symlink privilege (elevation or Developer Mode); any other failure is a real
 * fixture fault and is rethrown instead of being read as "not capable".
 */
const canCreateSymlinks = (() => {
  const probe = mkdtempSync(join(tmpdir(), "serai-sqlite-migration-symlink-probe-"));
  try {
    writeFileSync(join(probe, "target"), "probe");
    symlinkSync(join(probe, "target"), join(probe, "alias"));
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EPERM") return false;
    throw error;
  } finally {
    rmSync(probe, { recursive: true, force: true });
  }
})();

function rawHash(value: Buffer | string): string {
  return createHash("sha256").update(value).digest("hex");
}

function trace(id = "00000000-0000-4000-8000-000000000a01"): BenchTraceRecord {
  return {
    id,
    at: NOW,
    workspaceId: WORKSPACE_ID,
    projectId: PROJECT_ID,
    actorId: ACTOR_ID,
    surface: "codex",
    sessionRef: "migration-session",
    decisionKind: "hints.skills",
    inputsRef: {},
    payload: { kind: "hints.skills", limit: 2, candidates: [] },
    timingMs: 5,
    tuningVersion: "default",
    codeVersion: "migration-test"
  };
}

function experiment(): BenchExperimentEventRecord {
  return {
    id: "00000000-0000-4000-8000-000000000a02",
    at: NOW,
    completedAt: NOW,
    workspaceId: WORKSPACE_ID,
    projectId: PROJECT_ID,
    runId: "migration-run",
    adapter: "codex",
    battery: "sqlite-migration-v1",
    codeVersion: "migration-test",
    tuningVersion: "default",
    runStatus: "completed",
    expectedArmCells: 1,
    scenarioId: "migration-scenario",
    arm: "hub-candidate",
    scorerVersion: "score-v1",
    traceRefs: [trace().id]
  };
}

function latency(): LatencySpanRecord {
  return {
    id: "00000000-0000-4000-8000-000000000a03",
    traceId: trace().id,
    at: NOW,
    workspaceId: WORKSPACE_ID,
    projectId: PROJECT_ID,
    actorId: ACTOR_ID,
    surface: "codex",
    sessionRef: "migration-session",
    unitKind: "store",
    unitName: "jsonl-to-sqlite",
    startOffsetMs: 0,
    durationMs: 8,
    status: "ok",
    codeVersion: "migration-test",
    sampleRate: 1
  };
}

function tuningVersions(): WorkspaceTuningOverrideRecord[] {
  const proposed: WorkspaceTuningOverrideRecord = {
    id: "00000000-0000-4000-8000-000000000a04",
    workspaceId: WORKSPACE_ID,
    projectId: PROJECT_ID,
    revision: 1,
    values: { "embedding.defaultBatchConcurrency": 3 },
    status: "proposed",
    proposedBy: ACTOR_ID,
    proposedAt: NOW
  };
  return [
    proposed,
    {
      ...proposed,
      status: "active",
      activatedAt: "2026-07-13T06:01:00.000Z",
      activationReceiptId: "00000000-0000-4000-8000-000000000a05"
    }
  ];
}

function receiptEntity(event: StoreEvent): string | null {
  if ("record" in event && event.record && typeof event.record === "object" && "id" in event.record) {
    const id = (event.record as { id?: unknown }).id;
    return typeof id === "string" ? id : null;
  }
  return null;
}

function insertReceiptProjection(database: SqliteDatabase, receipt: ToolCallReceipt): void {
  database.prepare(
    "INSERT INTO tool_call_receipts(" +
    "id, workspace_id, project_id, actor_id, session_id, approval_id, " +
    "tool_name, risk, input_hash, output_hash, status, previous_receipt_hash, " +
    "receipt_hash, idempotency_key, request_hash, sequence, safe_summary_json, " +
    "metadata_json, started_at, completed_at, origin" +
    ") VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'journal')"
  ).run(
    receipt.id,
    receipt.workspaceId,
    receipt.projectId ?? null,
    receipt.actorId,
    receipt.sessionId ?? null,
    receipt.approvalId ?? null,
    receipt.toolName,
    receipt.riskLevel,
    receipt.inputHash,
    receipt.outputHash ?? null,
    receipt.status,
    receipt.previousReceiptHash ?? null,
    receipt.receiptHash,
    receipt.idempotencyKey ?? null,
    receipt.requestHash ?? null,
    receipt.sequence,
    receipt.safeSummary === undefined ? null : JSON.stringify(receipt.safeSummary),
    JSON.stringify(receipt.metadata ?? {}),
    receipt.startedAt,
    receipt.completedAt ?? null
  );
}

function sidecarTimestamp(record: {
  at?: string;
  proposedAt?: string;
  activatedAt?: string;
  supersededAt?: string;
}): string {
  return record.activatedAt ?? record.supersededAt ?? record.proposedAt ?? record.at ?? NOW;
}

class TestMigrationTarget implements JsonlToSqliteMigrationTarget {
  private readonly database: SqliteDatabase;
  private readonly shadowPath: string;
  private closed = false;

  constructor(
    private readonly sqlitePath: string,
    private readonly seed: HubDataset,
    private readonly migrationId: string
  ) {
    this.database = openSqliteDatabase(sqlitePath);
    this.shadowPath = `${sqlitePath}.projection.jsonl`;
  }

  importCanonicalEventEnvelopes(
    envelopes: readonly CanonicalEventMigrationEnvelope[]
  ): void {
    const insertEvent = this.database.prepare(
      "INSERT INTO store_events(" +
      "transaction_id, transaction_sequence, event_type, entity_id, " +
      "payload_json, payload_hash, created_at" +
      ") VALUES (?, ?, ?, ?, ?, ?, ?)"
    );
    const importBatch = this.database.transaction(() => {
      for (const envelope of envelopes) {
        if (envelope.event.type === "receipt") {
          insertReceiptProjection(this.database, envelope.event.record);
        }
        insertEvent.run(
          this.migrationId,
          envelope.ordinal,
          envelope.eventType,
          receiptEntity(envelope.event),
          envelope.payloadJson,
          envelope.payloadHash,
          NOW
        );
      }
    });
    importBatch.immediate();
    if (envelopes.length > 0) {
      appendFileSync(
        this.shadowPath,
        envelopes.map((envelope) => envelope.payloadJson).join("\n") + "\n"
      );
    }
  }

  private insertSidecars<T extends {
    id: string;
    workspaceId: string;
    projectId?: string;
    at?: string;
    proposedAt?: string;
    activatedAt?: string;
    supersededAt?: string;
  }>(kind: SqliteMigrationSidecarKind, records: readonly T[]): void {
    const insert = this.database.prepare(
      "INSERT OR IGNORE INTO store_sidecar_records(" +
      "kind, record_id, record_hash, workspace_id, project_id, recorded_at, payload_json" +
      ") VALUES (?, ?, ?, ?, ?, ?, ?)"
    );
    for (const record of records) {
      insert.run(
        kind,
        record.id,
        sha256(record),
        record.workspaceId,
        record.projectId ?? null,
        sidecarTimestamp(record),
        JSON.stringify(record)
      );
    }
  }

  private shadowStore(): JsonlHubStore {
    return new JsonlHubStore(this.seed, this.shadowPath);
  }

  async appendBenchTraces(records: BenchTraceRecord[]): Promise<void> {
    await this.shadowStore().appendBenchTraces(records);
    this.insertSidecars("bench-trace", records);
  }

  async appendBenchExperimentEvents(records: BenchExperimentEventRecord[]): Promise<void> {
    await this.shadowStore().appendBenchExperimentEvents(records);
    this.insertSidecars("bench-experiment", records);
  }

  async appendBenchLatencySpans(records: LatencySpanRecord[]): Promise<void> {
    await this.shadowStore().appendBenchLatencySpans(records);
    this.insertSidecars("bench-latency-span", records);
  }

  importWorkspaceTuningOverrideVersions(
    records: readonly WorkspaceTuningOverrideRecord[]
  ): void {
    const path = `${this.shadowPath}.tuning-overrides.jsonl`;
    if (records.length > 0) {
      appendFileSync(path, records.map((record) => JSON.stringify(record)).join("\n") + "\n");
    }
    this.insertSidecars("workspace-tuning-override", records);
  }

  snapshot(): HubDataset {
    return this.shadowStore().snapshot();
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.database.close();
    const paths = jsonlMigrationSourcePaths(this.shadowPath);
    for (const path of Object.values(paths)) rmSync(path, { force: true });
  }
}

function testTargetFactory(): JsonlToSqliteTargetFactory {
  return ({ sqlitePath, seed, migrationId }) =>
    new TestMigrationTarget(sqlitePath, seed, migrationId);
}

/** Relative path -> sha256 for every file under `directory` (directories map to "dir"). */
function directoryHashes(directory: string, prefix = ""): Record<string, string> {
  const hashes: Record<string, string> = {};
  for (const name of readdirSync(directory).sort()) {
    const path = join(directory, name);
    if (statSync(path).isDirectory()) {
      hashes[`${prefix}${name}/`] = "dir";
      Object.assign(hashes, directoryHashes(path, `${prefix}${name}/`));
    } else {
      hashes[`${prefix}${name}`] = rawHash(readFileSync(path));
    }
  }
  return hashes;
}

interface Fixture {
  directory: string;
  sourcePath: string;
  targetPath: string;
  seed: HubDataset;
  sourceHash: string;
}

async function createFixture(): Promise<Fixture> {
  const directory = realpathSync(mkdtempSync(join(tmpdir(), "serai-jsonl-sqlite-migration-")));
  const sourcePath = join(directory, "hub.jsonl");
  const targetPath = join(directory, "hub.sqlite");
  const seed = createEmptyDataset();
  const store = new JsonlHubStore(seed, sourcePath);
  store.appendReceipt(createReceipt({
    id: "00000000-0000-4000-8000-000000000a00",
    workspaceId: WORKSPACE_ID,
    projectId: PROJECT_ID,
    actorId: ACTOR_ID,
    sessionId: "migration-session",
    toolName: "hub.migration_probe",
    riskLevel: "write",
    status: "executed",
    input: { migration: true }
  }));
  await store.appendBenchTraces([trace(), trace()]);
  await store.appendBenchExperimentEvents([experiment()]);
  await store.appendBenchLatencySpans([latency()]);
  appendFileSync(
    `${sourcePath}.tuning-overrides.jsonl`,
    tuningVersions().map((record) => JSON.stringify(record)).join("\n") + "\n"
  );
  return {
    directory,
    sourcePath,
    targetPath,
    seed,
    sourceHash: rawHash(readFileSync(sourcePath))
  };
}

describe("safe JSONL to SQLite migration", () => {
  const cleanup: string[] = [];

  afterEach(() => {
    vi.useRealTimers();
    for (const directory of cleanup.splice(0)) {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it.each([
    { dryRun: true, sidecar: false },
    { dryRun: false, sidecar: false },
    { dryRun: true, sidecar: true },
    { dryRun: false, sidecar: true }
  ])("rejects a missing main source (dryRun=$dryRun, sidecar=$sidecar)", async ({ dryRun, sidecar }) => {
    const directory = realpathSync(mkdtempSync(join(tmpdir(), "serai-sqlite-missing-source-")));
    cleanup.push(directory);
    const sourcePath = join(directory, "hub.jsonl");
    const targetPath = join(directory, "hub.sqlite");
    const seed = createEmptyDataset();
    if (sidecar) {
      await new JsonlHubStore(seed, sourcePath).appendBenchTraces([trace()]);
      expect(readFileSync(`${sourcePath}.bench-traces.jsonl`, "utf8")).toContain(trace().id);
    }
    expect(existsSync(sourcePath)).toBe(false);
    const filesBefore = readdirSync(directory).sort();
    const bytesBefore = filesBefore.map((file) => readFileSync(join(directory, file)));

    await expect(migrateJsonlToSqliteWithDefaultTarget({
      jsonlPath: sourcePath, sqlitePath: targetPath, seed, dryRun,
      migrationId: "missing-source", now: () => NOW
    })).rejects.toThrow(/^JSONL main source file is required: hub\.jsonl$/);

    expect(readdirSync(directory).sort()).toEqual(filesBefore);
    expect(filesBefore.map((file) => readFileSync(join(directory, file)))).toEqual(bytesBefore);
    expect(existsSync(targetPath)).toBe(false);

    // An explicit empty main file remains valid; the sidecar still carries real data.
    if (sidecar && !dryRun) {
      appendFileSync(sourcePath, "");
      expect(existsSync(`${sourcePath}.bench-experiments.jsonl`)).toBe(false);
      const result = await migrateJsonlToSqliteWithDefaultTarget({
        jsonlPath: sourcePath, sqlitePath: targetPath, seed,
        migrationId: "empty-main", now: () => NOW
      });
      expect(result.counts.benchTraces).toBe(1);
      const reopened = new SqliteHubStore(seed, targetPath);
      try {
        expect(await reopened.listBenchTraces({ workspaceId: WORKSPACE_ID })).toEqual([trace()]);
      } finally {
        reopened.close();
      }
    }
  });

  it.each([
    { dryRun: true },
    { dryRun: false }
  ])("creates nothing for a main source in a directory that does not exist (dryRun=$dryRun)", async ({ dryRun }) => {
    const directory = realpathSync(mkdtempSync(join(tmpdir(), "serai-sqlite-missing-source-")));
    cleanup.push(directory);
    // A mistyped path: neither the source's directory nor the target's exists yet.
    const sourcePath = join(directory, "typo", "hub.jsonl");
    const targetPath = join(directory, "out", "hub.sqlite");

    await expect(migrateJsonlToSqliteWithDefaultTarget({
      jsonlPath: sourcePath, sqlitePath: targetPath, seed: createEmptyDataset(), dryRun,
      migrationId: "missing-directory", now: () => NOW
    })).rejects.toThrow(/^JSONL main source file is required: hub\.jsonl$/);

    expect(readdirSync(directory)).toEqual([]);
  });

  it("preserves an existing SQLite ledger when force migration has no main source", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(NOW));
    const directory = realpathSync(mkdtempSync(join(tmpdir(), "serai-sqlite-missing-source-")));
    cleanup.push(directory);
    const sourcePath = join(directory, "hub.jsonl");
    const targetPath = join(directory, "hub.sqlite");
    const seed = createEmptyDataset();
    const receipt = createReceipt({
      workspaceId: WORKSPACE_ID, projectId: PROJECT_ID, actorId: ACTOR_ID,
      sessionId: "migration-session", toolName: "hub.migration_probe",
      riskLevel: "write", status: "executed", input: { preserve: true }
    });
    const target = new SqliteHubStore(seed, targetPath);
    target.appendReceipt(receipt);
    const storedReceipts = target.snapshot().receipts;
    expect(storedReceipts).toHaveLength(1);
    expect(storedReceipts[0]!.id).toBe(receipt.id);
    target.close();
    const filesBefore = readdirSync(directory).sort();
    const bytesBefore = readFileSync(targetPath);

    await expect(migrateJsonlToSqliteWithDefaultTarget({
      jsonlPath: sourcePath, sqlitePath: targetPath, seed, force: true,
      migrationId: "missing-force", now: () => NOW
    })).rejects.toThrow(/^JSONL main source file is required: hub\.jsonl$/);

    expect(readdirSync(directory).sort()).toEqual(filesBefore);
    expect(readFileSync(targetPath)).toEqual(bytesBefore);
    const reopened = new SqliteHubStore(seed, targetPath);
    try {
      expect(reopened.snapshot().receipts).toEqual(storedReceipts);
    } finally {
      reopened.close();
    }
  });

  it("performs a write-free dry run with deterministic source counts", async () => {
    const fixture = await createFixture();
    cleanup.push(fixture.directory);
    let factoryCalled = false;

    const result = await migrateJsonlToSqlite({
      jsonlPath: fixture.sourcePath,
      sqlitePath: fixture.targetPath,
      seed: fixture.seed,
      dryRun: true,
      migrationId: "dry-run",
      createTarget() {
        factoryCalled = true;
        throw new Error("dry-run target factory must not run");
      }
    });

    expect(factoryCalled).toBe(false);
    expect(result).toMatchObject({
      dryRun: true,
      counts: {
        canonicalEvents: 1,
        benchTraces: 1,
        benchExperiments: 1,
        benchLatencySpans: 1,
        tuningOverrideVersions: 2,
        receipts: 1
      }
    });
    expect(existsSync(fixture.targetPath)).toBe(false);
    expect(existsSync(`${fixture.targetPath}.source-archive.dry-run`)).toBe(false);
    expect(rawHash(readFileSync(fixture.sourcePath))).toBe(fixture.sourceHash);
  });

  it("validates the real JSONL source in dry-run mode when the SQLite target already exists", async () => {
    const fixture = await createFixture();
    cleanup.push(fixture.directory);
    const existing = openSqliteDatabase(fixture.targetPath);
    existing.exec("CREATE TABLE keep_me(value TEXT)");
    existing.close();
    const targetHash = rawHash(readFileSync(fixture.targetPath));
    const logCodes: string[] = [];
    let factoryCalled = false;

    const result = await migrateJsonlToSqlite({
      jsonlPath: fixture.sourcePath,
      sqlitePath: fixture.targetPath,
      seed: fixture.seed,
      dryRun: true,
      migrationId: "existing-target-dry-run",
      createTarget() {
        factoryCalled = true;
        throw new Error("dry-run target factory must not run");
      },
      log(event) {
        logCodes.push(event.code);
      }
    });

    expect(result).toMatchObject({
      dryRun: true,
      counts: {
        canonicalEvents: 1,
        benchTraces: 1,
        benchExperiments: 1,
        benchLatencySpans: 1,
        tuningOverrideVersions: 2,
        receipts: 1
      }
    });
    expect(logCodes).toEqual(["source_validated", "dry_run_complete"]);
    expect(factoryCalled).toBe(false);
    expect(rawHash(readFileSync(fixture.targetPath))).toBe(targetHash);
    expect(rawHash(readFileSync(fixture.sourcePath))).toBe(fixture.sourceHash);
    expect(existsSync(`${fixture.targetPath}.source-archive.existing-target-dry-run`)).toBe(false);
  });

  it.each([
    { target: "absent" as const },
    { target: "present" as const }
  ])("writes nothing at all during a dry run (target $target)", async ({ target }) => {
    const fixture = await createFixture();
    cleanup.push(fixture.directory);
    if (target === "present") {
      const existing = new SqliteHubStore(fixture.seed, fixture.targetPath);
      existing.appendReceipt(createReceipt({
        workspaceId: WORKSPACE_ID, projectId: PROJECT_ID, actorId: ACTOR_ID,
        sessionId: "existing-target", toolName: "hub.migration_probe",
        riskLevel: "write", status: "executed", input: { existing: true }
      }));
      existing.close();
    }
    const before = directoryHashes(fixture.directory);
    expect(Object.keys(before)).toContain("hub.jsonl");
    expect(Object.keys(before).includes("hub.sqlite")).toBe(target === "present");

    const result = await migrateJsonlToSqliteWithDefaultTarget({
      jsonlPath: fixture.sourcePath, sqlitePath: fixture.targetPath, seed: fixture.seed,
      dryRun: true, migrationId: "nothing-written", now: () => NOW
    });

    expect(result.dryRun).toBe(true);
    expect(result.targetExists).toBe(target === "present");
    expect(result.counts.receipts).toBe(1);
    // Every file and directory, source and target included, byte for byte: no archive, no
    // temporary target, no leftover lockfile, no SQLite sidecar.
    expect(directoryHashes(fixture.directory)).toEqual(before);
  });

  it("still refuses a real run over the target a dry run accepted, changing neither side", async () => {
    const fixture = await createFixture();
    cleanup.push(fixture.directory);
    const existing = new SqliteHubStore(fixture.seed, fixture.targetPath);
    existing.close();
    const before = directoryHashes(fixture.directory);

    const dryRun = await migrateJsonlToSqliteWithDefaultTarget({
      jsonlPath: fixture.sourcePath, sqlitePath: fixture.targetPath, seed: fixture.seed,
      dryRun: true, migrationId: "accepted-dry-run", now: () => NOW
    });
    expect(dryRun.targetExists).toBe(true);

    await expect(migrateJsonlToSqliteWithDefaultTarget({
      jsonlPath: fixture.sourcePath, sqlitePath: fixture.targetPath, seed: fixture.seed,
      migrationId: "refused-real-run", now: () => NOW
    })).rejects.toThrow(/^SQLite target already exists; pass force to quarantine and replace it\.$/);

    expect(directoryHashes(fixture.directory)).toEqual(before);
  });

  // A destination whose parent component is a regular file names nothing: no entry can exist
  // there. A dry run reports that instead of surfacing the platform's lookup error.
  it.each([
    ["directly under a regular file", ["store.sqlite"]],
    ["two levels under a regular file", ["nested", "store.sqlite"]]
  ])("dry-runs a target %s as absent, and a real run there still fails with nothing changed", async (_name, tail) => {
    const fixture = await createFixture();
    cleanup.push(fixture.directory);
    const blocker = join(fixture.directory, "not-a-directory");
    writeFileSync(blocker, "a regular file\n");
    const targetPath = join(blocker, ...tail);
    const before = directoryHashes(fixture.directory);

    const result = await migrateJsonlToSqliteWithDefaultTarget({
      jsonlPath: fixture.sourcePath, sqlitePath: targetPath, seed: fixture.seed,
      dryRun: true, migrationId: "file-parent-dry-run", now: () => NOW
    });

    expect(result).toMatchObject({ dryRun: true, targetExists: false, targetPath });
    expect(result.counts.receipts).toBe(1);
    expect(directoryHashes(fixture.directory)).toEqual(before);

    await expect(migrateJsonlToSqliteWithDefaultTarget({
      jsonlPath: fixture.sourcePath, sqlitePath: targetPath, seed: fixture.seed,
      migrationId: "file-parent-real-run", now: () => NOW
    })).rejects.toThrow(/ENOTDIR/);
    // The source was not archived and the blocking file is as it was.
    expect(directoryHashes(fixture.directory)).toEqual(before);
  });

  it("archives immutable sources, imports exact hashes, verifies, and atomically promotes", async () => {
    const fixture = await createFixture();
    cleanup.push(fixture.directory);
    const logCodes: string[] = [];

    const result = await migrateJsonlToSqliteWithDefaultTarget({
      jsonlPath: fixture.sourcePath,
      sqlitePath: fixture.targetPath,
      seed: fixture.seed,
      migrationId: "success",
      now: () => NOW,
      log(event) {
        logCodes.push(event.code);
      }
    });

    expect(result.dryRun).toBe(false);
    expect(result.sourceSnapshotHash).toBe(result.targetSnapshotHash);
    expect(result.counts.receipts).toBe(1);
    expect(existsSync(fixture.targetPath)).toBe(true);
    expect(existsSync(result.archiveManifestPath!)).toBe(true);
    expect(rawHash(readFileSync(fixture.sourcePath))).toBe(fixture.sourceHash);
    expect(logCodes).toEqual([
      "source_validated",
      "archive_created",
      "target_imported",
      "target_verified",
      "source_rechecked",
      "target_promoted"
    ]);

    const manifest = JSON.parse(
      readFileSync(result.archiveManifestPath!, "utf8")
    ) as { files: Array<{ kind: string; sha256: string | null }> };
    expect(manifest.files.find((file) => file.kind === "main")?.sha256).toBe(
      fixture.sourceHash
    );
    expect(existsSync(join(result.archiveDirectory!, "migration-verification.json"))).toBe(true);

    const database = openSqliteDatabase(fixture.targetPath);
    try {
      expect(database.pragma("integrity_check")).toEqual([{ integrity_check: "ok" }]);
      expect(database.prepare(
        "SELECT count(*) AS count FROM store_events"
      ).get()).toEqual({ count: 1 });
      expect(database.prepare(
        "SELECT count(*) AS count FROM store_sidecar_records"
      ).get()).toEqual({ count: 5 });
    } finally {
      database.close();
    }
  });

  it("carries the seed's sidecar records into the target for a source that never stored them, without writing to the archive", async () => {
    // The source was written with an empty seed, so its sidecar files hold only what was
    // appended at runtime — the shape of every JSONL store created before the seed's own
    // sidecar records were materialized. Migrating it with a seed that carries such records
    // must still verify, and the archive must stay the bytes its manifest hashed.
    const fixture = await createFixture();
    cleanup.push(fixture.directory);
    const seed = createEmptyDataset();
    const seededOverride: WorkspaceTuningOverrideRecord = {
      id: "00000000-0000-4000-8000-000000000a0b",
      workspaceId: WORKSPACE_ID,
      projectId: PROJECT_ID,
      revision: 2,
      values: { "embedding.defaultBatchConcurrency": 5 },
      status: "proposed",
      proposedBy: ACTOR_ID,
      proposedAt: NOW
    };
    const seededSpan: LatencySpanRecord = { ...latency(), id: "00000000-0000-4000-8000-000000000a0c" };
    seed.workspaceTuningOverrides.push(seededOverride);
    seed.benchLatencySpans.push(seededSpan);
    const sidecarPaths = [
      `${fixture.sourcePath}.tuning-overrides.jsonl`,
      `${fixture.sourcePath}.bench-latency-spans.jsonl`
    ];
    const sidecarHashesBefore = sidecarPaths.map((path) => rawHash(readFileSync(path)));

    const result = await migrateJsonlToSqliteWithDefaultTarget({
      jsonlPath: fixture.sourcePath,
      sqlitePath: fixture.targetPath,
      seed,
      migrationId: "seeded-sidecars",
      now: () => NOW
    });

    expect(result.sourceSnapshotHash).toBe(result.targetSnapshotHash);
    expect(result.counts).toMatchObject({ benchLatencySpans: 2, tuningOverrideVersions: 3 });
    expect(sidecarPaths.map((path) => rawHash(readFileSync(path)))).toEqual(sidecarHashesBefore);

    const manifest = JSON.parse(readFileSync(result.archiveManifestPath!, "utf8")) as {
      files: Array<{ fileName: string; present: boolean; sha256: string | null }>;
    };
    for (const file of manifest.files) {
      const archived = join(result.archiveDirectory!, file.fileName);
      expect(existsSync(archived)).toBe(file.present);
      if (file.present) expect(rawHash(readFileSync(archived))).toBe(file.sha256);
    }

    const target = new SqliteHubStore(seed, fixture.targetPath);
    try {
      const overrides = await target.listWorkspaceTuningOverrides({ workspaceId: WORKSPACE_ID });
      expect(overrides.map((record) => [record.id, record.revision, record.status])).toEqual([
        [seededOverride.id, 2, "proposed"],
        [tuningVersions()[0]!.id, 1, "active"]
      ]);
      const spans = await target.listBenchLatencySpans({ workspaceId: WORKSPACE_ID });
      expect(spans.map((record) => record.id).sort()).toEqual([latency().id, seededSpan.id].sort());
    } finally {
      target.close();
    }
  });

  it("imports receipt-backed approval projections through the real SQLite adapter", async () => {
    const directory = mkdtempSync(join(tmpdir(), "serai-jsonl-sqlite-approval-migration-"));
    cleanup.push(directory);
    const sourcePath = join(directory, "hub.jsonl");
    const targetPath = join(directory, "hub.sqlite");
    const seed = createEmptyDataset();
    const source = new JsonlHubStore(seed, sourcePath);
    const plan = source.requestApproval({
      workspaceId: WORKSPACE_ID,
      projectId: PROJECT_ID,
      actorId: ACTOR_ID,
      sessionId: "approval-migration-session",
      toolName: "hub.approval_migration_probe",
      riskLevel: "write",
      reason: "verify constrained approval projection migration",
      input: { migration: true }
    });

    const result = await migrateJsonlToSqliteWithDefaultTarget({
      jsonlPath: sourcePath,
      sqlitePath: targetPath,
      seed,
      migrationId: "approval-projection",
      now: () => NOW
    });
    expect(result.sourceSnapshotHash).toBe(result.targetSnapshotHash);

    const database = openSqliteDatabase(targetPath);
    try {
      expect(database.prepare(
        "SELECT id, status FROM approval_requests"
      ).all()).toEqual([{ id: plan.approval.id, status: "pending" }]);
      expect(database.prepare(
        "SELECT count(*) AS count FROM tool_call_receipts"
      ).get()).toEqual({ count: 1 });
    } finally {
      database.close();
    }
  });

  it("aborts promotion when any locked JSONL source changes after archival", async () => {
    const fixture = await createFixture();
    cleanup.push(fixture.directory);

    await expect(migrateJsonlToSqlite({
      jsonlPath: fixture.sourcePath,
      sqlitePath: fixture.targetPath,
      seed: fixture.seed,
      migrationId: "source-race",
      now: () => NOW,
      createTarget: testTargetFactory(),
      log(event) {
        if (event.code === "target_verified") appendFileSync(fixture.sourcePath, "\n");
      }
    })).rejects.toThrow(/source changed during migration: main/);

    expect(existsSync(fixture.targetPath)).toBe(false);
    expect(existsSync(join(
      fixture.directory,
      ".hub.sqlite.migrating.source-race.tmp"
    ))).toBe(false);
    expect(existsSync(`${fixture.targetPath}.source-archive.source-race`)).toBe(true);
  });

  it("force-quarantines an old SQLite and rollback quarantines the promoted replacement", async () => {
    const fixture = await createFixture();
    cleanup.push(fixture.directory);
    const old = openSqliteDatabase(fixture.targetPath);
    old.exec("CREATE TABLE old_target_marker(value TEXT)");
    old.close();

    const migrated = await migrateJsonlToSqlite({
      jsonlPath: fixture.sourcePath,
      sqlitePath: fixture.targetPath,
      seed: fixture.seed,
      migrationId: "force",
      now: () => NOW,
      force: true,
      createTarget: testTargetFactory()
    });
    expect(migrated.replacedTargetQuarantine).toBeDefined();
    expect(existsSync(join(
      migrated.replacedTargetQuarantine!,
      "hub.sqlite"
    ))).toBe(true);

    const rollback = rollbackSqliteSwitch({
      sqlitePath: fixture.targetPath,
      jsonlPath: fixture.sourcePath,
      migrationId: "rollback",
      now: () => NOW
    });
    expect(rollback).toMatchObject({
      nextStoreMode: "jsonl",
      nextStorePath: fixture.sourcePath
    });
    expect(existsSync(fixture.targetPath)).toBe(false);
    expect(existsSync(join(rollback.quarantineDirectory, "hub.sqlite"))).toBe(true);
    expect(rawHash(readFileSync(fixture.sourcePath))).toBe(fixture.sourceHash);
  });

  // Maintainer follow-up to PR #540: the promoted store must not inherit the process umask.
  it("promotes an owner-only store into an owner-only directory it had to create", async () => {
    const fixture = await createFixture();
    cleanup.push(fixture.directory);
    const targetDirectory = join(fixture.directory, "new-private-directory");
    const targetPath = join(targetDirectory, "hub.sqlite");
    const previousUmask = process.umask(0o022);
    try {
      const result = await migrateJsonlToSqliteWithDefaultTarget({
        jsonlPath: fixture.sourcePath,
        sqlitePath: targetPath,
        seed: fixture.seed,
        migrationId: "private",
        now: () => NOW
      });
      expect(result.targetPath).toBe(targetPath);
    } finally {
      process.umask(previousUmask);
    }
    // POSIX carries owner-only in the mode bits and they are pinned exactly. NTFS has no mode
    // bits (Node projects 0o666 for every writable path), so on win32 the assertion is the part
    // that still exists: each path was created as the right kind and is usable by its owner.
    for (const [path, kind, mode] of [
      [targetPath, "file", 0o600],
      [targetDirectory, "directory", 0o700],
      [`${targetPath}.source-archive.private`, "directory", 0o700]
    ] as const) {
      const stats = statSync(path);
      expect(kind === "file" ? stats.isFile() : stats.isDirectory(), path).toBe(true);
      expect(stats.mode & 0o600, path).toBe(0o600);
      if (process.platform !== "win32") expect(stats.mode & 0o777, path).toBe(mode);
    }
  });

  it("refuses an existing target without force and leaves it untouched", async () => {
    const fixture = await createFixture();
    cleanup.push(fixture.directory);
    const existing = openSqliteDatabase(fixture.targetPath);
    existing.exec("CREATE TABLE keep_me(value TEXT)");
    existing.close();
    const before = rawHash(readFileSync(fixture.targetPath));

    await expect(migrateJsonlToSqlite({
      jsonlPath: fixture.sourcePath,
      sqlitePath: fixture.targetPath,
      seed: fixture.seed,
      migrationId: "no-force",
      createTarget: testTargetFactory()
    })).rejects.toThrow(/pass force/);

    expect(rawHash(readFileSync(fixture.targetPath))).toBe(before);
    expect(existsSync(`${fixture.targetPath}.source-archive.no-force`)).toBe(false);
  });

  // Every case here puts a file symlink at the target name, which needs the symlink privilege on
  // Windows. Only this block may be skipped, and only where the probe shows the account lacks it.
  describe.skipIf(!canCreateSymlinks)("a symbolic link at the target name (skipped only where this account cannot create a symlink)", () => {
    /** The link is still the operator's own entry: same kind, same destination text. */
    function expectLinkUntouched(path: string, destination: string): void {
      expect(lstatSync(path).isSymbolicLink()).toBe(true);
      expect(readlinkSync(path)).toBe(destination);
    }
    /** No staged store, no archive, no quarantine: only the source bundle, its lock and the link. */
    function expectNothingStaged(fixture: Fixture, migrationId: string): void {
      const names = readdirSync(fixture.directory);
      expect(names.filter((name) => name.includes(".migrating."))).toEqual([]);
      expect(names.filter((name) => name.includes(".quarantine."))).toEqual([]);
      expect(existsSync(`${fixture.targetPath}.source-archive.${migrationId}`)).toBe(false);
      expect(rawHash(readFileSync(fixture.sourcePath))).toBe(fixture.sourceHash);
    }

    it.each([
      ["without force", false, /pass force/],
      ["with force", true, /regular, non-symlink file to be replaced: hub\.sqlite/]
    ])("refuses a dangling link %s and leaves it in place", async (_label, force, message) => {
      const fixture = await createFixture();
      cleanup.push(fixture.directory);
      const missing = join(fixture.directory, "elsewhere", "missing.sqlite");
      symlinkSync(missing, fixture.targetPath);
      expect(existsSync(fixture.targetPath)).toBe(false);

      await expect(migrateJsonlToSqlite({
        jsonlPath: fixture.sourcePath,
        sqlitePath: fixture.targetPath,
        seed: fixture.seed,
        migrationId: "dangling-link",
        force,
        createTarget: testTargetFactory()
      })).rejects.toThrow(message);

      expectLinkUntouched(fixture.targetPath, missing);
      expect(existsSync(missing)).toBe(false);
      expect(existsSync(join(fixture.directory, "elsewhere"))).toBe(false);
      expectNothingStaged(fixture, "dangling-link");
    });

    it("refuses to force-replace a link to a live file and changes neither the link nor the file", async () => {
      const fixture = await createFixture();
      cleanup.push(fixture.directory);
      const real = join(fixture.directory, "operator.sqlite");
      writeFileSync(real, "operator bytes");
      symlinkSync(real, fixture.targetPath);

      await expect(migrateJsonlToSqlite({
        jsonlPath: fixture.sourcePath,
        sqlitePath: fixture.targetPath,
        seed: fixture.seed,
        migrationId: "live-link",
        force: true,
        createTarget: testTargetFactory()
      })).rejects.toThrow(/regular, non-symlink file to be replaced: hub\.sqlite/);

      expectLinkUntouched(fixture.targetPath, real);
      expect(readFileSync(real, "utf8")).toBe("operator bytes");
      expectNothingStaged(fixture, "live-link");
    });

    it("reports a dangling link as an existing target in a dry run and writes nothing", async () => {
      const fixture = await createFixture();
      cleanup.push(fixture.directory);
      const missing = join(fixture.directory, "missing.sqlite");
      symlinkSync(missing, fixture.targetPath);
      const before = readdirSync(fixture.directory).sort();

      const result = await migrateJsonlToSqlite({
        jsonlPath: fixture.sourcePath,
        sqlitePath: fixture.targetPath,
        seed: fixture.seed,
        migrationId: "dry-link",
        dryRun: true,
        createTarget: testTargetFactory()
      });

      expect(result).toMatchObject({ dryRun: true, targetExists: true });
      expectLinkUntouched(fixture.targetPath, missing);
      expect(existsSync(missing)).toBe(false);
      expect(readdirSync(fixture.directory).filter((name) => !name.endsWith(".lock")).sort())
        .toEqual(before.filter((name) => !name.endsWith(".lock")));
    });

    it.each([
      ["without force", false, /appeared during migration; promotion refused/],
      ["with force", true, /regular, non-symlink file to be replaced: hub\.sqlite/]
    ])("refuses a dangling link that appears while the store is being built, %s", async (_label, force, message) => {
      const fixture = await createFixture();
      cleanup.push(fixture.directory);
      const missing = join(fixture.directory, "missing.sqlite");
      const build = testTargetFactory();

      await expect(migrateJsonlToSqlite({
        jsonlPath: fixture.sourcePath,
        sqlitePath: fixture.targetPath,
        seed: fixture.seed,
        migrationId: "late-link",
        force,
        createTarget: (input) => {
          // The name was free at the first check; the link lands before promotion.
          symlinkSync(missing, fixture.targetPath);
          return build(input);
        }
      })).rejects.toThrow(message);

      expectLinkUntouched(fixture.targetPath, missing);
      expect(existsSync(missing)).toBe(false);
      const names = readdirSync(fixture.directory);
      expect(names.filter((name) => name.includes(".migrating."))).toEqual([]);
      expect(names.filter((name) => name.includes(".quarantine."))).toEqual([]);
      expect(rawHash(readFileSync(fixture.sourcePath))).toBe(fixture.sourceHash);
    });
  });

  it("refuses rollback when the JSONL source is missing and keeps SQLite active", () => {
    const directory = mkdtempSync(join(tmpdir(), "serai-jsonl-rollback-missing-"));
    cleanup.push(directory);
    const sourcePath = join(directory, "missing.jsonl");
    const targetPath = join(directory, "hub.sqlite");
    const database = openSqliteDatabase(targetPath);
    database.close();

    expect(() => rollbackSqliteSwitch({
      sqlitePath: targetPath,
      jsonlPath: sourcePath,
      migrationId: "missing-source"
    })).toThrow(/rollback source is missing/);

    expect(existsSync(targetPath)).toBe(true);
  });

  it("fails closed on a partial JSONL line without creating an archive or target", async () => {
    const directory = mkdtempSync(join(tmpdir(), "serai-jsonl-partial-"));
    cleanup.push(directory);
    const sourcePath = join(directory, "hub.jsonl");
    const targetPath = join(directory, "hub.sqlite");
    mkdirSync(directory, { recursive: true });
    appendFileSync(sourcePath, '{"type":"project"');

    await expect(migrateJsonlToSqlite({
      jsonlPath: sourcePath,
      sqlitePath: targetPath,
      seed: createEmptyDataset(),
      migrationId: "partial",
      createTarget: testTargetFactory()
    })).rejects.toThrow(/partial line/);

    expect(existsSync(targetPath)).toBe(false);
    expect(existsSync(`${targetPath}.source-archive.partial`)).toBe(false);
  });
});
