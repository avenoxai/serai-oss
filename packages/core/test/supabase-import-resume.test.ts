import { spawn } from "node:child_process";
import { copyFileSync, existsSync, mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, expect, it, vi } from "vitest";
import { sha256 } from "../src/receipt.js";
import { SUPABASE_IMPORT_DOMAINS } from "../src/supabase/import-domains.js";
import type { DbRecord } from "../src/supabase/row-mappers.js";
import { importSupabaseToSqlite, verifySupabaseSqliteImport, type ImportCursor, type ImportTable, type ReadOnlyHubImportSource } from "../src/store/supabase-sqlite-import.js";
import { openSqliteDatabase } from "../src/store/sqlite-schema.js";

const roots: string[] = [];
afterEach(() => { vi.useRealTimers(); roots.splice(0).forEach((root) => rmSync(root, { recursive: true, force: true })); });
function destination() { const root = mkdtempSync(join(tmpdir(), "serai-resume-")); roots.push(root); return join(root, "hub.sqlite"); }
class Source implements ReadOnlyHubImportSource {
  resumeIdentity = "frozen-fixture";
  inventories = 0;
  failPass = 0;
  reads: { offset: number; cursor?: ImportCursor }[] = [];
  rows: DbRecord[] = Array.from({ length: 5 }, (_, id) => ({ id, payload: `row-${id}`, at: "2026-10-09T00:00:00Z", workspace_id: "ws-fixture", trace_id: "trace-fixture", unit_kind: "store", unit_name: "fixture", start_offset_ms: 0, duration_ms: 1, status: "ok", sample_rate: 1, code_version: "fixture", metadata: {} }));
  async inventory() { this.inventories++; return [...new Set([...Object.values(SUPABASE_IMPORT_DOMAINS).map((domain) => domain.table), "checkpoint_items", "bench_traces", "bench_experiment_events", "bench_latency_spans"])].sort().map((name): ImportTable => ({ name, order: ["id"], keyset: true })); }
  async page(table: ImportTable, offset: number, limit: number, cursor?: ImportCursor) {
    if (table.name !== "bench_latency_spans") return { rows: [], hasMore: false };
    this.reads.push({ offset, cursor });
    if (this.inventories === this.failPass && offset === 2) throw new Error("synthetic transport failure");
    const rows = structuredClone(this.rows.slice(offset, offset + Math.min(2, limit)));
    return { rows, hasMore: offset + rows.length < this.rows.length };
  }
}

it("durably retains a mid-relation page and resumes its cursor without re-reading capture", async () => {
  const path = destination(); const first = new Source(); first.failPass = 1;
  await expect(importSupabaseToSqlite(first, path)).rejects.toThrow("synthetic transport failure");
  expect(existsSync(path)).toBe(false);
  const staging = `${path}.import-staging.sqlite`;
  if (process.platform !== "win32") expect(statSync(staging).mode & 0o777).toBe(0o600);
  const db = openSqliteDatabase(staging);
  const retained = db.prepare("SELECT payload_json,payload_hash FROM store_import_archive WHERE source_table='bench_latency_spans' ORDER BY ordinal").all() as { payload_json: string; payload_hash: string }[];
  expect(retained).toHaveLength(2); expect(retained.every((row) => sha256(JSON.parse(row.payload_json)) === row.payload_hash)).toBe(true);
  expect(JSON.parse((db.prepare("SELECT payload_json FROM store_import_progress WHERE pass=1 AND relation='bench_latency_spans'").get() as { payload_json: string }).payload_json)).toMatchObject({ rows: 2, cursor: [1], complete: false });
  db.close();
  const second = new Source();
  await expect(importSupabaseToSqlite(second, path)).resolves.toMatchObject({ status: "imported", tables: { bench_latency_spans: { count: 5 } } });
  expect(second.reads[0]).toEqual({ offset: 2, cursor: [1] });
  expect(second.reads.map((read) => read.offset)).toEqual([2, 4, 0, 2, 4]);
  expect(existsSync(staging)).toBe(false);
  expect(verifySupabaseSqliteImport(path).tables.bench_latency_spans?.count).toBe(5);
});

it("resumes verification from its durable cursor after rechecking the retained prefix", async () => {
  const path = destination(); const source = new Source(); source.failPass = 2;
  await expect(importSupabaseToSqlite(source, path)).rejects.toThrow("synthetic transport failure");
  const resumed = new Source(); const progress: string[] = [];
  await importSupabaseToSqlite(resumed, path, { onProgress: (line) => progress.push(line) });
  expect(resumed.reads.map((read) => read.offset)).toEqual([0, 2, 4]);
  expect(progress).toContain("pass=2 relation=bench_latency_spans resume rows=2 complete=false");
  expect(progress.some((line) => line.startsWith("pass=2 phase=resume-check relation=bench_latency_spans"))).toBe(true);
});

it.each([1, 2])("refuses changed retained content after pass %s interruption", async (pass) => {
  const path = destination(); const first = new Source(); first.failPass = pass;
  await expect(importSupabaseToSqlite(first, path)).rejects.toThrow("synthetic transport failure");
  const changed = new Source(); changed.rows[0]!.payload = "mutated during pause";
  await expect(importSupabaseToSqlite(changed, path)).rejects.toThrow(/source changed between passes/);
  expect(existsSync(path)).toBe(false);
});

it("refuses different source visibility, a moved destination, and corrupted checkpoint content", async () => {
  const path = destination(); const first = new Source(); first.failPass = 1;
  await expect(importSupabaseToSqlite(first, path)).rejects.toThrow("synthetic transport failure");
  const changed = new Source(); changed.resumeIdentity = "different-reader";
  await expect(importSupabaseToSqlite(changed, path)).rejects.toThrow(/source, destination or inventory changed/);
  expect(changed.reads).toEqual([]);
  const moved = destination(); copyFileSync(`${path}.import-staging.sqlite`, `${moved}.import-staging.sqlite`);
  await expect(importSupabaseToSqlite(new Source(), moved)).rejects.toThrow(/source, destination or inventory changed/);
  const db = openSqliteDatabase(`${path}.import-staging.sqlite`);
  db.exec("DROP TRIGGER store_import_archive_no_update; UPDATE store_import_archive SET payload_hash='corrupt' WHERE source_table='bench_latency_spans'"); db.close();
  await expect(importSupabaseToSqlite(new Source(), path)).rejects.toThrow(/row hash/);
  expect(existsSync(path)).toBe(false); expect(existsSync(moved)).toBe(false);
});

it("reports page latency and rate for a slow synthetic source", async () => {
  vi.useFakeTimers(); const source = new Source(); const original = source.page.bind(source); const lines: string[] = [];
  source.page = async (...args) => { await new Promise<void>((resolve) => setTimeout(resolve, 4000)); return original(...args); };
  const pending = importSupabaseToSqlite(source, destination(), { onProgress: (line) => lines.push(line) });
  await Promise.all([vi.runAllTimersAsync(), pending]);
  expect(lines).toContain("pass=1 relation=bench_latency_spans rows=2 latencyMs=4000 rowsPerSecond=0.50");
});

it("resumes a sealed mapping after interruption before local verification/publication", async () => {
  const path = destination();
  await expect(importSupabaseToSqlite(new Source(), path, { onProgress: (line) => {
    if (line === "phase=verify-local receipt-chains=required") throw new Error("synthetic stop before publication");
  } })).rejects.toThrow("synthetic stop before publication");
  expect(existsSync(path)).toBe(false);
  await expect(importSupabaseToSqlite(new Source(), path)).resolves.toMatchObject({ status: "imported", domains: { benchLatencySpans: { count: 5 } } });
  expect(verifySupabaseSqliteImport(path).domains.benchLatencySpans?.count).toBe(5);
});

it("excludes a concurrent importer while the live holder waits for its source", async () => {
  const path = destination(); const first = new Source(); const inventory = first.inventory.bind(first);
  let release!: () => void; let entered!: () => void;
  const hold = new Promise<void>((resolve) => { release = resolve; });
  const started = new Promise<void>((resolve) => { entered = resolve; });
  first.inventory = async () => { entered(); await hold; return inventory(); };
  const pending = importSupabaseToSqlite(first, path); await started;
  const second = new Source();
  try {
    await expect(importSupabaseToSqlite(second, path)).rejects.toThrow(/Another import holds/);
    expect(second.inventories).toBe(0);
  } finally { release(); }
  await expect(pending).resolves.toMatchObject({ status: "imported" });
});

async function worker(path: string, mode: string) {
  return new Promise<{ code: number | null; signal: string | null; stdout: string; stderr: string }>((resolve, reject) => {
    const child = spawn(process.execPath, ["--import", "tsx", fileURLToPath(new URL("./fixtures/supabase-import-worker.ts", import.meta.url)), path, mode], { env: { ...process.env, SERAI_RUNTIME_MODE: "", NODE_OPTIONS: "" }, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = ""; let stderr = "";
    child.stdout.on("data", (chunk) => { stdout += chunk; }); child.stderr.on("data", (chunk) => { stderr += chunk; });
    child.on("error", reject); child.on("close", (code, signal) => resolve({ code, signal, stdout, stderr }));
  });
}
it("recovers committed WAL rows and the UUID cursor after abrupt process termination", async () => {
  const path = destination(); const crashed = await worker(path, "crash");
  expect(crashed.signal, crashed.stderr).toBe("SIGKILL"); expect(existsSync(path)).toBe(false);
  const resumed = await worker(path, "resume");
  expect(resumed.code, resumed.stderr).toBe(0);
  const output = JSON.parse(resumed.stdout);
  expect(output.result).toMatchObject({ status: "imported", tables: { bench_latency_spans: { count: 5 } } });
  expect(output.reads).toEqual([2, 4, 0, 2, 4]);
}, 20_000);

it.each(["content", "added", "removed"] as const)("reports %s drift between passes and resumes without recapturing valid pass 1", async (change) => {
  const path = destination(); const moving = new Source();
  const inventory = moving.inventory.bind(moving);
  moving.inventory = async () => {
    const tables = await inventory();
    if (moving.inventories === 2) {
      if (change === "content") moving.rows[0]!.payload = "private source content";
      if (change === "added") moving.rows.push({ ...moving.rows[4]!, id: 5 });
      if (change === "removed") moving.rows.pop();
    }
    return tables;
  };
  const reason = change === "content" ? "content hash differs" : "row count differs";
  const diagnostic = new RegExp(`pass=2 relation=bench_latency_spans.*5 rows.*source changed between passes: ${reason}`);
  await expect(importSupabaseToSqlite(moving, path)).rejects.toThrow(diagnostic);
  expect(existsSync(path)).toBe(false);
  expect(() => verifySupabaseSqliteImport(`${path}.import-staging.sqlite`)).toThrow(/incomplete.*stop writers/i);
  expect(() => verifySupabaseSqliteImport(path)).toThrow(/incomplete.*stop writers/i);
  const stillMoving = new Source(); stillMoving.rows = structuredClone(moving.rows);
  await expect(importSupabaseToSqlite(stillMoving, path)).rejects.toThrow(diagnostic);
  const frozen = new Source(); const lines: string[] = [];
  await expect(importSupabaseToSqlite(frozen, path, { onProgress: (line) => lines.push(line) })).resolves.toMatchObject({ status: "imported" });
  expect(lines).toContain("pass=1 relation=bench_latency_spans resume rows=5 complete=true");
  expect(lines.some((line) => /^pass=1 relation=bench_latency_spans rows=/.test(line))).toBe(false);
  expect(frozen.reads.map((read) => read.offset)).toEqual([0, 2, 4]);
});
