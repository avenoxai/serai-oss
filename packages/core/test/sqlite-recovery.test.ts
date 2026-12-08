import { createHash, generateKeyPairSync, randomBytes, randomUUID, sign } from "node:crypto";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { afterEach, describe, expect, it, vi } from "vitest";
import { hashClaimCode, hashSecret } from "../src/agent-enrollment.js";
import { createKeyRecord, decryptPayload, encryptPayload } from "../src/encryption.js";
import { createDemoDataset } from "../src/fixtures.js";
import { createReceipt, hashReceipt, sha256 } from "../src/receipt.js";
import { createEmptyDataset } from "../src/store/in-memory.js";
import { backupSqliteStore } from "../src/store/sqlite-backup.js";
import { captureSqliteRecoveryIdentity, parseSqliteRecoveryCustodyDeclaration, parseSqliteRecoveryIdentity,
  rehearseSqliteRestore, SqliteRecoveryError, type SqliteRecoveryStage } from "../src/store/sqlite-recovery.js";
import { SqliteHubStore } from "../src/store/sqlite.js";
import { importSupabaseToSqlite, verifySupabaseSqliteImport, type ImportCursor, type ImportTable,
  type ReadOnlyHubImportSource } from "../src/store/supabase-sqlite-import.js";
import { SUPABASE_IMPORT_DOMAINS } from "../src/supabase/import-domains.js";
import type { DbRecord } from "../src/supabase/row-mappers.js";
import { createResourceVersion } from "../src/versioning.js";
import { stableJson } from "../src/ids.js";
import { runSqliteBackupPolicy } from "../src/store/sqlite-backup-policy.js";
import { scopedAliasReceipt, unscopedAliasReceipt, undefinedReceipt } from "./fixtures/import-legacy-receipts.js";
import type { HubDataset } from "../src/types.js";

const roots: string[] = [];
const openStores: SqliteHubStore[] = [];
afterEach(() => {
  for (const store of openStores.splice(0)) { try { store.close(); } catch { /* closed by the case */ } }
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
  vi.unstubAllEnvs();
  vi.useRealTimers();
});
function root(): string { const path = mkdtempSync(join(tmpdir(), "serai-recovery-test-")); roots.push(path); return path; }
function bytes(path: string): string { return createHash("sha256").update(readFileSync(path)).digest("hex"); }
function open(seed: HubDataset, path: string): SqliteHubStore { const store = new SqliteHubStore(seed, path); openStores.push(store); return store; }
const scope = { workspaceId: "ws_demo", projectId: "proj_serai", actorId: "agent_codex" };

async function governanceFixture(store: SqliteHubStore) {
  const now = new Date().toISOString();
  const pendingId = randomUUID(), consumedId = randomUUID(), uncertainId = randomUUID();
  for (const id of [pendingId, consumedId, uncertainId]) store.appendApproval({
    ...scope, id, toolName: "fixture.restore", reason: "Recovery fixture", riskLevel: "write",
    status: id === pendingId ? "pending" : "approved", requestedAt: now,
    ...(id === pendingId ? {} : { decidedAt: now, decidedBy: "user_avenox" })
  });
  const finalId = randomUUID();
  await store.reserveApprovalConsumption(consumedId, finalId);
  const final = store.appendReceipt(createReceipt({ ...scope, id: finalId, approvalId: consumedId,
    toolName: "fixture.restore", riskLevel: "write", status: "executed", input: {} }));
  store.consumeApproval(consumedId, final.id);
  const uncertainReservation = randomUUID();
  await store.reserveApprovalConsumption(uncertainId, uncertainReservation);
  const token = ["sk", "FAKE_TEST_TOKEN_recovery_1234"].join("-");
  const enrollment = await store.enrollAgent({ surface: "codex", label: "Recovery fixture", displayName: "Recovery fixture",
    tokenHash: hashSecret(token), tokenPreview: "fixture", claimCodeHash: hashClaimCode("FIXTURE-RECOVERY"), claimCodePreview: "fixture" });
  const waiting = store.createWorkflowTask({ ...scope, surface: "cli", kind: "manual", title: "Pending recovery work", requiresApproval: false }).task;
  const leased = store.createWorkflowTask({ ...scope, surface: "cli", kind: "manual", title: "Claimed recovery work", requiresApproval: false }).task;
  const running = store.claimWorkflowTask({ ...scope, taskId: leased.id, leaseSeconds: 900 }).task;
  return { pendingId, consumedId, uncertainId, uncertainReservation, final, token, enrollment, waiting, running };
}

class FrozenSource implements ReadOnlyHubImportSource {
  readonly resumeIdentity = "fixture-offline-source";
  tables: Record<string, DbRecord[]> = Object.fromEntries([...new Set([
    ...Object.values(SUPABASE_IMPORT_DOMAINS).map((domain) => domain.table).filter(Boolean), "checkpoint_items", "bench_traces", "bench_experiment_events"
  ])].map((table) => [table, []]));
  async inventory() { return Object.keys(this.tables).sort().map((name) => ({ name, order: ["id"] })); }
  async page(table: ImportTable, offset: number, limit: number) {
    const rows = this.tables[table.name]!;
    return { rows: structuredClone(rows.slice(offset, offset + limit)), count: rows.length };
  }
}

class RecoveryLiveSource extends FrozenSource {
  async inventory() { return (await super.inventory()).map(table => ({ ...table, keyset: true as const })); }
  async cutPoint(table: ImportTable) {
    const last = [...this.tables[table.name]!].sort((a, b) => String(a.id).localeCompare(String(b.id))).at(-1);
    return last ? [String(last.id)] : undefined;
  }
  async page(table: ImportTable, offset: number, limit: number, after?: ImportCursor, through?: ImportCursor) {
    const rows = [...this.tables[table.name]!].sort((a, b) => String(a.id).localeCompare(String(b.id)))
      .filter(row => (!through || String(row.id) <= through[0]!) && (!after || String(row.id) > after[0]!));
    return { rows: structuredClone(rows.slice(after ? 0 : offset, (after ? 0 : offset) + limit)), count: rows.length };
  }
}

describe("isolated SQLite restore rehearsal", () => {
  for (const [name, fixture] of [["undefined fields", undefinedReceipt], ["unscoped alias", unscopedAliasReceipt], ["scoped alias", scopedAliasReceipt]] as const) {
    it(`recovers archive-derived ${name} receipts with native successors and backup-policy drills`, async () => {
      const directory = realpathSync(root()), source = join(directory, "legacy.sqlite"), destination = join(directory, "restore.sqlite");
      const frozen = new FrozenSource(), seed = createEmptyDataset();
      frozen.tables.tool_call_receipts = [structuredClone(fixture.row)];
      frozen.tables.sessions = fixture.session ? [structuredClone(fixture.session)] : [];
      await importSupabaseToSqlite(frozen, source);
      const writer = open(seed, source), [genesis] = writer.snapshot().receipts;
      const next = writer.appendReceipt(createReceipt({ workspaceId: genesis!.workspaceId, projectId: genesis!.projectId,
        actorId: genesis!.actorId, sessionId: genesis!.sessionId, toolName: "native.after.legacy", riskLevel: "read", status: "executed", input: {} }));
      expect(next.previousReceiptHash).toBe(fixture.row.receipt_hash);
      expect(next.sequence).toBe(2);
      const expected = structuredClone(writer.snapshot()); writer.close();
      expect(verifySupabaseSqliteImport(source)).toMatchObject({ status: "verified", currentReceiptsVerified: 2,
        currentReceiptCompatibility: { legacyReceiptsVerified: 1, nativeReceiptsVerified: 1 } });
      const before = bytes(source);
      const identity = await captureSqliteRecoveryIdentity({ source, seed });
      const restored = await rehearseSqliteRestore({ source, destination, seed, expectedIdentity: identity });
      expect(restored.verification.import).toMatchObject({ status: "verified", receiptsVerified: 1, currentReceiptsVerified: 2 });
      expect(restored.drill).toMatchObject({ persistedReopen: "verified", receiptChains: { available: 1, tested: 1 } });
      const reopened = open(seed, destination);
      expect(reopened.snapshot()).toEqual(expected); reopened.close();
      const policy = { id: "legacy", directory: join(directory, "backups"), maxAgeMs: 60_000, retainedGenerations: 1, diskBudgetBytes: 100_000_000 };
      const backup = await runSqliteBackupPolicy({ source, seed, expectedIdentity: identity, policy });
      expect(backup.status).toBe("completed");
      expect(backup.generation.recoveryEvidence.drill.persistedReopen).toBe("verified");
      expect(bytes(source)).toBe(before);

      // Reseal the ordinary archive hashes: the historical signed digest must still
      // reject changed captured values, even when its mapped genesis is untouched.
      const db = new Database(source);
      try {
        const raw = { ...structuredClone(fixture.row), tool_name: "tampered.legacy" };
        const manifest = JSON.parse((db.prepare("SELECT payload_json FROM store_import_manifest").get() as { payload_json: string }).payload_json);
        manifest.tables.tool_call_receipts.hash = createHash("sha256").update(stableJson(raw)).update("\n").digest("hex");
        db.exec("DROP TRIGGER store_import_archive_no_update; DROP TRIGGER store_import_manifest_no_update");
        db.prepare("UPDATE store_import_archive SET payload_json=?, payload_hash=? WHERE source_table='tool_call_receipts'").run(stableJson(raw), sha256(raw));
        db.prepare("UPDATE store_import_manifest SET payload_json=?, payload_hash=?").run(stableJson(manifest), sha256(manifest));
      } finally { db.close(); }
      const damaged = bytes(source), refused = join(directory, "refused.sqlite");
      await expect(captureSqliteRecoveryIdentity({ source, seed })).rejects.toMatchObject({ code: "application-integrity", stage: "verify" });
      await expect(rehearseSqliteRestore({ source, destination: refused, seed, expectedIdentity: identity })).rejects.toMatchObject({ code: "application-integrity", stage: "verify" });
      expect(existsSync(refused)).toBe(false);
      expect(bytes(source)).toBe(damaged);
    });
  }
  it("does not extend imported alias compatibility to a new journal receipt", async () => {
    const directory = root(), source = join(directory, "journal.sqlite"), destination = join(directory, "refused.sqlite");
    const frozen = new FrozenSource(), seed = createEmptyDataset(), fixture = scopedAliasReceipt;
    frozen.tables.tool_call_receipts = [structuredClone(fixture.row)];
    frozen.tables.sessions = [structuredClone(fixture.session)];
    await importSupabaseToSqlite(frozen, source);
    const writer = open(seed, source), [genesis] = writer.snapshot().receipts;
    const receipt = createReceipt({ workspaceId: genesis!.workspaceId, projectId: genesis!.projectId,
      actorId: genesis!.actorId, sessionId: genesis!.sessionId, toolName: "native.only", riskLevel: "read", status: "executed", input: {} });
    receipt.startedAt = "2026-07-16T15:00:00.000Z";
    const native = writer.appendReceipt(receipt); writer.close();
    const identity = await captureSqliteRecoveryIdentity({ source, seed });
    const db = new Database(source);
    try {
      const event = JSON.parse((db.prepare("SELECT payload_json FROM store_events WHERE event_type='receipt'").get() as { payload_json: string }).payload_json);
      const { receiptHash: _hash, ...signed } = event.record;
      const aliasHash = sha256({ ...signed, sessionId: fixture.session.title });
      expect(aliasHash).not.toBe(native.receiptHash);
      event.record.receiptHash = aliasHash;
      // Keep journal/projection parity and ordinary hashes intact to isolate the codec rule.
      db.exec("DROP TRIGGER store_events_update_guard; DROP TRIGGER tool_call_receipts_update_guard");
      db.prepare("UPDATE store_events SET payload_json=?, payload_hash=? WHERE event_type='receipt'").run(stableJson(event), sha256(event));
      db.prepare("UPDATE tool_call_receipts SET receipt_hash=? WHERE id=?").run(aliasHash, native.id);
    } finally { db.close(); }
    const before = bytes(source);
    await expect(captureSqliteRecoveryIdentity({ source, seed })).rejects.toMatchObject({ code: "application-integrity", stage: "verify" });
    await expect(rehearseSqliteRestore({ source, destination, seed, expectedIdentity: identity })).rejects.toMatchObject({ code: "application-integrity", stage: "verify" });
    expect(existsSync(destination)).toBe(false);
    expect(bytes(source)).toBe(before);
  });
  it("resumes exact seeded governance state, protects the backup, and leaves published candidates free of drill writes", async () => {
    const directory = root(), source = join(directory, "live.sqlite"), backup = join(directory, "backup.sqlite"), candidate = join(directory, "restore", "candidate.sqlite");
    const seed = createDemoDataset(), writer = open(seed, source);
    const state = await governanceFixture(writer);
    const identity = await captureSqliteRecoveryIdentity({ source, seed });
    await backupSqliteStore(source, backup);
    const sourceSnapshot = structuredClone(writer.snapshot()), backupHash = bytes(backup);
    const later = writer.appendReceipt(createReceipt({ ...scope, toolName: "fixture.after_backup", riskLevel: "read", status: "executed", input: {} }));
    const phases: SqliteRecoveryStage[] = [];
    const result = await rehearseSqliteRestore({ source: backup, destination: candidate, seed, expectedIdentity: identity,
      expectedDatasetHash: sha256(sourceSnapshot), onStage: (phase) => { phases.push(phase); } });
    expect(result).toMatchObject({ status: "verified", cutover: "not-performed", identity,
      verification: { sourceSchema: 6, candidateSchema: 6, import: null },
      recoveryPoint: { approvals: { finalized: 1, uncertainReservations: 1 }, tasks: { running: 1, claimed: 1 } },
      drill: { isolated: true, persistedReopen: "verified", finalizedApprovals: { tested: 1 },
        uncertainReservations: { tested: 1 }, workflowRoundTrip: "claim-complete-reopen-verified" }
    });
    expect(result.drill.enrollmentHashes.tested).toBe(result.recoveryPoint.enrollments.resolvable);
    expect(phases).toEqual(["snapshot", "verify", "drill", "publish"]);
    expect(bytes(backup)).toBe(backupHash);
    const restored = open(seed, candidate);
    expect(restored.snapshot()).toEqual(sourceSnapshot);
    expect(restored.snapshot().receipts.some((receipt) => receipt.id === later.id)).toBe(false);
    expect(restored.snapshot().workflowTasks.some((task) => task.title === "Isolated recovery drill")).toBe(false);
    expect(await restored.resolveAgentEnrollment(hashSecret(state.token))).toMatchObject({ enrollmentId: state.enrollment.enrollment.id });
    expect(await restored.reserveApprovalConsumption(state.consumedId, randomUUID())).toBeUndefined();
    expect(await restored.reserveApprovalConsumption(state.uncertainId, randomUUID())).toBeUndefined();
    expect(restored.snapshot().approvals.find((approval) => approval.id === state.uncertainId)?.consumptionReservationId).toBe(state.uncertainReservation);
    const decision = restored.decideApproval({ ...scope, approvalId: state.pendingId, decision: "approved", ownerOverride: true });
    expect(decision.approval.status).toBe("approved");
    const executionId = randomUUID();
    expect(await restored.reserveApprovalConsumption(state.pendingId, executionId)).toBeTruthy();
    const continuation = restored.appendReceipt(createReceipt({ ...scope, id: executionId, approvalId: state.pendingId,
      toolName: "fixture.resumed_work", riskLevel: "write", status: "executed", input: {} }));
    expect(continuation.previousReceiptHash).toBe(decision.receipt.receiptHash);
    expect(restored.consumeApproval(state.pendingId, continuation.id)?.consumedReceiptId).toBe(continuation.id);
    const claimed = restored.claimWorkflowTask({ ...scope, taskId: state.waiting.id }).task;
    expect(restored.completeWorkflowTask({ ...scope, taskId: claimed.id, claimToken: claimed.claimToken, expectedVersion: claimed.version }).task.status).toBe("succeeded");
    expect(() => restored.claimWorkflowTask({ ...scope, actorId: "another-actor", taskId: state.running.id })).toThrow(/creator/);
    const sameClaim = restored.claimWorkflowTask({ ...scope, taskId: state.running.id });
    expect(sameClaim).toMatchObject({ existing: true, task: { claimToken: state.running.claimToken,
      claimLeaseExpiresAt: state.running.claimLeaseExpiresAt } });
    expect(() => restored.completeWorkflowTask({ ...scope, taskId: state.running.id, claimToken: "wrong-retained-token" })).toThrow(/claim token does not match/);
    expect(restored.completeWorkflowTask({ ...scope, taskId: state.running.id, claimToken: state.running.claimToken,
      expectedVersion: state.running.version }).task.status).toBe("succeeded");
    expect(writer.snapshot().approvals.find((approval) => approval.id === state.pendingId)?.status).toBe("pending");
    expect(writer.snapshot().workflowTasks.find((task) => task.id === state.waiting.id)?.status).toBe("waiting_agent");
    expect(bytes(backup)).toBe(backupHash);
    restored.close();
    const continued = open(seed, candidate);
    expect(continued.snapshot().approvals.find((approval) => approval.id === state.pendingId)?.consumedReceiptId).toBe(continuation.id);
    expect(continued.snapshot().workflowTasks.filter((task) => [state.waiting.id, state.running.id].includes(task.id))
      .every((task) => task.status === "succeeded")).toBe(true);
    if (process.platform !== "win32") expect(statSync(candidate).mode & 0o777).toBe(0o600);
  });

  it("reuses import-genesis verification for empty-seed schema 6, including post-import receipts", async () => {
    const directory = root(), source = join(directory, "import.sqlite"), destination = join(directory, "restore.sqlite");
    const frozen = new FrozenSource();
    frozen.tables.workspaces = [{ id: "import-ws", owner_id: "owner", slug: "import", name: "Fixture", created_at: "2026-10-09T00:00:00Z" }];
    const receipt = createReceipt({ id: "receipt-1", workspaceId: "import-ws", actorId: "import-actor", toolName: "fixture.genesis", riskLevel: "read", status: "executed", input: {} });
    receipt.sequence = 1;
    const { receiptHash: _discard, ...hashable } = receipt; receipt.receiptHash = hashReceipt(hashable);
    frozen.tables.tool_call_receipts = [{ id: receipt.id, workspace_id: receipt.workspaceId, actor_id: receipt.actorId, tool_name: receipt.toolName,
      risk: receipt.riskLevel, input_hash: receipt.inputHash, request_hash: receipt.requestHash, receipt_hash: receipt.receiptHash,
      sequence: 1, started_at: receipt.startedAt, status: receipt.status, metadata: receipt.metadata ?? {} }];
    await importSupabaseToSqlite(frozen, source);
    const seed = createEmptyDataset(), writer = open(seed, source);
    writer.appendReceipt(createReceipt({ workspaceId: "import-ws", actorId: "import-actor", toolName: "fixture.local", riskLevel: "read", status: "executed", input: {} }));
    const identity = await captureSqliteRecoveryIdentity({ source, seed });
    expect(identity.importManifestHash).toMatch(/^[0-9a-f]{64}$/);
    const expected = structuredClone(writer.snapshot()); writer.close();
    const sourceHash = bytes(source);
    const restored = await rehearseSqliteRestore({ source, destination, seed, expectedIdentity: identity });
    expect(restored.verification.import).toMatchObject({ status: "verified", receiptsVerified: 1, chainsVerified: 1,
      postImportEvents: 1, currentReceiptsVerified: 2, currentChainsVerified: 1 });
    expect(verifySupabaseSqliteImport(destination)).toMatchObject({ currentReceiptsVerified: 2, postImportEvents: 1 });
    expect(open(seed, destination).snapshot()).toEqual(expected);
    expect(bytes(source)).toBe(sourceHash);
  });

  it("refuses quarantined import evidence before certifying identity or publishing a restore", async () => {
    const directory = root(), source = join(directory, "quarantined.sqlite"), destination = join(directory, "restore.sqlite");
    const frozen = new RecoveryLiveSource(), seed = createEmptyDataset();
    const version = createResourceVersion({ dataset: seed, workspaceId: "ws", actorId: "actor", resourceKind: "memory",
      resourceId: "damaged", resourceName: "Fixture", snapshot: { value: "original" }, changeSummary: "Fixture" }).version;
    version.snapshot.value = "historical mutation";
    const raw = { id: version.id, workspace_id: version.workspaceId, scope: version.scope, resource_kind: version.resourceKind,
      resource_id: version.resourceId, resource_name: version.resourceName, version: version.version, operation: version.operation,
      status: version.status, content_hash: version.contentHash, parent_version_id: null, previous_content_hash: null,
      snapshot: version.snapshot, created_at: version.createdAt };
    frozen.tables.resource_versions = [raw];
    await importSupabaseToSqlite(frozen, source, { liveSource: true, integrityQuarantine: {
      version: 1, sourceIdentity: frozen.resumeIdentity, attestedBy: "fixture operator",
      reason: "Reviewed historical mutation; retain archive and withhold damaged lineage.",
      resourceVersions: [{ id: version.id, version: version.version, rawRowHash: sha256(raw), storedContentHash: version.contentHash,
        computedContentHash: sha256({ resourceKind: version.resourceKind, resourceId: version.resourceId, resourceName: version.resourceName, snapshot: version.snapshot }) }]
    } });
    expect(verifySupabaseSqliteImport(source).status).toBe("verified-with-quarantine");
    const before = bytes(source);
    await expect(captureSqliteRecoveryIdentity({ source, seed })).rejects.toMatchObject({ code: "application-integrity", stage: "verify" });
    const expectedIdentity = { formatVersion: 1 as const, seedHash: sha256(seed), seedCreatedAt: "2026-10-09T00:00:00.000Z",
      importManifestHash: null, scopeHash: sha256("fixture scope") };
    await expect(rehearseSqliteRestore({ source, destination, seed, expectedIdentity })).rejects.toMatchObject({ code: "application-integrity", stage: "verify" });
    expect(existsSync(destination)).toBe(false);
    expect(bytes(source)).toBe(before);
  });

  it("rehearses a genuinely empty imported store without inventing original receipts, enrollment or scopes", async () => {
    const directory = root(), source = join(directory, "empty.sqlite"), destination = join(directory, "restore.sqlite");
    await importSupabaseToSqlite(new FrozenSource(), source);
    const seed = createEmptyDataset(), identity = await captureSqliteRecoveryIdentity({ source, seed });
    const result = await rehearseSqliteRestore({ source, destination, seed, expectedIdentity: identity });
    expect(result.recoveryPoint).toMatchObject({ workspaceCount: 0, receipts: 0, journalEvents: 0 });
    expect(result.drill).toMatchObject({ receiptChains: { available: 0, tested: 0 }, enrollmentHashes: { available: 0, tested: 0 },
      workflowRoundTrip: "claim-complete-reopen-verified" });
    expect(open(seed, destination).snapshot()).toEqual(createEmptyDataset());
  });

  it("upgrades an exact schema-5 seed only on private candidates and reports the schema-6 compatibility step", async () => {
    const directory = root(), source = join(directory, "v5.sqlite"), destination = join(directory, "v6.sqlite"), seed = createDemoDataset();
    const store = open(seed, source); await governanceFixture(store); store.close();
    const legacy = new Database(source);
    legacy.exec("DROP TABLE store_import_manifest; DROP TABLE store_import_rows; DROP TABLE store_import_archive; DELETE FROM schema_migrations WHERE version=6; PRAGMA user_version=5");
    legacy.close();
    const sourceHash = bytes(source), identity = await captureSqliteRecoveryIdentity({ source, seed });
    const result = await rehearseSqliteRestore({ source, destination, seed, expectedIdentity: identity });
    expect(result.verification).toMatchObject({ sourceSchema: 5, candidateSchema: 6, import: null,
      candidateMutations: ["forward-schema-migration", "runtime-WAL-and-projection-open"] });
    const old = new Database(source, { readonly: true, fileMustExist: true });
    expect(old.pragma("user_version", { simple: true })).toBe(5); old.close();
    expect(bytes(source)).toBe(sourceHash);
    const candidate = new Database(destination, { readonly: true, fileMustExist: true });
    expect(candidate.pragma("user_version", { simple: true })).toBe(6); candidate.close();
  });

  it("requires the trusted identity, exact seed, scope and optional exact recovery point", async () => {
    const directory = root(), source = join(directory, "source.sqlite"), other = join(directory, "other.sqlite"), seed = createDemoDataset();
    const store = open(seed, source); store.close();
    const identity = await captureSqliteRecoveryIdentity({ source, seed });
    const otherSeed = createDemoDataset(); otherSeed.workspaces[0]!.id = "wrong-workspace";
    open(otherSeed, other).close();
    const destination = join(directory, "candidate.sqlite");
    await expect(rehearseSqliteRestore({ source: other, destination, seed: otherSeed, expectedIdentity: identity })).rejects.toMatchObject({ code: "identity-mismatch" });
    await expect(rehearseSqliteRestore({ source, destination, seed: createEmptyDataset(), expectedIdentity: identity })).rejects.toBeInstanceOf(SqliteRecoveryError);
    await expect(rehearseSqliteRestore({ source, destination, seed, expectedIdentity: { ...identity, scopeHash: "f".repeat(64) } })).rejects.toMatchObject({ code: "identity-mismatch" });
    await expect(rehearseSqliteRestore({ source, destination, seed, expectedIdentity: identity, expectedDatasetHash: "f".repeat(64) })).rejects.toMatchObject({ code: "identity-mismatch" });
    expect(existsSync(destination)).toBe(false);
  });

  it("distinguishes unrelated scopes even when empty seed identity and creation time are identical", async () => {
    const directory = root(), source = join(directory, "source.sqlite"), other = join(directory, "other.sqlite"), seed = createEmptyDataset();
    vi.useFakeTimers({ toFake: ["Date"] }); vi.setSystemTime(new Date("2026-10-09T00:00:00.000Z"));
    const first = open(seed, source), second = open(seed, other);
    for (const [index, store] of [first, second].entries()) {
      await store.enrollAgent({ surface: "codex", label: "Fixture", displayName: "Fixture", tokenHash: hashSecret(`fixture-${index}`),
        tokenPreview: "fixture", claimCodeHash: hashClaimCode(`FIXTURE-${index}`), claimCodePreview: "fixture" });
      store.close();
    }
    vi.useRealTimers();
    const identity = await captureSqliteRecoveryIdentity({ source, seed }), otherIdentity = await captureSqliteRecoveryIdentity({ source: other, seed });
    expect(otherIdentity.seedHash).toBe(identity.seedHash); expect(otherIdentity.seedCreatedAt).toBe(identity.seedCreatedAt);
    expect(otherIdentity.scopeHash).not.toBe(identity.scopeHash);
    const destination = join(directory, "candidate.sqlite");
    await expect(rehearseSqliteRestore({ source: other, destination, seed, expectedIdentity: identity })).rejects.toMatchObject({ code: "identity-mismatch" });
    expect(existsSync(destination)).toBe(false);
  });

  it("rejects damaged, future-schema and renamed sources without publishing or creating a fresh store", async () => {
    const directory = root(), source = join(directory, "source.sqlite"), seed = createEmptyDataset();
    open(seed, source).close();
    const identity = await captureSqliteRecoveryIdentity({ source, seed }), sourceHash = bytes(source);
    const damaged = join(directory, "damaged.sqlite"); writeFileSync(damaged, "fixture corruption", { mode: 0o600 });
    await expect(rehearseSqliteRestore({ source: damaged, destination: join(directory, "damaged-result.sqlite"), seed, expectedIdentity: identity })).rejects.toBeInstanceOf(SqliteRecoveryError);
    const future = join(directory, "future.sqlite"); await backupSqliteStore(source, future);
    const db = new Database(future); db.pragma("user_version=999"); db.close();
    await expect(rehearseSqliteRestore({ source: future, destination: join(directory, "future-result.sqlite"), seed, expectedIdentity: identity })).rejects.toMatchObject({ code: "unsupported-schema" });
    renameSync(source, source + ".renamed");
    await expect(rehearseSqliteRestore({ source, destination: join(directory, "missing-result.sqlite"), seed, expectedIdentity: identity })).rejects.toMatchObject({ code: "source-unavailable" });
    expect(existsSync(source)).toBe(false); expect(bytes(source + ".renamed")).toBe(sourceHash);
    expect(readdirSync(directory).some((name) => name.includes("result.sqlite"))).toBe(false);
  });

  it("refuses application corruption even when the SQLite page check passes", async () => {
    const directory = root(), source = join(directory, "source.sqlite"), destination = join(directory, "candidate.sqlite"), seed = createEmptyDataset();
    const store = open(seed, source);
    store.appendReceipt(createReceipt({ workspaceId: "fixture", actorId: "fixture", toolName: "fixture.read", riskLevel: "read", status: "executed", input: {} }));
    store.close();
    const identity = await captureSqliteRecoveryIdentity({ source, seed });
    const corrupt = new Database(source);
    corrupt.exec("DROP TRIGGER store_events_update_guard");
    corrupt.prepare("UPDATE store_events SET payload_hash=?").run("0".repeat(64));
    expect(corrupt.pragma("integrity_check", { simple: true })).toBe("ok"); corrupt.close();
    const damagedHash = bytes(source);
    await expect(rehearseSqliteRestore({ source, destination, seed, expectedIdentity: identity })).rejects.toMatchObject({ code: "application-integrity", stage: "verify" });
    expect(existsSync(destination)).toBe(false); expect(bytes(source)).toBe(damagedHash);
  });

  it("does not renew old approval lifetimes during recovery", async () => {
    const directory = root(), source = join(directory, "source.sqlite"), destination = join(directory, "candidate.sqlite"), seed = createDemoDataset();
    const store = open(seed, source), requestedAt = "2020-01-01T00:00:00.000Z", decidedAt = "2020-01-01T01:00:00.000Z";
    for (const status of ["pending", "approved"] as const) store.appendApproval({ ...scope, id: `expired-${status}`, toolName: "fixture.expired",
      reason: "Expired recovery fixture", riskLevel: "write", status, requestedAt, expiresAt: "2020-01-08T00:00:00.000Z",
      ...(status === "approved" ? { decidedAt, decidedBy: "user_avenox" } : {}) });
    store.close();
    const expectedIdentity = await captureSqliteRecoveryIdentity({ source, seed });
    await rehearseSqliteRestore({ source, destination, seed, expectedIdentity });
    const restored = open(seed, destination);
    expect(await restored.reserveApprovalConsumption("expired-approved", randomUUID())).toBeUndefined();
    expect(() => restored.decideApproval({ ...scope, approvalId: "expired-pending", decision: "approved", ownerOverride: true })).toThrow(/lapsed/);
    expect(restored.snapshot().approvals.find((approval) => approval.id === "expired-pending")?.requestedAt).toBe(requestedAt);
    expect(restored.snapshot().approvals.find((approval) => approval.id === "expired-approved")?.decidedAt).toBe(decidedAt);
  });

  it.each(["verify", "drill", "publish"] as const)("cancels at %s without publishing and supports a clean retry", async (phase) => {
    const directory = root(), source = join(directory, "source.sqlite"), destination = join(directory, "candidate.sqlite"), seed = createEmptyDataset();
    open(seed, source).close();
    const identity = await captureSqliteRecoveryIdentity({ source, seed }), before = bytes(source), controller = new AbortController();
    await expect(rehearseSqliteRestore({ source, destination, seed, expectedIdentity: identity, signal: controller.signal,
      onStage: (stage) => { if (stage === phase) controller.abort(); } })).rejects.toMatchObject({ code: "aborted", stage: phase, destinationExists: false });
    expect(existsSync(destination)).toBe(false); expect(bytes(source)).toBe(before);
    await expect(rehearseSqliteRestore({ source, destination, seed, expectedIdentity: identity })).resolves.toMatchObject({ status: "verified" });
  });

  it("survives an abrupt worker exit before publication with source and backup intact", async () => {
    const directory = root(), source = join(directory, "source.sqlite"), destination = join(directory, "candidate.sqlite"), seed = createEmptyDataset();
    open(seed, source).close();
    const identity = await captureSqliteRecoveryIdentity({ source, seed }), before = bytes(source);
    const fixturePath = join(directory, "worker.json"); writeFileSync(fixturePath, JSON.stringify({ source, destination, identity }), { mode: 0o600 });
    const fixtureTemp = join(directory, "tmp"); mkdirSync(fixtureTemp, { mode: 0o700 });
    const worker = spawnSync(process.execPath, ["--import", "tsx", join(import.meta.dirname, "fixtures/sqlite-recovery-crash-worker.ts"), fixturePath], {
      cwd: join(import.meta.dirname, ".."), env: { PATH: process.env.PATH, TMPDIR: fixtureTemp, TEMP: fixtureTemp,
        HOME: directory, ...(process.platform === "win32" ? { SystemRoot: process.env.SystemRoot } : {}) },
      encoding: "utf8", timeout: 30_000, maxBuffer: 64 * 1024
    });
    expect(worker.error).toBeUndefined(); expect(worker.status, worker.stderr).toBe(23);
    expect(existsSync(destination)).toBe(false); expect(bytes(source)).toBe(before);
    expect(readdirSync(fixtureTemp).some((entry) => entry.startsWith("serai-restore-rehearsal-"))).toBe(true);
    await expect(rehearseSqliteRestore({ source, destination, seed, expectedIdentity: identity })).resolves.toMatchObject({ status: "verified" });
  }, 40_000);

  it("refuses an occupied destination both before copying and when occupied during proof", async () => {
    const directory = root(), source = join(directory, "source.sqlite"), destination = join(directory, "candidate.sqlite"), seed = createEmptyDataset();
    open(seed, source).close();
    const identity = await captureSqliteRecoveryIdentity({ source, seed });
    writeFileSync(destination, "unrelated", { mode: 0o600 });
    let copied = false;
    await expect(rehearseSqliteRestore({ source, destination, seed, expectedIdentity: identity, onStage: () => { copied = true; } })).rejects.toMatchObject({ code: "destination-exists" });
    expect(copied).toBe(false); expect(readFileSync(destination, "utf8")).toBe("unrelated");
    rmSync(destination);
    await expect(rehearseSqliteRestore({ source, destination, seed, expectedIdentity: identity,
      onStage: (stage) => { if (stage === "publish") writeFileSync(destination, "new unrelated occupant", { mode: 0o600 }); } })).rejects.toMatchObject({ code: "destination-exists" });
    expect(readFileSync(destination, "utf8")).toBe("new unrelated occupant");
  });

  it.each(["-wal", "-shm", "-journal"])("refuses an orphan %s before work and after proof without deleting it", async (suffix) => {
    const directory = root(), source = join(directory, "source.sqlite"), destination = join(directory, "candidate.sqlite"), seed = createEmptyDataset();
    open(seed, source).close();
    const identity = await captureSqliteRecoveryIdentity({ source, seed });
    const sidecar = destination + suffix;
    writeFileSync(sidecar, "owned by another timeline", { mode: 0o600 });
    await expect(rehearseSqliteRestore({ source, destination, seed, expectedIdentity: identity })).rejects.toMatchObject({ code: "destination-exists", stage: "snapshot" });
    expect(existsSync(destination)).toBe(false); expect(readFileSync(sidecar, "utf8")).toBe("owned by another timeline");
    rmSync(sidecar);
    await expect(rehearseSqliteRestore({ source, destination, seed, expectedIdentity: identity,
      onStage: (stage) => { if (stage === "publish") writeFileSync(sidecar, "new unrelated sidecar", { mode: 0o600 }); }
    })).rejects.toMatchObject({ code: "destination-exists", stage: "publish" });
    expect(existsSync(destination)).toBe(false); expect(readFileSync(sidecar, "utf8")).toBe("new unrelated sidecar");
  });

  it("keeps custody declarations unverified and proves explicit separate encryption/signing probes without disclosing secrets", async () => {
    const directory = root(), source = join(directory, "source.sqlite"), seed = createEmptyDataset();
    const kek = randomBytes(32).toString("base64"), plaintext = ["sk", "FAKE_TEST_TOKEN_payload_1234"].join("-");
    vi.stubEnv("SERAI_MASTER_KEK", kek);
    const key = createKeyRecord({ workspaceId: "fixture-ws", provider: "env-master-kek" });
    const payload = encryptPayload({ workspaceId: "fixture-ws", resourceType: "fixture", plaintext, keyRecord: key });
    const store = open(seed, source); store.appendKeyRecord(key); store.appendEncryptedPayload(payload); store.close();
    vi.stubEnv("SERAI_MASTER_KEK", "");
    const identity = await captureSqliteRecoveryIdentity({ source, seed });
    const declarations = { encryption: "retained-separately", signing: "retained-separately" } as const;
    const unverified = await rehearseSqliteRestore({ source, destination: join(directory, "unverified.sqlite"), seed, expectedIdentity: identity, custody: declarations });
    expect(unverified.custody.encryption).toMatchObject({ declaration: "retained-separately", proof: "unverified", tested: 0 });
    expect(unverified.custody.signing.proof).toBe("unverified");
    const signing = generateKeyPairSync("ed25519");
    const verified = await rehearseSqliteRestore({ source, destination: join(directory, "verified.sqlite"), seed, expectedIdentity: identity,
      custody: declarations, custodyProbes: {
        decrypt: (envelope, record) => { vi.stubEnv("SERAI_MASTER_KEK", kek); return decryptPayload(envelope, record); },
        signing: { publicKey: signing.publicKey, sign: (challenge) => sign(null, challenge, signing.privateKey) }
      } });
    expect(verified.custody.encryption).toMatchObject({ proof: "verified", payloads: 1, tested: 1 });
    expect(verified.custody.signing.proof).toBe("verified-supplied-key");
    const serialized = JSON.stringify(verified);
    for (const secret of [plaintext, kek, key.keyRef, payload.ciphertext]) expect(serialized).not.toContain(secret);
    const failed = join(directory, "failed.sqlite");
    await expect(rehearseSqliteRestore({ source, destination: failed, seed, expectedIdentity: identity,
      custodyProbes: { decrypt: () => { throw new Error(plaintext); } } })).rejects.toMatchObject({ code: "custody-failed", message: "SQLite recovery custody-failed during verify." });
    expect(existsSync(failed)).toBe(false);
  });

  it("rejects malformed identity/custody descriptors without accepting body-shaped claims as proof", () => {
    expect(() => parseSqliteRecoveryIdentity({ formatVersion: 1 })).toThrow(SqliteRecoveryError);
    expect(() => parseSqliteRecoveryCustodyDeclaration({ encryption: "verified" })).toThrow(SqliteRecoveryError);
    expect(() => parseSqliteRecoveryCustodyDeclaration({ privateKey: "fixture-secret" })).toThrow(SqliteRecoveryError);
    expect(parseSqliteRecoveryCustodyDeclaration({ encryption: "retained-separately" })).toEqual({ encryption: "retained-separately" });
  });

  it("never emits arbitrary timestamp metadata through identity or recovery evidence", async () => {
    const directory = root(), source = join(directory, "source.sqlite"), destination = join(directory, "candidate.sqlite"), seed = createEmptyDataset();
    const store = open(seed, source);
    store.appendReceipt(createReceipt({ workspaceId: "fixture", actorId: "fixture", toolName: "fixture.read", riskLevel: "read", status: "executed", input: {} }));
    store.close();
    const expectedIdentity = await captureSqliteRecoveryIdentity({ source, seed });
    const secret = ["sk", "FAKE_TEST_TOKEN_timestamp_1234"].join("-"), unsafeTimestamp = `2026-10-09 (${secret})`;
    expect(() => parseSqliteRecoveryIdentity({ ...expectedIdentity, seedCreatedAt: unsafeTimestamp })).toThrow(/invalid-input/);
    const db = new Database(source);
    db.exec("DROP TRIGGER store_events_update_guard"); db.prepare("UPDATE store_events SET created_at=?").run(unsafeTimestamp); db.close();
    const result = await rehearseSqliteRestore({ source, destination, seed, expectedIdentity });
    expect(result.recoveryPoint.lastEventAt).toBeNull(); expect(JSON.stringify(result)).not.toContain(secret);
    const invalid = new Database(source);
    invalid.prepare("UPDATE store_seed_identity SET created_at=?").run(unsafeTimestamp); invalid.close();
    await expect(captureSqliteRecoveryIdentity({ source, seed })).rejects.toMatchObject({ code: "identity-mismatch", message: "SQLite recovery identity-mismatch during verify." });
  });
});
