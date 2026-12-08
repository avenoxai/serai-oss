import { createHash } from "node:crypto";
import { stableJson } from "../../src/ids.js";
import { SUPABASE_IMPORT_DOMAINS } from "../../src/supabase/import-domains.js";
import type { DbRecord } from "../../src/supabase/row-mappers.js";
import type { FrozenSupabaseSourceManifest, ImportSourceIdentity, ImportCursor, ImportTable, ReadOnlyHubImportSource } from "../../src/store/supabase-sqlite-import.js";

/** Source fixture only; staging, capture, locks, mapping and verification use real SQLite. */
export class FrozenImportFixture implements ReadOnlyHubImportSource {
  readonly resumeIdentity = "fixture-frozen-visibility";
  tables: Record<string, DbRecord[]> = Object.fromEntries([...Object.values(SUPABASE_IMPORT_DOMAINS).map((domain) => domain.table).filter(Boolean), "checkpoint_items", "bench_traces", "bench_experiment_events", "import_extra"].map((name) => [name, []]));
  cap = 2;
  reads: { table: string; offset: number; limit: number; after?: ImportCursor }[] = [];
  endpoint = "http://127.0.0.1:1";
  keyset = false;
  constructor(count = 7) {
    this.tables.workspaces = [{ id: "ws-import", owner_id: "owner", slug: "import", name: "Import", settings: {}, created_at: "2026-10-09T00:00:00Z" }];
    this.tables.import_extra = Array.from({ length: count }, (_, index) => ({ id: `row-${String(index).padStart(8, "0")}`, payload: `frozen-${index}` }));
  }
  identity(): ImportSourceIdentity { return { endpoint: this.endpoint, schema: "public" }; }
  async inventory(): Promise<ImportTable[]> { return Object.keys(this.tables).sort().map((name) => ({ name, order: ["id"], ...(this.keyset ? { keyset: true as const } : {}) })); }
  async page(table: ImportTable, offset: number, limit: number, after?: ImportCursor) {
    this.reads.push({ table: table.name, offset, limit, after });
    const rows = this.tables[table.name]!;
    const start = after ? rows.findIndex((row) => row.id === after[0]) + 1 : offset;
    return { rows: structuredClone(rows.slice(start, start + Math.min(this.cap, limit))), count: rows.length };
  }
  /** Make the independent expected export before restricting or changing the visible reader. */
  manifest(): FrozenSupabaseSourceManifest {
    return { version: 1, visibility: "complete-public-schema", source: this.identity(), snapshotId: "fixture-frozen-snapshot", tables: Object.fromEntries(Object.entries(this.tables).map(([name, rows]) => {
      const hash = createHash("sha256");
      for (const row of rows) hash.update(stableJson(row)).update("\n");
      return [name, { order: ["id"], count: rows.length, hash: hash.digest("hex") }];
    })) };
  }
}
