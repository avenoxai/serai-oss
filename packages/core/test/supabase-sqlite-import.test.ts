import { existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { deterministicUuid } from "../src/ids.js";
import { createHash } from "node:crypto";
import { scopedAliasReceipt, unscopedAliasReceipt, undefinedReceipt } from "./fixtures/import-legacy-receipts.js";
import { createReceipt, hashReceipt, sha256, stableJson } from "../src/receipt.js";
import { SUPABASE_IMPORT_DOMAINS } from "../src/supabase/import-domains.js";
import { importSupabaseToSqlite, SupabaseReadOnlyImportSource, verifySupabaseSqliteImport, type ImportTable, type ReadOnlyHubImportSource } from "../src/store/supabase-sqlite-import.js";
import { createEmptyDataset } from "../src/store/in-memory.js";
import { SqliteHubStore } from "../src/store/sqlite.js";
import { openSqliteDatabase, SQLITE_SCHEMA_VERSION } from "../src/store/sqlite-schema.js";
import { SupabaseImportRefusalError } from "../src/store/supabase-import-refusal.js";
import { capturedReceiptReader } from "../src/store/sqlite-import-base.js";
import { buildBenchExperimentEventRow, buildBenchTraceRow } from "../src/supabase/row-mappers.js";
import type { DbRecord } from "../src/supabase/row-mappers.js";
import { createFeatureCheckpoint, createResourceVersion } from "../src/versioning.js";

const directories: string[] = [];
afterEach(() => { directories.splice(0).forEach((dir) => rmSync(dir, { recursive: true, force: true })); });
function destination() { const dir = mkdtempSync(join(tmpdir(), "serai-import-test-")); directories.push(dir); return join(dir, "hub.sqlite"); }
class FrozenSource implements ReadOnlyHubImportSource {
  tables = Object.fromEntries([...Object.values(SUPABASE_IMPORT_DOMAINS).map((domain) => domain.table).filter(Boolean), "checkpoint_items", "embedding_documents", "bench_traces", "bench_experiment_events"].map((table) => [table, [] as DbRecord[]]));
  reads: string[] = [];
  async inventory() { return Object.keys(this.tables).sort().map((name) => ({ name, order: ["id"] })); }
  async page(table: ImportTable, offset: number, _limit: number) {
    this.reads.push(`${table.name}:${offset}`);
    // Deliberately smaller than the requested page. Max rows is a server cap, not exhaustion.
    return { rows: structuredClone(this.tables[table.name]!.slice(offset, offset + 2)), count: this.tables[table.name]!.length };
  }
}
function receiptRows(count: number, workspaceId = "ws-a", projectId: string | null = "proj-a") {
  let prior: string | undefined;
  return Array.from({ length: count }, (_, index) => {
    const receipt = createReceipt({ id: `${workspaceId}-receipt-${count - index}`, workspaceId, projectId: projectId ?? undefined, actorId: `actor-${workspaceId}`, toolName: "import.fixture", riskLevel: "read", status: "executed", input: { index } });
    receipt.startedAt = "2026-10-09T00:00:00.000Z"; receipt.sequence = index + 1; receipt.previousReceiptHash = prior; const { receiptHash: _previousHash, ...hashable } = receipt; receipt.receiptHash = hashReceipt(hashable); prior = receipt.receiptHash;
    return { id: receipt.id, workspace_id: workspaceId, project_id: projectId ?? null, actor_id: receipt.actorId, tool_name: receipt.toolName, risk: receipt.riskLevel, input_hash: receipt.inputHash, request_hash: receipt.requestHash, status: receipt.status, sequence: receipt.sequence, previous_receipt_hash: receipt.previousReceiptHash ?? null, receipt_hash: receipt.receiptHash, started_at: "2026-10-09T00:00:00+00:00", metadata: {} };
  }).sort((a, b) => a.id.localeCompare(b.id));
}
it("reads PostgREST inventory and capped pages using GET only, without following redirects", async () => {
  // A fixture HTTP transport, not a database/query-builder stand-in. The actual
  // import tests below consume frozen rows and exercise a real SQLite database.
  const calls: { method: string; url: string; redirect: string }[] = [];
  const request: typeof fetch = async (input, init) => {
    const url = String(input);
    calls.push({ method: init!.method!, url, redirect: init!.redirect! });
    if (url.endsWith("/rest/v1/")) return Response.json({ paths: { "/workspaces": {}, "/rpc/write": {} }, definitions: { workspaces: { properties: { id: { description: "Primary Key <pk/>" } } } } });
    if (url.includes("/rest/v1/redirect")) return new Response(null, { status: 302 });
    const query = new URL(url).searchParams;
    expect(query.get("order")).toBe("id.asc");
    return Response.json([{ id: "a" }, { id: "b" }], { headers: { "Content-Range": "0-1/3" } });
  };
  const reader = new SupabaseReadOnlyImportSource("http://127.0.0.1:1", ["sk", "FAKE_TEST_TOKEN_xxxx"].join("-"), request);
  const tables = await reader.inventory(); expect(tables).toEqual([{ name: "workspaces", order: ["id"], keyset: true }]);
  await expect(reader.page(tables[0]!, 0, 500)).resolves.toEqual({ rows: [{ id: "a" }, { id: "b" }], hasMore: true });
  await expect(reader.page({ name: "redirect", order: ["id"] }, 0, 500)).rejects.toThrow(/HTTP 302/);
  expect(calls.every((call) => call.method === "GET" && !call.url.includes("/rpc/"))).toBe(true);
  expect(calls.every((call) => call.redirect === "error")).toBe(true);
  expect(calls).toHaveLength(3);
});
it("imports every declared domain, re-verifies separate chains, preserves scope and retries idempotently", async () => {
  const source = new FrozenSource(); const path = destination();
  source.tables.workspaces = ["ws-a", "ws-b"].map((id) => ({ id, owner_id: "owner", slug: id, name: id, settings: {}, created_at: "2026-10-09T00:00:00Z" }));
  source.tables.projects = [{ id: "proj-a", workspace_id: "ws-a", owner_id: "owner", slug: "a", name: "A", created_at: "2026-10-09T00:00:00Z" }];
  source.tables.tool_call_receipts = [...receiptRows(5), ...receiptRows(3, "ws-b", null)];
  source.tables.embedding_documents = [{ id: "vector", vector: [0.1, 0.2], workspace_id: "ws-a" }];
  const first = await importSupabaseToSqlite(source, path);
  expect(first).toMatchObject({ status: "imported", receiptsVerified: 8, chainsVerified: 2 });
  expect(first.compatibility).toMatchObject({
    schemaVersion: 1,
    backendKind: "sqlite",
    resourceVersionCas: { presence: "absent", enforcement: "not-enforced" },
    schemaCapabilities: {}
  });
  expect(first.compatibility.evidence).toEqual(expect.arrayContaining([
    expect.objectContaining({ class: "sqlite-engine-integrity", state: "verified", scope: "verified-import" }),
    expect.objectContaining({ class: "sqlite-schema-compatibility", state: "verified", schemaVersion: SQLITE_SCHEMA_VERSION }),
    expect.objectContaining({ class: "sqlite-import-genesis", state: "verified", scope: "verified-import", manifestVersion: 1, manifestHash: expect.stringMatching(/^[a-f0-9]{64}$/) })
  ]));
  expect(first.compatibility.evidence.some((evidence) => evidence.class.startsWith("supabase-"))).toBe(false);
  expect(Object.keys(first.domains).sort()).toEqual(Object.keys(SUPABASE_IMPORT_DOMAINS).sort());
  expect(first.notCarriedOver).toContainEqual(expect.objectContaining({ name: "embedding_documents", archived: true }));
  expect(source.reads).toContain("tool_call_receipts:6");
  const store = new SqliteHubStore(createEmptyDataset(), path, { createIfMissing: false });
  const runtimeCompatibility = store.getSchemaCompatibility();
  expect(runtimeCompatibility.evidence).toEqual(expect.arrayContaining([
    expect.objectContaining({ class: "sqlite-engine-integrity", state: "unknown" }),
    expect.objectContaining({ class: "sqlite-import-genesis", state: "verified", scope: "runtime-import-base" })
  ]));
  const runtimeGenesis = runtimeCompatibility.evidence.find((evidence) => evidence.class === "sqlite-import-genesis");
  expect(runtimeGenesis?.manifestHash).toBe(first.compatibility.evidence.find((evidence) => evidence.class === "sqlite-import-genesis")?.manifestHash);
  const before = store.snapshot();
  expect(before.receipts.filter((row) => row.workspaceId === "ws-a").every((row) => row.projectId === "proj-a")).toBe(true);
  expect(before.receipts.filter((row) => row.workspaceId === "ws-b").every((row) => row.projectId === undefined)).toBe(true);
  store.appendReceipt(createReceipt({ workspaceId: "ws-a", projectId: "proj-a", actorId: "actor-ws-a", toolName: "after.import", riskLevel: "read", status: "executed", input: {} }));
  store.close();
  const reopened = new SqliteHubStore(createEmptyDataset(), path, { createIfMissing: false });
  expect(reopened.snapshot().receipts).toHaveLength(9); reopened.close();
  // A migration retry must not erase writes made after import; verify the immutable base.
  await expect(importSupabaseToSqlite(source, path)).resolves.toMatchObject({ status: "already-imported", receiptsVerified: 8 });
  const database = openSqliteDatabase(path);
  expect(database.prepare("SELECT count(*) AS n FROM store_events").get()).toEqual({ n: 1 });
  expect(() => database.exec("DELETE FROM store_import_rows")).toThrow(/immutable/);
  expect(() => database.prepare("INSERT INTO store_import_archive VALUES (?, ?, ?, ?)").run("extra", 0, "{}", "unused")).toThrow(/sealed/);
  database.close();
});
it("carries bench sidecars into the actual runtime and verifies their imported content", async () => {
  const source = new FrozenSource(); const path = destination();
  source.tables.bench_traces = [buildBenchTraceRow({ id: "00000000-0000-4000-8000-000000000901", at: "2026-10-09T00:00:00Z", workspaceId: "ws-a", projectId: "proj-a", decisionKind: "hints.skills", tuningVersion: "default", codeVersion: "fixture", inputsRef: {}, payload: { kind: "hints.skills", limit: 3, candidates: [] }, timingMs: 1 })];
  source.tables.bench_experiment_events = [buildBenchExperimentEventRow({ id: "00000000-0000-4000-8000-000000000902", at: "2026-10-09T00:00:00Z", completedAt: "2026-10-09T00:01:00Z", workspaceId: "ws-a", projectId: "proj-a", runId: "run", adapter: "codex", battery: "fixture", codeVersion: "fixture", tuningVersion: "default", runStatus: "completed", expectedArmCells: 1, scenarioId: "scenario", arm: "hub-candidate", scorerVersion: "fixture" })];
  const result = await importSupabaseToSqlite(source, path);
  expect(result.sidecars).toMatchObject({ "bench-trace": { count: 1 }, "bench-experiment": { count: 1 } });
  expect(result.notCarriedOver.some((entry) => entry.name.startsWith("bench_"))).toBe(false);
  const store = new SqliteHubStore(createEmptyDataset(), path);
  try {
    expect(await store.listBenchTraces({ workspaceId: "ws-a", projectId: "proj-a" })).toHaveLength(1);
    expect(await store.listBenchTraces({ workspaceId: "ws-b" })).toEqual([]);
    expect(await store.listBenchExperimentEvents({ workspaceId: "ws-a" })).toHaveLength(1);
  } finally { store.close(); }
  const database = openSqliteDatabase(path);
  database.exec("DROP TRIGGER store_sidecar_records_delete_guard; DELETE FROM store_sidecar_records WHERE kind='bench-trace'");
  database.close();
  expect(() => verifySupabaseSqliteImport(path)).toThrow(/sidecar.*parity/);
});
it("preserves both active reservations and finalized approval consumption through reopen", async () => {
  const source = new FrozenSource(); const path = destination();
  source.tables.tool_call_receipts = receiptRows(1);
  const receiptId = source.tables.tool_call_receipts[0]!.id;
  const approval = { id: "approval", workspace_id: "ws-a", project_id: "proj-a", actor_id: "actor-ws-a", tool_name: "import.fixture", reason: "fixture", risk: "read", status: "approved", requested_at: "2026-10-09T00:00:00Z", consumed_at: "2026-10-09T00:01:00Z", consumption_reservation_id: receiptId, consumed_receipt_id: receiptId, metadata: {} };
  source.tables.approval_requests = [approval, { ...approval, id: "reserved", consumed_receipt_id: null, consumption_reservation_id: "reservation-only" }];
  await importSupabaseToSqlite(source, path);
  const store = new SqliteHubStore(createEmptyDataset(), path, { createIfMissing: false });
  expect(store.snapshot().approvals).toEqual(expect.arrayContaining([expect.objectContaining({ id: "approval", consumedReceiptId: receiptId }), expect.objectContaining({ id: "reserved", consumptionReservationId: "reservation-only", consumedReceiptId: undefined })]));
  store.close();
});
it("refuses a broken or re-homed receipt without publishing a target", async () => {
  const source = new FrozenSource(); const path = destination(); source.tables.tool_call_receipts = receiptRows(2);
  source.tables.tool_call_receipts[0]!.workspace_id = "re-homed";
  await expect(importSupabaseToSqlite(source, path)).rejects.toThrow(/chain|hash/);
  expect(existsSync(path)).toBe(false); expect(readdirSync(join(path, ".."))).toEqual(["hub.sqlite.import-staging.sqlite"]);
});
it("refuses a missing domain and same-count source mutation", async () => {
  const source = new FrozenSource(); const path = destination(); delete source.tables.memories;
  await expect(importSupabaseToSqlite(source, path)).rejects.toThrow(/Required hub table memories/);
  source.tables.memories = [];
  source.tables.tool_call_receipts = receiptRows(1);
  const original = source.page.bind(source); let calls = 0;
  source.page = async (...args) => { const result = await original(...args); if (args[0].name === "tool_call_receipts" && ++calls > 1) result.rows[0]!.tool_name = "changed"; return result; };
  const refusal = importSupabaseToSqlite(source, path);
  await expect(refusal).rejects.toBeInstanceOf(SupabaseImportRefusalError);
  await expect(refusal).rejects.toMatchObject({
    publicMessage: expect.stringMatching(/pass=2 relation=tool_call_receipts; 1 rows; source changed between passes: content hash differs/)
  });
  expect(existsSync(path)).toBe(false);
});
it("carries checkpoint membership and detects archive corruption", async () => {
  const source = new FrozenSource(); const path = destination();
  const dataset = createEmptyDataset();
  const version = createResourceVersion({ dataset, workspaceId: "ws-a", actorId: "actor", resourceKind: "document", resourceName: "fixture", snapshot: {}, changeSummary: "fixture" }).version;
  dataset.resourceVersions.push(version);
  const checkpoint = createFeatureCheckpoint({ dataset, workspaceId: "ws-a", actorId: "actor", name: "fixture" }).checkpoint;
  source.tables.resource_versions = [{ id: version.id, workspace_id: version.workspaceId, scope: version.scope, resource_kind: version.resourceKind, resource_id: version.resourceId, resource_name: version.resourceName, version: version.version, operation: version.operation, status: version.status, content_hash: version.contentHash, snapshot: version.snapshot, created_at: version.createdAt }];
  source.tables.checkpoints = [{ id: checkpoint.id, workspace_id: checkpoint.workspaceId, scope: checkpoint.scope, name: checkpoint.name, status: checkpoint.status, checkpoint_hash: checkpoint.checkpointHash, created_at: checkpoint.createdAt }];
  source.tables.checkpoint_items = [{ id: "item", checkpoint_id: checkpoint.id, version_id: version.id }];
  await importSupabaseToSqlite(source, path);
  const store = new SqliteHubStore(createEmptyDataset(), path); expect(store.snapshot().checkpoints[0]!.versionIds).toEqual([version.id]); store.close();
  const database = openSqliteDatabase(path); database.exec("DROP TRIGGER store_import_archive_no_update; UPDATE store_import_archive SET payload_hash='bad' WHERE source_table='checkpoints'"); database.close();
  expect(() => verifySupabaseSqliteImport(path)).toThrow(/row hash/);
});

const legacyFixtures = [
  [undefinedReceipt, "receipt-undefined-fields-v1"],
  [unscopedAliasReceipt, "receipt-unscoped-session-alias-v1"],
  [scopedAliasReceipt, "receipt-scoped-session-alias-v1"]
] as const;
const discardedLegacyFields = [
  ["metadata", ["present"]],
  ["metadata", "present"],
  ["safe_summary", ["present"]],
  ["safe_summary", "present"],
  ["approval_id", ["present"]],
  ["metadata", null]
] as const;
it.each(discardedLegacyFields)("refuses a captured legacy %s value %j before frozen publication", async (field, value) => {
  const source = new FrozenSource(); const path = destination();
  source.tables.tool_call_receipts = [{ ...structuredClone(undefinedReceipt.row), [field]: value }];
  await expect(importSupabaseToSqlite(source, path)).rejects.toThrow(/hash|captured receipt/);
  expect(existsSync(path)).toBe(false);
});
it.each(discardedLegacyFields)("rechecks raw legacy %s value %j on offline verification and runtime open", async (field, value) => {
  const source = new FrozenSource(); const path = destination();
  source.tables.tool_call_receipts = [structuredClone(undefinedReceipt.row)];
  await importSupabaseToSqlite(source, path);
  const database = openSqliteDatabase(path);
  try {
    // Reseal the archive's ordinary integrity hashes to isolate the raw-field invariant:
    // the mapped genesis and the original signed receipt hash stay unchanged.
    const raw = { ...structuredClone(undefinedReceipt.row), [field]: value };
    const manifestRow = database.prepare("SELECT payload_json FROM store_import_manifest").get() as { payload_json: string };
    const manifest = JSON.parse(manifestRow.payload_json);
    manifest.tables.tool_call_receipts.hash = createHash("sha256").update(stableJson(raw)).update("\n").digest("hex");
    database.exec("DROP TRIGGER store_import_archive_no_update; DROP TRIGGER store_import_manifest_no_update");
    database.prepare("UPDATE store_import_archive SET payload_json=?, payload_hash=? WHERE source_table='tool_call_receipts'").run(stableJson(raw), sha256(raw));
    database.prepare("UPDATE store_import_manifest SET payload_json=?, payload_hash=?").run(stableJson(manifest), sha256(manifest));
  } finally { database.close(); }
  expect(() => verifySupabaseSqliteImport(path)).toThrow(/hash|captured receipt/);
  expect(() => new SqliteHubStore(createEmptyDataset(), path)).toThrow(/hash|captured receipt/);
});
it("indexes captured receipt lookup when reopening an older schema-6 import", async () => {
  const source = new FrozenSource(); const path = destination();
  source.tables.tool_call_receipts = [structuredClone(undefinedReceipt.row)];
  await importSupabaseToSqlite(source, path);
  const database = openSqliteDatabase(path);
  try {
    database.exec("DROP INDEX store_import_receipt_id_idx");
    const captured = capturedReceiptReader(database);
    expect(captured(String(undefinedReceipt.row.id))).toEqual(undefinedReceipt.row);
    const plan = database.prepare("EXPLAIN QUERY PLAN SELECT payload_json FROM store_import_archive WHERE source_table='tool_call_receipts' AND json_extract(payload_json, '$.id')=? LIMIT 2").all(undefinedReceipt.row.id) as { detail: string }[];
    // The archive primary key can only select the whole relation. ID checks must seek,
    // rather than scanning every receipt once per captured/genesis row.
    expect(plan.some((step) => step.detail.includes("store_import_receipt_id_idx"))).toBe(true);
  } finally { database.close(); }
  expect(verifySupabaseSqliteImport(path).receiptsVerified).toBe(1);
});
for (const [fixture, rule] of legacyFixtures) {
  it(`imports and replays the archive-derived ${rule} fixture without rewriting its hash`, async () => {
    expect(createHash("sha256").update(fixture.encodingText).digest("hex")).toBe(fixture.row.receipt_hash);
    const source = new FrozenSource(); const path = destination();
    source.tables.tool_call_receipts = [structuredClone(fixture.row)];
    source.tables.sessions = fixture.session ? [structuredClone(fixture.session)] : [];
    const result = await importSupabaseToSqlite(source, path);
    expect(result).toMatchObject({ receiptsVerified: 1, receiptCompatibility: { version: 1, nativeReceiptsVerified: 0, rules: { [rule]: 1 } } });
    const store = new SqliteHubStore(createEmptyDataset(), path);
    const [held] = store.snapshot().receipts;
    expect(held!.receiptHash).toBe(fixture.row.receipt_hash);
    store.appendReceipt(createReceipt({ workspaceId: held!.workspaceId, projectId: held!.projectId, actorId: held!.actorId, sessionId: held!.sessionId, toolName: "native.after.legacy", riskLevel: "read", status: "executed", input: {} }));
    store.close();
    expect(verifySupabaseSqliteImport(path)).toMatchObject({ receiptCompatibility: { rules: { [rule]: 1 } }, currentReceiptCompatibility: { nativeReceiptsVerified: 1, rules: { [rule]: 1 } }, currentReceiptsVerified: 2 });
  });
}
it.each(["content", "previous", "sequence", "binding", "title", "derivation", "modern"] as const)("refuses %s changes to a legacy alias receipt", async (change) => {
  const fixture = scopedAliasReceipt;
  const source = new FrozenSource(); const path = destination();
  const row: DbRecord = structuredClone(fixture.row);
  const session: DbRecord = structuredClone(fixture.session!);
  if (change === "content") row.input_hash = "changed";
  if (change === "previous") row.previous_receipt_hash = "changed";
  if (change === "sequence") row.sequence = 2;
  if (change === "sequence" || change === "previous") {
    const signed = JSON.parse(fixture.encodingText) as Record<string, unknown>;
    if (change === "sequence") signed.sequence = 2;
    else signed.previousReceiptHash = "changed";
    row.receipt_hash = createHash("sha256").update(stableJson(signed)).digest("hex");
  }
  if (change === "binding") session.agent_id = "another-actor";
  if (change === "title") session.title = "another-alias";
  if (change === "derivation") row.session_id = session.id = "00000000-0000-4000-8000-000000000999";
  if (change === "modern") {
    row.started_at = "2026-10-10T00:00:00+00:00";
    const text = fixture.encodingText.replace("2026-07-16T14:22:20.376Z", "2026-10-10T00:00:00.000Z");
    row.receipt_hash = createHash("sha256").update(text).digest("hex");
  }
  source.tables.tool_call_receipts = [row]; source.tables.sessions = [session];
  await expect(importSupabaseToSqlite(source, path)).rejects.toThrow(/hash|chain/);
  expect(existsSync(path)).toBe(false);
});
it("refuses the old undefined encoder at its cut-off even with a matching historical digest", async () => {
  const source = new FrozenSource(); const path = destination();
  const row: DbRecord = structuredClone(undefinedReceipt.row);
  row.started_at = "2026-06-20T05:34:37+00:00";
  row.receipt_hash = createHash("sha256").update(undefinedReceipt.encodingText.replace("2026-06-10T01:23:51.312Z", "2026-06-20T05:34:37.000Z")).digest("hex");
  source.tables.tool_call_receipts = [row];
  await expect(importSupabaseToSqlite(source, path)).rejects.toThrow(/hash/);
});

it("keeps the default empty metadata recovery separately counted for an alias digest", async () => {
  const source = new FrozenSource(); const path = destination();
  const signed = JSON.parse(scopedAliasReceipt.encodingText) as Record<string, unknown>;
  delete signed.metadata;
  const row = { ...structuredClone(scopedAliasReceipt.row), metadata: {}, receipt_hash: createHash("sha256").update(stableJson(signed)).digest("hex") };
  source.tables.tool_call_receipts = [row]; source.tables.sessions = [structuredClone(scopedAliasReceipt.session!)];
  expect(await importSupabaseToSqlite(source, path)).toMatchObject({ receiptCompatibility: { legacyReceiptsVerified: 1, rules: { "receipt-scoped-session-alias-v1": 1, "receipt-empty-metadata-default-v1": 1 } } });
});
it("refuses the unscoped alias encoder at its cut-off with an otherwise matching digest", async () => {
  const source = new FrozenSource(); const path = destination();
  const signed = JSON.parse(unscopedAliasReceipt.encodingText) as Record<string, unknown>;
  signed.startedAt = "2026-08-10T00:00:00.000Z";
  source.tables.tool_call_receipts = [{ ...structuredClone(unscopedAliasReceipt.row), started_at: "2026-08-10T00:00:00+00:00", receipt_hash: createHash("sha256").update(stableJson(signed)).digest("hex") }];
  source.tables.sessions = [structuredClone(unscopedAliasReceipt.session!)];
  await expect(importSupabaseToSqlite(source, path)).rejects.toThrow(/hash/);
});
it("does not grant import compatibility to an ordinary SQLite seed", () => {
  const seed = createEmptyDataset();
  seed.receipts = [SUPABASE_IMPORT_DOMAINS.receipts.map(structuredClone(undefinedReceipt.row))];
  expect(() => new SqliteHubStore(seed, destination())).toThrow(/hash/);
});

it("requires both historical encodings for an old undefined receipt with an unscoped alias", async () => {
  const source = new FrozenSource(); const path = destination();
  const alias = "native-fixture-session";
  const id = deterministicUuid(`session:${alias}`);
  const text = undefinedReceipt.encodingText.replace('"sessionId":undefined', `"sessionId":${JSON.stringify(alias)}`);
  source.tables.tool_call_receipts = [{ ...structuredClone(undefinedReceipt.row), session_id: id, receipt_hash: createHash("sha256").update(text).digest("hex") }];
  source.tables.sessions = [{ id, workspace_id: undefinedReceipt.row.workspace_id, project_id: null, agent_id: undefinedReceipt.row.actor_id, title: alias, state: {}, created_at: undefinedReceipt.row.started_at, updated_at: undefinedReceipt.row.started_at }];
  expect(await importSupabaseToSqlite(source, path)).toMatchObject({ receiptCompatibility: { legacyReceiptsVerified: 1, rules: { "receipt-undefined-fields-v1": 1, "receipt-unscoped-session-alias-v1": 1, "receipt-empty-metadata-default-v1": 1, "receipt-scoped-session-alias-v1": 0 } } });
});
