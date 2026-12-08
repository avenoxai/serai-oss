import { createHash } from "node:crypto";
import { SupabaseImportRefusalError, type ImportRefusalReason } from "./supabase-import-refusal.js";
import { sha256, stableJson } from "../receipt.js";
import type { DbRecord } from "../supabase/row-mappers.js";
import type { SqliteDatabase } from "./sqlite-schema.js";
import { importRowCursor, type ImportCursor, type ImportTable, type ReadOnlyHubImportSource } from "./supabase-import-source.js";

interface Checkpoint {
  rows: number;
  cursor?: ImportCursor;
  previousKey?: string;
  total?: number;
  complete: boolean;
  hash: string;
}
const emptyHash = () => createHash("sha256");
const emptyCheckpoint = (): Checkpoint => ({ rows: 0, complete: false, hash: emptyHash().digest("hex") });
export const IMPORT_CHECKPOINT_SCHEMA = `
CREATE TABLE IF NOT EXISTS store_import_binding (
 singleton INTEGER PRIMARY KEY CHECK(singleton=1), payload_json TEXT NOT NULL, payload_hash TEXT NOT NULL
) STRICT;
CREATE TABLE IF NOT EXISTS store_import_progress (
 pass INTEGER NOT NULL CHECK(pass IN (1,2)), relation TEXT NOT NULL,
 payload_json TEXT NOT NULL, payload_hash TEXT NOT NULL, PRIMARY KEY(pass,relation)
) STRICT;`;

/** Destination and source visibility are authority, never supplied by a moved checkpoint. */
export function bindImportStaging(database: SqliteDatabase, destination: string, source: ReadOnlyHubImportSource, tables: ImportTable[], resumed: boolean) {
  const binding = { version: 1, destination, source: source.resumeIdentity ?? null, tables };
  const row = database.prepare("SELECT payload_json, payload_hash FROM store_import_binding WHERE singleton=1").get() as { payload_json: string; payload_hash: string } | undefined;
  if (row) {
    const saved: unknown = JSON.parse(row.payload_json);
    if (!source.resumeIdentity || sha256(saved) !== row.payload_hash || stableJson(saved) !== stableJson(binding)) throw new Error("Import staging source, destination or inventory changed; refusing to resume.");
  } else {
    if (resumed) throw new Error("Import staging has no valid binding; refusing to resume.");
    database.prepare("INSERT INTO store_import_binding VALUES (1,?,?)").run(stableJson(binding), sha256(binding));
  }
}
function readCheckpoint(database: SqliteDatabase, pass: number, relation: string): Checkpoint {
  const row = database.prepare("SELECT payload_json, payload_hash FROM store_import_progress WHERE pass=? AND relation=?").get(pass, relation) as { payload_json: string; payload_hash: string } | undefined;
  if (!row) return emptyCheckpoint();
  const state = JSON.parse(row.payload_json) as Checkpoint;
  if (sha256(state) !== row.payload_hash || !Number.isSafeInteger(state.rows) || state.rows < 0 || typeof state.complete !== "boolean") throw new Error(`Import checkpoint ${relation} failed integrity verification.`);
  return state;
}
function saveCheckpoint(database: SqliteDatabase, pass: number, relation: string, state: Checkpoint) {
  database.prepare("INSERT INTO store_import_progress VALUES (?,?,?,?) ON CONFLICT(pass,relation) DO UPDATE SET payload_json=excluded.payload_json,payload_hash=excluded.payload_hash").run(pass, relation, stableJson(state), sha256(state));
}
function restoreHash(database: SqliteDatabase, table: ImportTable, pass: number, state: Checkpoint) {
  const hash = emptyHash(); let count = 0; let last: DbRecord | undefined;
  for (const raw of database.prepare("SELECT ordinal,payload_json,payload_hash FROM store_import_archive WHERE source_table=? AND ordinal<? ORDER BY ordinal").iterate(table.name, state.rows) as Iterable<{ ordinal: number; payload_json: string; payload_hash: string }>) {
    const row = JSON.parse(raw.payload_json) as DbRecord;
    if (raw.ordinal !== count || sha256(row) !== raw.payload_hash) throw new Error(`Archive table ${table.name} failed row hash/ordinal verification.`);
    hash.update(stableJson(row)).update("\n"); count++; last = row;
  }
  const archiveCount = (database.prepare("SELECT count(*) AS n FROM store_import_archive WHERE source_table=?").get(table.name) as { n: number }).n;
  if (count !== state.rows || (pass === 1 && archiveCount !== count) || hash.copy().digest("hex") !== state.hash || (last && (state.previousKey !== stableJson(importRowCursor(table, last)) || (table.keyset && stableJson(state.cursor) !== stableJson(importRowCursor(table, last)))))) throw new Error(`Import checkpoint ${table.name} differs from its retained archive.`);
  return hash;
}
/** Validate retained pass-1 bytes before live capture considers them as an earlier read. */
export function retainedImportCapture(database: SqliteDatabase, table: ImportTable) {
  const state = readCheckpoint(database, 1, table.name);
  restoreHash(database, table, 1, state);
  return state;
}
export function saveImportCapture(database: SqliteDatabase, table: ImportTable, state: Checkpoint) {
  saveCheckpoint(database, 1, table.name, state);
  database.prepare("DELETE FROM store_import_progress WHERE pass=2 AND relation=?").run(table.name);
}
function assertSourceRow(database: SqliteDatabase, table: ImportTable, row: DbRecord, ordinal: number, pass: 1 | 2, capturedRows: number) {
  const expected = database.prepare("SELECT payload_hash FROM store_import_archive WHERE source_table=? AND ordinal=?").get(table.name, ordinal) as { payload_hash: string } | undefined;
  if (!expected || expected.payload_hash !== sha256(row)) throw new SupabaseImportRefusalError(expected ? "content_changed" : "count_changed", { relation: table.name, pass, rows: capturedRows, ...(!expected ? { observedRows: ordinal + 1 } : {}) });
}

/** Each page and its cursor commit atomically; no network wait holds a transaction. */
export async function scanImportTable(source: ReadOnlyHubImportSource, table: ImportTable, progress: (message: string) => void, options: { database?: SqliteDatabase; pass?: 1 | 2; checkPrefix?: Checkpoint } = {}) {
  const { database, pass = 1, checkPrefix } = options;
  let state = database && !checkPrefix ? readCheckpoint(database, pass, table.name) : emptyCheckpoint();
  const captured = database && pass === 2 ? readCheckpoint(database, 1, table.name) : checkPrefix;
  const refusal = (reason: ImportRefusalReason, observedRows?: number) => new SupabaseImportRefusalError(reason, { relation: table.name, pass, rows: captured?.rows ?? state.rows, observedRows });
  const hash = database && !checkPrefix ? restoreHash(database, table, pass, state) : emptyHash();
  if (state.rows || state.complete) progress(`relation=${table.name} resume rows=${state.rows} complete=${state.complete}`);
  progress(`relation=${table.name} start pagination=${table.keyset ? "keyset" : "offset"}`);
  while (!state.complete) {
    if (checkPrefix && !checkPrefix.complete && state.rows === checkPrefix.rows) break;
    const limit = checkPrefix && !checkPrefix.complete ? Math.min(1000, checkPrefix.rows - state.rows) : 1000;
    const started = Date.now();
    const page = await source.page(table, state.rows, limit, state.cursor);
    const latencyMs = Math.max(0, Date.now() - started);
    if (page.count !== undefined) {
      if (!Number.isSafeInteger(page.count) || page.count < 0 || (state.total !== undefined && state.total !== page.count) || (checkPrefix?.total !== undefined && checkPrefix.total !== page.count)) throw refusal("count_changed", page.count);
      state.total = page.count;
    } else if (state.total !== undefined) throw refusal("count_missing");
    if (page.rows.length && !table.order.length) throw refusal("missing_key");
    if (page.rows.length > limit || (state.total !== undefined && (state.rows + page.rows.length > state.total || (state.rows < state.total && !page.rows.length)))) throw refusal("invalid_page");
    const oldCursor = state.cursor && stableJson(state.cursor);
    const firstOrdinal = state.rows;
    for (const row of page.rows) {
      const key = importRowCursor(table, row); const serialized = stableJson(key);
      if (serialized === state.previousKey) throw refusal("duplicate_key");
      if (database && (pass === 2 || checkPrefix)) assertSourceRow(database, table, row, state.rows, pass, captured?.rows ?? state.rows);
      state.previousKey = serialized;
      if (table.keyset) state.cursor = key;
      hash.update(stableJson(row)).update("\n"); state.rows++;
    }
    if (page.rows.length && table.keyset && stableJson(state.cursor) === oldCursor) throw refusal("stalled_cursor");
    if (state.total !== undefined && page.hasMore === false && state.rows < state.total) throw refusal("incomplete_page");
    state.complete = !page.rows.length || (state.total !== undefined ? state.rows === state.total : !(page.hasMore ?? page.rows.length === limit));
    state.hash = hash.copy().digest("hex");
    // Never persist a terminal verification checkpoint that disagrees with capture.
    // Otherwise a shorter source is misdiagnosed as local checkpoint corruption on resume.
    if (pass === 2 && state.complete && captured && (state.rows !== captured.rows || state.hash !== captured.hash)) throw refusal(state.rows !== captured.rows ? "count_changed" : "content_changed", state.rows);
    if (database && !checkPrefix) database.transaction(() => {
      if (pass === 1) {
        const insert = database.prepare("INSERT INTO store_import_archive VALUES (?,?,?,?)");
        page.rows.forEach((row, index) => insert.run(table.name, firstOrdinal + index, stableJson(row), sha256(row)));
      }
      saveCheckpoint(database, pass, table.name, state);
    }).immediate();
    progress(`relation=${table.name} rows=${state.rows} latencyMs=${latencyMs} rowsPerSecond=${(page.rows.length * 1000 / Math.max(1, latencyMs)).toFixed(2)}`);
  }
  if (checkPrefix && (state.rows !== checkPrefix.rows || state.hash !== checkPrefix.hash)) throw refusal(state.rows !== checkPrefix.rows ? "count_changed" : "content_changed", state.rows);
  progress(`relation=${table.name} complete rows=${state.rows}`);
  return { count: state.rows, hash: state.hash };
}

/** Recheck only the previously verified prefix on a restarted verification pass. */
export async function revalidateImportVerification(source: ReadOnlyHubImportSource, database: SqliteDatabase, tables: ImportTable[], progress: (message: string) => void) {
  for (const table of tables) {
    const state = readCheckpoint(database, 2, table.name);
    if (state.rows || state.complete) await scanImportTable(source, table, progress, { database, pass: 2, checkPrefix: state });
  }
}
