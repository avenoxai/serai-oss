import { scopedAliasReceipt, undefinedReceipt } from "./fixtures/import-legacy-receipts.js";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { createReceipt, hashReceipt, sha256, stableJson } from "../src/receipt.js";
import { SUPABASE_IMPORT_DOMAINS } from "../src/supabase/import-domains.js";
import type { DbRecord } from "../src/supabase/row-mappers.js";
import { importSupabaseToSqlite, SupabaseReadOnlyImportSource, verifySupabaseSqliteImport, type ImportCursor, type ImportTable, type ReadOnlyHubImportSource, type ImportIntegrityQuarantine } from "../src/store/supabase-sqlite-import.js";
import { SupabaseImportRefusalError } from "../src/store/supabase-import-refusal.js";
import { openSqliteDatabase } from "../src/store/sqlite-schema.js";
import { createEmptyDataset } from "../src/store/in-memory.js";
import { createFeatureCheckpoint, createResourceVersion } from "../src/versioning.js";
import { SqliteHubStore } from "../src/store/sqlite.js";
import { createHash } from "node:crypto";
import type { FeatureCheckpoint } from "../src/types.js";
import { verifyImportRuntimeLedgers } from "../src/store/supabase-import-ledgers.js";

const roots: string[] = [];
afterEach(() => { roots.splice(0).forEach((root) => rmSync(root, { recursive: true, force: true })); });
function destination() { const root = mkdtempSync(join(tmpdir(), "serai-live-import-")); roots.push(root); return join(root, "hub.sqlite"); }
class Source implements ReadOnlyHubImportSource {
  resumeIdentity = "synthetic-live-source";
  tables: Record<string, DbRecord[]> = Object.fromEntries([...new Set([...Object.values(SUPABASE_IMPORT_DOMAINS).map((domain) => domain.table), "checkpoint_items", "bench_traces", "bench_experiment_events", "audit_events", "extra_archive"])].map((name) => [name, []]));
  cuts = new Map<string, number>();
  pageReads = new Map<string, number>();
  onCut?: (table: string, read: number) => void;
  onPage?: (table: string, offset: number) => void;
  async inventory() { return Object.keys(this.tables).sort().map((name): ImportTable => ({ name, order: ["id"], keyset: true })); }
  async cutPoint(table: ImportTable) {
    const read = (this.cuts.get(table.name) ?? 0) + 1; this.cuts.set(table.name, read); this.onCut?.(table.name, read);
    const last = [...this.tables[table.name]!].sort((a, b) => String(a.id).localeCompare(String(b.id))).at(-1);
    return last ? [String(last.id)] : undefined;
  }
  async page(table: ImportTable, offset: number, limit: number, after?: ImportCursor, through?: ImportCursor) {
    this.pageReads.set(table.name, (this.pageReads.get(table.name) ?? 0) + 1); this.onPage?.(table.name, offset);
    const all = [...this.tables[table.name]!].sort((a, b) => String(a.id).localeCompare(String(b.id)));
    const bounded = all.filter((row) => !through || String(row.id) <= through[0]!);
    const remaining = after ? bounded.filter((row) => String(row.id) > after[0]!) : bounded.slice(offset);
    const rows = structuredClone(remaining.slice(0, Math.min(2, limit)));
    return { rows, hasMore: rows.length < remaining.length, count: all.length };
  }
}
function enrollment() {
  return { id: "enrollment", agent_id: "agent", provisional_workspace_id: null, token_hash: sha256("fixture-token"), token_preview: "fixture", status: "claimed", claim_expires_at: "2026-10-09T00:00:00Z", claimed_by: "owner", claimed_workspace_id: "ws", created_at: "2026-10-09T00:00:00Z", last_used_at: "2026-10-09T00:00:00Z", metadata: {} };
}
function heartbeat() { return { id: "heartbeat", workspace_id: "ws", project_id: "project", actor_id: "agent", surface: "codex", status: "online", observed_at: "2026-10-09T00:00:00Z", connection_contract: {}, metadata: {} }; }
function appendReceipt(source: Source) {
  const list = source.tables.tool_call_receipts!;
  const receipt = createReceipt({ id: `receipt-${String(list.length + 1).padStart(5, "0")}`, workspaceId: "ws", projectId: "project", actorId: "agent", toolName: "synthetic.read", riskLevel: "read", status: "executed", input: { n: list.length } });
  receipt.startedAt = "2026-10-09T00:00:00.000Z"; receipt.sequence = list.length + 1; receipt.previousReceiptHash = list.at(-1)?.receipt_hash as string | undefined;
  const { receiptHash: _old, ...hashable } = receipt; receipt.receiptHash = hashReceipt(hashable);
  list.push({ id: receipt.id, workspace_id: receipt.workspaceId, project_id: receipt.projectId, actor_id: receipt.actorId, tool_name: receipt.toolName, risk: receipt.riskLevel, input_hash: receipt.inputHash, request_hash: receipt.requestHash, status: receipt.status, sequence: receipt.sequence, previous_receipt_hash: receipt.previousReceiptHash ?? null, receipt_hash: receipt.receiptHash, started_at: receipt.startedAt, metadata: {} });
}

it("leaves the default frozen-source check strict when timestamps keep changing", async () => {
  const source = new Source(); const path = destination(); source.tables.agent_enrollments = [enrollment()];
  source.onPage = (table) => { if (table === "agent_enrollments") source.tables[table]![0]!.last_used_at = String(source.pageReads.get(table)); };
  const refusal = importSupabaseToSqlite(source, path);
  await expect(refusal).rejects.toBeInstanceOf(SupabaseImportRefusalError);
  await expect(refusal).rejects.toMatchObject({
    publicMessage: expect.stringMatching(/pass=2 relation=agent_enrollments; 1 rows; source changed between passes: content hash differs/)
  });
  expect(existsSync(path)).toBe(false);
});

it("finishes perpetually appended receipts at a bounded cut and verifies their original chain", async () => {
  const source = new Source(); const path = destination(); appendReceipt(source);
  source.onCut = (table) => { if (table === "tool_call_receipts") appendReceipt(source); };
  source.onPage = (table) => { if (table === "tool_call_receipts") appendReceipt(source); };
  const result = await importSupabaseToSqlite(source, path, { liveSource: true });
  expect(result).toMatchObject({ status: "imported", receiptsVerified: 2, chainsVerified: 1, capture: { mode: "live-source", relations: { tool_call_receipts: { stability: "append-only", reads: 2, cutPoint: { cursor: ["receipt-00002"], rows: 2 }, accepted: { columns: [], laterRowsExcluded: 2 } } } } });
  expect(source.tables.tool_call_receipts!.length).toBeGreaterThan(result.receiptsVerified);
  expect(source.cuts.get("extra_archive")).toBe(2);
  expect(verifySupabaseSqliteImport(path).capture).toEqual(result.capture);
  // A rerun verifies the recorded cut, preserving publication despite newer source tails.
  const reads = source.cuts.get("tool_call_receipts");
  await expect(importSupabaseToSqlite(source, path, { liveSource: true })).resolves.toMatchObject({ status: "already-imported", receiptsVerified: 2 });
  expect(source.cuts.get("tool_call_receipts")).toBe(reads);
});

it("accepts only the two documented operational timestamps behind the second flag", async () => {
  const source = new Source(); source.tables.agent_enrollments = [enrollment()]; source.tables.agent_heartbeats = [heartbeat()];
  source.onCut = (table, read) => {
    if (table === "agent_enrollments") source.tables[table]![0]!.last_used_at = `2026-10-09T00:00:0${read}Z`;
    if (table === "agent_heartbeats") source.tables[table]![0]!.observed_at = `2026-10-09T00:00:0${read}Z`;
  };
  const result = await importSupabaseToSqlite(source, destination(), { liveSource: true, acceptOperationalChurn: true });
  expect(result.capture?.relations.agent_enrollments).toMatchObject({ stability: "operational-columns", reads: 2, accepted: { columns: ["last_used_at"], changedRows: 1 }, cutPoint: { rows: 1 } });
  expect(result.capture?.relations.agent_heartbeats).toMatchObject({ stability: "operational-columns", accepted: { columns: ["observed_at"], changedRows: 1 } });
});

it.each(["hook_events", "run_events", "skill_forge_observation_deliveries"])("takes a fixed cut of perpetually appended %s journal rows", async (relation) => {
  const source = new Source();
  source.tables[relation] ??= [];
  const append = () => {
    const n = source.tables[relation]!.length + 1;
    source.tables[relation]!.push({ id: `event-${String(n).padStart(5, "0")}`, workspace_id: "ws", project_id: "project", actor_id: "agent", surface: "codex", event_name: "PreToolUse", decision: "record", reason: "synthetic event", run_id: "run", sequence: n, event_type: "progress", created_at: "2026-10-09T00:00:00Z", metadata: {} });
  };
  append(); source.onCut = (table) => { if (table === relation) append(); }; source.onPage = (table) => { if (table === relation) append(); };
  const result = await importSupabaseToSqlite(source, destination(), { liveSource: true });
  expect(result.tables[relation]).toMatchObject({ count: 2 });
  expect(result.capture?.relations[relation]).toMatchObject({ stability: "append-only", reads: 2, cutPoint: { keyColumns: ["id"], cursor: ["event-00002"] }, accepted: { laterRowsExcluded: 2 } });
});

it.each(["rewrite", "delete", "rehome"])("refuses immutable observation delivery %s even with operational tolerance", async (mode) => {
  const source = new Source(); const path = destination();
  source.tables.skill_forge_observation_deliveries = [{ id: "delivery", workspace_id: "ws", delivery_payload: { contribution: 1 } }];
  source.onCut = (table, read) => {
    if (table !== "skill_forge_observation_deliveries" || read !== 2) return;
    if (mode === "delete") source.tables[table] = [];
    else source.tables[table]![0]![mode === "rehome" ? "workspace_id" : "delivery_payload"] = mode === "rehome" ? "other" : { contribution: 2 };
  };
  await expect(importSupabaseToSqlite(source, path, { liveSource: true, acceptOperationalChurn: true })).rejects.toThrow(/skill_forge_observation_deliveries changed an earlier append-only row/);
  expect(existsSync(path)).toBe(false);
});

it("compares UUID-style append insertions by key even when they sort before retained rows", async () => {
  const source = new Source();
  source.tables.hook_events = [{ id: "z", workspace_id: "ws", actor_id: "actor", event_name: "PreToolUse", decision: "record", reason: "fixture", created_at: "2026-10-09T00:00:00Z" }];
  source.onCut = (table, read) => { if (table === "hook_events" && read === 2) source.tables[table]!.push({ ...source.tables[table]![0], id: "a" }); };
  const result = await importSupabaseToSqlite(source, destination(), { liveSource: true });
  expect(result.capture?.relations.hook_events).toMatchObject({ stability: "append-only", cutPoint: { rows: 1, cursor: ["z"] }, accepted: { laterRowsExcluded: 1 } });
});

it("reports the exact unstable relation and column and retains unpublished staging", async () => {
  const source = new Source(); const path = destination(); source.tables.agent_enrollments = [enrollment()];
  source.onCut = (table, read) => { if (table === "agent_enrollments") source.tables[table]![0]!.last_used_at = String(read); };
  await expect(importSupabaseToSqlite(source, path, { liveSource: true, maxRelationReads: 3 })).rejects.toThrow(/agent_enrollments did not settle after 3 reads.*last_used_at/);
  expect(source.cuts.get("agent_enrollments")).toBe(3); expect(existsSync(path)).toBe(false); expect(existsSync(`${path}.import-staging.sqlite`)).toBe(true);
});

it.each(["token_hash", "status", "claimed_workspace_id", "metadata"])("does not exempt a conflicting %s update even with operational tolerance", async (column) => {
  const source = new Source(); const path = destination(); source.tables.agent_enrollments = [enrollment()];
  source.onCut = (table, read) => { if (table === "agent_enrollments") source.tables[table]![0]![column] = column === "metadata" ? { n: read } : `${column}-${read}`; };
  await expect(importSupabaseToSqlite(source, path, { liveSource: true, acceptOperationalChurn: true, maxRelationReads: 3 })).rejects.toThrow(new RegExp(`agent_enrollments did not settle after 3 reads.*${column}`));
  expect(existsSync(path)).toBe(false);
});

it("retries a mutable relation that changes once and then obtains two matching reads", async () => {
  const source = new Source(); source.tables.extra_archive = [{ id: "a", payload: "initial" }];
  source.onCut = (table, read) => { if (table === "extra_archive" && read === 2) source.tables[table]![0]!.payload = "settled"; };
  const result = await importSupabaseToSqlite(source, destination(), { liveSource: true });
  expect(result.capture?.relations.extra_archive).toMatchObject({ reads: 3, stability: "exact", accepted: { changedRows: 0 } });
});

it.each(["rewrite", "delete"])("refuses an earlier receipt %s even when its later tail grows", async (mode) => {
  const source = new Source(); const path = destination(); appendReceipt(source);
  source.onCut = (table, read) => {
    if (table !== "tool_call_receipts" || read !== 2) return;
    if (mode === "rewrite") source.tables[table]![0]!.status = "failed";
    else source.tables[table] = [];
  };
  await expect(importSupabaseToSqlite(source, path, { liveSource: true, acceptOperationalChurn: true })).rejects.toThrow(/tool_call_receipts changed an earlier append-only row/);
  expect(existsSync(path)).toBe(false);
});

it("rejects a stable but broken receipt digest before publication", async () => {
  const source = new Source(); const path = destination(); appendReceipt(source); source.tables.tool_call_receipts![0]!.receipt_hash = "broken";
  await expect(importSupabaseToSqlite(source, path, { liveSource: true })).rejects.toThrow(/chain\/hash verification/);
  expect(existsSync(path)).toBe(false);
});

it("reuses a complete strict pass-1 capture when resuming into live mode", async () => {
  const source = new Source(); const path = destination(); source.tables.agent_enrollments = [enrollment()]; source.tables.extra_archive = [{ id: "a", payload: "quiet" }];
  let heartbeatTick = 0;
  source.onPage = (table) => { if (table === "agent_enrollments") source.tables[table]![0]!.last_used_at = String(++heartbeatTick); };
  const refusal = importSupabaseToSqlite(source, path);
  await expect(refusal).rejects.toBeInstanceOf(SupabaseImportRefusalError);
  await expect(refusal).rejects.toMatchObject({
    publicMessage: expect.stringMatching(/pass=2 relation=agent_enrollments; 1 rows; source changed between passes: content hash differs/)
  });
  source.pageReads.clear();
  const result = await importSupabaseToSqlite(source, path, { liveSource: true, acceptOperationalChurn: true });
  expect(result.capture?.relations.extra_archive).toMatchObject({ reads: 1, reusedPass1: true });
  expect(source.pageReads.get("extra_archive")).toBe(1);
  expect(result.capture?.relations.agent_enrollments).toMatchObject({ reads: 1, reusedPass1: true, accepted: { columns: ["last_used_at"] } });
});

it("catches up an old WORM pass-1 capture on resume and checks the refreshed cut", async () => {
  const source = new Source(); const path = destination(); appendReceipt(source);
  await expect(importSupabaseToSqlite(source, path, { onProgress: (line) => { if (line === "phase=inventory pass=2") throw new Error("synthetic interruption"); } })).rejects.toThrow("synthetic interruption");
  appendReceipt(source);
  const result = await importSupabaseToSqlite(source, path, { liveSource: true });
  expect(result).toMatchObject({ receiptsVerified: 2, capture: { relations: { tool_call_receipts: { reads: 2, cutPoint: { rows: 2 } } } } });
});

it("blocks changed earlier WORM history across a resume", async () => {
  const source = new Source(); const path = destination(); appendReceipt(source);
  await expect(importSupabaseToSqlite(source, path, { onProgress: (line) => { if (line === "phase=inventory pass=2") throw new Error("synthetic interruption"); } })).rejects.toThrow("synthetic interruption");
  source.tables.tool_call_receipts![0]!.status = "failed";
  await expect(importSupabaseToSqlite(source, path, { liveSource: true })).rejects.toThrow(/earlier append-only row/); expect(existsSync(path)).toBe(false);
});

it("refuses archive corruption and changed live policy on resume", async () => {
  const source = new Source(); const path = destination(); source.tables.extra_archive = [{ id: "a", payload: "original" }];
  await expect(importSupabaseToSqlite(source, path, { liveSource: true, onProgress: (line) => { if (line === "mode=live-source relation=extra_archive settled stability=exact") throw new Error("synthetic interruption"); } })).rejects.toThrow("synthetic interruption");
  await expect(importSupabaseToSqlite(source, path, { liveSource: true, acceptOperationalChurn: true })).rejects.toThrow(/capture policy changed/);
  const db = openSqliteDatabase(`${path}.import-staging.sqlite`); db.exec("DROP TRIGGER store_import_archive_no_update; UPDATE store_import_archive SET payload_hash='corrupt' WHERE source_table='extra_archive'"); db.close();
  await expect(importSupabaseToSqlite(source, path, { liveSource: true })).rejects.toThrow(/row hash/); expect(existsSync(path)).toBe(false);
});

it("resumes a sealed live manifest without repeating source reads", async () => {
  const source = new Source(); const path = destination(); appendReceipt(source);
  await expect(importSupabaseToSqlite(source, path, { liveSource: true, onProgress: (line) => { if (line === "phase=verify-local receipt-chains=required") throw new Error("synthetic interruption"); } })).rejects.toThrow("synthetic interruption");
  source.cutPoint = async () => { throw new Error("sealed cuts need no recapture"); };
  await expect(importSupabaseToSqlite(source, path, { liveSource: true })).resolves.toMatchObject({ status: "imported", receiptsVerified: 1 });
});

it("blocks inventory drift and lost cut keys", async () => {
  const source = new Source(); const path = destination(); const inventory = source.inventory.bind(source); let n = 0;
  source.inventory = async () => { const tables = await inventory(); return ++n === 1 ? tables : [...tables, { name: "new_table", order: ["id"] }]; };
  await expect(importSupabaseToSqlite(source, path, { liveSource: true })).rejects.toThrow(/inventory changed during live capture/); expect(existsSync(path)).toBe(false);
  const lost = new Source(); lost.tables.extra_archive = [{ id: "a" }]; lost.onPage = (table) => { if (table === "extra_archive") lost.tables[table] = []; };
  lost.onCut = (table) => { if (table === "extra_archive") lost.tables[table] = [{ id: "a" }]; };
  await expect(importSupabaseToSqlite(lost, destination(), { liveSource: true })).rejects.toThrow(/extra_archive lost its cut point/);
});

it("retries a mutable cut deletion and requires two complete reads after it settles", async () => {
  const source = new Source(); source.tables.extra_archive = [{ id: "a" }];
  source.onPage = (table) => { if (table === "extra_archive") source.tables[table] = []; };
  const result = await importSupabaseToSqlite(source, destination(), { liveSource: true, maxRelationReads: 3 });
  expect(result.capture?.relations.extra_archive).toMatchObject({ reads: 3, stability: "exact", cutPoint: { rows: 0 } });
});

it("verifies native resource and checkpoint hashes and blocks a bad version digest", async () => {
  const dataset = createEmptyDataset(); const source = new Source();
  const version = createResourceVersion({ dataset, workspaceId: "ws", actorId: "actor", resourceKind: "memory", resourceName: "Fixture", changeSummary: "Fixture", snapshot: { value: "one" } }).version;
  dataset.resourceVersions.push(version);
  const checkpoint = createFeatureCheckpoint({ dataset, workspaceId: "ws", actorId: "actor", name: "Fixture cut" }).checkpoint;
  source.tables.resource_versions = [{ id: version.id, workspace_id: version.workspaceId, scope: "global", resource_kind: version.resourceKind, resource_id: version.resourceId, resource_name: version.resourceName, version: version.version, operation: version.operation, status: version.status, content_hash: version.contentHash, snapshot: version.snapshot, created_at: version.createdAt }];
  source.tables.checkpoints = [{ id: checkpoint.id, workspace_id: checkpoint.workspaceId, scope: "global", name: checkpoint.name, status: checkpoint.status, checkpoint_hash: checkpoint.checkpointHash, created_at: checkpoint.createdAt }];
  source.tables.checkpoint_items = [{ id: "member", checkpoint_id: checkpoint.id, version_id: version.id }];
  const result = await importSupabaseToSqlite(source, destination(), { liveSource: true });
  expect(result.ledgerEvidence).toMatchObject({ resourceVersionsVerified: 1, resourceVersionChainsVerified: 1, checkpointsVerified: 1 });
  const missingDependency = new Source(); missingDependency.tables = structuredClone(source.tables); missingDependency.tables.resource_versions = [];
  const retryPath = destination();
  await expect(importSupabaseToSqlite(missingDependency, retryPath, { liveSource: true })).rejects.toThrow(/checkpoint_items references an absent/);
  const db = openSqliteDatabase(`${retryPath}.import-staging.sqlite`);
  expect(db.prepare("SELECT count(*) AS n FROM store_import_manifest").get()).toEqual({ n: 0 }); db.close();
  missingDependency.tables.resource_versions = structuredClone(source.tables.resource_versions!);
  await expect(importSupabaseToSqlite(missingDependency, retryPath, { liveSource: true })).resolves.toMatchObject({ status: "imported", ledgerEvidence: { checkpointsVerified: 1 } });
  source.tables.resource_versions[0]!.content_hash = "forged";
  const path = destination(); await expect(importSupabaseToSqlite(source, path, { liveSource: true })).rejects.toThrow(/resource_versions failed content hash\/chain/); expect(existsSync(path)).toBe(false);
});

function scopedCheckpointChain(order: "root-first" | "leaf-first", valid = false): FeatureCheckpoint[] {
  let previousCheckpointHash: string | undefined;
  const chain = [valid ? undefined : "project-p", undefined, "project-p"].map((projectId, index): FeatureCheckpoint => {
    const name = `Scope checkpoint ${index}`;
    const checkpoint: FeatureCheckpoint = {
      id: `scope-${order === "root-first" ? index : 2 - index}`, workspaceId: "ws", projectId,
      scope: projectId ? "project" : "global", name, status: "sealed", resourceKinds: [], versionIds: [], sourceReceiptIds: [],
      previousCheckpointHash, checkpointHash: sha256({ name, versionIds: [], contentHashes: [], previousCheckpointHash }),
      createdAt: "2026-10-09T00:00:00Z"
    };
    previousCheckpointHash = checkpoint.checkpointHash;
    return checkpoint;
  });
  return order === "root-first" ? chain : chain.reverse();
}

it.each(["root-first", "leaf-first"] as const)("rejects project-to-global checkpoint ancestry in %s ledger order", (order) => {
  const checkpoints = scopedCheckpointChain(order);
  expect(() => verifyImportRuntimeLedgers({ resourceVersions: [], checkpoints })).toThrow(/checkpoints failed predecessor chain/);
});

it.each(["root-first", "leaf-first"] as const)("accepts global-to-project checkpoint ancestry in %s ledger order", (order) => {
  const checkpoints = scopedCheckpointChain(order, true);
  expect(verifyImportRuntimeLedgers({ resourceVersions: [], checkpoints })).toMatchObject({ checkpointsVerified: 3 });
});

const checkpointScopeImportCases = [
  { liveSource: false, order: "root-first" }, { liveSource: false, order: "leaf-first" },
  { liveSource: true, order: "root-first" }, { liveSource: true, order: "leaf-first" }
] as const;

it.each(checkpointScopeImportCases)("refuses checkpoint scope traversal before sealing (live=$liveSource, $order)", async ({ liveSource, order }) => {
  const source = new Source(); const path = destination(); const checkpoints = scopedCheckpointChain(order);
  source.tables.checkpoints = checkpoints.map((row) => ({
    id: row.id, workspace_id: row.workspaceId, project_id: row.projectId ?? null, scope: row.scope,
    name: row.name, status: row.status, checkpoint_hash: row.checkpointHash,
    previous_checkpoint_hash: row.previousCheckpointHash ?? null, created_at: row.createdAt
  }));
  await expect(importSupabaseToSqlite(source, path, { liveSource })).rejects.toThrow(/checkpoints failed predecessor chain/);
  expect(existsSync(path)).toBe(false);
  const db = openSqliteDatabase(`${path}.import-staging.sqlite`);
  try { expect(db.prepare("SELECT count(*) AS n FROM store_import_manifest").get()).toEqual({ n: 0 }); } finally { db.close(); }
});

it.each(checkpointScopeImportCases)("checks each replayed checkpoint scope edge (live=$liveSource, $order)", async ({ liveSource, order }) => {
  for (const valid of [false, true]) {
    const path = destination(); await importSupabaseToSqlite(new Source(), path, { liveSource });
    const checkpoints = scopedCheckpointChain(order, valid);
    const db = openSqliteDatabase(path);
    try {
      // Correct canonical event hashes ensure refusal comes from native scope
      // validation, rather than transport corruption or missing predecessors.
      for (const checkpoint of checkpoints) {
        const event = { type: "checkpoint", record: checkpoint };
        db.prepare("INSERT INTO store_events(transaction_id, transaction_sequence, event_type, entity_id, payload_json, payload_hash, created_at) VALUES (?, 0, 'checkpoint', ?, ?, ?, ?)")
          .run(`fixture-${checkpoint.id}`, checkpoint.id, JSON.stringify(event), sha256(event), checkpoint.createdAt);
      }
    } finally { db.close(); }
    const replayed = new SqliteHubStore(createEmptyDataset(), path, { createIfMissing: false });
    try { expect(replayed.snapshot().checkpoints.map((row) => row.id)).toEqual(checkpoints.map((row) => row.id)); } finally { replayed.close(); }
    if (valid) expect(verifySupabaseSqliteImport(path)).toMatchObject({ status: "verified", postImportEvents: 3 });
    else expect(() => verifySupabaseSqliteImport(path)).toThrow(/checkpoints failed predecessor chain/);
  }
});

it("refuses a legacy audit chain without a native digest codec and checks its links", async () => {
  const source = new Source(); const first = sha256("first"); const second = sha256("second");
  source.tables.audit_events = [{ id: "a", workspace_id: "ws", event_hash: first, previous_hash: null, payload: {} }, { id: "b", workspace_id: "ws", event_hash: second, previous_hash: first, payload: {} }];
  const path = destination();
  await expect(importSupabaseToSqlite(source, path, { liveSource: true })).rejects.toThrow(/audit_events has no native payload digest codec/);
  expect(existsSync(path)).toBe(false);
  source.tables.audit_events[1]!.previous_hash = sha256("absent");
  await expect(importSupabaseToSqlite(source, destination(), { liveSource: true })).rejects.toThrow(/audit_events failed predecessor chain/);
});

it("names the relation when a non-unique offset view repeats a pagination key", async () => {
  const source = new Source(); source.tables.extra_archive = [{ id: "a" }, { id: "b" }, { id: "b" }, { id: "c" }];
  const inventory = source.inventory.bind(source);
  source.inventory = async () => (await inventory()).map((table) => table.name === "extra_archive" ? { name: table.name, order: table.order } : table);
  await expect(importSupabaseToSqlite(source, destination(), { liveSource: true })).rejects.toThrow(/extra_archive returned a duplicate pagination key/);
});

it.each([{ acceptOperationalChurn: true }, { maxRelationReads: 3 }, { liveSource: true, maxRelationReads: 1 }, { liveSource: true, maxRelationReads: 11 }])("rejects invalid opt-ins before source IO (%j)", async (options) => {
  const source = new Source(); source.inventory = async () => { throw new Error("unexpected source IO"); };
  await expect(importSupabaseToSqlite(source, destination(), options)).rejects.toThrow(/require live-source|integer from 2 to 10/);
});

it.each([false, true])("bounds real GET pages by scalar/composite source cuts (composite=%s)", async (composite) => {
  const calls: URL[] = [];
  const request: typeof fetch = async (input, init) => { expect(init?.method).toBe("GET"); expect(init?.redirect).toBe("error"); const url = new URL(String(input)); calls.push(url); return Response.json([{ a: "value,with(space)", b: 7 }]); };
  const reader = new SupabaseReadOnlyImportSource("http://127.0.0.1:1", ["sk", "FAKE_TEST_TOKEN_xxxx"].join("-"), request);
  const table: ImportTable = { name: "fixture", order: composite ? ["a", "b"] : ["b"], keyset: true };
  const cut = await reader.cutPoint(table); await reader.page(table, 1, 1, composite ? ["a", 1] : [1], cut);
  expect(calls[0]!.searchParams.get("order")).toBe(composite ? "a.desc,b.desc" : "b.desc");
  expect(calls[0]!.searchParams.get("limit")).toBe("1");
  expect(calls[1]!.searchParams.get("and")).toBe(composite ? '(or(a.lt."value,with(space)",and(a.eq."value,with(space)",b.lte.7)))' : "(b.lte.7)");
  expect(calls[1]!.searchParams.get(composite ? "or" : "b")).toBe(composite ? "(a.gt.a,and(a.eq.a,b.gt.1))" : "gt.1");
});

function quarantineFixture() {
  const source = new Source(); const dataset = createEmptyDataset();
  const first = createResourceVersion({ dataset, workspaceId: "ws", actorId: "actor", resourceKind: "memory", resourceId: "bad-resource", resourceName: "Fixture", snapshot: { value: "original" }, changeSummary: "Fixture" }).version;
  first.snapshot.value = "post-hash-mutation"; dataset.resourceVersions.push(first);
  const second = createResourceVersion({ dataset, workspaceId: "ws", actorId: "actor", resourceKind: "memory", resourceId: "bad-resource", resourceName: "Fixture", snapshot: { value: "later valid content" }, changeSummary: "Fixture" }).version;
  dataset.resourceVersions.push(second);
  const good = createResourceVersion({ dataset, workspaceId: "ws", actorId: "actor", resourceKind: "memory", resourceId: "good-resource", resourceName: "Good", snapshot: {}, changeSummary: "Fixture" }).version;
  dataset.resourceVersions.push(good);
  source.tables.resource_versions = dataset.resourceVersions.map((v) => ({ id: v.id, workspace_id: v.workspaceId, scope: v.scope, resource_kind: v.resourceKind, resource_id: v.resourceId, resource_name: v.resourceName, version: v.version, operation: v.operation, status: v.status, content_hash: v.contentHash, parent_version_id: v.parentVersionId ?? null, previous_content_hash: v.previousContentHash ?? null, snapshot: v.snapshot, created_at: v.createdAt }));
  const checkpoint = createFeatureCheckpoint({ dataset, workspaceId: "ws", actorId: "actor", name: "Contaminated" }).checkpoint;
  dataset.checkpoints.push(checkpoint);
  const child = createFeatureCheckpoint({ dataset, workspaceId: "ws", actorId: "actor", name: "Depends on excluded checkpoint" }).checkpoint;
  source.tables.checkpoints = [checkpoint, child].map((v) => ({ id: v.id, workspace_id: v.workspaceId, scope: v.scope, name: v.name, status: v.status, checkpoint_hash: v.checkpointHash, previous_checkpoint_hash: v.previousCheckpointHash ?? null, created_at: v.createdAt }));
  source.tables.checkpoint_items = [{ id: "item-parent", checkpoint_id: checkpoint.id, version_id: second.id }, { id: "item-child", checkpoint_id: child.id, version_id: good.id }];
  const raw = source.tables.resource_versions.find((v) => v.id === first.id)!;
  const integrityQuarantine: ImportIntegrityQuarantine = { version: 1, sourceIdentity: source.resumeIdentity, attestedBy: "fixture operator", reason: "Reviewed historical snapshot mutation; preserve raw history and withhold its lineage.", resourceVersions: [{ id: first.id, version: first.version, rawRowHash: sha256(raw), storedContentHash: first.contentHash, computedContentHash: sha256({ resourceKind: first.resourceKind, resourceId: first.resourceId, resourceName: first.resourceName, snapshot: first.snapshot }) }] };
  return { source, integrityQuarantine, first, second, good, checkpoint, child };
}

it.each([false, true])("defaults to refusal and reports the first divergent row id, position and hashes (live=%s)", async (liveSource) => {
  const { source, first, integrityQuarantine } = quarantineFixture(); const path = destination();
  const options = liveSource ? { liveSource: true } : undefined;
  await expect(importSupabaseToSqlite(source, path, options)).rejects.toThrow(`id=${first.id} version=1`);
  await expect(importSupabaseToSqlite(source, path, options)).rejects.toThrow(integrityQuarantine.resourceVersions[0]!.computedContentHash);
  expect(existsSync(path)).toBe(false);
  const db = openSqliteDatabase(`${path}.import-staging.sqlite`);
  try { expect(db.prepare("SELECT count(*) AS n FROM store_import_manifest").get()).toEqual({ n: 0 }); } finally { db.close(); }
});

it("refuses a frozen resource version with a missing predecessor", async () => {
  const { source, good } = quarantineFixture(); const path = destination();
  source.tables.resource_versions = [source.tables.resource_versions!.find((row) => row.id === good.id)!];
  source.tables.resource_versions[0]!.parent_version_id = "missing";
  source.tables.checkpoints = []; source.tables.checkpoint_items = [];
  await expect(importSupabaseToSqlite(source, path)).rejects.toThrow(/resource_versions.*predecessor mismatch/);
  expect(existsSync(path)).toBe(false);
});

it.each(["content", "predecessor"])("refuses frozen checkpoint %s damage before sealing", async (damage) => {
  const source = new Source(); const path = destination(); const name = "Frozen checkpoint";
  const previous = damage === "predecessor" ? sha256("missing checkpoint") : undefined;
  source.tables.checkpoints = [{ id: "frozen-checkpoint", workspace_id: "ws", scope: "global", name, status: "sealed", checkpoint_hash: damage === "content" ? sha256("wrong content") : sha256({ name, versionIds: [], contentHashes: [], previousCheckpointHash: previous }), previous_checkpoint_hash: previous ?? null, created_at: "2026-10-09T00:00:00Z" }];
  await expect(importSupabaseToSqlite(source, path)).rejects.toThrow(/checkpoints failed/);
  expect(existsSync(path)).toBe(false);
  const db = openSqliteDatabase(`${path}.import-staging.sqlite`);
  try { expect(db.prepare("SELECT count(*) AS n FROM store_import_manifest").get()).toEqual({ n: 0 }); } finally { db.close(); }
});

it.each(["resourceVersions", "checkpoints"] as const)("verifies native %s integrity in previously sealed frozen manifests", async (domain) => {
  const { source: damagedSource, first } = quarantineFixture(); const path = destination();
  await importSupabaseToSqlite(new Source(), path);
  const table = SUPABASE_IMPORT_DOMAINS[domain].table;
  const raw = domain === "resourceVersions" ? damagedSource.tables.resource_versions!.find((row) => row.id === first.id)!
    : { id: "frozen-checkpoint", workspace_id: "ws", scope: "global", name: "Frozen damaged root", status: "sealed", checkpoint_hash: sha256("wrong content"), created_at: "2026-10-09T00:00:00Z" };
  const mapped = SUPABASE_IMPORT_DOMAINS[domain].map(raw);
  const db = openSqliteDatabase(path);
  try {
    // Reproduce a file sealed by the old frozen importer: transport and domain
    // parity are correct, but the persisted native content hash is invalid.
    const manifest = JSON.parse((db.prepare("SELECT payload_json FROM store_import_manifest").get() as { payload_json: string }).payload_json);
    db.exec("DROP TRIGGER store_import_archive_sealed; DROP TRIGGER store_import_rows_sealed; DROP TRIGGER store_import_manifest_no_update");
    db.prepare("INSERT INTO store_import_archive VALUES (?, 0, ?, ?)").run(table, stableJson(raw), sha256(raw));
    db.prepare("INSERT INTO store_import_rows VALUES (?, 0, ?, ?)").run(domain, stableJson(mapped), sha256(mapped));
    manifest.tables[table] = { count: 1, hash: createHash("sha256").update(stableJson(raw)).update("\n").digest("hex") };
    manifest.domains[domain] = { count: 1, hash: createHash("sha256").update(sha256(mapped)).update("\n").digest("hex") };
    db.prepare("UPDATE store_import_manifest SET payload_json=?, payload_hash=?").run(stableJson(manifest), sha256(manifest));
  } finally { db.close(); }
  expect(() => verifySupabaseSqliteImport(path)).toThrow(domain === "resourceVersions" ? /resource_versions failed content hash/ : /checkpoints failed content hash/);
});

it("archives attested bad versions but withholds the entire lineage and dependent checkpoint closure", async () => {
  const { source, integrityQuarantine, first, second, good, checkpoint, child } = quarantineFixture(); const path = destination();
  const result = await importSupabaseToSqlite(source, path, { liveSource: true, integrityQuarantine });
  expect(result).toMatchObject({ status: "imported", verificationStatus: "verified-with-quarantine", ledgerEvidence: { resourceVersionsVerified: 1, checkpointsVerified: 0 }, integrityQuarantine: { attestation: integrityQuarantine, resourceVersionIds: [first.id, second.id].sort(), checkpointIds: [checkpoint.id, child.id].sort() } });
  expect(verifySupabaseSqliteImport(path)).toMatchObject({ status: "verified-with-quarantine", integrityQuarantine: result.integrityQuarantine });
  const store = new SqliteHubStore(createEmptyDataset(), path, { createIfMissing: false });
  try { expect(store.snapshot().resourceVersions.map((v) => v.id)).toEqual([good.id]); expect(store.snapshot().checkpoints).toEqual([]); } finally { store.close(); }
  const db = openSqliteDatabase(path);
  try { expect(db.prepare("SELECT count(*) AS n FROM store_import_archive WHERE source_table='resource_versions'").get()).toEqual({ n: 3 }); } finally { db.close(); }
  await expect(importSupabaseToSqlite(source, path, { liveSource: true })).rejects.toThrow(/same integrity quarantine attestation/);
  await expect(importSupabaseToSqlite(source, path, { liveSource: true, integrityQuarantine })).resolves.toMatchObject({ status: "already-imported", verificationStatus: "verified-with-quarantine" });
});

it.each(["source", "raw", "stored", "computed", "position", "extra", "empty", "unlisted", "chain"])("refuses stale or incomplete quarantine evidence (%s)", async (mode) => {
  const { source, integrityQuarantine, good } = quarantineFixture(); const path = destination(); const entry = integrityQuarantine.resourceVersions[0]!;
  if (mode === "source") integrityQuarantine.sourceIdentity = "another-source";
  if (mode === "raw") entry.rawRowHash = sha256("other raw row");
  if (mode === "stored") entry.storedContentHash = sha256("other stored digest");
  if (mode === "computed") entry.computedContentHash = sha256("other content");
  if (mode === "position") entry.version++;
  if (mode === "extra") integrityQuarantine.resourceVersions.push({ ...entry, id: "absent" });
  if (mode === "empty") integrityQuarantine.resourceVersions = [];
  if (mode === "unlisted") source.tables.resource_versions!.find((v) => v.id === good.id)!.content_hash = sha256("unlisted mismatch");
  if (mode === "chain") { const raw = source.tables.resource_versions!.find((v) => v.id === entry.id)!; raw.parent_version_id = "missing"; entry.rawRowHash = sha256(raw); }
  await expect(importSupabaseToSqlite(source, path, { liveSource: true, integrityQuarantine })).rejects.toThrow(/quarantine|resource_versions failed/);
  expect(existsSync(path)).toBe(false);
});

it("requires explicit live-source mode for integrity quarantine before source IO", async () => {
  const { source, integrityQuarantine } = quarantineFixture(); source.inventory = async () => { throw new Error("unexpected IO"); };
  await expect(importSupabaseToSqlite(source, destination(), { integrityQuarantine })).rejects.toThrow(/quarantine requires live-source/);
});

it("recomputes quarantine closure offline rather than trusting rehashed manifest exclusions", async () => {
  const { source, integrityQuarantine } = quarantineFixture(); const path = destination();
  await importSupabaseToSqlite(source, path, { liveSource: true, integrityQuarantine });
  const db = openSqliteDatabase(path);
  try {
    const held = db.prepare("SELECT payload_json FROM store_import_manifest").get() as { payload_json: string };
    const manifest = JSON.parse(held.payload_json);
    manifest.integrityQuarantine.resourceVersionIds = [];
    db.exec("DROP TRIGGER store_import_manifest_no_update");
    db.prepare("UPDATE store_import_manifest SET payload_json=?,payload_hash=?").run(stableJson(manifest), sha256(manifest));
  } finally { db.close(); }
  expect(() => verifySupabaseSqliteImport(path)).toThrow(/quarantine failed archive\/dependency evidence/);
});

it("refuses quarantine rows reintroduced by post-import runtime events", async () => {
  const { source, integrityQuarantine, first } = quarantineFixture(); const path = destination();
  await importSupabaseToSqlite(source, path, { liveSource: true, integrityQuarantine });
  const store = new SqliteHubStore(createEmptyDataset(), path, { createIfMissing: false });
  try { store.appendResourceVersion(first); } finally { store.close(); }
  expect(() => verifySupabaseSqliteImport(path)).toThrow(/quarantine.*current runtime/);
});

it.each(["content", "predecessor"])("refuses replayed version %s damage under fresh ids after quarantine", async (damage) => {
  const { source, integrityQuarantine, first, second } = quarantineFixture(); const path = destination();
  await importSupabaseToSqlite(source, path, { liveSource: true, integrityQuarantine });
  const store = new SqliteHubStore(createEmptyDataset(), path, { createIfMissing: false });
  try { store.appendResourceVersion({ ...(damage === "content" ? first : second), id: `fresh-${damage}` }); } finally { store.close(); }
  expect(() => verifySupabaseSqliteImport(path)).toThrow(/resource_versions failed content hash\/chain/);
});

it.each(["content", "excluded-predecessor", "missing-predecessor", "excluded-member"])("refuses replayed checkpoint %s damage under fresh ids after quarantine", async (damage) => {
  const { source, integrityQuarantine, checkpoint: excluded, good, first } = quarantineFixture(); const path = destination();
  await importSupabaseToSqlite(source, path, { liveSource: true, integrityQuarantine });
  const dataset = createEmptyDataset(); dataset.resourceVersions.push(good);
  const checkpoint = createFeatureCheckpoint({ dataset, workspaceId: "ws", actorId: "actor", name: `Fresh ${damage}` }).checkpoint;
  if (damage === "excluded-predecessor") checkpoint.previousCheckpointHash = excluded.checkpointHash;
  if (damage === "missing-predecessor") checkpoint.previousCheckpointHash = sha256("absent predecessor");
  if (damage === "excluded-member") checkpoint.versionIds = [first.id];
  checkpoint.checkpointHash = damage === "content" ? sha256("wrong checkpoint content")
    : sha256({ name: checkpoint.name, versionIds: checkpoint.versionIds, contentHashes: [damage === "excluded-member" ? first.contentHash : good.contentHash], previousCheckpointHash: checkpoint.previousCheckpointHash });
  const event = { type: "checkpoint", record: checkpoint };
  const db = openSqliteDatabase(path);
  try {
    // Append a real, correctly hashed canonical event. Native content and
    // dependency verification must still reject a damaged checkpoint record.
    db.prepare("INSERT INTO store_events(transaction_id, transaction_sequence, event_type, entity_id, payload_json, payload_hash, created_at) VALUES (?, 0, 'checkpoint', ?, ?, ?, ?)")
      .run(`fixture-${damage}`, checkpoint.id, JSON.stringify(event), sha256(event), checkpoint.createdAt);
  } finally { db.close(); }
  const replayed = new SqliteHubStore(createEmptyDataset(), path, { createIfMissing: false });
  try { expect(replayed.snapshot().checkpoints.map((row) => row.id)).toEqual([checkpoint.id]); } finally { replayed.close(); }
  expect(() => verifySupabaseSqliteImport(path)).toThrow(damage === "content" ? /checkpoints failed content hash/ : damage === "excluded-member" ? /quarantine.*current runtime/ : /checkpoints failed predecessor chain/);
});

it.each(["frozen", "live", "quarantine"])("accepts valid version and checkpoint updates after a %s import", async (mode) => {
  const { source, integrityQuarantine, good } = quarantineFixture(); const path = destination();
  if (mode !== "quarantine") {
    source.tables.resource_versions = source.tables.resource_versions!.filter((row) => row.id === good.id);
    source.tables.checkpoints = []; source.tables.checkpoint_items = [];
  }
  await importSupabaseToSqlite(source, path, mode === "frozen" ? undefined : { liveSource: true, ...(mode === "quarantine" ? { integrityQuarantine } : {}) });
  const store = new SqliteHubStore(createEmptyDataset(), path, { createIfMissing: false });
  try {
    const version = store.createResourceVersion({ dataset: store.snapshot(), workspaceId: "ws", actorId: "actor", resourceKind: good.resourceKind, resourceId: good.resourceId, resourceName: good.resourceName, snapshot: { value: "valid update" }, changeSummary: "Valid post-import update" }).version;
    expect(version).toMatchObject({ version: 2, parentVersionId: good.id, previousContentHash: good.contentHash });
    const first = store.createFeatureCheckpoint({ dataset: store.snapshot(), workspaceId: "ws", actorId: "actor", name: "Valid new root" }).checkpoint;
    const second = store.createFeatureCheckpoint({ dataset: store.snapshot(), workspaceId: "ws", actorId: "actor", name: "Valid successor" }).checkpoint;
    expect(second.previousCheckpointHash).toBe(first.checkpointHash);
  } finally { store.close(); }
  expect(verifySupabaseSqliteImport(path)).toMatchObject({ status: mode === "quarantine" ? "verified-with-quarantine" : "verified", currentReceiptsVerified: 3, postImportEvents: 6 });
});

it.each(["2026-06-19T16:45:04.800Z", "2026-10-09T00:00:00.000Z"])("verifies only historically written undefined checkpoint predecessors (%s)", async (createdAt) => {
  const source = new Source(); const name = "Historical empty checkpoint";
  // Before 2026-06-20 the writer emitted a present undefined property literally.
  const checkpointHash = createHash("sha256").update(`{"contentHashes":[],"name":${JSON.stringify(name)},"previousCheckpointHash":undefined,"versionIds":[]}`).digest("hex");
  source.tables.checkpoints = [{ id: "legacy-empty", workspace_id: "ws", scope: "global", name, status: "sealed", checkpoint_hash: checkpointHash, previous_checkpoint_hash: null, created_at: createdAt }];
  const path = destination(); const imported = importSupabaseToSqlite(source, path, { liveSource: true });
  if (createdAt.startsWith("2026-06")) {
    await expect(imported).resolves.toMatchObject({ ledgerEvidence: { checkpointsVerified: 1 } });
    expect(verifySupabaseSqliteImport(path).ledgerEvidence?.checkpointsVerified).toBe(1);
  } else { await expect(imported).rejects.toThrow(/checkpoints failed content hash/); expect(existsSync(path)).toBe(false); }
});

it("verifies an archive-derived alias receipt before sealing a live capture", async () => {
  const source = new Source(); const path = destination();
  source.tables.tool_call_receipts = [structuredClone(scopedAliasReceipt.row)];
  source.tables.sessions = [structuredClone(scopedAliasReceipt.session!)];
  expect(await importSupabaseToSqlite(source, path, { liveSource: true })).toMatchObject({ receiptsVerified: 1, receiptCompatibility: { rules: { "receipt-scoped-session-alias-v1": 1 } } });
  expect(verifySupabaseSqliteImport(path)).toMatchObject({ currentReceiptsVerified: 1, currentReceiptCompatibility: { legacyReceiptsVerified: 1 } });
});

it.each([
  ["metadata", ["present"]],
  ["metadata", "present"],
  ["safe_summary", ["present"]]
] as const)("refuses a captured legacy %s value %j before sealing a live capture", async (field, value) => {
  const source = new Source(); const path = destination();
  source.tables.tool_call_receipts = [{ ...structuredClone(undefinedReceipt.row), [field]: value }];
  await expect(importSupabaseToSqlite(source, path, { liveSource: true })).rejects.toThrow(/hash|captured receipt/);
  expect(existsSync(path)).toBe(false);
});
