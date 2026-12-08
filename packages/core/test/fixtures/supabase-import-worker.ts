import { importSupabaseToSqlite, type ImportTable, type ReadOnlyHubImportSource } from "../../src/store/supabase-sqlite-import.js";
import { SUPABASE_IMPORT_DOMAINS } from "../../src/supabase/import-domains.js";

const [destination, mode] = process.argv.slice(2);
const reads: number[] = [];
const rows = Array.from({ length: 5 }, (_, index) => ({ id: `00000000-0000-4000-8000-${String(index + 1).padStart(12, "0")}`, payload: `row-${index}`, at: "2026-10-09T00:00:00Z", workspace_id: "ws-fixture", trace_id: "trace-fixture", unit_kind: "store", unit_name: "fixture", start_offset_ms: 0, duration_ms: 1, status: "ok", sample_rate: 1, code_version: "fixture", metadata: {} }));
const source: ReadOnlyHubImportSource = {
  resumeIdentity: "restart-fixture",
  async inventory() { return [...new Set([...Object.values(SUPABASE_IMPORT_DOMAINS).map((domain) => domain.table), "checkpoint_items", "bench_traces", "bench_experiment_events", "bench_latency_spans"])].sort().map((name): ImportTable => ({ name, order: ["id"], keyset: true })); },
  async page(table, offset, _limit, cursor) {
    if (table.name !== "bench_latency_spans") return { rows: [], hasMore: false };
    reads.push(offset);
    if (offset && cursor?.[0] !== rows[offset - 1]!.id) throw new Error("Wrong restored UUID cursor.");
    return { rows: rows.slice(offset, offset + 2), hasMore: offset + 2 < rows.length };
  }
};
const result = await importSupabaseToSqlite(source, destination!, { onProgress: (line) => {
  if (mode === "crash" && line.startsWith("pass=1 relation=bench_latency_spans rows=2")) process.kill(process.pid, "SIGKILL");
} });
process.stdout.write(JSON.stringify({ result, reads }));
