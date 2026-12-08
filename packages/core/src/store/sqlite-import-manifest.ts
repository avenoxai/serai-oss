import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { resolve } from "node:path";
import { stableJson } from "../ids.js";
import { validateFrozenSupabaseSourceManifest, type FrozenSupabaseSourceManifest, type ImportSourceIdentity } from "./sqlite-import-source-manifest.js";

const EXPORT_ROW_MAX_BYTES = 16 * 1024 * 1024;

export interface FrozenSupabaseJsonlExport {
  version: 1;
  visibility: "complete-public-schema";
  source: ImportSourceIdentity;
  snapshotId: string;
  /** Independent full-visibility exports, one JSON object per line, in the specified order. */
  tables: Record<string, { order: string[]; file: string }>;
}

async function* jsonlRows(path: string): AsyncGenerator<unknown> {
  const input = createReadStream(path, { highWaterMark: 64 * 1024 });
  let pending = Buffer.alloc(0);
  const decode = (line: Buffer): unknown => {
    if (line.length > EXPORT_ROW_MAX_BYTES) throw new Error("Independent export row exceeds the offline export byte bound.");
    let row: unknown;
    try { row = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(line)); }
    catch { throw new Error("Independent export contains an invalid UTF-8 JSON row."); }
    if (!row || typeof row !== "object" || Array.isArray(row)) throw new Error("Independent export must contain one JSON row object per line.");
    return row;
  };
  try {
    for await (const chunk of input as AsyncIterable<Buffer>) {
      pending = Buffer.concat([pending, chunk]);
      let start = 0;
      let end: number;
      while ((end = pending.indexOf(10, start)) !== -1) {
        const line = pending.subarray(start, end);
        if (line.length) yield decode(line);
        start = end + 1;
      }
      pending = pending.subarray(start);
      if (pending.length > EXPORT_ROW_MAX_BYTES) throw new Error("Independent export row exceeds the offline export byte bound.");
    }
    if (pending.length) yield decode(pending);
  } finally { input.destroy(); }
}

/** Offline only: no PostgreSQL client, REST transport, environment or credentials. */
export async function createFrozenSupabaseSourceManifestFromJsonl(exported: FrozenSupabaseJsonlExport, baseDirectory: string): Promise<FrozenSupabaseSourceManifest> {
  if (!exported || exported.version !== 1 || exported.visibility !== "complete-public-schema" || !exported.tables || typeof exported.tables !== "object" || Array.isArray(exported.tables)) throw new Error("Export inventory must declare an independent complete public-schema source.");
  const manifest: FrozenSupabaseSourceManifest = { version: 1, visibility: exported.visibility, source: exported.source, snapshotId: exported.snapshotId, tables: {} };
  for (const [name, table] of Object.entries(exported.tables)) {
    if (!/^[a-z][a-z0-9_]*$/.test(name) || !table || typeof table.file !== "string" || !table.file.trim()) throw new Error("Independent export requires valid table names and explicit local JSONL paths.");
    manifest.tables[name] = { order: table.order, count: 0, hash: createHash("sha256").digest("hex") };
  }
  validateFrozenSupabaseSourceManifest(manifest);
  for (const [name, table] of Object.entries(exported.tables)) {
    const hash = createHash("sha256");
    let count = 0;
    for await (const row of jsonlRows(resolve(baseDirectory, table.file))) {
      const text = stableJson(row);
      if (Buffer.byteLength(text, "utf8") + 1 > EXPORT_ROW_MAX_BYTES) throw new Error(`Independent export table ${name} contains a row larger than the offline export byte bound.`);
      hash.update(text).update("\n");
      count++;
      if (!Number.isSafeInteger(count)) throw new Error("Independent export count exceeds the safe integer bound.");
    }
    manifest.tables[name] = { order: table.order, count, hash: hash.digest("hex") };
  }
  return validateFrozenSupabaseSourceManifest(manifest);
}
