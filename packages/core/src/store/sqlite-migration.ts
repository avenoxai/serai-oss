import { createHash, randomUUID } from "node:crypto";
import {
  chmodSync,
  closeSync,
  existsSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync
} from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import type {
  BenchExperimentEventRecord,
  BenchTraceRecord
} from "../bench-trace/index.js";
import type { LatencySpanRecord } from "../latency/index.js";
import { hashReceipt, sha256 } from "../receipt.js";
import type { WorkspaceTuningOverrideRecord } from "../tuning/index.js";
import type { HubDataset, ToolCallReceipt } from "../types.js";
import {
  fileFsyncOpenFlag,
  fsyncDirectory,
  withPathLock,
  type PathLockOptions
} from "./file-lock.js";
import { JsonlHubStore } from "./jsonl.js";
import type { StoreEvent } from "./jsonl-events.js";
import { openSqliteDatabase } from "./sqlite-schema.js";
import { SqliteHubStore } from "./sqlite.js";

const MIGRATION_MANIFEST_VERSION = 1;
const SOURCE_KINDS = [
  "main",
  "bench-traces",
  "bench-experiments",
  "bench-latency-spans",
  "tuning-overrides"
] as const;

export type JsonlMigrationSourceKind = (typeof SOURCE_KINDS)[number];
export type SqliteMigrationSidecarKind =
  | "bench-trace"
  | "bench-experiment"
  | "bench-latency-span"
  | "workspace-tuning-override";

export interface JsonlMigrationSourcePaths {
  main: string;
  benchTraces: string;
  benchExperiments: string;
  benchLatencySpans: string;
  tuningOverrides: string;
}

export interface CanonicalEventMigrationEnvelope {
  ordinal: number;
  eventType: StoreEvent["type"];
  event: StoreEvent;
  payloadJson: string;
  payloadHash: string;
  sourceLineHash: string;
}

export interface JsonlToSqliteMigrationTarget {
  /**
   * Migration-only seam: append the exact canonical envelopes in ordinal order.
   * Implementations must preserve payloadJson/payloadHash and project critical
   * receipt/approval tables in the same SQLite transaction.
   */
  importCanonicalEventEnvelopes(envelopes: readonly CanonicalEventMigrationEnvelope[]): void;

  /** Existing public bench sidecar APIs. */
  appendBenchTraces(records: BenchTraceRecord[]): Promise<void>;
  appendBenchExperimentEvents(records: BenchExperimentEventRecord[]): Promise<void>;
  appendBenchLatencySpans(records: LatencySpanRecord[]): Promise<void>;

  /**
   * Migration-only seam for the tuning sidecar's append-only version history.
   * Normal propose/activate APIs cannot faithfully import historical versions.
   */
  importWorkspaceTuningOverrideVersions(records: readonly WorkspaceTuningOverrideRecord[]): void;

  snapshot(): HubDataset;
  close(): void;
}

export interface JsonlToSqliteTargetFactoryInput {
  sqlitePath: string;
  seed: HubDataset;
  migrationId: string;
}

export type JsonlToSqliteTargetFactory = (
  input: JsonlToSqliteTargetFactoryInput
) => JsonlToSqliteMigrationTarget;

export const createDefaultSqliteMigrationTarget: JsonlToSqliteTargetFactory = ({
  sqlitePath,
  seed
}) => new SqliteHubStore(seed, sqlitePath);

export interface MigrationLogEvent {
  code:
    | "source_validated"
    | "archive_created"
    | "target_imported"
    | "target_verified"
    | "source_rechecked"
    | "target_promoted"
    | "sqlite_quarantined"
    | "dry_run_complete";
  counts?: Record<string, number>;
}

export interface JsonlToSqliteMigrationOptions {
  jsonlPath: string;
  sqlitePath: string;
  seed: HubDataset;
  createTarget?: JsonlToSqliteTargetFactory;
  dryRun?: boolean;
  force?: boolean;
  archiveDirectory?: string;
  migrationId?: string;
  now?: () => string;
  lock?: PathLockOptions;
  log?: (event: MigrationLogEvent) => void;
}

export interface MigrationFileManifest {
  kind: JsonlMigrationSourceKind;
  fileName: string;
  present: boolean;
  bytes: number;
  sha256: string | null;
}

export interface JsonlToSqliteArchiveManifest {
  version: typeof MIGRATION_MANIFEST_VERSION;
  migrationId: string;
  createdAt: string;
  sourceBaseName: string;
  targetBaseName: string;
  files: MigrationFileManifest[];
}

export interface JsonlToSqliteMigrationCounts {
  canonicalEvents: number;
  benchTraces: number;
  benchExperiments: number;
  benchLatencySpans: number;
  tuningOverrideVersions: number;
  receipts: number;
}

export interface JsonlToSqliteMigrationResult {
  dryRun: boolean;
  migrationId: string;
  sourcePath: string;
  targetPath: string;
  /**
   * Dry runs only. A dry run validates the source whether or not the target exists; a real run
   * refuses an existing target without `force`, so `true` here means the real run needs `force`.
   */
  targetExists?: boolean;
  archiveDirectory?: string;
  archiveManifestPath?: string;
  replacedTargetQuarantine?: string;
  counts: JsonlToSqliteMigrationCounts;
  canonicalEventTypeCounts: Record<string, number>;
  sourceSnapshotHash?: string;
  targetSnapshotHash?: string;
}

export interface RollbackSqliteSwitchOptions {
  sqlitePath: string;
  jsonlPath: string;
  migrationId?: string;
  now?: () => string;
  lock?: PathLockOptions;
  log?: (event: MigrationLogEvent) => void;
}

export interface RollbackSqliteSwitchResult {
  quarantineDirectory: string;
  nextStoreMode: "jsonl";
  nextStorePath: string;
  sourceHashes: MigrationFileManifest[];
}

interface CapturedSourceFile {
  kind: JsonlMigrationSourceKind;
  path: string;
  present: boolean;
  bytes: number;
  hash: string | null;
  content: Buffer;
}

interface ParsedJsonlLine<T> {
  value: T;
  payloadJson: string;
  lineHash: string;
}

interface ParsedMigrationSource {
  envelopes: CanonicalEventMigrationEnvelope[];
  benchTraces: BenchTraceRecord[];
  benchExperiments: BenchExperimentEventRecord[];
  benchLatencySpans: LatencySpanRecord[];
  tuningOverrideVersions: WorkspaceTuningOverrideRecord[];
  counts: JsonlToSqliteMigrationCounts;
  eventTypeCounts: Record<string, number>;
  receipts: ToolCallReceipt[];
}

interface SqliteEventRow {
  sequence: number;
  event_type: string;
  payload_json: string;
  payload_hash: string;
}

interface SqliteReceiptProjectionRow {
  id: string;
  sequence: number;
  previous_receipt_hash: string | null;
  receipt_hash: string;
}

interface SqliteApprovalProjectionRow {
  id: string;
  status: string;
}

interface SqliteSidecarRow {
  kind: SqliteMigrationSidecarKind;
  record_hash: string;
  payload_json: string;
}

function rawSha256(value: Buffer | string): string {
  return createHash("sha256").update(value).digest("hex");
}

function sanitizedId(value: string): string {
  return value.replace(/[^a-zA-Z0-9._-]/g, "_");
}

function assertDistinctPaths(jsonlPath: string, sqlitePath: string): void {
  if (!jsonlPath.trim()) throw new Error("JSONL source path is required.");
  if (!sqlitePath.trim()) throw new Error("SQLite target path is required.");
  if (resolve(jsonlPath) === resolve(sqlitePath)) {
    throw new Error("JSONL source and SQLite target must be different paths.");
  }
}

export function jsonlMigrationSourcePaths(jsonlPath: string): JsonlMigrationSourcePaths {
  return {
    main: resolve(jsonlPath),
    benchTraces: resolve(`${jsonlPath}.bench-traces.jsonl`),
    benchExperiments: resolve(`${jsonlPath}.bench-experiments.jsonl`),
    benchLatencySpans: resolve(`${jsonlPath}.bench-latency-spans.jsonl`),
    tuningOverrides: resolve(`${jsonlPath}.tuning-overrides.jsonl`)
  };
}

function sourceEntries(paths: JsonlMigrationSourcePaths): Array<{
  kind: JsonlMigrationSourceKind;
  path: string;
}> {
  return [
    { kind: "main", path: paths.main },
    { kind: "bench-traces", path: paths.benchTraces },
    { kind: "bench-experiments", path: paths.benchExperiments },
    { kind: "bench-latency-spans", path: paths.benchLatencySpans },
    { kind: "tuning-overrides", path: paths.tuningOverrides }
  ];
}

function assertRegularFile(path: string): void {
  const status = lstatSync(path);
  if (status.isSymbolicLink() || !status.isFile()) {
    throw new Error(`Migration source must be a regular, non-symlink file: ${basename(path)}`);
  }
}

/**
 * Whether any directory entry holds this name. `existsSync` follows a symbolic link, so a link
 * whose destination is missing reads as an empty name there, and a rename onto it would replace
 * the operator's link. The entry itself is what a publication must never overwrite.
 */
function pathEntryExists(path: string): boolean {
  try {
    lstatSync(path);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

/**
 * The dry run's report of the destination. A parent component that is a regular file means no
 * entry can exist under it, so the name reads as absent there, as the backup path already treats
 * it. Only the report uses this: a real run keeps the strict check and refuses such a path.
 */
function reportedTargetExists(path: string): boolean {
  try {
    return pathEntryExists(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOTDIR") return false;
    throw error;
  }
}

/** Only a regular file can be quarantined and replaced; a link or a directory is left alone. */
function assertReplaceableSqliteTarget(path: string): void {
  const status = lstatSync(path);
  if (status.isSymbolicLink() || !status.isFile()) {
    throw new Error(`SQLite target must be a regular, non-symlink file to be replaced: ${basename(path)}`);
  }
}

function captureSource(paths: JsonlMigrationSourcePaths): CapturedSourceFile[] {
  return sourceEntries(paths).map((entry) => {
    if (!existsSync(entry.path)) {
      return {
        ...entry,
        present: false,
        bytes: 0,
        hash: null,
        content: Buffer.alloc(0)
      };
    }
    assertRegularFile(entry.path);
    const content = readFileSync(entry.path);
    return {
      ...entry,
      present: true,
      bytes: content.byteLength,
      hash: rawSha256(content),
      content
    };
  });
}

function withDeterministicLocks<T>(
  paths: readonly string[],
  operation: () => T,
  options: PathLockOptions | undefined
): T {
  const ordered = [...new Set(paths.map((path) => resolve(path)))].sort();
  const enter = (index: number): T => {
    if (index >= ordered.length) return operation();
    return withPathLock(ordered[index]!, () => enter(index + 1), options);
  };
  return enter(0);
}

function parseStrictJsonl<T>(
  file: CapturedSourceFile,
  validate: (value: unknown, lineNumber: number) => T
): ParsedJsonlLine<T>[] {
  if (!file.present || file.content.byteLength === 0) return [];
  const text = file.content.toString("utf8");
  if (!text.endsWith("\n")) {
    throw new Error(`JSONL source ${basename(file.path)} ends with a partial line.`);
  }

  const parsed: ParsedJsonlLine<T>[] = [];
  const lines = text.split("\n");
  for (let index = 0; index < lines.length - 1; index += 1) {
    const payloadJson = lines[index]!;
    if (!payloadJson.trim()) continue;
    let raw: unknown;
    try {
      raw = JSON.parse(payloadJson);
    } catch {
      throw new Error(`JSONL source ${basename(file.path)} has invalid JSON on line ${index + 1}.`);
    }
    parsed.push({
      value: validate(raw, index + 1),
      payloadJson,
      lineHash: rawSha256(payloadJson)
    });
  }
  return parsed;
}

function requireObject(value: unknown, label: string, lineNumber: number): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`${label} line ${lineNumber} is not an object.`);
  }
  return value as Record<string, unknown>;
}

function validateStoreEvent(value: unknown, lineNumber: number): StoreEvent {
  const record = requireObject(value, "Canonical event", lineNumber);
  if (typeof record.type !== "string" || record.type.length === 0) {
    throw new Error(`Canonical event line ${lineNumber} has no event type.`);
  }
  return value as StoreEvent;
}

function validateSidecarRecord<T extends { id: string; workspaceId: string }>(
  value: unknown,
  lineNumber: number,
  label: string
): T {
  const record = requireObject(value, label, lineNumber);
  if (typeof record.id !== "string" || record.id.length === 0) {
    throw new Error(`${label} line ${lineNumber} has no record id.`);
  }
  if (typeof record.workspaceId !== "string" || record.workspaceId.length === 0) {
    throw new Error(`${label} line ${lineNumber} has no workspace id.`);
  }
  return value as T;
}

function deduplicateImmutableRecords<T extends { id: string }>(
  records: readonly T[],
  label: string
): T[] {
  const byId = new Map<string, { hash: string; record: T }>();
  for (const record of records) {
    const hash = sha256(record);
    const existing = byId.get(record.id);
    if (existing && existing.hash !== hash) {
      throw new Error(`${label} contains conflicting payloads for id ${record.id}.`);
    }
    if (!existing) byId.set(record.id, { hash, record });
  }
  return [...byId.values()].map((entry) => entry.record);
}

function deduplicateVersions<T>(records: readonly T[]): T[] {
  const seen = new Set<string>();
  const result: T[] = [];
  for (const record of records) {
    const hash = sha256(record);
    if (seen.has(hash)) continue;
    seen.add(hash);
    result.push(record);
  }
  return result;
}

function countBy<T>(values: readonly T[], key: (value: T) => string): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const value of values) {
    const name = key(value);
    counts[name] = (counts[name] ?? 0) + 1;
  }
  return counts;
}

function receiptScope(receipt: ToolCallReceipt): string {
  return [
    receipt.workspaceId,
    receipt.projectId ?? "",
    receipt.actorId,
    receipt.sessionId ?? ""
  ].join("\u0000");
}

function assertReceiptChain(receipts: readonly ToolCallReceipt[], label: string): void {
  const scopes = new Map<string, ToolCallReceipt[]>();
  for (const receipt of receipts) {
    const rows = scopes.get(receiptScope(receipt)) ?? [];
    rows.push(receipt);
    scopes.set(receiptScope(receipt), rows);
  }

  for (const [scope, rows] of scopes) {
    rows.sort((left, right) => (left.sequence ?? 0) - (right.sequence ?? 0));
    for (let index = 0; index < rows.length; index += 1) {
      const receipt = rows[index]!;
      const expectedSequence = index + 1;
      const predecessor = rows[index - 1];
      if (receipt.sequence !== expectedSequence) {
        throw new Error(`${label} receipt chain has a sequence gap in scope ${rawSha256(scope).slice(0, 12)}.`);
      }
      const expectedPrevious = predecessor?.receiptHash;
      if (receipt.previousReceiptHash !== expectedPrevious) {
        throw new Error(`${label} receipt chain has a predecessor mismatch in scope ${rawSha256(scope).slice(0, 12)}.`);
      }
      const { receiptHash, ...unsigned } = receipt;
      if (!receiptHash || hashReceipt(unsigned) !== receiptHash) {
        throw new Error(`${label} receipt chain has an invalid receipt hash in scope ${rawSha256(scope).slice(0, 12)}.`);
      }
    }
  }
}

function parseMigrationSource(
  captured: readonly CapturedSourceFile[],
  seed?: HubDataset,
  verifyReceiptChain = true
): ParsedMigrationSource {
  const byKind = new Map(captured.map((file) => [file.kind, file]));
  const mainLines = parseStrictJsonl(
    byKind.get("main")!,
    validateStoreEvent
  );
  const envelopes = mainLines.map((line, ordinal): CanonicalEventMigrationEnvelope => ({
    ordinal,
    eventType: line.value.type,
    event: line.value,
    payloadJson: line.payloadJson,
    payloadHash: sha256(line.value),
    sourceLineHash: line.lineHash
  }));

  const benchTraces = deduplicateImmutableRecords(
    parseStrictJsonl(
      byKind.get("bench-traces")!,
      (value, line) => validateSidecarRecord<BenchTraceRecord>(value, line, "Bench trace")
    ).map((line) => line.value),
    "Bench trace sidecar"
  );
  const benchExperiments = deduplicateImmutableRecords(
    parseStrictJsonl(
      byKind.get("bench-experiments")!,
      (value, line) => validateSidecarRecord<BenchExperimentEventRecord>(value, line, "Bench experiment")
    ).map((line) => line.value),
    "Bench experiment sidecar"
  );
  // The seed's own sidecar-backed records belong to the source too: both local backends serve
  // them (SQLite projects them at first open, JSONL materializes them into its sidecar files),
  // so a source written before that — whose files never received them — still migrates to a
  // target that holds them. Seed first, matching the order the SQLite target stores them in.
  const sourceLatencySpans = deduplicateImmutableRecords(
    parseStrictJsonl(
      byKind.get("bench-latency-spans")!,
      (value, line) => validateSidecarRecord<LatencySpanRecord>(value, line, "Bench latency span")
    ).map((line) => line.value),
    "Bench latency sidecar"
  );
  const seedLatencySpans = seed?.benchLatencySpans ?? [];
  const seedLatencySpanIds = new Set(seedLatencySpans.map((record) => record.id));
  const benchLatencySpans = [
    ...seedLatencySpans,
    ...sourceLatencySpans.filter((record) => !seedLatencySpanIds.has(record.id))
  ];
  const tuningOverrideVersions = deduplicateVersions([
    ...(seed?.workspaceTuningOverrides ?? []),
    ...parseStrictJsonl(
      byKind.get("tuning-overrides")!,
      (value, line) => validateSidecarRecord<WorkspaceTuningOverrideRecord>(
        value,
        line,
        "Workspace tuning override"
      )
    ).map((line) => line.value)
  ]);

  const receiptEvents = envelopes
    .filter((envelope): envelope is CanonicalEventMigrationEnvelope & {
      event: Extract<StoreEvent, { type: "receipt" }>;
    } => envelope.event.type === "receipt")
    .map((envelope) => envelope.event.record);
  const receiptById = new Map(
    [...(seed?.receipts ?? []), ...receiptEvents].map((receipt) => [receipt.id, receipt])
  );
  const receipts = [...receiptById.values()];
  if (verifyReceiptChain) assertReceiptChain(receipts, "Source");

  return {
    envelopes,
    benchTraces,
    benchExperiments,
    benchLatencySpans,
    tuningOverrideVersions,
    counts: {
      canonicalEvents: envelopes.length,
      benchTraces: benchTraces.length,
      benchExperiments: benchExperiments.length,
      benchLatencySpans: benchLatencySpans.length,
      tuningOverrideVersions: tuningOverrideVersions.length,
      receipts: receipts.length
    },
    eventTypeCounts: countBy(envelopes, (envelope) => envelope.eventType),
    receipts
  };
}

function fsyncFile(path: string): void {
  const fd = openSync(path, fileFsyncOpenFlag());
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

function writeDurableFile(path: string, content: Buffer | string): void {
  const fd = openSync(path, "wx", 0o600);
  try {
    writeFileSync(fd, content);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

function manifestFiles(captured: readonly CapturedSourceFile[]): MigrationFileManifest[] {
  return captured.map((file) => ({
    kind: file.kind,
    fileName: basename(file.path),
    present: file.present,
    bytes: file.bytes,
    sha256: file.hash
  }));
}

function createArchive(
  captured: readonly CapturedSourceFile[],
  archiveDirectory: string,
  input: {
    migrationId: string;
    createdAt: string;
    sourceBaseName: string;
    targetBaseName: string;
  }
): { manifest: JsonlToSqliteArchiveManifest; manifestPath: string; archivedMainPath: string } {
  if (existsSync(archiveDirectory)) {
    throw new Error(`Migration archive already exists: ${basename(archiveDirectory)}`);
  }
  mkdirSync(archiveDirectory, { recursive: false, mode: 0o700 });
  fsyncDirectory(dirname(archiveDirectory));

  for (const file of captured) {
    if (!file.present) continue;
    writeDurableFile(join(archiveDirectory, basename(file.path)), file.content);
  }

  const manifest: JsonlToSqliteArchiveManifest = {
    version: MIGRATION_MANIFEST_VERSION,
    migrationId: input.migrationId,
    createdAt: input.createdAt,
    sourceBaseName: input.sourceBaseName,
    targetBaseName: input.targetBaseName,
    files: manifestFiles(captured)
  };
  const manifestPath = join(archiveDirectory, "migration-manifest.json");
  writeDurableFile(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
  fsyncDirectory(archiveDirectory);
  return {
    manifest,
    manifestPath,
    archivedMainPath: join(archiveDirectory, input.sourceBaseName)
  };
}

function assertSameCapture(
  expected: readonly CapturedSourceFile[],
  actual: readonly CapturedSourceFile[]
): void {
  for (let index = 0; index < expected.length; index += 1) {
    const before = expected[index]!;
    const after = actual[index]!;
    if (
      before.kind !== after.kind ||
      before.present !== after.present ||
      before.bytes !== after.bytes ||
      before.hash !== after.hash
    ) {
      throw new Error(`JSONL source changed during migration: ${before.kind}.`);
    }
  }
}

/**
 * The snapshot the archived source serves, read without writing to the archive. A JSONL store
 * opened with a seed that carries sidecar-backed records appends the ones its files lack, and
 * the archive is the rollback evidence its manifest already hashed. So open it with those two
 * collections emptied and put the seed's records back in front of what the files hold — the
 * state that materializing would have produced, minus the write.
 */
function archivedSourceSnapshot(seed: HubDataset, archivedMainPath: string): HubDataset {
  const snapshot = new JsonlHubStore(
    { ...seed, workspaceTuningOverrides: [], benchLatencySpans: [] },
    archivedMainPath
  ).snapshot();
  const overrideIds = new Set(snapshot.workspaceTuningOverrides.map((record) => record.id));
  const spanIds = new Set(seed.benchLatencySpans.map((record) => record.id));
  return {
    ...snapshot,
    workspaceTuningOverrides: [
      ...seed.workspaceTuningOverrides.filter((record) => !overrideIds.has(record.id)),
      ...snapshot.workspaceTuningOverrides
    ],
    benchLatencySpans: [
      ...seed.benchLatencySpans,
      ...snapshot.benchLatencySpans.filter((record) => !spanIds.has(record.id))
    ]
  };
}

function expectedSidecarHashes(source: ParsedMigrationSource): Record<SqliteMigrationSidecarKind, string[]> {
  return {
    "bench-trace": source.benchTraces.map((record) => sha256(record)).sort(),
    "bench-experiment": source.benchExperiments.map((record) => sha256(record)).sort(),
    "bench-latency-span": source.benchLatencySpans.map((record) => sha256(record)).sort(),
    "workspace-tuning-override": source.tuningOverrideVersions.map((record) => sha256(record)).sort()
  };
}

function verifySqliteFile(
  sqlitePath: string,
  source: ParsedMigrationSource,
  expectedSnapshot: HubDataset
): void {
  const database = openSqliteDatabase(sqlitePath);
  try {
    const integrity = database.pragma("integrity_check") as Array<{ integrity_check: string }>;
    if (integrity.length !== 1 || integrity[0]?.integrity_check !== "ok") {
      throw new Error("SQLite integrity_check failed after migration.");
    }
    const foreignKeys = database.pragma("foreign_key_check") as unknown[];
    if (foreignKeys.length > 0) {
      throw new Error("SQLite foreign_key_check found violations after migration.");
    }

    const eventRows = database.prepare(
      "SELECT sequence, event_type, payload_json, payload_hash FROM store_events ORDER BY sequence"
    ).all() as SqliteEventRow[];
    if (eventRows.length !== source.envelopes.length) {
      throw new Error("SQLite canonical event count does not match JSONL.");
    }
    for (let index = 0; index < source.envelopes.length; index += 1) {
      const expected = source.envelopes[index]!;
      const actual = eventRows[index]!;
      let parsed: StoreEvent;
      try {
        parsed = JSON.parse(actual.payload_json) as StoreEvent;
      } catch {
        throw new Error(`SQLite canonical event ${index + 1} contains invalid JSON.`);
      }
      if (
        actual.event_type !== expected.eventType ||
        actual.payload_hash !== expected.payloadHash ||
        rawSha256(actual.payload_json) !== expected.sourceLineHash ||
        sha256(parsed) !== expected.payloadHash
      ) {
        throw new Error(`SQLite canonical event ${index + 1} failed order/hash parity.`);
      }
    }
    const actualTypeCounts = countBy(eventRows, (row) => row.event_type);
    if (sha256(actualTypeCounts) !== sha256(source.eventTypeCounts)) {
      throw new Error("SQLite canonical event type counts do not match JSONL.");
    }


    const expectedReceipts = expectedSnapshot.receipts;
    const projectedReceipts = database.prepare(
      "SELECT id, sequence, previous_receipt_hash, receipt_hash FROM tool_call_receipts"
    ).all() as SqliteReceiptProjectionRow[];
    if (projectedReceipts.length !== expectedReceipts.length) {
      throw new Error("SQLite receipt projection count does not match JSONL receipt events.");
    }
    const projectedById = new Map(projectedReceipts.map((receipt) => [receipt.id, receipt]));
    for (const receipt of expectedReceipts) {
      const projected = projectedById.get(receipt.id);
      if (
        !projected ||
        projected.sequence !== receipt.sequence ||
        (projected.previous_receipt_hash ?? undefined) !== receipt.previousReceiptHash ||
        projected.receipt_hash !== receipt.receiptHash
      ) {
        throw new Error(`SQLite receipt projection ${receipt.id} failed chain parity.`);
      }
    }

    const projectedApprovals = database.prepare(
      "SELECT id, status FROM approval_requests"
    ).all() as SqliteApprovalProjectionRow[];
    if (projectedApprovals.length !== expectedSnapshot.approvals.length) {
      throw new Error("SQLite approval projection count does not match the source snapshot.");
    }
    const projectedApprovalById = new Map(
      projectedApprovals.map((approval) => [approval.id, approval])
    );
    for (const approval of expectedSnapshot.approvals) {
      if (projectedApprovalById.get(approval.id)?.status !== approval.status) {
        throw new Error(`SQLite approval projection ${approval.id} failed status parity.`);
      }
    }

    const sidecarRows = database.prepare(
      "SELECT kind, record_hash, payload_json FROM store_sidecar_records ORDER BY sequence"
    ).all() as SqliteSidecarRow[];
    const actualHashes: Record<SqliteMigrationSidecarKind, string[]> = {
      "bench-trace": [],
      "bench-experiment": [],
      "bench-latency-span": [],
      "workspace-tuning-override": []
    };
    for (const row of sidecarRows) {
      let parsed: unknown;
      try {
        parsed = JSON.parse(row.payload_json);
      } catch {
        throw new Error(`SQLite sidecar ${row.kind} contains invalid JSON.`);
      }
      if (sha256(parsed) !== row.record_hash) {
        throw new Error(`SQLite sidecar ${row.kind} failed record hash verification.`);
      }
      actualHashes[row.kind].push(row.record_hash);
    }
    for (const kind of Object.keys(actualHashes) as SqliteMigrationSidecarKind[]) {
      actualHashes[kind].sort();
    }
    if (sha256(actualHashes) !== sha256(expectedSidecarHashes(source))) {
      throw new Error("SQLite sidecar counts or record hashes do not match JSONL.");
    }

    database.pragma("wal_checkpoint(TRUNCATE)");
  } finally {
    database.close();
  }
  fsyncFile(sqlitePath);
  fsyncDirectory(dirname(sqlitePath));
}

function cleanupSqliteBundle(path: string): void {
  for (const candidate of [path, `${path}-wal`, `${path}-shm`]) {
    rmSync(candidate, { force: true });
  }
}

function writeQuarantineManifest(
  quarantineDirectory: string,
  input: {
    migrationId: string;
    createdAt: string;
    reason: string;
    sourceBaseName?: string;
    files: string[];
  }
): void {
  writeDurableFile(
    join(quarantineDirectory, "quarantine-manifest.json"),
    `${JSON.stringify({
      version: 1,
      migrationId: input.migrationId,
      createdAt: input.createdAt,
      reason: input.reason,
      sourceBaseName: input.sourceBaseName,
      files: input.files
    }, null, 2)}\n`
  );
  fsyncDirectory(quarantineDirectory);
}

function quarantineSqliteBundle(
  sqlitePath: string,
  input: {
    migrationId: string;
    createdAt: string;
    reason: string;
    sourceBaseName?: string;
  }
): string {
  if (!existsSync(sqlitePath)) {
    throw new Error(`SQLite file does not exist: ${basename(sqlitePath)}`);
  }
  assertRegularFile(sqlitePath);
  if (existsSync(`${sqlitePath}-shm`)) {
    throw new Error("SQLite appears active; stop all writers before quarantine or rollback.");
  }
  const quarantineDirectory = `${sqlitePath}.quarantine.${sanitizedId(input.migrationId)}`;
  if (existsSync(quarantineDirectory)) {
    throw new Error(`SQLite quarantine already exists: ${basename(quarantineDirectory)}`);
  }
  mkdirSync(quarantineDirectory, { recursive: false, mode: 0o700 });

  const moved: string[] = [];
  try {
    for (const candidate of [sqlitePath, `${sqlitePath}-wal`, `${sqlitePath}-shm`]) {
      if (!existsSync(candidate)) continue;
      assertRegularFile(candidate);
      const destination = join(quarantineDirectory, basename(candidate));
      renameSync(candidate, destination);
      moved.push(destination);
    }
    writeQuarantineManifest(quarantineDirectory, {
      ...input,
      files: moved.map((path) => basename(path))
    });
    fsyncDirectory(dirname(sqlitePath));
    return quarantineDirectory;
  } catch (error) {
    for (const movedPath of moved.reverse()) {
      const original = join(dirname(sqlitePath), basename(movedPath));
      if (!existsSync(original) && existsSync(movedPath)) renameSync(movedPath, original);
    }
    rmSync(quarantineDirectory, { recursive: true, force: true });
    fsyncDirectory(dirname(sqlitePath));
    throw error;
  }
}


function restoreQuarantinedSqliteBundle(
  quarantineDirectory: string,
  sqlitePath: string
): void {
  for (const name of [
    basename(sqlitePath),
    basename(`${sqlitePath}-wal`),
    basename(`${sqlitePath}-shm`)
  ]) {
    const quarantined = join(quarantineDirectory, name);
    const original = join(dirname(sqlitePath), name);
    if (existsSync(quarantined)) {
      if (existsSync(original)) {
        throw new Error(`Cannot restore quarantined SQLite bundle; destination exists: ${name}`);
      }
      renameSync(quarantined, original);
    }
  }
  rmSync(quarantineDirectory, { recursive: true, force: true });
  fsyncDirectory(dirname(sqlitePath));
}

function migrationCountsForLog(counts: JsonlToSqliteMigrationCounts): Record<string, number> {
  return {
    canonicalEvents: counts.canonicalEvents,
    benchTraces: counts.benchTraces,
    benchExperiments: counts.benchExperiments,
    benchLatencySpans: counts.benchLatencySpans,
    tuningOverrideVersions: counts.tuningOverrideVersions,
    receipts: counts.receipts
  };
}

function emitLog(
  logger: JsonlToSqliteMigrationOptions["log"] | RollbackSqliteSwitchOptions["log"],
  event: MigrationLogEvent
): void {
  try {
    logger?.(event);
  } catch {
    // Diagnostics must never change migration or rollback state.
  }
}

function buildDryRunResult(
  options: JsonlToSqliteMigrationOptions,
  migrationId: string,
  source: ParsedMigrationSource
): JsonlToSqliteMigrationResult {
  emitLog(options.log, { code: "dry_run_complete", counts: migrationCountsForLog(source.counts) });
  return {
    dryRun: true,
    migrationId,
    sourcePath: resolve(options.jsonlPath),
    targetPath: resolve(options.sqlitePath),
    targetExists: reportedTargetExists(resolve(options.sqlitePath)),
    counts: source.counts,
    canonicalEventTypeCounts: source.eventTypeCounts
  };
}

export async function migrateJsonlToSqlite(
  options: JsonlToSqliteMigrationOptions
): Promise<JsonlToSqliteMigrationResult> {
  assertDistinctPaths(options.jsonlPath, options.sqlitePath);
  const migrationId = sanitizedId(options.migrationId ?? randomUUID());
  const createdAt = (options.now ?? (() => new Date().toISOString()))();
  const sources = jsonlMigrationSourcePaths(options.jsonlPath);
  const sourcePathList = sourceEntries(sources).map((entry) => entry.path);
  const sqlitePath = resolve(options.sqlitePath);

  // A dry run never inspects the target here; it reports it in its result instead.
  if (!options.dryRun && pathEntryExists(sqlitePath)) {
    if (!options.force) {
      throw new Error("SQLite target already exists; pass force to quarantine and replace it.");
    }
    // Refused before the source is archived: force replaces a store file, never a link.
    assertReplaceableSqliteTarget(sqlitePath);
  }

  // Checked before any lock is taken as well as under it: taking a path lock creates the
  // source's parent directory and a lockfile beside it, and a mistyped source path must leave
  // nothing behind. The check under the lock covers a source removed in between.
  const missingMainSource = (): Error =>
    new Error(`JSONL main source file is required: ${basename(sources.main)}`);
  if (!existsSync(sources.main)) throw missingMainSource();

  const captured = withDeterministicLocks(
    sourcePathList,
    () => {
      const files = captureSource(sources);
      if (files.some((file) => file.kind === "main" && !file.present)) {
        throw missingMainSource();
      }
      return files;
    },
    options.lock
  );
  const parsed = parseMigrationSource(captured, options.seed);
  emitLog(options.log, { code: "source_validated", counts: migrationCountsForLog(parsed.counts) });
  if (options.dryRun) return buildDryRunResult(options, migrationId, parsed);

  // A directory this migration has to create is private, like the one the runtime creates for
  // its own SQLite file; an existing directory keeps its mode.
  mkdirSync(dirname(sqlitePath), { recursive: true, mode: 0o700 });
  const archiveDirectory = resolve(
    options.archiveDirectory ??
      join(dirname(sqlitePath), `${basename(sqlitePath)}.source-archive.${migrationId}`)
  );
  const archive = createArchive(captured, archiveDirectory, {
    migrationId,
    createdAt,
    sourceBaseName: basename(sources.main),
    targetBaseName: basename(sqlitePath)
  });
  emitLog(options.log, { code: "archive_created", counts: migrationCountsForLog(parsed.counts) });

  const temporaryPath = join(
    dirname(sqlitePath),
    `.${basename(sqlitePath)}.migrating.${migrationId}.tmp`
  );
  if (existsSync(temporaryPath)) {
    throw new Error("SQLite migration temporary file already exists.");
  }

  let target: JsonlToSqliteMigrationTarget | undefined;
  let targetClosed = false;
  let replacedTargetQuarantine: string | undefined;
  try {
    target = (options.createTarget ?? createDefaultSqliteMigrationTarget)({
      sqlitePath: temporaryPath,
      seed: options.seed,
      migrationId
    });
    target.importCanonicalEventEnvelopes(parsed.envelopes);
    await target.appendBenchTraces(parsed.benchTraces);
    await target.appendBenchExperimentEvents(parsed.benchExperiments);
    await target.appendBenchLatencySpans(parsed.benchLatencySpans);
    target.importWorkspaceTuningOverrideVersions(parsed.tuningOverrideVersions);
    emitLog(options.log, { code: "target_imported", counts: migrationCountsForLog(parsed.counts) });

    const sourceSnapshot = archivedSourceSnapshot(options.seed, archive.archivedMainPath);
    const targetSnapshot = target.snapshot();
    assertReceiptChain(sourceSnapshot.receipts, "Archived source");
    assertReceiptChain(targetSnapshot.receipts, "SQLite target");
    const sourceSnapshotHash = sha256(sourceSnapshot);
    const targetSnapshotHash = sha256(targetSnapshot);
    if (sourceSnapshotHash !== targetSnapshotHash) {
      throw new Error("SQLite target snapshot does not match archived JSONL snapshot.");
    }

    target.close();
    targetClosed = true;
    // The store holds every receipt and enrollment token hash the source held. Its archive is
    // already 0600 inside a 0700 directory, so the target is made owner-only before it is
    // verified and promoted instead of keeping whatever the process umask allowed.
    chmodSync(temporaryPath, 0o600);
    verifySqliteFile(temporaryPath, parsed, sourceSnapshot);
    emitLog(options.log, { code: "target_verified", counts: migrationCountsForLog(parsed.counts) });

    const verificationPath = join(archiveDirectory, "migration-verification.json");
    writeDurableFile(
      verificationPath,
      `${JSON.stringify({
        version: 1,
        migrationId,
        verifiedAt: createdAt,
        sourceSnapshotHash,
        targetSnapshotHash,
        counts: parsed.counts,
        canonicalEventTypeCounts: parsed.eventTypeCounts,
        targetFileHash: rawSha256(readFileSync(temporaryPath)),
        state: "verified-awaiting-atomic-promotion"
      }, null, 2)}\n`
    );
    fsyncDirectory(archiveDirectory);

    withDeterministicLocks(
      [...sourcePathList, sqlitePath],
      () => {
        const rechecked = captureSource(sources);
        assertSameCapture(captured, rechecked);

        if (pathEntryExists(sqlitePath)) {
          if (!options.force) {
            throw new Error("SQLite target appeared during migration; promotion refused.");
          }
          assertReplaceableSqliteTarget(sqlitePath);
          replacedTargetQuarantine = quarantineSqliteBundle(sqlitePath, {
            migrationId: `${migrationId}.replaced`,
            createdAt,
            reason: "force-replaced-by-jsonl-migration",
            sourceBaseName: basename(sources.main)
          });
        }

        let promoted = false;
        try {
          renameSync(temporaryPath, sqlitePath);
          promoted = true;
          fsyncDirectory(dirname(sqlitePath));
        } catch (error) {
          if (promoted && existsSync(sqlitePath) && !existsSync(temporaryPath)) {
            renameSync(sqlitePath, temporaryPath);
          }
          if (replacedTargetQuarantine) {
            restoreQuarantinedSqliteBundle(replacedTargetQuarantine, sqlitePath);
            replacedTargetQuarantine = undefined;
          } else {
            fsyncDirectory(dirname(sqlitePath));
          }
          throw error;
        }
      },
      options.lock
    );
    emitLog(options.log, { code: "source_rechecked", counts: migrationCountsForLog(parsed.counts) });
    emitLog(options.log, { code: "target_promoted", counts: migrationCountsForLog(parsed.counts) });

    return {
      dryRun: false,
      migrationId,
      sourcePath: sources.main,
      targetPath: sqlitePath,
      archiveDirectory,
      archiveManifestPath: archive.manifestPath,
      replacedTargetQuarantine,
      counts: parsed.counts,
      canonicalEventTypeCounts: parsed.eventTypeCounts,
      sourceSnapshotHash,
      targetSnapshotHash
    };
  } catch (error) {
    if (target && !targetClosed) {
      try {
        target.close();
      } catch {
        // Preserve the original migration failure.
      }
    }
    cleanupSqliteBundle(temporaryPath);
    throw error;
  }
}


export type DefaultJsonlToSqliteMigrationOptions =
  Omit<JsonlToSqliteMigrationOptions, "createTarget">;

export function migrateJsonlToSqliteWithDefaultTarget(
  options: DefaultJsonlToSqliteMigrationOptions
): Promise<JsonlToSqliteMigrationResult> {
  return migrateJsonlToSqlite({
    ...options,
    createTarget: createDefaultSqliteMigrationTarget
  });
}

export function rollbackSqliteSwitch(
  options: RollbackSqliteSwitchOptions
): RollbackSqliteSwitchResult {
  assertDistinctPaths(options.jsonlPath, options.sqlitePath);
  const migrationId = sanitizedId(options.migrationId ?? randomUUID());
  const createdAt = (options.now ?? (() => new Date().toISOString()))();
  const sources = jsonlMigrationSourcePaths(options.jsonlPath);
  const sqlitePath = resolve(options.sqlitePath);
  const lockPaths = [
    ...sourceEntries(sources).map((entry) => entry.path),
    sqlitePath
  ];

  let sourceFileCount = 0;
  const result = withDeterministicLocks(
    lockPaths,
    () => {
      const captured = captureSource(sources);
      sourceFileCount = captured.filter((file) => file.present).length;
      if (sourceFileCount === 0) {
        throw new Error("JSONL rollback source is missing; SQLite was not quarantined.");
      }
      parseMigrationSource(captured, undefined, false);
      const quarantineDirectory = quarantineSqliteBundle(sqlitePath, {
        migrationId: `${migrationId}.rollback`,
        createdAt,
        reason: "rollback-switch-to-jsonl",
        sourceBaseName: basename(sources.main)
      });
      return {
        quarantineDirectory,
        nextStoreMode: "jsonl" as const,
        nextStorePath: sources.main,
        sourceHashes: manifestFiles(captured)
      };
    },
    options.lock
  );
  emitLog(options.log, {
    code: "sqlite_quarantined",
    counts: { sourceFiles: sourceFileCount }
  });
  return result;
}
