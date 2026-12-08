import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";
import { afterEach, expect, it, vi } from "vitest";
import { sha256, stableJson } from "../src/receipt.js";
import { importSupabaseToSqlite, verifySupabaseSqliteImport } from "../src/store/supabase-sqlite-import.js";
import { openSqliteDatabase } from "../src/store/sqlite-schema.js";
import { assertFrozenImportTable } from "../src/store/sqlite-import-source-manifest.js";
import { SupabaseReadOnlyImportSource } from "../src/store/supabase-import-source.js";
import { FrozenImportFixture } from "./helpers/frozen-supabase-import.js";

const directories: string[] = [];
afterEach(() => { for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true }); });
function fixture() {
  const directory = mkdtempSync(join(tmpdir(), "serai-manifest-evidence-")); directories.push(directory);
  const source = new FrozenImportFixture();
  return { source, directory, destination: join(directory, "hub.sqlite"), sourceManifest: source.manifest() };
}
const interruptPage = (message: string) => { if (/pass=1 relation=import_extra rows=2 /.test(message)) throw new Error("fixture page interruption"); };

it("keeps the real reader's adaptive page size after a transient terminal-probe timeout", async () => {
  vi.useFakeTimers();
  try {
    const limits: number[] = []; let failProbe = true;
    const request: typeof fetch = async (input) => {
      const url = new URL(String(input)); const limit = Number(url.searchParams.get("limit"));
      limits.push(limit);
      if (limits.length > 2 && failProbe) { failProbe = false; return new Response("timeout", { status: 504 }); }
      const rows = limits.length <= 2 ? Array.from({ length: limit }, (_, index) => ({ id: `row-${index}` })) : [];
      return Response.json(rows, { headers: { "Content-Range": rows.length ? `0-${rows.length - 1}/2000` : "*/2000" } });
    };
    const source = new SupabaseReadOnlyImportSource("http://127.0.0.1:1", ["sk", "FAKE_TEST_TOKEN_xxxx"].join("-"), request);
    const table = { name: "import_extra", order: ["id"], keyset: true as const };
    await source.page(table, 0, 1000);
    await source.page(table, 0, 1000);
    const { destination } = fixture();
    const database = openSqliteDatabase(destination);
    try {
      const payload = { id: "row-1999" };
      database.prepare("INSERT INTO store_import_archive VALUES (?,?,?,?)").run("import_extra", 1999, JSON.stringify(payload), sha256(payload));
      const pending = assertFrozenImportTable(database, source, table, { count: 2000, hash: "a".repeat(64) }, {
        version: 1, visibility: "complete-public-schema", source: source.identity(), snapshotId: "adaptive-probe",
        tables: { import_extra: { order: ["id"], count: 2000, hash: "a".repeat(64) } }
      });
      await vi.runAllTimersAsync();
      await pending;
      await source.page(table, 0, 1000);
      expect(limits.slice(2)).toEqual([625, 312, 312]);
    } finally { database.close(); }
  } finally { vi.useRealTimers(); }
});

it.each([false, true])("uses main's staging, cursor, progress and resume contract (keyset=%s)", async (keyset) => {
  const { source, destination, sourceManifest, directory } = fixture(); source.keyset = keyset;
  await expect(importSupabaseToSqlite(source, destination, { sourceManifest, onProgress: interruptPage })).rejects.toThrow("fixture page interruption");
  expect(existsSync(destination)).toBe(false);
  const staging = openSqliteDatabase(`${destination}.import-staging.sqlite`, { createIfMissing: false });
  try {
    expect(staging.prepare("SELECT count(*) AS n FROM store_import_archive WHERE source_table='import_extra'").get()).toEqual({ n: 2 });
    const saved = staging.prepare("SELECT payload_json FROM store_import_progress WHERE pass=1 AND relation='import_extra'").get() as { payload_json: string };
    expect(JSON.parse(saved.payload_json)).toMatchObject({ rows: 2, complete: false });
  } finally { staging.close(); }
  source.reads.length = 0;
  const result = await importSupabaseToSqlite(source, destination, { sourceManifest });
  expect(result).toMatchObject({ status: "imported", sourceEvidence: { completeness: "independent-full-source-manifest", snapshotId: sourceManifest.snapshotId, manifestHash: sha256(sourceManifest) }, tables: { import_extra: { count: 7 } } });
  expect(source.reads.filter((read) => read.table === "import_extra")[0]).toMatchObject({ offset: 2, ...(keyset ? { after: ["row-00000001"] } : {}) });
  const terminal = source.reads.filter((read) => read.table === "import_extra" && read.offset === 7);
  expect(terminal).toHaveLength(2);
  expect(terminal.every((read) => read.limit === 1000 && (!keyset || read.after?.[0] === "row-00000006"))).toBe(true);
  expect(readdirSync(directory)).toEqual(["hub.sqlite"]);
  expect(verifySupabaseSqliteImport(destination).sourceEvidence).toEqual(result.sourceEvidence);
  await expect(importSupabaseToSqlite(source, destination, { sourceManifest })).resolves.toMatchObject({ status: "already-imported", sourceEvidence: result.sourceEvidence });
});

it.each(["hidden-rows", "hidden-relation", "lying-count", "same-count-edit"])("fails-before: independent evidence refuses %s even when REST matches itself twice", async (failure) => {
  const { source, destination, sourceManifest } = fixture();
  if (failure === "hidden-rows") source.tables.import_extra = source.tables.import_extra!.slice(0, 2);
  if (failure === "hidden-relation") delete source.tables.import_extra;
  if (failure === "same-count-edit") source.tables.import_extra![0]!.payload = "changed-content";
  if (failure === "lying-count") {
    const page = source.page.bind(source);
    source.page = async (...args) => {
      const result = await page(...args);
      return args[0].name === "import_extra" ? { rows: result.rows.slice(0, Math.max(0, 6 - args[1])), count: 6 } : result;
    };
  }
  await expect(importSupabaseToSqlite(source, destination, { sourceManifest })).rejects.toThrow(/independent/);
  expect(existsSync(destination)).toBe(false);
});

it("fails-before: reaching the declared count does not excuse an extra source row", async () => {
  const { source, destination, sourceManifest } = fixture();
  source.tables.import_extra!.push({ id: "row-00000007", payload: "unmanifested-extra" });
  const page = source.page.bind(source);
  source.page = async (...args) => {
    const result = await page(...args);
    if (args[0].name !== "import_extra") return result;
    // A misleading count and truncated final prefix would stop the shared scan at seven.
    return { rows: args[1] < 7 ? result.rows.slice(0, 7 - args[1]) : result.rows, count: 7 };
  };
  await expect(importSupabaseToSqlite(source, destination, { sourceManifest })).rejects.toThrow(/not exhausted/);
  expect(source.reads.filter((read) => read.table === "import_extra").at(-1)).toMatchObject({ offset: 7, limit: 1000 });
  expect(existsSync(destination)).toBe(false);
});

it.each(["missing-identity", "different-endpoint", "different-order"])("fails-before: refuses %s before row capture", async (failure) => {
  const { source, destination, sourceManifest } = fixture();
  if (failure === "missing-identity") Object.defineProperty(source, "identity", { value: undefined });
  if (failure === "different-endpoint") source.endpoint = "https://different.example.test";
  if (failure === "different-order") {
    const inventory = source.inventory.bind(source);
    source.inventory = async () => (await inventory()).map((table) => table.name === "import_extra" ? { ...table, order: ["payload", "id"] } : table);
  }
  await expect(importSupabaseToSqlite(source, destination, { sourceManifest })).rejects.toThrow(/source identity|inventory/);
  expect(source.reads).toEqual([]);
  expect(existsSync(destination)).toBe(false);
});

it("fails-before: snapshots authored evidence before progress callbacks can mutate it", async () => {
  const { source, destination, sourceManifest } = fixture();
  await expect(importSupabaseToSqlite(source, destination, { sourceManifest, onProgress(message) {
    if (message === "phase=inventory") {
      source.tables.import_extra![0]!.payload = "caller-mutated";
      sourceManifest.tables.import_extra!.hash = source.manifest().tables.import_extra!.hash;
    }
  } })).rejects.toThrow(/independent source count\/hash/);
  expect(existsSync(destination)).toBe(false);
});

it.each(["omitted", "changed", "same-count-replaced"])("fails-before: retains original evidence across interrupted staging (%s)", async (replacement) => {
  const { source, destination, sourceManifest } = fixture();
  await expect(importSupabaseToSqlite(source, destination, { sourceManifest, onProgress: interruptPage })).rejects.toThrow("fixture page interruption");
  source.reads.length = 0;
  const revised = structuredClone(sourceManifest);
  if (replacement === "changed") revised.snapshotId = "different-snapshot";
  if (replacement === "same-count-replaced") revised.tables.import_extra!.hash = "f".repeat(64);
  await expect(importSupabaseToSqlite(source, destination, replacement === "omitted" ? {} : { sourceManifest: revised })).rejects.toThrow(/staging.*changed/);
  expect(source.reads).toEqual([]);
  expect(existsSync(destination)).toBe(false);
});

it.each(["omitted", "changed"])("fails-before: published imports still require the original manifest (%s)", async (replacement) => {
  const { source, destination, sourceManifest } = fixture();
  await importSupabaseToSqlite(source, destination, { sourceManifest });
  source.reads.length = 0;
  await expect(importSupabaseToSqlite(source, destination, replacement === "omitted" ? {} : { sourceManifest: { ...sourceManifest, snapshotId: "different-snapshot" } })).rejects.toThrow(/original independent source manifest/);
  expect(source.reads).toEqual([]);
  expect(verifySupabaseSqliteImport(destination).sourceEvidence).toMatchObject({ completeness: "independent-full-source-manifest", snapshotId: sourceManifest.snapshotId });
});

it("fails-before: refuses to relabel an older REST-only import as independently complete", async () => {
  const { source, destination, sourceManifest } = fixture();
  await importSupabaseToSqlite(source, destination);
  source.reads.length = 0;
  await expect(importSupabaseToSqlite(source, destination, { sourceManifest })).rejects.toThrow(/relabel/);
  expect(source.reads).toEqual([]);
  expect(verifySupabaseSqliteImport(destination).sourceEvidence).toMatchObject({ completeness: "rest-visible-only" });
});

it.each(["sourceManifest", "sourceEvidence", "both", "replaced-summary"])("fails-before: offline verification rejects removed or changed serialized evidence (%s)", async (field) => {
  const { source, destination, sourceManifest } = fixture();
  await importSupabaseToSqlite(source, destination, { sourceManifest });
  const database = openSqliteDatabase(destination, { createIfMissing: false });
  try {
    const row = database.prepare("SELECT payload_json FROM store_import_manifest").get() as { payload_json: string };
    const manifest = JSON.parse(row.payload_json) as Record<string, unknown>;
    if (field === "both") { delete manifest.sourceManifest; delete manifest.sourceEvidence; }
    else if (field === "replaced-summary") manifest.sourceEvidence = { ...(manifest.sourceEvidence as object), manifestHash: "f".repeat(64) };
    else delete manifest[field];
    // Partial corruption is inconsistent with the remaining self-contained evidence.
    database.exec("DROP TRIGGER store_import_manifest_no_update");
    database.prepare("UPDATE store_import_manifest SET payload_json=?,payload_hash=?").run(stableJson(manifest), sha256(manifest));
  } finally { database.close(); }
  expect(() => verifySupabaseSqliteImport(destination)).toThrow(/source.*evidence|source manifest|capture binding/);
});

it("documents that a local writer can strip all unkeyed evidence, changing the reported manifest hash", async () => {
  const { source, destination, sourceManifest } = fixture();
  const imported = await importSupabaseToSqlite(source, destination, { sourceManifest });
  const database = openSqliteDatabase(destination, { createIfMissing: false });
  try {
    const row = database.prepare("SELECT payload_json FROM store_import_manifest").get() as { payload_json: string };
    const manifest = JSON.parse(row.payload_json) as Record<string, unknown>;
    for (const field of ["sourceManifest", "sourceEvidence", "sourceIdentity", "capture"]) delete manifest[field];
    database.exec("DROP TRIGGER store_import_manifest_no_update; DROP TABLE store_import_binding; DROP TABLE store_import_progress; DROP TABLE store_import_live_policy; DROP TABLE store_import_live_rows");
    database.prepare("UPDATE store_import_manifest SET payload_json=?,payload_hash=?").run(stableJson(manifest), sha256(manifest));
  } finally { database.close(); }
  const verified = verifySupabaseSqliteImport(destination);
  expect(verified.sourceEvidence).toEqual({ completeness: "rest-visible-only", consistency: "frozen-writers-two-pass" });
  expect(verified.manifestHash).not.toBe(imported.manifestHash);
});

it("documents that a local writer can relabel unkeyed REST-only evidence, changing the reported manifest hash", async () => {
  const { source, destination, sourceManifest } = fixture();
  const imported = await importSupabaseToSqlite(source, destination);
  const database = openSqliteDatabase(destination, { createIfMissing: false });
  try {
    const row = database.prepare("SELECT payload_json FROM store_import_manifest").get() as { payload_json: string };
    const manifest = JSON.parse(row.payload_json) as Record<string, unknown>;
    manifest.sourceManifest = sourceManifest;
    manifest.sourceEvidence = {
      completeness: "independent-full-source-manifest", consistency: "frozen-writers-two-pass",
      sourceIdentityHash: sha256(sourceManifest.source), manifestHash: sha256(sourceManifest), snapshotId: sourceManifest.snapshotId
    };
    database.exec("DROP TRIGGER store_import_manifest_no_update");
    database.prepare("UPDATE store_import_manifest SET payload_json=?,payload_hash=?").run(stableJson(manifest), sha256(manifest));
    const binding = database.prepare("SELECT payload_json FROM store_import_binding WHERE singleton=1").get() as { payload_json: string };
    const payload = JSON.parse(binding.payload_json) as Record<string, unknown>;
    payload.source = sha256({ sourceIdentity: manifest.sourceIdentity, independentManifestHash: sha256(sourceManifest) });
    database.prepare("UPDATE store_import_binding SET payload_json=?,payload_hash=? WHERE singleton=1").run(stableJson(payload), sha256(payload));
  } finally { database.close(); }
  const verified = verifySupabaseSqliteImport(destination);
  expect(verified.sourceEvidence).toMatchObject({ completeness: "independent-full-source-manifest", snapshotId: sourceManifest.snapshotId });
  expect(verified.manifestHash).not.toBe(imported.manifestHash);
});

it("refuses an independent manifest whose original capture binding is missing", async () => {
  const { source, destination, sourceManifest } = fixture();
  await importSupabaseToSqlite(source, destination, { sourceManifest });
  const database = openSqliteDatabase(destination, { createIfMissing: false });
  try { database.prepare("DELETE FROM store_import_binding").run(); } finally { database.close(); }
  expect(() => verifySupabaseSqliteImport(destination)).toThrow(/missing its original capture binding/);
});

it("fails-before repair: refuses a completeness downgrade when evidence and the binding row disappear", async () => {
  const { source, destination, sourceManifest } = fixture();
  await importSupabaseToSqlite(source, destination, { sourceManifest });
  const database = openSqliteDatabase(destination, { createIfMissing: false });
  try {
    const row = database.prepare("SELECT payload_json FROM store_import_manifest").get() as { payload_json: string };
    const manifest = JSON.parse(row.payload_json) as Record<string, unknown>;
    delete manifest.sourceManifest;
    delete manifest.sourceEvidence;
    database.exec("DROP TRIGGER store_import_manifest_no_update");
    database.prepare("UPDATE store_import_manifest SET payload_json=?,payload_hash=?").run(stableJson(manifest), sha256(manifest));
    database.prepare("DELETE FROM store_import_binding").run();
  } finally { database.close(); }
  expect(() => verifySupabaseSqliteImport(destination)).toThrow(/missing its original capture binding/);
});

it.each([
  ["independent", "verify"], ["independent", "re-import"],
  ["rest-only", "verify"], ["rest-only", "re-import"]
])("fails-before round 2: refuses a removed binding table on a resumable %s import during %s", async (kind, action) => {
  const { source, destination, sourceManifest } = fixture();
  await importSupabaseToSqlite(source, destination, kind === "independent" ? { sourceManifest } : {});
  const database = openSqliteDatabase(destination, { createIfMissing: false });
  try {
    const row = database.prepare("SELECT payload_json FROM store_import_manifest").get() as { payload_json: string };
    const manifest = JSON.parse(row.payload_json) as Record<string, unknown>;
    delete manifest.sourceManifest;
    delete manifest.sourceEvidence;
    database.exec("DROP TRIGGER store_import_manifest_no_update");
    database.prepare("UPDATE store_import_manifest SET payload_json=?,payload_hash=?").run(stableJson(manifest), sha256(manifest));
    database.exec("DROP TABLE store_import_binding");
    expect((database.prepare("SELECT count(*) AS n FROM store_import_progress").get() as { n: number }).n).toBeGreaterThan(0);
  } finally { database.close(); }
  source.reads.length = 0;
  if (action === "verify") expect(() => verifySupabaseSqliteImport(destination)).toThrow(/missing its original capture binding/);
  else await expect(importSupabaseToSqlite(source, destination)).rejects.toThrow(/missing its original capture binding/);
  expect(source.reads).toEqual([]);
});

it.each(["independent", "rest-only"].flatMap((kind) =>
  ["verify", "re-import"].flatMap((action) =>
    ["both", "policy", "rows"].map((retained) => ({ kind, action, retained }))))
)("fails-before round 3: requires the binding after metadata deletion on a $kind import during $action (live tables=$retained)", async ({ kind, action, retained }) => {
  const { source, destination, sourceManifest } = fixture();
  await importSupabaseToSqlite(source, destination, kind === "independent" ? { sourceManifest } : {});
  const database = openSqliteDatabase(destination, { createIfMissing: false });
  try {
    const row = database.prepare("SELECT payload_json FROM store_import_manifest").get() as { payload_json: string };
    const manifest = JSON.parse(row.payload_json) as Record<string, unknown>;
    delete manifest.sourceManifest;
    delete manifest.sourceEvidence;
    delete manifest.sourceIdentity;
    delete manifest.capture;
    database.exec("DROP TRIGGER store_import_manifest_no_update");
    database.prepare("UPDATE store_import_manifest SET payload_json=?,payload_hash=?").run(stableJson(manifest), sha256(manifest));
    database.exec("DROP TABLE store_import_binding; DROP TABLE store_import_progress");
    if (retained === "policy") database.exec("DROP TABLE store_import_live_rows");
    if (retained === "rows") database.exec("DROP TABLE store_import_live_policy");
    expect(database.prepare("SELECT name FROM sqlite_master WHERE name IN ('store_import_binding','store_import_progress')").all()).toEqual([]);
    const liveTables = database.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name IN ('store_import_live_policy','store_import_live_rows') ORDER BY name").all();
    expect(liveTables).toEqual(retained === "both"
      ? [{ name: "store_import_live_policy" }, { name: "store_import_live_rows" }]
      : [{ name: `store_import_live_${retained}` }]);
  } finally { database.close(); }
  source.reads.length = 0;
  if (action === "verify") expect(() => verifySupabaseSqliteImport(destination)).toThrow(/missing its original capture binding/);
  else await expect(importSupabaseToSqlite(source, destination)).rejects.toThrow(/missing its original capture binding/);
  expect(source.reads).toEqual([]);
});

it("verifies an actual pre-binding REST-only artifact", () => {
  const { destination } = fixture();
  writeFileSync(destination, gunzipSync(readFileSync(new URL("./fixtures/supabase-pre-binding.sqlite.gz", import.meta.url))));
  const database = openSqliteDatabase(destination, { createIfMissing: false });
  try {
    expect(database.prepare("SELECT name FROM sqlite_master WHERE name IN ('store_import_binding','store_import_progress','store_import_live_policy','store_import_live_rows')").all()).toEqual([]);
  } finally { database.close(); }
  expect(verifySupabaseSqliteImport(destination).sourceEvidence).toEqual({ completeness: "rest-visible-only", consistency: "frozen-writers-two-pass" });
});

it("keeps live-source cuts separate from frozen completeness evidence", async () => {
  const { source, destination, sourceManifest } = fixture();
  await expect(importSupabaseToSqlite(source, destination, { sourceManifest, liveSource: true })).rejects.toThrow(/frozen.*live-source/);
  expect(source.reads).toEqual([]);
  expect(existsSync(destination)).toBe(false);
});
