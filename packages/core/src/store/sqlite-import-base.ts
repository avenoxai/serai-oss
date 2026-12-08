import type { AgentSession, HubDataset, ToolCallReceipt } from "../types.js";
import { createHash } from "node:crypto";
import { deterministicUuid, isUuid, stableJson } from "../ids.js";
import { canonicalReceiptTimestamp, sha256 } from "../receipt.js";
import { recomputeReceiptHash } from "./internal.js";
import { createEmptyDataset } from "./in-memory.js";
import type { SqliteDatabase } from "./sqlite-schema.js";
import type { FrozenImportSourceEvidence, FrozenSupabaseSourceManifest } from "./sqlite-import-source-manifest.js";
import type { LiveImportEvidence } from "./supabase-import-live.js";
import type { ImportIntegrityQuarantineEvidence } from "./supabase-import-quarantine.js";

const CAPTURED_RECEIPT_INDEX_SQL = "CREATE INDEX IF NOT EXISTS store_import_receipt_id_idx ON store_import_archive(json_extract(payload_json, '$.id')) WHERE source_table='tool_call_receipts';";

/** Immutable genesis projection and lossless public-table archive for an imported hub. */
export const SQLITE_IMPORT_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS store_import_manifest (
  singleton INTEGER PRIMARY KEY CHECK(singleton = 1),
  payload_json TEXT NOT NULL CHECK(json_valid(payload_json)), payload_hash TEXT NOT NULL
) STRICT;
CREATE TABLE IF NOT EXISTS store_import_rows (
  domain TEXT NOT NULL, ordinal INTEGER NOT NULL, payload_json TEXT NOT NULL CHECK(json_valid(payload_json)),
  payload_hash TEXT NOT NULL, PRIMARY KEY(domain, ordinal)
) STRICT;
CREATE TABLE IF NOT EXISTS store_import_archive (
  source_table TEXT NOT NULL, ordinal INTEGER NOT NULL, payload_json TEXT NOT NULL CHECK(json_valid(payload_json)),
  payload_hash TEXT NOT NULL, PRIMARY KEY(source_table, ordinal)
) STRICT;
CREATE INDEX IF NOT EXISTS store_import_checkpoint_items_idx ON store_import_archive(json_extract(payload_json, '$.checkpoint_id'), ordinal) WHERE source_table='checkpoint_items';
${CAPTURED_RECEIPT_INDEX_SQL}
CREATE TRIGGER IF NOT EXISTS store_import_rows_no_update BEFORE UPDATE ON store_import_rows BEGIN SELECT RAISE(ABORT, 'import base is immutable'); END;
CREATE TRIGGER IF NOT EXISTS store_import_rows_no_delete BEFORE DELETE ON store_import_rows BEGIN SELECT RAISE(ABORT, 'import base is immutable'); END;
CREATE TRIGGER IF NOT EXISTS store_import_manifest_no_update BEFORE UPDATE ON store_import_manifest BEGIN SELECT RAISE(ABORT, 'import manifest is immutable'); END;
CREATE TRIGGER IF NOT EXISTS store_import_manifest_no_delete BEFORE DELETE ON store_import_manifest BEGIN SELECT RAISE(ABORT, 'import manifest is immutable'); END;
CREATE TRIGGER IF NOT EXISTS store_import_archive_no_update BEFORE UPDATE ON store_import_archive BEGIN SELECT RAISE(ABORT, 'import archive is immutable'); END;
CREATE TRIGGER IF NOT EXISTS store_import_archive_no_delete BEFORE DELETE ON store_import_archive BEGIN SELECT RAISE(ABORT, 'import archive is immutable'); END;
CREATE TRIGGER IF NOT EXISTS store_import_rows_sealed BEFORE INSERT ON store_import_rows WHEN EXISTS(SELECT 1 FROM store_import_manifest) BEGIN SELECT RAISE(ABORT, 'import base is sealed'); END;
CREATE TRIGGER IF NOT EXISTS store_import_archive_sealed BEFORE INSERT ON store_import_archive WHEN EXISTS(SELECT 1 FROM store_import_manifest) BEGIN SELECT RAISE(ABORT, 'import archive is sealed'); END;
`;

export interface ImportManifest {
  version: 1;
  /** Independent completeness records are bound to the existing capture identity. */
  sourceManifest?: FrozenSupabaseSourceManifest;
  sourceEvidence?: FrozenImportSourceEvidence;
  sourceIdentity?: string;
  capture?: LiveImportEvidence;
  integrityQuarantine?: ImportIntegrityQuarantineEvidence;
  tables: Record<string, { count: number; hash: string }>;
  domains: Record<string, { count: number; hash: string }>;
  sidecars: Record<string, { count: number; hash: string }>;
  notCarriedOver: { name: string; reason: string; archived: boolean }[];
}

export function readImportManifest(database: SqliteDatabase): ImportManifest | undefined {
  if (!database.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='store_import_manifest'").get()) return undefined;
  const row = database.prepare("SELECT payload_json, payload_hash FROM store_import_manifest WHERE singleton=1").get() as { payload_json: string; payload_hash: string } | undefined;
  if (!row) {
    const count = (database.prepare("SELECT (SELECT count(*) FROM store_import_rows) + (SELECT count(*) FROM store_import_archive) AS n").get() as { n: number }).n;
    if (count > 0) throw new Error("SQLite import has no completed manifest.");
    return undefined;
  }
  const manifest = JSON.parse(row.payload_json) as ImportManifest;
  if (manifest.version !== 1 || sha256(manifest) !== row.payload_hash) throw new Error("SQLite import manifest failed integrity verification.");
  return manifest;
}

/** Retain the raw capture as hash evidence, including values a row mapper would discard. */
export function capturedReceiptReader(database: SqliteDatabase): (id: string) => Record<string, unknown> | undefined {
  // Existing version-6 imports predate this index; the durable format and captured rows
  // stay unchanged, but their point reads must not degrade to one archive scan per receipt.
  database.exec(CAPTURED_RECEIPT_INDEX_SQL);
  const read = database.prepare("SELECT payload_json, payload_hash FROM store_import_archive WHERE source_table='tool_call_receipts' AND json_extract(payload_json, '$.id')=? LIMIT 2");
  return (id) => {
    const rows = read.all(id) as { payload_json: string; payload_hash: string }[];
    if (rows.length !== 1) return undefined;
    const raw = JSON.parse(rows[0]!.payload_json) as Record<string, unknown>;
    if (sha256(raw) !== rows[0]!.payload_hash) throw new Error(`Captured receipt ${id} failed raw row hash verification.`);
    return raw;
  };
}

/** Loads one row at a time; journal replay remains relative to the empty seed identity. */
export function loadSqliteImportBase(database: SqliteDatabase, target: HubDataset): ImportManifest | undefined {
  const manifest = readImportManifest(database);
  if (!manifest) return;
  const expected = createEmptyDataset() as unknown as Record<string, unknown[]>;
  if (Object.keys(expected).some((domain) => !(domain in manifest.domains))) throw new Error("SQLite import manifest is missing a runtime domain.");
  const baseCount = (database.prepare("SELECT count(*) AS n FROM store_import_rows").get() as { n: number }).n;
  if (baseCount !== Object.values(manifest.domains).reduce((sum, domain) => sum + domain.count, 0)) throw new Error("SQLite import contains unmanifested base rows.");
  const mutable = target as unknown as Record<string, unknown[]>;
  for (const key of Object.keys(expected)) mutable[key] = [];
  for (const domain of Object.keys(manifest.domains)) {
    if (!(domain in expected) && domain !== "agentHeartbeats" && domain !== "toolInvocationOutbox") throw new Error(`Unknown SQLite import domain ${domain}.`);
    const records: unknown[] = [];
    for (const row of database.prepare("SELECT payload_json, payload_hash FROM store_import_rows WHERE domain=? ORDER BY ordinal").iterate(domain) as Iterable<{ payload_json: string; payload_hash: string }>) {
      const record: unknown = JSON.parse(row.payload_json);
      if (sha256(record) !== row.payload_hash) throw new Error(`SQLite import domain ${domain} failed row integrity verification.`);
      records.push(record);
    }
    if (records.length !== manifest.domains[domain]!.count) throw new Error(`SQLite import domain ${domain} failed count parity.`);
    mutable[domain] = records;
  }
  return manifest;
}

// The synchronous runtime constructor verifies imported genesis here. Keeping the codec
// in this already-loaded module avoids another eager module on every hook invocation.
/** Attested historical encodings, not permissions to ignore a digest or change chain links. */
export const IMPORT_RECEIPT_COMPATIBILITY_RULES = {
  "receipt-undefined-fields-v1": {
    before: "2026-06-20T05:34:37.000Z",
    encoding: "b3dd9e4f4^ stableJson: sorted object keys, literal undefined for present optional fields"
  },
  "receipt-unscoped-session-alias-v1": {
    before: "2026-08-10T00:00:00.000Z",
    encoding: "pre-bbc8edf78 resolveSessionId: sign sessions.title, persist deterministicUuid(session:<title>)"
  },
  "receipt-scoped-session-alias-v1": {
    before: "2026-10-10T00:00:00.000Z",
    encoding: "pre-0e3f7ef07 persistReceipt: sign sessions.title, persist deterministicUuid(session:<workspace>:<project-or-global>:<actor>:<title>)"
  },
  "receipt-empty-metadata-default-v1": {
    before: "2026-10-03T13:42:54.000Z",
    encoding: "pre-bb9eb7cd0 omitted/undefined metadata, persisted as the PostgreSQL empty-object default"
  }
} as const;
export type ImportReceiptCompatibilityRule = keyof typeof IMPORT_RECEIPT_COMPATIBILITY_RULES;
export type ReceiptSessionBinding = Pick<AgentSession, "id" | "workspaceId" | "projectId" | "actorId" | "title">;
export interface ImportReceiptHashEvidence { native: boolean; rules: ImportReceiptCompatibilityRule[] }

const OPTIONAL_FIELDS = ["projectId", "sessionId", "outputHash", "approvalId", "idempotencyKey", "requestHash", "completedAt", "previousReceiptHash", "safeSummary", "metadata"] as const;
function digest(text: string): string { return createHash("sha256").update(text).digest("hex"); }
function before(receipt: ToolCallReceipt, rule: ImportReceiptCompatibilityRule): boolean {
  // Require an actual canonical instant, not a lexical prefix or Date's calendar normalization.
  const instant = Date.parse(receipt.startedAt);
  return Number.isFinite(instant) && new Date(instant).toISOString() === receipt.startedAt
    && receipt.startedAt < IMPORT_RECEIPT_COMPATIBILITY_RULES[rule].before;
}

/** A mapped receipt is evidence only if no populated captured field was discarded/coerced. */
function capturedFieldsMatch(receipt: ToolCallReceipt, raw: Record<string, unknown>): boolean {
  for (const [field, column] of [
    ["id", "id"], ["workspaceId", "workspace_id"], ["actorId", "actor_id"],
    ["toolName", "tool_name"], ["riskLevel", "risk"], ["inputHash", "input_hash"], ["status", "status"]
  ] as const) {
    if (typeof raw[column] !== "string" || raw[column] !== receipt[field]) return false;
  }
  for (const [field, column] of [
    ["projectId", "project_id"], ["sessionId", "session_id"], ["outputHash", "output_hash"],
    ["approvalId", "approval_id"], ["idempotencyKey", "idempotency_key"],
    ["requestHash", "request_hash"], ["previousReceiptHash", "previous_receipt_hash"], ["receiptHash", "receipt_hash"]
  ] as const) {
    const value = raw[column];
    if (value == null ? receipt[field] !== undefined : typeof value !== "string" || value !== receipt[field]) return false;
  }
  if (raw.sequence == null ? receipt.sequence !== undefined : typeof raw.sequence !== "number" || raw.sequence !== receipt.sequence) return false;
  for (const [field, column] of [["startedAt", "started_at"], ["completedAt", "completed_at"]] as const) {
    const value = raw[column];
    if (value == null) { if (receipt[field] !== undefined) return false; }
    else if (typeof value !== "string" || canonicalReceiptTimestamp(value) !== receipt[field]) return false;
  }
  for (const [field, column] of [["metadata", "metadata"], ["safeSummary", "safe_summary"]] as const) {
    const value = raw[column];
    if (value == null) { if (receipt[field] !== undefined) return false; }
    else {
      if (typeof value !== "object" || Array.isArray(value)) return false;
      // The native codec may already have proved omission of the real JSONB default.
      if (field === "metadata" && receipt.metadata === undefined && Object.keys(value).length === 0) continue;
      if (stableJson(value) !== stableJson(receipt[field])) return false;
    }
  }
  return true;
}

/**
 * Verify captured values byte-for-byte under a named codec. Only optional *absence* is recovered;
 * no valued payload member is dropped, no number is rounded, and no nested fields are guessed.
 * Session aliases require the captured sessions FK row, the exact scope/actor binding, and the
 * historical deterministic UUID derivation. A title alone is never proof of an alias.
 */
export function verifyImportReceiptHash(receipt: ToolCallReceipt, session?: ReceiptSessionBinding, raw?: Record<string, unknown>): ImportReceiptHashEvidence | undefined {
  if (raw && !capturedFieldsMatch(receipt, raw)) return undefined;
  if (!receipt.receiptHash) return undefined;
  if (recomputeReceiptHash(receipt).receiptHash === receipt.receiptHash) return { native: true, rules: [] };
  // Legacy recovery requires the lossless capture; a mapped object alone is not proof of absence.
  if (!raw) return undefined;
  const { receiptHash: expected, ...hashable } = receipt;
  const base = JSON.parse(JSON.stringify(hashable)) as Record<string, unknown>;
  const candidates: { value: Record<string, unknown>; rules: ImportReceiptCompatibilityRule[] }[] = [{ value: base, rules: [] }];
  if (session && session.id === receipt.sessionId && session.workspaceId === receipt.workspaceId
      && session.projectId === receipt.projectId && session.actorId === receipt.actorId
      && typeof session.title === "string" && session.title.length > 0 && !isUuid(session.title)) {
    for (const [rule, seed] of [
      ["receipt-unscoped-session-alias-v1", `session:${session.title}`],
      ["receipt-scoped-session-alias-v1", `session:${receipt.workspaceId}:${receipt.projectId ?? "global"}:${receipt.actorId}:${session.title}`]
    ] as const) {
      if (before(receipt, rule) && deterministicUuid(seed) === receipt.sessionId) {
        candidates.push({ value: { ...base, sessionId: session.title }, rules: [rule] });
      }
    }
  }
  if (before(receipt, "receipt-empty-metadata-default-v1") && raw.metadata !== null
      && typeof raw.metadata === "object" && !Array.isArray(raw.metadata) && Object.keys(raw.metadata).length === 0 && base.metadata !== null
      && typeof base.metadata === "object" && !Array.isArray(base.metadata) && Object.keys(base.metadata).length === 0) {
    for (const candidate of candidates.slice()) {
      const { metadata: _metadata, ...value } = candidate.value;
      candidates.push({ value, rules: [...candidate.rules, "receipt-empty-metadata-default-v1"] });
    }
  }
  for (const candidate of candidates) {
    if (candidate.rules.length && digest(stableJson(candidate.value)) === expected) return { native: false, rules: candidate.rules };
  }
  if (!before(receipt, "receipt-undefined-fields-v1")) return undefined;
  // PostgREST discarded these optional undefined members. Bound the search to ten known
  // top-level fields; undefined carries no value. Arrays/nested JSONB retain all captured values.
  for (const candidate of candidates) {
    const absent = OPTIONAL_FIELDS.filter((key) => !Object.hasOwn(candidate.value, key));
    const members = Object.entries(candidate.value).map(([key, value]) => [key, stableJson(value)] as const);
    for (let mask = 1; mask < 2 ** absent.length; mask++) {
      const restored = absent.filter((_key, bit) => mask & (1 << bit));
      const encoded = [...members, ...restored.map((key) => [key, "undefined"] as const)]
        .sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)
        .map(([key, value]) => `${JSON.stringify(key)}:${value}`).join(",");
      if (digest(`{${encoded}}`) === expected) return { native: false, rules: [...candidate.rules, "receipt-undefined-fields-v1"] };
    }
  }
  return undefined;
}

export function receiptSessionBindings(sessions: readonly ReceiptSessionBinding[]): Map<string, ReceiptSessionBinding> {
  return new Map(sessions.map((session) => [session.id, session]));
}
