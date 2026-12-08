import { sha256, stableJson } from "../receipt.js";
import type { DbRecord } from "../supabase/row-mappers.js";
import type { ImportManifest } from "./sqlite-import-base.js";
import type { SqliteDatabase } from "./sqlite-schema.js";
import { importRowCursor, type ImportTable, type ReadOnlyHubImportSource } from "./supabase-import-source.js";

export interface ImportSourceIdentity { endpoint: string; schema: "public" }

/** Supplied by an independent, complete frozen export, never inferred from REST visibility. */
export interface FrozenSupabaseSourceManifest {
  version: 1;
  visibility: "complete-public-schema";
  source: ImportSourceIdentity;
  snapshotId: string;
  tables: Record<string, { order: string[]; count: number; hash: string }>;
}

export interface FrozenImportSourceEvidence {
  completeness: "independent-full-source-manifest";
  consistency: "frozen-writers-two-pass";
  sourceIdentityHash: string;
  manifestHash: string;
  snapshotId: string;
}

export function canonicalImportSourceIdentity(identity: ImportSourceIdentity): ImportSourceIdentity {
  if (identity?.schema !== "public" || typeof identity.endpoint !== "string") throw new Error("Import source identity requires an endpoint and the public schema.");
  let url: URL;
  try { url = new URL(identity.endpoint); }
  catch { throw new Error("Import source identity requires a valid endpoint URL."); }
  if ((url.protocol !== "https:" && !(url.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname))) || url.username || url.password || url.search || url.hash) throw new Error("Import source identity requires HTTPS (or loopback HTTP), without credentials, query or fragment.");
  return { endpoint: `${url.origin}${url.pathname.replace(/\/+$/, "")}`, schema: "public" };
}

export function validateFrozenSupabaseSourceManifest(value: unknown): FrozenSupabaseSourceManifest {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Invalid independent source manifest.");
  // A caller may mutate its options from progress callbacks or while a read is pending.
  const manifest = structuredClone(value) as FrozenSupabaseSourceManifest;
  if (Object.keys(manifest).some((key) => !["version", "visibility", "source", "snapshotId", "tables"].includes(key))) throw new Error("Independent source manifest contains unsupported fields; credentials must never be included.");
  if (manifest.version !== 1 || manifest.visibility !== "complete-public-schema" || typeof manifest.snapshotId !== "string" || !manifest.snapshotId.trim() || manifest.snapshotId.length > 256 || /[^\x20-\x7e]/.test(manifest.snapshotId)) throw new Error("Source manifest must identify a complete, frozen public-schema export with a printable snapshot id.");
  if (stableJson(canonicalImportSourceIdentity(manifest.source)) !== stableJson(manifest.source)) throw new Error("Source manifest endpoint must be canonical and contain no unsupported identity fields.");
  if (!manifest.tables || typeof manifest.tables !== "object" || Array.isArray(manifest.tables) || !Object.keys(manifest.tables).length || Object.keys(manifest.tables).length > 10_000) throw new Error("Source manifest requires a bounded, complete table inventory.");
  for (const [name, table] of Object.entries(manifest.tables)) {
    if (!/^[a-z][a-z0-9_]*$/.test(name) || !table || Object.keys(table).some((key) => !["order", "count", "hash"].includes(key)) || !Array.isArray(table.order) || table.order.length > 32 || table.order.some((key) => typeof key !== "string" || !/^[a-z][a-z0-9_]*$/.test(key)) || new Set(table.order).size !== table.order.length || !Number.isSafeInteger(table.count) || table.count < 0 || (table.count > 0 && !table.order.length) || typeof table.hash !== "string" || !/^[a-f0-9]{64}$/.test(table.hash)) throw new Error("Source manifest table has an invalid identifier, order, count or SHA-256 hash.");
  }
  return manifest;
}

export function frozenImportSourceEvidence(manifest: FrozenSupabaseSourceManifest): FrozenImportSourceEvidence {
  return { completeness: "independent-full-source-manifest", consistency: "frozen-writers-two-pass", sourceIdentityHash: sha256(manifest.source), manifestHash: sha256(manifest), snapshotId: manifest.snapshotId };
}

export function assertFrozenImportSource(source: ReadOnlyHubImportSource, manifest: FrozenSupabaseSourceManifest) {
  if (!source.resumeIdentity || !source.identity || stableJson(canonicalImportSourceIdentity(source.identity())) !== stableJson(manifest.source)) throw new Error("Independent source manifest requires the original stable reader and matching source identity.");
}

export function assertFrozenImportInventory(tables: ImportTable[], manifest: FrozenSupabaseSourceManifest) {
  const expected = Object.fromEntries(Object.entries(manifest.tables).map(([name, table]) => [name, table.order]));
  const observed = Object.fromEntries(tables.map((table) => [table.name, table.order]));
  if (tables.length !== Object.keys(expected).length || stableJson(expected) !== stableJson(observed)) throw new Error("Import inventory differs from the independent complete-source manifest.");
}

/** Extend only the existing capture binding; the shared source walks remain unchanged. */
export function frozenImportBindingIdentity(sourceIdentity: string | undefined, manifest?: FrozenSupabaseSourceManifest) {
  return manifest ? sha256({ sourceIdentity, independentManifestHash: sha256(manifest) }) : sourceIdentity;
}

/** Check the shared scan result and prove that its final cursor has no extra source row. */
export async function assertFrozenImportTable(database: SqliteDatabase, source: ReadOnlyHubImportSource, table: ImportTable, observed: { count: number; hash: string }, manifest: FrozenSupabaseSourceManifest) {
  assertFrozenImportSource(source, manifest);
  const expected = manifest.tables[table.name];
  if (!expected || observed.count !== expected.count || observed.hash !== expected.hash) throw new Error(`Import table ${table.name} differs from the independent source count/hash evidence; use a new destination because this staging is bound to the supplied manifest.`);
  const last = database.prepare("SELECT payload_json FROM store_import_archive WHERE source_table=? ORDER BY ordinal DESC LIMIT 1").get(table.name) as { payload_json: string } | undefined;
  const cursor = table.keyset && last ? importRowCursor(table, JSON.parse(last.payload_json) as DbRecord) : undefined;
  // Preserve the shared reader's adaptive transport state. A one-row caller
  // limit would be persisted by the reader and collapse the following pass.
  const terminal = await source.page(table, observed.count, 1000, cursor);
  if (terminal.rows.length || terminal.hasMore === true || (terminal.count !== undefined && terminal.count !== observed.count)) throw new Error(`Import table ${table.name} has not exhausted the independent source manifest.`);
}

/** Offline verification binds both evidence records to the capture's original identity. */
export function verifyFrozenImportEvidence(database: SqliteDatabase, manifest: ImportManifest) {
  const independent = manifest.sourceManifest === undefined ? undefined : validateFrozenSupabaseSourceManifest(manifest.sourceManifest);
  const expected = independent && frozenImportSourceEvidence(independent);
  if (stableJson(manifest.sourceEvidence) !== stableJson(expected)) throw new Error("Independent source manifest evidence is missing or changed.");
  const hasBinding = database.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='store_import_binding'").get();
  const hasProgress = database.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='store_import_progress'").get();
  const hasLiveImport = database.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name IN ('store_import_live_policy','store_import_live_rows') LIMIT 1").get();
  const row = hasBinding ? database.prepare("SELECT payload_json,payload_hash FROM store_import_binding WHERE singleton=1").get() as { payload_json: string; payload_hash: string } | undefined : undefined;
  // Missing binding/progress tables alone do not establish legacy provenance.
  // Either live-import table marks a modern capture, even if empty and with all
  // serialized evidence removed, and still requires the original binding.
  if ((hasBinding || hasProgress || hasLiveImport || manifest.sourceIdentity !== undefined || manifest.capture !== undefined) && !row) throw new Error("Import source evidence is missing its original capture binding.");
  if (row) {
    const binding = JSON.parse(row.payload_json) as { source?: string | null; tables: ImportTable[] };
    if (sha256(binding) !== row.payload_hash || binding.source !== (frozenImportBindingIdentity(manifest.sourceIdentity, independent) ?? null)) throw new Error("Import source evidence differs from the original capture binding.");
    if (independent) assertFrozenImportInventory(binding.tables, independent);
  } else if (independent) throw new Error("Independent source manifest is missing its original capture binding.");
  if (independent) {
    if (!manifest.sourceIdentity || manifest.capture) throw new Error("Independent completeness requires the original frozen-source reader identity.");
    const summaries = Object.fromEntries(Object.entries(independent.tables).map(([name, table]) => [name, { count: table.count, hash: table.hash }]));
    if (stableJson(manifest.tables) !== stableJson(summaries)) throw new Error("Import archive differs from the independent complete-source manifest.");
    return expected!;
  }
  return { completeness: "rest-visible-only" as const, consistency: manifest.capture ? "live-source-relation-cuts" as const : "frozen-writers-two-pass" as const };
}

export function assertSameFrozenImportEvidence(recorded: ReturnType<typeof verifyFrozenImportEvidence>, supplied?: FrozenSupabaseSourceManifest) {
  if (recorded.completeness === "independent-full-source-manifest" || supplied) {
    if (!supplied || recorded.completeness !== "independent-full-source-manifest" || stableJson(recorded) !== stableJson(frozenImportSourceEvidence(supplied))) throw new Error("Existing import requires its original independent source manifest; refusing to omit, replace or relabel evidence.");
  }
}
