import { createHash } from "node:crypto";
import { SupabaseImportRefusalError } from "./supabase-import-refusal.js";
import { assertFrozenImportInventory, assertFrozenImportSource, assertFrozenImportTable, assertSameFrozenImportEvidence, frozenImportBindingIdentity, frozenImportSourceEvidence, validateFrozenSupabaseSourceManifest, verifyFrozenImportEvidence, type FrozenSupabaseSourceManifest } from "./sqlite-import-source-manifest.js";
import type { FrozenSupabaseJsonlExport } from "./sqlite-import-manifest.js";
import { chmodSync, closeSync, existsSync, fsyncSync, linkSync, lstatSync, mkdirSync, openSync, rmSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { sha256, stableJson } from "../receipt.js";
import type { ToolCallReceipt } from "../types.js";
import { SUPABASE_IMPORT_DOMAINS } from "../supabase/import-domains.js";
import { mapBenchExperimentEventRow, mapBenchTraceRow, type DbRecord } from "../supabase/row-mappers.js";
import { createEmptyDataset } from "./in-memory.js";
import { SqliteHubStore } from "./sqlite.js";
import { openSqliteDatabase, type SqliteDatabase } from "./sqlite-schema.js";
import { capturedReceiptReader, loadSqliteImportBase, readImportManifest, SQLITE_IMPORT_SCHEMA_SQL, type ImportManifest } from "./sqlite-import-base.js";
import { IMPORT_RECEIPT_COMPATIBILITY_RULES, receiptSessionBindings, verifyImportReceiptHash, type ImportReceiptCompatibilityRule, type ReceiptSessionBinding } from "./import-receipt-compatibility.js";
import { receiptLedgerKey } from "./internal.js";
import type { ImportTable, ReadOnlyHubImportSource } from "./supabase-import-source.js";
import { fileFsyncOpenFlag, fsyncDirectory, tryWithPathLockAsync } from "./file-lock.js";
import { bindImportStaging, IMPORT_CHECKPOINT_SCHEMA, revalidateImportVerification, scanImportTable as scan } from "./supabase-import-checkpoint.js";
import type { StoreSchemaCompatibilityReport } from "../contracts/backend-capabilities.js";
import { assertImportCapturePolicy, captureLiveImport, LIVE_IMPORT_OPERATIONAL_COLUMNS } from "./supabase-import-live.js";
import { verifyImportRuntimeLedgers, verifyLiveImportLedgers } from "./supabase-import-ledgers.js";
import { importRowCursor } from "./supabase-import-source.js";
import { assertSameImportIntegrityQuarantine, parseImportIntegrityQuarantine, planImportIntegrityQuarantine, type ImportIntegrityQuarantine } from "./supabase-import-quarantine.js";

export { validateFrozenSupabaseSourceManifest } from "./sqlite-import-source-manifest.js";
export type { FrozenSupabaseSourceManifest, FrozenImportSourceEvidence, ImportSourceIdentity } from "./sqlite-import-source-manifest.js";
export type { FrozenSupabaseJsonlExport } from "./sqlite-import-manifest.js";
export { SupabaseImportRefusalError } from "./supabase-import-refusal.js";
export type { ImportIntegrityQuarantine, ImportIntegrityQuarantineEvidence } from "./supabase-import-quarantine.js";
export { SupabaseReadOnlyImportSource, type ImportCursor, type ImportTable, type ReadOnlyHubImportSource } from "./supabase-import-source.js";
export interface SupabaseSqliteImportOptions {
  onProgress?: (message: string) => void;
  /** Independent full-source declaration; frozen-source mode only. */
  sourceManifest?: FrozenSupabaseSourceManifest;
  liveSource?: boolean;
  acceptOperationalChurn?: boolean;
  /** Complete relation reads, default 4; live-source only, bounded to 2..10. */
  maxRelationReads?: number;
  /** Exact operator-attested content mismatches; omitted by default. Live-source only. */
  integrityQuarantine?: ImportIntegrityQuarantine;
}

export async function createFrozenSupabaseSourceManifestFromJsonl(exported: FrozenSupabaseJsonlExport, baseDirectory: string): Promise<FrozenSupabaseSourceManifest> {
  return (await import("./sqlite-import-manifest.js")).createFrozenSupabaseSourceManifestFromJsonl(exported, baseDirectory);
}

const digest = () => createHash("sha256");
function finish(hash: ReturnType<typeof digest>, count: number) { return { count, hash: hash.digest("hex") }; }
function add(hash: ReturnType<typeof digest>, row: unknown): string {
  const text = stableJson(row);
  hash.update(text).update("\n");
  return text;
}

function* rawRows(database: SqliteDatabase, table: string): Generator<{ payload_json: string; payload_hash: string }> {
  // A live better-sqlite3 iterator forbids writes on that connection. Page the immutable
  // archive instead so mapping can insert projections with bounded temporary memory.
  let ordinal = -1;
  const read = database.prepare("SELECT ordinal, payload_json, payload_hash FROM store_import_archive WHERE source_table=? AND ordinal>? ORDER BY ordinal LIMIT 500");
  while (true) {
    const rows = read.all(table, ordinal) as { ordinal: number; payload_json: string; payload_hash: string }[];
    if (!rows.length) return;
    for (const row of rows) { ordinal = row.ordinal; yield row; }
  }
}
function assertReceiptChains(receipts: Iterable<ToolCallReceipt>, sessions: readonly ReceiptSessionBinding[], captured: (id: string) => Record<string, unknown> | undefined, requireCaptured = true) {
  const bindings = receiptSessionBindings(sessions);
  const rules = Object.fromEntries(Object.keys(IMPORT_RECEIPT_COMPATIBILITY_RULES).map((rule) => [rule, 0])) as Record<ImportReceiptCompatibilityRule, number>;
  let nativeReceiptsVerified = 0;
  const heads = new Map<string, ToolCallReceipt>();
  const ids = new Set<string>();
  let verified = 0;
  for (const receipt of receipts) {
    const key = receiptLedgerKey(receipt);
    const previous = heads.get(key);
    const raw = captured(receipt.id);
    const evidence = !raw && requireCaptured ? undefined : verifyImportReceiptHash(receipt, bindings.get(receipt.sessionId ?? ""), raw);
    if (ids.has(receipt.id) || receipt.sequence !== (previous?.sequence ?? 0) + 1 || receipt.previousReceiptHash !== previous?.receiptHash || !evidence) throw new Error(`Receipt ${receipt.id} failed chain/hash verification; import refused without rewriting history.`);
    if (evidence.native) nativeReceiptsVerified++;
    for (const rule of evidence.rules) rules[rule] = (rules[rule] ?? 0) + 1;
    ids.add(receipt.id); heads.set(key, receipt); verified++;
  }
  return { receiptsVerified: verified, chainsVerified: heads.size, receiptCompatibility: { version: 1 as const, nativeReceiptsVerified, legacyReceiptsVerified: verified - nativeReceiptsVerified, rules, definitions: IMPORT_RECEIPT_COMPATIBILITY_RULES } };
}

export function verifySupabaseSqliteImport(path: string) {
  if (!existsSync(path) && existsSync(`${path}.import-staging.sqlite`)) throw new SupabaseImportRefusalError("incomplete_import");
  const database = openSqliteDatabase(path, { createIfMissing: false });
  let manifest: ImportManifest;
  let sourceEvidence: ReturnType<typeof verifyFrozenImportEvidence>;
  let receiptEvidence: ReturnType<typeof assertReceiptChains>;
  let postImportEvents = 0;
  let currentReceiptEvidence: ReturnType<typeof assertReceiptChains>;
  let compatibility: StoreSchemaCompatibilityReport;
  let importedSessions: ReceiptSessionBinding[];
  let ledgerEvidence: ReturnType<typeof verifyLiveImportLedgers> | undefined;
  try {
    if (database.pragma("integrity_check", { simple: true }) !== "ok" || (database.pragma("foreign_key_check") as unknown[]).length) throw new Error("SQLite import failed database integrity checks.");
    if (database.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='store_import_binding'").get()
      && !database.prepare("SELECT 1 FROM store_import_manifest").get()) throw new SupabaseImportRefusalError("incomplete_import");
    manifest = readImportManifest(database)!;
    if (!manifest) throw new Error("SQLite file has no import manifest.");
    sourceEvidence = verifyFrozenImportEvidence(database, manifest);
    for (const [table, expected] of Object.entries(manifest.tables)) {
      const hash = digest(); let count = 0; let last: DbRecord | undefined;
      for (const row of rawRows(database, table)) {
        const parsed: unknown = JSON.parse(row.payload_json);
        if (sha256(parsed) !== row.payload_hash) throw new Error(`Archive table ${table} failed row hash verification.`);
        add(hash, parsed); count++; last = parsed as DbRecord;
      }
      if (stableJson(finish(hash, count)) !== stableJson(expected)) throw new Error(`Archive table ${table} failed parity.`);
      if (manifest.capture) {
        const evidence = manifest.capture.relations[table];
        if (!evidence || evidence.cutPoint.rows !== count || evidence.cutPoint.hash !== expected.hash || !Number.isSafeInteger(evidence.reads) || evidence.reads < 1 || evidence.reads > manifest.capture.maxRelationReads ||
            stableJson(evidence.cutPoint.cursor) !== stableJson(last ? importRowCursor({ name: table, order: evidence.cutPoint.keyColumns }, last) : undefined) ||
            evidence.accepted.columns.some((column) => !manifest.capture!.acceptOperationalChurn || !LIVE_IMPORT_OPERATIONAL_COLUMNS[table]?.includes(column))) throw new Error(`Live import relation ${table} failed cut/acceptance evidence verification.`);
      }
    }
    const dataset = createEmptyDataset(); loadSqliteImportBase(database, dataset);
    if (manifest.integrityQuarantine) {
      if (!manifest.capture) throw new Error("Integrity quarantine requires a live-source manifest.");
      const recomputed = planImportIntegrityQuarantine(database, manifest.sourceIdentity, manifest.integrityQuarantine.attestation);
      if (stableJson(recomputed) !== stableJson(manifest.integrityQuarantine)) throw new Error("Integrity quarantine failed archive/dependency evidence verification.");
      const excludedVersions = new Set(recomputed.resourceVersionIds); const excludedCheckpoints = new Set(recomputed.checkpointIds);
      if (dataset.resourceVersions.some((row) => excludedVersions.has(row.id)) || dataset.checkpoints.some((row) => excludedCheckpoints.has(row.id))) throw new Error("Integrity quarantine contains an active runtime projection.");
    }
    for (const [domain, expected] of Object.entries(manifest.domains)) {
      const hash = digest(); const rows = (dataset as unknown as Record<string, unknown[]>)[domain]!;
      for (const value of rows.map((row) => sha256(row)).sort()) hash.update(value).update("\n");
      if (stableJson(finish(hash, rows.length)) !== stableJson(expected)) throw new Error(`Import domain ${domain} failed content parity.`);
    }
    importedSessions = dataset.sessions;
    receiptEvidence = assertReceiptChains(dataset.receipts, dataset.sessions, capturedReceiptReader(database));
    ledgerEvidence = verifyLiveImportLedgers(dataset, database);
    for (const [kind, expected] of Object.entries(manifest.sidecars)) {
      const hash = digest(); let count = 0;
      for (const row of database.prepare("SELECT payload_json, record_hash FROM store_sidecar_records WHERE kind=? ORDER BY sequence LIMIT ?").iterate(kind, expected.count) as Iterable<{ payload_json: string; record_hash: string }>) {
        const record: unknown = JSON.parse(row.payload_json);
        if (sha256(record) !== row.record_hash) throw new Error(`Import sidecar ${kind} failed row integrity verification.`);
        add(hash, record); count++;
      }
      if (stableJson(finish(hash, count)) !== stableJson(expected)) throw new Error(`Import sidecar ${kind} failed parity.`);
    }
    postImportEvents = (database.prepare("SELECT count(*) AS n FROM store_events").get() as { n: number }).n;
  } finally { database.close(); }
  // Exercise the actual runtime, including constrained receipts/approvals and sidecar hydration.
  const store = new SqliteHubStore(createEmptyDataset(), path, { createIfMissing: false });
  try {
    const dataset = store.snapshot();
    if (manifest.integrityQuarantine) {
      const excludedVersions = new Set(manifest.integrityQuarantine.resourceVersionIds);
      const excludedCheckpoints = new Set(manifest.integrityQuarantine.checkpointIds);
      if (dataset.resourceVersions.some((row) => excludedVersions.has(row.id)) || dataset.checkpoints.some((row) => excludedCheckpoints.has(row.id) || row.versionIds.some((id) => excludedVersions.has(id)))) throw new Error("Integrity quarantine has been reintroduced into the current runtime.");
    }
    const captureDatabase = openSqliteDatabase(path, { createIfMissing: false });
    try { currentReceiptEvidence = assertReceiptChains(dataset.receipts, importedSessions, capturedReceiptReader(captureDatabase), false); }
    finally { captureDatabase.close(); }
    verifyImportRuntimeLedgers(dataset);
    const snapshot = dataset as unknown as Record<string, unknown[]>;
    for (const [name, expected] of Object.entries(manifest.domains)) {
      const rows = snapshot[name] ?? []; const hash = digest();
      for (const value of rows.map((row) => sha256(row)).sort()) hash.update(value).update("\n");
      if (postImportEvents === 0 && stableJson(finish(hash, rows.length)) !== stableJson(expected)) throw new Error(`Runtime domain ${name} differs from import.`);
    }
    const runtimeCompatibility = store.getSchemaCompatibility();
    compatibility = {
      ...runtimeCompatibility,
      evidence: runtimeCompatibility.evidence.map((evidence) => {
        if (evidence.class === "sqlite-engine-integrity") return {
          ...evidence,
          state: "verified" as const,
          scope: "verified-import" as const,
          detail: "The existing import verifier passed PRAGMA integrity_check and foreign_key_check for this file."
        };
        if (evidence.class === "sqlite-import-genesis") return {
          ...evidence,
          state: "verified" as const,
          scope: "verified-import" as const,
          detail: "The existing verifier checked manifest, archive/domain/sidecar parity, receipt chains and runtime replay. This does not verify Supabase functions, grants, RLS or a PostgreSQL snapshot."
        };
        return evidence;
      })
    };
  } finally { store.close(); }
  const verificationStatus = manifest.integrityQuarantine ? "verified-with-quarantine" as const : "verified" as const;
  return { status: verificationStatus, verificationStatus, compatibility, ...receiptEvidence, postImportEvents, currentReceiptsVerified: currentReceiptEvidence.receiptsVerified, currentChainsVerified: currentReceiptEvidence.chainsVerified, currentReceiptCompatibility: currentReceiptEvidence.receiptCompatibility, domains: manifest.domains, sidecars: manifest.sidecars, tables: manifest.tables, sourceIdentity: manifest.sourceIdentity, manifestHash: sha256(manifest), sourceEvidence, notCarriedOver: manifest.notCarriedOver, ...(manifest.capture ? { capture: manifest.capture, ledgerEvidence } : {}), ...(manifest.integrityQuarantine ? { integrityQuarantine: manifest.integrityQuarantine } : {}) };
}

function syncFile(path: string) { const fd = openSync(path, fileFsyncOpenFlag()); try { fsyncSync(fd); } finally { closeSync(fd); } }

export async function importSupabaseToSqlite(source: ReadOnlyHubImportSource, destination: string, options: SupabaseSqliteImportOptions = {}) {
  if (options.sourceManifest !== undefined) {
    if (options.liveSource) throw new Error("Independent frozen-source completeness cannot be combined with live-source cuts.");
    const sourceManifest = validateFrozenSupabaseSourceManifest(options.sourceManifest);
    assertFrozenImportSource(source, sourceManifest);
    options = { ...options, sourceManifest };
  }
  if (options.integrityQuarantine !== undefined) {
    if (!options.liveSource) throw new Error("Integrity quarantine requires live-source mode.");
    options = { ...options, integrityQuarantine: parseImportIntegrityQuarantine(options.integrityQuarantine) };
  }
  if (options.liveSource !== undefined && typeof options.liveSource !== "boolean" || options.acceptOperationalChurn !== undefined && typeof options.acceptOperationalChurn !== "boolean") throw new Error("Import live-source flags must be booleans.");
  if (!options.liveSource && (options.acceptOperationalChurn || options.maxRelationReads !== undefined)) throw new Error("Operational churn and relation read limits require live-source mode.");
  if (options.maxRelationReads !== undefined && (!Number.isSafeInteger(options.maxRelationReads) || options.maxRelationReads < 2 || options.maxRelationReads > 10)) throw new Error("Live relation reads must be an integer from 2 to 10.");
  const path = resolve(destination);
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const result = await tryWithPathLockAsync(path, () => runImport(source, path, options), { staleMs: 0 });
  if (!result) throw new Error("Another import holds this destination's staging lock; retry after it exits.");
  return result;
}

async function runImport(source: ReadOnlyHubImportSource, destination: string, options: SupabaseSqliteImportOptions) {
  const progress = options.onProgress ?? (() => {});
  progress("phase=inventory");
  const path = resolve(destination);
  const tables = await source.inventory();
  const sourceManifest = options.sourceManifest;
  if (sourceManifest) assertFrozenImportInventory(tables, sourceManifest);
  const names = new Set(tables.map((table) => table.name));
  if (names.size !== tables.length) throw new Error("Duplicate import table inventory.");
  for (const domain of Object.values(SUPABASE_IMPORT_DOMAINS)) {
    if (domain.table && !names.has(domain.table)) throw new Error(`Required hub table ${domain.table} is absent; import refused.`);
  }
  for (const table of ["checkpoint_items", "bench_traces", "bench_experiment_events"]) if (!names.has(table)) throw new Error(`Required ${table} table is absent; import refused.`);
  const captured: ImportManifest = { version: 1, sourceIdentity: source.resumeIdentity, ...(sourceManifest ? { sourceManifest, sourceEvidence: frozenImportSourceEvidence(sourceManifest) } : {}), tables: {}, domains: {}, sidecars: {}, notCarriedOver: [
    { name: "auth/storage/platform configuration", reason: "Outside HubStore; retain a full PostgreSQL dump and object backup before freezing Supabase.", archived: false },
    { name: "resourceMarkingHorizons", reason: "Derived completeness evidence; this import carries the full resource-scope relation.", archived: false }
  ] };
  const temporary = `${path}.import-staging.sqlite`;
  const resumed = existsSync(temporary);
  if (resumed && !lstatSync(temporary).isFile()) throw new Error("Import staging must be a regular file.");
  let published = false;
  let database: SqliteDatabase | undefined;
  let existingEvidenceArchive: SqliteDatabase | undefined;
  async function checkSourceEvidence(table: ImportTable, summary: { count: number; hash: string }) {
    if (sourceManifest) await assertFrozenImportTable((database ?? existingEvidenceArchive)!, source, table, summary, sourceManifest);
  }
  const existing = existsSync(path);
  const livePolicy = options.liveSource ? { maxRelationReads: options.maxRelationReads ?? 4, acceptOperationalChurn: options.acceptOperationalChurn ?? false } : undefined;
  if (existing) {
    progress("phase=verify-existing");
    const verification = verifySupabaseSqliteImport(path);
    assertSameFrozenImportEvidence(verification.sourceEvidence, sourceManifest);
    assertSameImportIntegrityQuarantine(verification.integrityQuarantine, options.integrityQuarantine);
    if (verification.sourceIdentity && verification.sourceIdentity !== source.resumeIdentity) throw new Error("Existing SQLite import belongs to a different source; refusing to overwrite a hub.");
    if (livePolicy) {
      if (!verification.capture || verification.capture.maxRelationReads !== livePolicy.maxRelationReads || verification.capture.acceptOperationalChurn !== livePolicy.acceptOperationalChurn) throw new Error("Existing import has a different capture policy; refusing to overwrite a hub.");
      // The recorded cuts are the import identity, not today's moving source.
      progress("phase=complete status=already-imported");
      return { ...verification, status: "already-imported" as const };
    }
    if (sourceManifest) existingEvidenceArchive = openSqliteDatabase(path, { createIfMissing: false });
    try {
      for (const table of tables) {
        captured.tables[table.name] = await scan(source, table, (message) => progress(`pass=1 ${message}`));
        await checkSourceEvidence(table, captured.tables[table.name]!);
      }
      await verifySecondPass();
      if (stableJson(captured.tables) !== stableJson(verification.tables)) throw new Error("Existing SQLite import differs from source; refusing to overwrite a hub.");
      progress("phase=complete status=already-imported");
      return { ...verification, status: "already-imported" as const };
    } finally { existingEvidenceArchive?.close(); }
  }
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  async function verifySecondPass() {
    progress("phase=inventory pass=2");
    if (stableJson(await source.inventory()) !== stableJson(tables)) throw new SupabaseImportRefusalError("inventory_changed", { pass: 2 });
    if (database && resumed) await revalidateImportVerification(source, database, tables, (message) => progress(`pass=2 phase=resume-check ${message}`));
    for (const table of tables) {
      const observed = await scan(source, table, (message) => progress(`pass=2 ${message}`), { database, pass: 2 });
      const expected = captured.tables[table.name]!;
      if (stableJson(observed) !== stableJson(expected)) throw new SupabaseImportRefusalError(observed.count !== expected.count ? "count_changed" : "content_changed", { relation: table.name, pass: 2, rows: expected.count, observedRows: observed.count });
      await checkSourceEvidence(table, observed);
    }
  }
  try {
    if (!resumed) { const fd = openSync(temporary, "wx", 0o600); closeSync(fd); }
    database = openSqliteDatabase(temporary); database.exec(IMPORT_CHECKPOINT_SCHEMA);
    // Only the binding is extended; main still owns every page, cursor and checkpoint.
    const bindingSource: ReadOnlyHubImportSource = sourceManifest ? {
      resumeIdentity: frozenImportBindingIdentity(source.resumeIdentity, sourceManifest),
      inventory: () => source.inventory(), page: (...args) => source.page(...args)
    } : source;
    bindImportStaging(database, path, bindingSource, tables, resumed);
    assertImportCapturePolicy(database, livePolicy);
    fsyncDirectory(dirname(path));
    progress(`phase=${resumed ? "resume" : "capture"} staging=durable`);
    if (livePolicy) {
      // A sealed live manifest already names verified cuts; retry publication
      // without replacing history or requiring the moving source to freeze.
      if (!database.prepare("SELECT 1 FROM store_import_manifest").get()) {
        const live = await captureLiveImport(source, database, tables, livePolicy, (message) => progress(`mode=live-source ${message}`));
        captured.tables = live.summaries; captured.capture = live.evidence;
      }
    } else {
      for (const table of tables) {
        captured.tables[table.name] = await scan(source, table, (message) => progress(`pass=1 ${message}`), { database, pass: 1 });
        await checkSourceEvidence(table, captured.tables[table.name]!);
      }
      // Strict default: two complete database-wide count/hash walks.
      await verifySecondPass();
    }
    // Mapping is one restartable transaction. A crash before commit rolls it back;
    // a crash after commit resumes verification/publication of the sealed manifest.
    if (!database.prepare("SELECT 1 FROM store_import_manifest").get()) {
      if (options.integrityQuarantine) {
        captured.integrityQuarantine = planImportIntegrityQuarantine(database, source.resumeIdentity, options.integrityQuarantine);
        progress(`phase=quarantine resource-versions=${captured.integrityQuarantine.resourceVersionIds.length} checkpoints=${captured.integrityQuarantine.checkpointIds.length} raw-archive=preserved`);
      }
      const excludedVersions = new Set(captured.integrityQuarantine?.resourceVersionIds);
      const excludedCheckpoints = new Set(captured.integrityQuarantine?.checkpointIds);
      database.exec("BEGIN IMMEDIATE");
      const insert = database.prepare("INSERT INTO store_import_rows VALUES (?, ?, ?, ?)");
      for (const [name, domain] of Object.entries(SUPABASE_IMPORT_DOMAINS)) {
        progress(`phase=map domain=${name} relation=${domain.table}`);
        const hash = digest(); let ordinal = 0;
        const ids = new Set<string>();
        for (const sourceRow of rawRows(database, domain.table)) {
          const raw = JSON.parse(sourceRow.payload_json) as DbRecord;
          const mapped = domain.map(raw) as unknown as Record<string, unknown>;
          if (!mapped || typeof mapped.id !== "string" || !mapped.id || ["undefined", "null"].includes(mapped.id) || ids.has(mapped.id)) throw new Error(`Domain ${name} contains a missing or duplicate id.`);
          ids.add(mapped.id);
          if ((Object.hasOwn(raw, "workspace_id") && (raw.workspace_id ?? undefined) !== mapped.workspaceId) || (Object.hasOwn(raw, "project_id") && (raw.project_id ?? undefined) !== mapped.projectId)) throw new Error(`Domain ${name} changed workspace/project scope.`);
          if (name === "resourceVersions" && excludedVersions.has(mapped.id) || name === "checkpoints" && excludedCheckpoints.has(mapped.id)) continue;
          if (name === "checkpoints") mapped.versionIds = [...database.prepare("SELECT payload_json FROM store_import_archive WHERE source_table='checkpoint_items' AND json_extract(payload_json, '$.checkpoint_id')=? ORDER BY ordinal").iterate(String(raw.id))].map((item) => String((JSON.parse((item as { payload_json: string }).payload_json) as DbRecord).version_id));
          insert.run(name, ordinal++, add(hash, mapped), sha256(mapped));
        }
        captured.domains[name] = finish(hash, ordinal);
      }
      // Sort on disk rather than collecting every imported receipt in a JS buffer.
      // The original payload/hash stays byte-identical; only the base ordinal changes.
      database.exec(`CREATE TEMP TABLE ordered_import_receipts AS
        SELECT row_number() OVER (ORDER BY
          json_extract(payload_json, '$.workspaceId'), json_extract(payload_json, '$.projectId'),
          json_extract(payload_json, '$.actorId'), json_extract(payload_json, '$.sessionId'),
          json_extract(payload_json, '$.sequence')) - 1 AS ordinal, payload_json, payload_hash
        FROM store_import_rows WHERE domain='receipts';
        DROP TRIGGER store_import_rows_no_delete;
        DELETE FROM store_import_rows WHERE domain='receipts';
        INSERT INTO store_import_rows SELECT 'receipts', ordinal, payload_json, payload_hash FROM ordered_import_receipts;
        DROP TABLE ordered_import_receipts;`);
      for (const name of Object.keys(captured.domains)) {
        const hash = digest(); let count = 0;
        for (const row of database.prepare("SELECT payload_hash FROM store_import_rows WHERE domain=? ORDER BY payload_hash").iterate(name) as Iterable<{ payload_hash: string }>) { hash.update(row.payload_hash).update("\n"); count++; }
        captured.domains[name] = finish(hash, count);
      }
      database.exec(SQLITE_IMPORT_SCHEMA_SQL);
      const known = new Set(Object.values(SUPABASE_IMPORT_DOMAINS).map((domain) => domain.table)); known.add("checkpoint_items");
      for (const table of tables) if (!known.has(table.name)) captured.notCarriedOver.push({ name: table.name, reason: "No HubDataset domain; public-table source rows are retained losslessly in store_import_archive.", archived: true });
      for (const [table, kind, mapper] of [
        ["bench_traces", "bench-trace", mapBenchTraceRow], ["bench_experiment_events", "bench-experiment", mapBenchExperimentEventRow]
      ] as const) {
        const hash = digest(); let count = 0;
        for (const row of rawRows(database, table)) {
          const record = mapper(JSON.parse(row.payload_json));
          database.prepare("INSERT INTO store_sidecar_records(kind, record_id, record_hash, workspace_id, project_id, recorded_at, payload_json) VALUES (?, ?, ?, ?, ?, ?, ?)").run(kind, record.id, sha256(record), record.workspaceId, record.projectId ?? null, record.at, stableJson(record));
          add(hash, record); count++;
        }
        captured.sidecars[kind] = finish(hash, count);
        captured.notCarriedOver = captured.notCarriedOver.filter((entry) => entry.name !== table);
      }
      {
        // Refuse invalid native ledgers in every import mode before sealing. A refused cut rolls back
        // mapping and can recapture on resume instead of pinning a bad manifest.
        const ledgers = createEmptyDataset();
        for (const domain of ["resourceVersions", "checkpoints"] as const) {
          for (const row of database.prepare("SELECT payload_json FROM store_import_rows WHERE domain=? ORDER BY ordinal").iterate(domain) as Iterable<{ payload_json: string }>) ledgers[domain].push(JSON.parse(row.payload_json));
        }
        verifyLiveImportLedgers(ledgers, database);
      }
      if (captured.capture) {
        // Index installation must finish before an iterator makes this connection read-busy.
        const capturedReceipts = capturedReceiptReader(database);
        const receiptRows = database.prepare("SELECT payload_json FROM store_import_rows WHERE domain='receipts' ORDER BY ordinal").iterate() as Iterable<{ payload_json: string }>;
        const sessions = [...database.prepare("SELECT payload_json FROM store_import_rows WHERE domain='sessions'").iterate() as Iterable<{ payload_json: string }>].map((row) => JSON.parse(row.payload_json) as ReceiptSessionBinding);
        assertReceiptChains((function* () { for (const row of receiptRows) yield JSON.parse(row.payload_json) as ToolCallReceipt; })(), sessions, capturedReceipts);
      }
      database.prepare("INSERT INTO store_import_manifest VALUES (1, ?, ?)").run(stableJson(captured), sha256(captured));
      database.exec("COMMIT");
    } else assertSameImportIntegrityQuarantine(readImportManifest(database)?.integrityQuarantine, options.integrityQuarantine);
    database.pragma("wal_checkpoint(TRUNCATE)"); database.close(); database = undefined;
    chmodSync(temporary, 0o600);
    progress("phase=verify-local receipt-chains=required");
    const verification = verifySupabaseSqliteImport(temporary);
    // Verify/reopen may have written projections into WAL; checkpoint before publishing the single file.
    database = openSqliteDatabase(temporary); database.pragma("wal_checkpoint(TRUNCATE)"); database.close(); database = undefined;
    syncFile(temporary); linkSync(temporary, path); published = true;
    try { fsyncDirectory(dirname(path)); } catch (error) {
      throw new Error(`SQLite import was published at ${path}, but the directory flush failed; verify that file before retry or cutover.`, { cause: error });
    }
    progress("phase=complete status=imported");
    return { ...verification, status: "imported" as const };
  } finally {
    if (database?.inTransaction) database.exec("ROLLBACK");
    database?.close();
    if (published) for (const file of [temporary, `${temporary}-wal`, `${temporary}-shm`]) rmSync(file, { force: true });
    else progress("phase=interrupted staging=retained destination=unpublished");
  }
}
