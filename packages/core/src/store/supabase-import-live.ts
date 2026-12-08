import { createHash } from "node:crypto";
import { sha256, stableJson } from "../receipt.js";
import type { DbRecord } from "../supabase/row-mappers.js";
import { retainedImportCapture, saveImportCapture } from "./supabase-import-checkpoint.js";
import { importRowCursor, type ImportCursor, type ImportTable, type ReadOnlyHubImportSource } from "./supabase-import-source.js";
import { SQLITE_IMPORT_SCHEMA_SQL } from "./sqlite-import-base.js";
import type { SqliteDatabase } from "./sqlite-schema.js";

/** No status, scope, identity, token, session, metadata or authorization exceptions. */
export const LIVE_IMPORT_OPERATIONAL_COLUMNS: Readonly<Record<string, readonly string[]>> = {
  agent_enrollments: ["last_used_at"],
  agent_heartbeats: ["observed_at"]
};
/** Unknown relations remain mutable; retention/re-home of an earlier row always refuses. */
const LIVE_IMPORT_APPEND_ONLY_RELATIONS = new Set([
  "tool_call_receipts", "resource_versions", "checkpoints", "checkpoint_items", "audit_events",
  "hook_events", "policy_decision_events", "retrieval_receipts", "run_events",
  "worklog_entries", "war_room_events", "soul_events", "seat_profile_events",
  "skill_attribution_events", "skill_outcome_events", "forge_action_events",
  "skill_forge_observation_deliveries",
  "metric_snapshots", "health_score_snapshots", "scratchpad_note_occurrences"
]);
export interface LiveImportRelationEvidence {
  stability: "exact" | "append-only" | "operational-columns";
  reads: number;
  reusedPass1: boolean;
  cutPoint: { keyColumns: string[]; cursor?: ImportCursor; rows: number; hash: string; capturedAt: string };
  accepted: { columns: string[]; changedRows: number; laterRowsExcluded: number };
}
export interface LiveImportEvidence {
  mode: "live-source";
  maxRelationReads: number;
  acceptOperationalChurn: boolean;
  relations: Record<string, LiveImportRelationEvidence>;
}
interface Snapshot { count: number; hash: string; cursor?: ImportCursor; capturedAt: string }
interface Raw { ordinal: number; key_json: string; payload_json: string; payload_hash: string }
class LiveImportReadDriftError extends Error {}
const schema = `
CREATE TABLE IF NOT EXISTS store_import_live_policy (singleton INTEGER PRIMARY KEY CHECK(singleton=1), payload_json TEXT NOT NULL, payload_hash TEXT NOT NULL) STRICT;
CREATE TABLE IF NOT EXISTS store_import_live_rows (slot TEXT NOT NULL, ordinal INTEGER NOT NULL, key_json TEXT NOT NULL, payload_json TEXT NOT NULL, payload_hash TEXT NOT NULL, PRIMARY KEY(slot,ordinal), UNIQUE(slot,key_json)) STRICT;`;

function* rows(database: SqliteDatabase, slot: string): Generator<Raw> {
  let ordinal = -1;
  const query = database.prepare("SELECT * FROM store_import_live_rows WHERE slot=? AND ordinal>? ORDER BY ordinal LIMIT 500");
  while (true) {
    const page = query.all(slot, ordinal) as Raw[];
    if (!page.length) return;
    for (const row of page) { ordinal = row.ordinal; yield row; }
  }
}
function loadPrior(database: SqliteDatabase, table: ImportTable) {
  database.prepare("DELETE FROM store_import_live_rows").run();
  const insert = database.prepare("INSERT INTO store_import_live_rows VALUES ('prior',?,?,?,?)");
  let ordinal = -1;
  while (true) {
    const page = database.prepare("SELECT ordinal,payload_json,payload_hash FROM store_import_archive WHERE source_table=? AND ordinal>? ORDER BY ordinal LIMIT 500").all(table.name, ordinal) as Omit<Raw, "key_json">[];
    if (!page.length) return;
    database.transaction(() => {
      for (const row of page) { ordinal = row.ordinal; insert.run(ordinal, stableJson(importRowCursor(table, JSON.parse(row.payload_json))), row.payload_json, row.payload_hash); }
    }).immediate();
  }
}

/** A source-side upper key prevents a perpetually growing relation from extending a walk. */
async function read(source: ReadOnlyHubImportSource, table: ImportTable, database: SqliteDatabase, progress: (line: string) => void): Promise<Snapshot> {
  const cursor = await source.cutPoint!(table);
  const capturedAt = new Date().toISOString();
  const hash = createHash("sha256"); let count = 0; let after: ImportCursor | undefined;
  database.prepare("DELETE FROM store_import_live_rows WHERE slot='next'").run();
  const insert = database.prepare("INSERT INTO store_import_live_rows VALUES ('next',?,?,?,?)");
  if (cursor) while (true) {
    const page = await source.page(table, count, 1000, after, cursor);
    if (page.rows.length > 1000) throw new Error(`Live import relation ${table.name} returned an oversized page.`);
    if (!page.rows.length) throw new LiveImportReadDriftError(`Live import relation ${table.name} lost its cut point during capture.`);
    let reachedCut = false;
    const records = page.rows.map((row) => {
      if (reachedCut) throw new Error(`Live import relation ${table.name} returned rows beyond its cut point.`);
      const key = importRowCursor(table, row);
      reachedCut = stableJson(key) === stableJson(cursor);
      if (table.keyset && stableJson(key) === stableJson(after)) throw new Error(`Live import relation ${table.name} did not advance its keyset cursor.`);
      if (table.keyset) after = key;
      const payload = stableJson(row); hash.update(payload).update("\n");
      return [count++, stableJson(key), payload, sha256(row)] as const;
    });
    try {
      database.transaction(() => { for (const record of records) insert.run(...record); }).immediate();
    } catch (cause) {
      if ((cause as { code?: string }).code === "SQLITE_CONSTRAINT_UNIQUE") throw new Error(`Live import relation ${table.name} returned a duplicate pagination key; publication blocked.`, { cause });
      throw cause;
    }
    progress(`relation=${table.name} rows=${count} cut=bounded`);
    if (reachedCut) break;
    if (page.hasMore === false) throw new LiveImportReadDriftError(`Live import relation ${table.name} ended before its cut point.`);
  }
  return { count, hash: hash.digest("hex"), cursor, capturedAt };
}

function compare(database: SqliteDatabase, table: ImportTable, allowOperational: boolean, appendOnly: boolean) {
  const lookup = database.prepare("SELECT * FROM store_import_live_rows WHERE slot='next' AND key_json=?");
  const allowed = allowOperational ? LIVE_IMPORT_OPERATIONAL_COLUMNS[table.name] ?? [] : [];
  const columns = new Set<string>(); let changedRows = 0; let priorCount = 0;
  for (const previous of rows(database, "prior")) {
    priorCount++;
    const current = lookup.get(previous.key_json) as Raw | undefined;
    if (!current) return { agrees: false, columns: [...columns], changedRows, reason: "earlier row deleted or key changed" };
    if (current.payload_hash === previous.payload_hash) continue;
    const before = JSON.parse(previous.payload_json) as DbRecord; const after = JSON.parse(current.payload_json) as DbRecord;
    const changed = [...new Set([...Object.keys(before), ...Object.keys(after)])].filter((key) => stableJson(before[key]) !== stableJson(after[key]));
    if (appendOnly || changed.some((column) => !allowed.includes(column))) return { agrees: false, columns: changed.sort(), changedRows: changedRows + 1, reason: "earlier row updated" };
    changed.forEach((column) => columns.add(column)); changedRows++;
  }
  const nextCount = (database.prepare("SELECT count(*) AS n FROM store_import_live_rows WHERE slot='next'").get() as { n: number }).n;
  return { agrees: appendOnly || nextCount === priorCount, columns: [...columns].sort(), changedRows, reason: "row membership changed" };
}

function adopt(database: SqliteDatabase, table: ImportTable, snapshot: Snapshot) {
  database.transaction(() => {
    // Only an unsealed staging archive is replaceable. Reinstall its WORM trigger
    // in the same transaction; readers never see an unguarded published archive.
    if (database.prepare("SELECT 1 FROM store_import_manifest").get()) throw new Error("Cannot replace a sealed import archive.");
    database.exec("DROP TRIGGER store_import_archive_no_delete");
    database.prepare("DELETE FROM store_import_archive WHERE source_table=?").run(table.name);
    database.prepare("INSERT INTO store_import_archive SELECT ?,ordinal,payload_json,payload_hash FROM store_import_live_rows WHERE slot='next' ORDER BY ordinal").run(table.name);
    database.exec(SQLITE_IMPORT_SCHEMA_SQL);
    saveImportCapture(database, table, { rows: snapshot.count, hash: snapshot.hash, cursor: table.keyset ? snapshot.cursor : undefined, previousKey: snapshot.cursor ? stableJson(snapshot.cursor) : undefined, complete: true });
    database.prepare("DELETE FROM store_import_live_rows WHERE slot='prior'").run();
    database.exec("INSERT INTO store_import_live_rows SELECT 'prior',ordinal,key_json,payload_json,payload_hash FROM store_import_live_rows WHERE slot='next'");
  }).immediate();
}

export function assertImportCapturePolicy(database: SqliteDatabase, live?: { maxRelationReads: number; acceptOperationalChurn: boolean }) {
  database.exec(schema);
  const row = database.prepare("SELECT payload_json,payload_hash FROM store_import_live_policy").get() as { payload_json: string; payload_hash: string } | undefined;
  if (row) {
    const policy: unknown = JSON.parse(row.payload_json);
    if (sha256(policy) !== row.payload_hash || stableJson(policy) !== stableJson(live)) throw new Error("Import capture policy changed; resume with the same live-source flags.");
  } else if (live) database.prepare("INSERT INTO store_import_live_policy VALUES (1,?,?)").run(stableJson(live), sha256(live));
}

export async function captureLiveImport(source: ReadOnlyHubImportSource, database: SqliteDatabase, tables: ImportTable[], options: { maxRelationReads: number; acceptOperationalChurn: boolean }, progress: (line: string) => void) {
  if (!source.cutPoint) throw new Error("Live-source import requires a source with bounded relation cut points.");
  const evidence: LiveImportEvidence = { mode: "live-source", ...options, relations: {} };
  const summaries: Record<string, { count: number; hash: string }> = {};
  for (const table of tables) {
    const retained = retainedImportCapture(database, table);
    loadPrior(database, table);
    const appendOnly = LIVE_IMPORT_APPEND_ONLY_RELATIONS.has(table.name);
    let prior: Snapshot | undefined = retained.complete ? { count: retained.rows, hash: retained.hash, cursor: retained.previousKey ? JSON.parse(retained.previousKey) as ImportCursor : undefined, capturedAt: new Date().toISOString() } : undefined;
    let settled = false;
    let lastReason = "no consecutive complete reads";
    for (let attempt = 1; attempt <= options.maxRelationReads; attempt++) {
      progress(`relation=${table.name} read=${attempt}/${options.maxRelationReads}`);
      let next: Snapshot;
      try { next = await read(source, table, database, progress); }
      catch (cause) {
        if (appendOnly || !(cause instanceof LiveImportReadDriftError)) throw cause;
        // An incomplete observation cannot serve as one of the matching pair.
        // Keep durable pass-1 bytes for resume, but restart consecutive evidence.
        prior = undefined; lastReason = cause.message;
        progress(`relation=${table.name} read=${attempt} unstable=cut-changed`);
        continue;
      }
      const comparison = compare(database, table, options.acceptOperationalChurn, appendOnly);
      if (appendOnly && (retained.rows || prior) && !comparison.agrees) throw new Error(`Live import relation ${table.name} changed an earlier append-only row (${comparison.reason}; columns=${comparison.columns.join(",") || "none"}); publication blocked.`);
      // WORM resume catches up to a fresh cut, then rechecks that entire cut.
      // Its second read may contain newer keys, but those rows are excluded.
      if (prior && comparison.agrees && (!appendOnly || attempt > 1 || next.count === prior.count)) {
        const acceptedSnapshot = appendOnly ? prior : next;
        if (!appendOnly && (prior.hash !== next.hash || prior.count !== next.count)) adopt(database, table, next);
        summaries[table.name] = { count: acceptedSnapshot.count, hash: acceptedSnapshot.hash };
        evidence.relations[table.name] = {
          stability: appendOnly ? "append-only" : comparison.changedRows ? "operational-columns" : "exact",
          reads: attempt, reusedPass1: retained.complete && attempt === 1,
          cutPoint: { keyColumns: table.order, cursor: acceptedSnapshot.cursor, rows: acceptedSnapshot.count, hash: acceptedSnapshot.hash, capturedAt: acceptedSnapshot.capturedAt },
          accepted: { columns: comparison.columns, changedRows: comparison.changedRows, laterRowsExcluded: appendOnly ? next.count - acceptedSnapshot.count : 0 }
        };
        settled = true; break;
      }
      lastReason = `${comparison.reason}; columns=${comparison.columns.join(",") || "none"}`;
      adopt(database, table, next); prior = next;
    }
    if (!settled) throw new Error(`Live import relation ${table.name} did not settle after ${options.maxRelationReads} reads (${lastReason}); publication blocked.`);
    progress(`relation=${table.name} settled stability=${evidence.relations[table.name]!.stability}`);
  }
  if (stableJson(await source.inventory()) !== stableJson(tables)) throw new Error("Source inventory changed during live capture; publication blocked.");
  database.prepare("DELETE FROM store_import_live_rows").run();
  return { summaries, evidence };
}
