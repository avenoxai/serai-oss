import { createHash, randomBytes, randomUUID, verify as verifySignature, type KeyObject } from "node:crypto";
import { closeSync, constants, fstatSync, lstatSync, mkdtempSync, openSync, readSync, rmSync, writeSync, type BigIntStats } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type BetterSqlite3 from "better-sqlite3";
import { peekAgentEnrollmentInDataset } from "../agent-enrollment.js";
import { isHostExecutionTicketApproval } from "../approvals.js";
import { createReceipt, sha256, stableJson } from "../receipt.js";
import type { EncryptedPayload, HubDataset, KeyRecord, ToolCallReceipt } from "../types.js";
import { receiptLedgerKey, recomputeReceiptHash } from "./internal.js";
import { backupSqliteStore, SqliteBackupPublicationError } from "./sqlite-backup.js";
import { capturedReceiptReader, loadSqliteImportBase, readImportManifest, receiptSessionBindings, verifyImportReceiptHash } from "./sqlite-import-base.js";
import { createEmptyDataset } from "./in-memory.js";
import { SQLITE_SCHEMA_VERSION } from "./sqlite-schema.js";
import { SqliteHubStore } from "./sqlite.js";
import { verifySupabaseSqliteImport } from "./supabase-sqlite-import.js";

/** A trusted-source witness, not a new persistent store UUID or a secret-bearing export. */
export interface SqliteRecoveryIdentity {
  formatVersion: 1;
  seedHash: string;
  seedCreatedAt: string;
  importManifestHash: string | null;
  /** Hash of the exact workspace IDs and project ID/workspace bindings. */
  scopeHash: string;
}

/** Pinned by a trusted retained manifest, never freshly inferred from an untrusted source. */
export interface SqliteRecoverySnapshot { sha256: string; bytes: number }

export function parseSqliteRecoverySnapshot(value: unknown): SqliteRecoverySnapshot {
  if (!isRecord(value) || Object.keys(value).sort().join(",") !== "bytes,sha256"
    || typeof value.sha256 !== "string" || !HASH.test(value.sha256)
    || typeof value.bytes !== "number" || !Number.isSafeInteger(value.bytes) || value.bytes < 1) fail("invalid-input", "snapshot");
  return { sha256: value.sha256, bytes: value.bytes };
}

export type SqliteRecoveryCustodyState = "retained-separately" | "not-retained" | "unknown";
export interface SqliteRecoveryCustodyDeclaration {
  encryption?: SqliteRecoveryCustodyState;
  signing?: SqliteRecoveryCustodyState;
  agentTokens?: SqliteRecoveryCustodyState;
  providerCredentials?: SqliteRecoveryCustodyState;
}

/** Explicit probes only. This utility never reads environment keys or credential files. */
export interface SqliteRecoveryCustodyProbes {
  /** Plaintext is hashed immediately and never included in evidence or errors. */
  decrypt?: (payload: EncryptedPayload, key: KeyRecord) => string | Promise<string>;
  /** The operator pins an external Ed25519 public key; SQLite cannot establish that binding. */
  signing?: {
    publicKey: KeyObject;
    sign(challenge: Uint8Array): Uint8Array | Promise<Uint8Array>;
  };
}

export type SqliteRecoveryStage = "snapshot" | "verify" | "drill" | "publish" | "complete";
export type SqliteRecoveryErrorCode = "invalid-input" | "source-unavailable" | "destination-exists"
  | "source-not-sealed" | "snapshot-mismatch"
  | "unsupported-schema" | "identity-mismatch" | "engine-integrity" | "application-integrity"
  | "custody-failed" | "aborted" | "io-error" | "publication-durability";

/** Deliberately does not expose driver/callback error bodies, SQL, key references or seed data. */
export class SqliteRecoveryError extends Error {
  constructor(
    readonly code: SqliteRecoveryErrorCode,
    readonly stage: SqliteRecoveryStage,
    readonly destinationExists = false
  ) {
    super(`SQLite recovery ${code} during ${stage}.`);
    this.name = "SqliteRecoveryError";
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}
const HASH = /^[a-f0-9]{64}$/;
const CANONICAL_TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
function isCanonicalTimestamp(value: unknown): value is string {
  if (typeof value !== "string" || value.length !== 24 || !CANONICAL_TIMESTAMP.test(value)) return false;
  const instant = Date.parse(value);
  return Number.isFinite(instant) && new Date(instant).toISOString() === value;
}

export function parseSqliteRecoveryIdentity(value: unknown): SqliteRecoveryIdentity {
  if (!isRecord(value) || Object.keys(value).sort().join(",") !== "formatVersion,importManifestHash,scopeHash,seedCreatedAt,seedHash"
    || value.formatVersion !== 1 || typeof value.seedHash !== "string" || !HASH.test(value.seedHash)
    || typeof value.scopeHash !== "string" || !HASH.test(value.scopeHash)
    || !isCanonicalTimestamp(value.seedCreatedAt)
    || (value.importManifestHash !== null && (typeof value.importManifestHash !== "string" || !HASH.test(value.importManifestHash)))) {
    throw new SqliteRecoveryError("invalid-input", "verify");
  }
  return { formatVersion: 1, seedHash: value.seedHash, seedCreatedAt: value.seedCreatedAt,
    importManifestHash: value.importManifestHash, scopeHash: value.scopeHash };
}

export function parseSqliteRecoveryCustodyDeclaration(value: unknown): SqliteRecoveryCustodyDeclaration {
  const fields = ["encryption", "signing", "agentTokens", "providerCredentials"];
  if (!isRecord(value) || Object.entries(value).some(([key, state]) => !fields.includes(key)
    || typeof state !== "string" || !["retained-separately", "not-retained", "unknown"].includes(state))) {
    throw new SqliteRecoveryError("invalid-input", "verify");
  }
  return { ...value } as SqliteRecoveryCustodyDeclaration;
}

export interface SqliteRecoveryPoint {
  datasetHash: string;
  journalEvents: number;
  journalSequence: number;
  lastEventAt: string | null;
  workspaceCount: number;
  projectCount: number;
  receipts: number;
  receiptChains: number;
  receiptHeadsHash: string;
  approvals: { total: number; pending: number; finalized: number; uncertainReservations: number; stateHash: string };
  tasks: { total: number; waitingAgent: number; waitingApproval: number; running: number; claimed: number; stateHash: string };
  enrollments: { total: number; resolvable: number; stateHash: string };
}

export interface SqliteRecoveryVerification {
  sourceRead: "online-snapshot" | "verified-sealed-copy";
  sourceSnapshot?: SqliteRecoverySnapshot;
  engine: "integrity-and-foreign-keys-verified";
  runtime: "journal-receipts-and-projections-verified";
  sourceSchema: number;
  candidateSchema: number;
  candidateMutations: string[];
  import: null | {
    status: "verified";
    receiptsVerified: number;
    chainsVerified: number;
    postImportEvents: number;
    currentReceiptsVerified: number;
    currentChainsVerified: number;
    /** Preserve the existing verifier's exclusions without leaking source/provider identities. */
    exclusions: string[];
  };
}

export interface SqliteRecoveryDrill {
  isolated: true;
  persistedReopen: "verified";
  receiptChains: { available: number; tested: number };
  finalizedApprovals: { available: number; tested: number };
  uncertainReservations: { available: number; tested: number };
  pendingApprovals: { available: number; tested: number };
  enrollmentHashes: { available: number; tested: number };
  workflowRoundTrip: "claim-complete-reopen-verified";
  existingTaskState: "preserved";
}

export interface SqliteRecoveryCustodyEvidence {
  encryption: { declaration: SqliteRecoveryCustodyState; proof: "unverified" | "verified" | "no-encrypted-payloads"; payloads: number; tested: number };
  signing: { declaration: SqliteRecoveryCustodyState; proof: "unverified" | "verified-supplied-key"; publicKeyHash?: string };
  agentTokens: { declaration: SqliteRecoveryCustodyState; proof: "unverified" };
  providerCredentials: { declaration: SqliteRecoveryCustodyState; proof: "unverified" };
}

export interface SqliteRestoreRehearsalOptions {
  source: string;
  destination: string;
  /** Exact historical seed; imported stores use createEmptyDataset(). Never guessed. */
  seed: HubDataset;
  expectedIdentity: SqliteRecoveryIdentity;
  /** Only for a completed CLOSED backup with an independently retained exact byte witness. */
  sourceSnapshot?: SqliteRecoverySnapshot;
  /** Optional exact generation witness from a trusted backup evidence manifest. */
  expectedDatasetHash?: string;
  custody?: SqliteRecoveryCustodyDeclaration;
  custodyProbes?: SqliteRecoveryCustodyProbes;
  signal?: AbortSignal;
  maxDrillSamples?: number;
  onStage?: (stage: SqliteRecoveryStage) => void | Promise<void>;
}

export interface SqliteRestoreRehearsalResult {
  status: "verified";
  source: string;
  destination: string;
  identity: SqliteRecoveryIdentity;
  recoveryPoint: SqliteRecoveryPoint;
  verification: SqliteRecoveryVerification;
  drill: SqliteRecoveryDrill;
  custody: SqliteRecoveryCustodyEvidence;
  cutover: "not-performed";
  limits: string[];
}

function fail(code: SqliteRecoveryErrorCode, stage: SqliteRecoveryStage): never {
  throw new SqliteRecoveryError(code, stage);
}
function checkAbort(signal: AbortSignal | undefined, stage: SqliteRecoveryStage): void {
  if (signal?.aborted) fail("aborted", stage);
}
function assertPath(path: string): void {
  if (typeof path !== "string" || !path.trim() || path.includes("\0")) fail("invalid-input", "snapshot");
}
function cleanupOwnedDirectory(path: string): void {
  try { rmSync(path, { recursive: true, force: true }); }
  catch { /* Owner-only staging may survive cleanup failure; never mask a publication outcome. */ }
}
function destinationOccupied(path: string): boolean {
  try { lstatSync(path); return true; }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return false; throw error; }
}
const SIDECARS = ["-wal", "-shm", "-journal"] as const;
function assertDestinationAvailable(path: string): void {
  if (["", ...SIDECARS].some((suffix) => destinationOccupied(path + suffix))) fail("destination-exists", "publish");
}

function sameSourceFile(before: BigIntStats, after: BigIntStats): boolean {
  return before.dev === after.dev && before.ino === after.ino && before.size === after.size
    && before.mtimeNs === after.mtimeNs && before.ctimeNs === after.ctimeNs && after.isFile();
}

/** A closed, independently pinned backup can be copied without opening SQLite on its source. */
function copySealedSnapshot(source: string, candidate: string, witness: SqliteRecoverySnapshot, signal?: AbortSignal): void {
  const noSidecars = (): void => {
    if (SIDECARS.some((suffix) => destinationOccupied(source + suffix))) fail("source-not-sealed", "snapshot");
  };
  noSidecars();
  const initial = lstatSync(source, { bigint: true });
  if (!initial.isFile() || initial.isSymbolicLink()) fail("source-not-sealed", "snapshot");
  if (initial.size !== BigInt(witness.bytes)) fail("snapshot-mismatch", "snapshot");
  const sourceFd = openSync(source, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  let candidateFd: number | undefined;
  try {
    const before = fstatSync(sourceFd, { bigint: true });
    if (!sameSourceFile(initial, before)) fail("snapshot-mismatch", "snapshot");
    candidateFd = openSync(candidate, "wx", 0o600);
    const digest = createHash("sha256"), buffer = Buffer.allocUnsafe(128 * 1024);
    let offset = 0;
    while (offset < witness.bytes) {
      checkAbort(signal, "snapshot");
      const count = readSync(sourceFd, buffer, 0, Math.min(buffer.length, witness.bytes - offset), offset);
      if (!count) fail("snapshot-mismatch", "snapshot");
      digest.update(buffer.subarray(0, count));
      let written = 0;
      while (written < count) {
        const n = writeSync(candidateFd, buffer, written, count - written);
        if (!n) fail("io-error", "snapshot");
        written += n;
      }
      offset += count;
    }
    if (readSync(sourceFd, buffer, 0, 1, offset) !== 0 || digest.digest("hex") !== witness.sha256) fail("snapshot-mismatch", "snapshot");
    const after = fstatSync(sourceFd, { bigint: true }), named = lstatSync(source, { bigint: true });
    if (!sameSourceFile(before, after) || !sameSourceFile(before, named)) fail("snapshot-mismatch", "snapshot");
    noSidecars();
  } finally {
    if (candidateFd !== undefined) closeSync(candidateFd);
    closeSync(sourceFd);
  }
}

async function copyRecoverySource(source: string, candidate: string, witness: SqliteRecoverySnapshot | undefined, signal?: AbortSignal): Promise<void> {
  if (witness) copySealedSnapshot(source, candidate, witness, signal);
  else await backupSqliteStore(source, candidate);
}

function rawDatabase(path: string, readonly = true): BetterSqlite3.Database {
  const Database = createRequire(import.meta.url)("better-sqlite3") as typeof BetterSqlite3;
  return new Database(path, { readonly, fileMustExist: true, timeout: 1_000 });
}

function readCandidateMetadata(path: string) {
  const db = rawDatabase(path);
  try {
    const schema = Number(db.pragma("user_version", { simple: true }));
    // A pre-identity v1 database cannot prove the historical seed even when it is empty.
    if (!Number.isInteger(schema) || schema < 2 || schema > SQLITE_SCHEMA_VERSION) fail("unsupported-schema", "verify");
    const seed = db.prepare("SELECT seed_hash, created_at FROM store_seed_identity WHERE singleton=1").get() as
      { seed_hash: string; created_at: string } | undefined;
    if (!seed || !HASH.test(seed.seed_hash) || !isCanonicalTimestamp(seed.created_at)) fail("identity-mismatch", "verify");
    const manifest = readImportManifest(db);
    const journal = db.prepare("SELECT count(*) AS count, coalesce(max(sequence),0) AS sequence FROM store_events").get() as
      { count: number; sequence: number };
    const tail = db.prepare("SELECT created_at FROM store_events ORDER BY sequence DESC LIMIT 1").get() as
      { created_at: string } | undefined;
    return { schema, seedHash: seed.seed_hash, seedCreatedAt: seed.created_at,
      importManifestHash: manifest ? sha256(manifest) : null, journalEvents: journal.count,
      journalSequence: journal.sequence, lastEventAt: isCanonicalTimestamp(tail?.created_at) ? tail.created_at : null };
  } finally { db.close(); }
}

/** Compatibility belongs to exact archive-verified genesis rows, never new journal receipts. */
function importedLegacyReceiptDigests(path: string): ReadonlyMap<string, string> {
  const digests = new Map<string, string>();
  const db = rawDatabase(path, false);
  try {
    const genesis = createEmptyDataset();
    if (!loadSqliteImportBase(db, genesis)) return digests;
    const bindings = receiptSessionBindings(genesis.sessions), captured = capturedReceiptReader(db);
    for (const receipt of genesis.receipts) {
      const raw = captured(receipt.id);
      const evidence = raw && verifyImportReceiptHash(receipt, bindings.get(receipt.sessionId ?? ""), raw);
      if (!evidence) fail("application-integrity", "verify");
      if (!evidence.native) digests.set(receipt.id, sha256(receipt));
    }
    return digests;
  } finally { db.close(); }
}

function receiptHeads(dataset: HubDataset, legacyDigests: ReadonlyMap<string, string>): Map<string, ToolCallReceipt> {
  const heads = new Map<string, ToolCallReceipt>();
  const ids = new Set<string>();
  for (const receipt of dataset.receipts) {
    const key = receiptLedgerKey(receipt);
    const prior = heads.get(key);
    if (ids.has(receipt.id) || receipt.sequence !== (prior?.sequence ?? 0) + 1
      || receipt.previousReceiptHash !== prior?.receiptHash
      || (recomputeReceiptHash(receipt).receiptHash !== receipt.receiptHash
        && legacyDigests.get(receipt.id) !== sha256(receipt))) fail("application-integrity", "verify");
    ids.add(receipt.id); heads.set(key, receipt);
  }
  return heads;
}

function hashRows(rows: readonly unknown[]): string {
  return sha256(rows.map((row) => sha256(row)).sort());
}

function describeCandidate(path: string, seed: HubDataset) {
  // A sealed byte copy has not passed backupSqliteStore's writable snapshot check yet. Check
  // every private candidate here: SQLite readonly integrity_check skips CHECK constraints.
  const engine = rawDatabase(path, false);
  try {
    if (engine.pragma("integrity_check", { simple: true }) !== "ok"
      || (engine.pragma("foreign_key_check") as unknown[]).length) fail("engine-integrity", "verify");
  } finally { engine.close(); }
  const metadata = readCandidateMetadata(path);
  let importEvidence: SqliteRecoveryVerification["import"] = null;
  if (metadata.importManifestHash) {
    const proof = verifySupabaseSqliteImport(path);
    // Recovery certifies complete application history. An attested import with withheld
    // lineages is useful partial evidence, but cannot satisfy this stronger contract.
    if (proof.status !== "verified") fail("application-integrity", "verify");
    importEvidence = { status: proof.status, receiptsVerified: proof.receiptsVerified,
      chainsVerified: proof.chainsVerified, postImportEvents: proof.postImportEvents,
      currentReceiptsVerified: proof.currentReceiptsVerified, currentChainsVerified: proof.currentChainsVerified,
      exclusions: proof.notCarriedOver.map((item) => item.name) };
  }
  const store = new SqliteHubStore(seed, path, { createIfMissing: false, busyTimeoutMs: 1_000 });
  let dataset: HubDataset;
  try { dataset = structuredClone(store.snapshot()); }
  finally { store.close(); }
  const check = rawDatabase(path);
  try {
    // backupSqliteStore already runs the writable snapshot engine check (including CHECK).
    if (check.pragma("integrity_check", { simple: true }) !== "ok"
      || (check.pragma("foreign_key_check") as unknown[]).length) fail("engine-integrity", "verify");
  } finally { check.close(); }
  const heads = receiptHeads(dataset, importedLegacyReceiptDigests(path));
  const receiptsById = new Map(dataset.receipts.map((receipt) => [receipt.id, receipt]));
  const approvalsById = new Map(dataset.approvals.map((approval) => [approval.id, approval]));
  if (approvalsById.size !== dataset.approvals.length
    || new Set(dataset.workflowTasks.map((task) => task.id)).size !== dataset.workflowTasks.length
    || new Set(dataset.agentEnrollments.map((enrollment) => enrollment.id)).size !== dataset.agentEnrollments.length) fail("application-integrity", "verify");
  for (const approval of dataset.approvals) {
    if (approval.consumedReceiptId) {
      const receipt = receiptsById.get(approval.consumedReceiptId);
      if (!receipt || receipt.workspaceId !== approval.workspaceId || receipt.projectId !== approval.projectId
        || approval.consumptionReservationId !== approval.consumedReceiptId) fail("application-integrity", "verify");
    }
  }
  for (const task of dataset.workflowTasks) {
    if (task.approvalId) {
      const approval = approvalsById.get(task.approvalId);
      if (!approval || approval.workspaceId !== task.workspaceId || approval.projectId !== task.projectId) fail("application-integrity", "verify");
    }
    if (task.claimToken && (!task.claimedByActorId || !task.claimLeaseExpiresAt
      || !Number.isFinite(Date.parse(task.claimLeaseExpiresAt)))) fail("application-integrity", "verify");
  }
  const identity: SqliteRecoveryIdentity = { formatVersion: 1, seedHash: metadata.seedHash,
    seedCreatedAt: metadata.seedCreatedAt, importManifestHash: metadata.importManifestHash,
    scopeHash: sha256({ workspaces: dataset.workspaces.map((workspace) => workspace.id).sort(),
      projects: dataset.projects.map((project) => ({ id: project.id, workspaceId: project.workspaceId }))
        .sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : a.workspaceId < b.workspaceId ? -1 : a.workspaceId > b.workspaceId ? 1 : 0) }) };
  const recoveryPoint: SqliteRecoveryPoint = {
    datasetHash: sha256(dataset), journalEvents: metadata.journalEvents, journalSequence: metadata.journalSequence,
    lastEventAt: metadata.lastEventAt, workspaceCount: dataset.workspaces.length, projectCount: dataset.projects.length,
    receipts: dataset.receipts.length, receiptChains: heads.size,
    receiptHeadsHash: hashRows([...heads.values()].map((receipt) => ({ ledger: receiptLedgerKey(receipt),
      sequence: receipt.sequence, receiptHash: receipt.receiptHash }))),
    approvals: { total: dataset.approvals.length, pending: dataset.approvals.filter((row) => row.status === "pending").length,
      finalized: dataset.approvals.filter((row) => Boolean(row.consumedReceiptId)).length,
      uncertainReservations: dataset.approvals.filter((row) => row.consumptionReservationId && !row.consumedReceiptId).length,
      stateHash: hashRows(dataset.approvals) },
    tasks: { total: dataset.workflowTasks.length, waitingAgent: dataset.workflowTasks.filter((row) => row.status === "waiting_agent").length,
      waitingApproval: dataset.workflowTasks.filter((row) => row.status === "waiting_approval").length,
      running: dataset.workflowTasks.filter((row) => row.status === "running").length,
      claimed: dataset.workflowTasks.filter((row) => Boolean(row.claimToken)).length, stateHash: hashRows(dataset.workflowTasks) },
    enrollments: { total: dataset.agentEnrollments.length,
      resolvable: dataset.agentEnrollments.filter((row) => Boolean(peekAgentEnrollmentInDataset(dataset, row.tokenHash).resolved)).length,
      stateHash: hashRows(dataset.agentEnrollments) }
  };
  const verification: SqliteRecoveryVerification = { sourceRead: "online-snapshot", engine: "integrity-and-foreign-keys-verified",
    runtime: "journal-receipts-and-projections-verified", sourceSchema: metadata.schema, candidateSchema: SQLITE_SCHEMA_VERSION,
    candidateMutations: [...(metadata.schema < SQLITE_SCHEMA_VERSION ? ["forward-schema-migration"] : []), "runtime-WAL-and-projection-open"],
    import: importEvidence };
  return { identity, recoveryPoint, verification, dataset };
}

async function proveCustody(dataset: HubDataset, declarations: SqliteRecoveryCustodyDeclaration,
  probes: SqliteRecoveryCustodyProbes | undefined, signal: AbortSignal | undefined): Promise<SqliteRecoveryCustodyEvidence> {
  const result: SqliteRecoveryCustodyEvidence = {
    encryption: { declaration: declarations.encryption ?? "unknown", proof: dataset.encryptedPayloads.length ? "unverified" : "no-encrypted-payloads",
      payloads: dataset.encryptedPayloads.length, tested: 0 },
    signing: { declaration: declarations.signing ?? "unknown", proof: "unverified" },
    agentTokens: { declaration: declarations.agentTokens ?? "unknown", proof: "unverified" },
    providerCredentials: { declaration: declarations.providerCredentials ?? "unknown", proof: "unverified" }
  };
  try {
    if (probes?.decrypt) {
      const keys = new Map(dataset.keyRecords.map((key) => [key.id, key]));
      for (const payload of dataset.encryptedPayloads) {
        checkAbort(signal, "verify");
        const key = keys.get(payload.keyId);
        if (!key || key.workspaceId !== payload.workspaceId
          || (key.projectId !== undefined && key.projectId !== payload.projectId)) fail("custody-failed", "verify");
        const plaintext = await probes.decrypt(structuredClone(payload), structuredClone(key));
        if (typeof plaintext !== "string" || sha256(plaintext) !== payload.contentHash) fail("custody-failed", "verify");
        result.encryption.tested++;
      }
      if (result.encryption.payloads) result.encryption.proof = "verified";
    }
    if (probes?.signing) {
      checkAbort(signal, "verify");
      const { publicKey } = probes.signing;
      if (publicKey.type !== "public" || publicKey.asymmetricKeyType !== "ed25519") fail("custody-failed", "verify");
      const challenge = randomBytes(32);
      const signature = await probes.signing.sign(Uint8Array.from(challenge));
      if (!verifySignature(null, challenge, publicKey, signature)) fail("custody-failed", "verify");
      result.signing = { ...result.signing, proof: "verified-supplied-key",
        publicKeyHash: sha256(publicKey.export({ type: "spki", format: "der" }).toString("base64")) };
    }
  } catch (error) {
    if (error instanceof SqliteRecoveryError) throw error;
    fail("custody-failed", "verify");
  }
  return result;
}

async function runDrill(path: string, seed: HubDataset, maxSamples: number, signal?: AbortSignal): Promise<SqliteRecoveryDrill> {
  const legacyDigests = importedLegacyReceiptDigests(path);
  const store = new SqliteHubStore(seed, path, { createIfMissing: false, busyTimeoutMs: 1_000 });
  let afterHash: string;
  let result: SqliteRecoveryDrill;
  try {
    const before = structuredClone(store.snapshot());
    const heads = [...receiptHeads(before, legacyDigests).values()];
    const finalized = before.approvals.filter((approval) => Boolean(approval.consumedReceiptId));
    const uncertain = before.approvals.filter((approval) => approval.consumptionReservationId && !approval.consumedReceiptId);
    const pending = before.approvals.filter((approval) => approval.status === "pending" && !isHostExecutionTicketApproval(approval));
    const enrollments = before.agentEnrollments.filter((enrollment) => Boolean(peekAgentEnrollmentInDataset(before, enrollment.tokenHash).resolved));
    for (const head of heads.slice(0, maxSamples)) {
      checkAbort(signal, "drill");
      const next = store.appendReceipt(createReceipt({ workspaceId: head.workspaceId, projectId: head.projectId,
        actorId: head.actorId, sessionId: head.sessionId, toolName: "hub_store_restore_rehearsal", riskLevel: "read",
        status: "executed", input: { isolatedRecoveryDrill: true } }));
      if (next.previousReceiptHash !== head.receiptHash || next.sequence !== head.sequence! + 1) fail("application-integrity", "drill");
    }
    for (const approval of [...finalized.slice(0, maxSamples), ...uncertain.slice(0, maxSamples), ...pending.slice(0, maxSamples)]) {
      checkAbort(signal, "drill");
      if (await store.reserveApprovalConsumption(approval.id, randomUUID())) fail("application-integrity", "drill");
    }
    for (const enrollment of enrollments.slice(0, maxSamples)) {
      checkAbort(signal, "drill");
      const resolved = await store.resolveAgentEnrollment(enrollment.tokenHash);
      if (resolved?.enrollmentId !== enrollment.id) fail("application-integrity", "drill");
    }
    // A fresh isolated scope avoids existing task prerequisites, fleet gates or human decisions.
    // This local task records no provider action; it exercises claim-token/terminal persistence.
    const scope = { workspaceId: `recovery-drill-${randomUUID()}`, actorId: `recovery-drill-${randomUUID()}` };
    const task = store.createWorkflowTask({ ...scope, surface: "cli", kind: "manual", title: "Isolated recovery drill", requiresApproval: false }).task;
    const claimed = store.claimWorkflowTask({ ...scope, taskId: task.id }).task;
    if (!claimed.claimToken || claimed.status !== "running") fail("application-integrity", "drill");
    const completed = store.completeWorkflowTask({ ...scope, taskId: task.id, claimToken: claimed.claimToken,
      expectedVersion: claimed.version, status: "succeeded", safeResult: { isolatedRecoveryDrill: true } }).task;
    if (completed.status !== "succeeded") fail("application-integrity", "drill");
    const after = store.snapshot();
    const previousTasks = after.workflowTasks.filter((row) => row.id !== task.id);
    if (hashRows(previousTasks) !== hashRows(before.workflowTasks)) fail("application-integrity", "drill");
    receiptHeads(after, legacyDigests);
    afterHash = sha256(after);
    const coverage = (count: number) => ({ available: count, tested: Math.min(count, maxSamples) });
    result = { isolated: true, persistedReopen: "verified", receiptChains: coverage(heads.length),
      finalizedApprovals: coverage(finalized.length), uncertainReservations: coverage(uncertain.length),
      pendingApprovals: coverage(pending.length), enrollmentHashes: coverage(enrollments.length),
      workflowRoundTrip: "claim-complete-reopen-verified", existingTaskState: "preserved" };
  } finally { store.close(); }
  const reopened = new SqliteHubStore(seed, path, { createIfMissing: false, busyTimeoutMs: 1_000 });
  try { if (sha256(reopened.snapshot()) !== afterHash) fail("application-integrity", "drill"); }
  finally { reopened.close(); }
  return result;
}

/** Capture only from an explicitly trusted source. All runtime opens occur on a disposable copy. */
export async function captureSqliteRecoveryIdentity(options: {
  source: string; seed: HubDataset; signal?: AbortSignal; sourceSnapshot?: SqliteRecoverySnapshot;
}): Promise<SqliteRecoveryIdentity> {
  assertPath(options.source);
  if (!isRecord(options.seed)) fail("invalid-input", "snapshot");
  const witness = options.sourceSnapshot === undefined ? undefined : parseSqliteRecoverySnapshot(options.sourceSnapshot);
  checkAbort(options.signal, "snapshot");
  const temporary = mkdtempSync(join(tmpdir(), "serai-recovery-identity-"));
  let stage: SqliteRecoveryStage = "snapshot";
  try {
    const candidate = join(temporary, "candidate.sqlite");
    await copyRecoverySource(resolve(options.source), candidate, witness, options.signal);
    stage = "verify";
    checkAbort(options.signal, stage);
    return describeCandidate(candidate, options.seed).identity;
  } catch (error) {
    if (error instanceof SqliteRecoveryError) throw error;
    throw new SqliteRecoveryError(stage === "snapshot" ? "source-unavailable" : "application-integrity", stage);
  } finally { cleanupOwnedDirectory(temporary); }
}

/**
 * Prepare a verified new candidate. Never rebind a runtime or open the source normally. Drills
 * mutate a second disposable copy; the published candidate contains the original recovery point.
 * Abort is cooperative between SQLite operations, not a claim to interrupt synchronous I/O.
 */
export async function rehearseSqliteRestore(options: SqliteRestoreRehearsalOptions): Promise<SqliteRestoreRehearsalResult> {
  assertPath(options.source); assertPath(options.destination);
  if (!isRecord(options.seed)) fail("invalid-input", "snapshot");
  const source = resolve(options.source), destination = resolve(options.destination);
  const expectedIdentity = parseSqliteRecoveryIdentity(options.expectedIdentity);
  const custody = parseSqliteRecoveryCustodyDeclaration(options.custody ?? {});
  const witness = options.sourceSnapshot === undefined ? undefined : parseSqliteRecoverySnapshot(options.sourceSnapshot);
  const maxSamples = options.maxDrillSamples ?? 32;
  if (!Number.isSafeInteger(maxSamples) || maxSamples < 1 || maxSamples > 1_000
    || (options.expectedDatasetHash !== undefined && !HASH.test(options.expectedDatasetHash))) fail("invalid-input", "verify");
  checkAbort(options.signal, "snapshot");
  if (["", ...SIDECARS].some((suffix) => destinationOccupied(destination + suffix))) fail("destination-exists", "snapshot");
  const temporary = mkdtempSync(join(tmpdir(), "serai-restore-rehearsal-"));
  let stage: SqliteRecoveryStage = "snapshot";
  let published = false;
  const enter = async (next: SqliteRecoveryStage): Promise<void> => {
    stage = next; checkAbort(options.signal, stage); await options.onStage?.(stage); checkAbort(options.signal, stage);
  };
  try {
    await enter("snapshot");
    const candidate = join(temporary, "candidate.sqlite");
    await copyRecoverySource(source, candidate, witness, options.signal);
    await enter("verify");
    const proof = describeCandidate(candidate, options.seed);
    proof.verification.sourceRead = witness ? "verified-sealed-copy" : "online-snapshot";
    if (witness) proof.verification.sourceSnapshot = witness;
    if (stableJson(proof.identity) !== stableJson(expectedIdentity)
      || (options.expectedDatasetHash && proof.recoveryPoint.datasetHash !== options.expectedDatasetHash)) fail("identity-mismatch", stage);
    const custodyEvidence = await proveCustody(proof.dataset, custody, options.custodyProbes, options.signal);
    await enter("drill");
    const drillPath = join(temporary, "drill.sqlite");
    await backupSqliteStore(candidate, drillPath);
    const drill = await runDrill(drillPath, options.seed, maxSamples, options.signal);
    await enter("publish");
    assertDestinationAvailable(destination);
    // The candidate can change during custody, drills or the async backup. Bind publication
    // to the reserved snapshot itself, with no awaited work between its proof and the link.
    await backupSqliteStore(candidate, destination, undefined, (snapshotPath) => {
      checkAbort(options.signal, "publish");
      assertDestinationAvailable(destination);
      try {
        const publicationProof = describeCandidate(snapshotPath, options.seed);
        if (stableJson(publicationProof.identity) !== stableJson(proof.identity)
          || stableJson(publicationProof.recoveryPoint) !== stableJson(proof.recoveryPoint)) fail("identity-mismatch", "publish");
      } catch (error) {
        if (error instanceof SqliteRecoveryError) throw new SqliteRecoveryError(error.code, "publish");
        throw error;
      }
      checkAbort(options.signal, "publish");
      assertDestinationAvailable(destination);
    });
    published = true;
    // SQLite sidecar names cannot be reserved atomically with the main-file link. Report any
    // immediately observed race honestly and leave every file for operator inspection.
    if (SIDECARS.some((suffix) => destinationOccupied(destination + suffix))) {
      throw new SqliteRecoveryError("destination-exists", "publish", true);
    }
    // No callback or cancellation point after publication: success owns the completed result.
    return { status: "verified", source, destination, identity: proof.identity, recoveryPoint: proof.recoveryPoint,
      verification: proof.verification, drill, custody: custodyEvidence, cutover: "not-performed",
      limits: ["Historical seed/time/scope identity is not a tamper-proof store UUID; retain this witness independently.",
        witness ? "The sealed source was copied by descriptor under the independently supplied exact byte/hash witness; SQLite never opened it."
          : "SQLite online source reads may create WAL/SHM coordination files; they do not mutate the source logical state.",
        "Schema migration and runtime projection/WAL setup occurred only on private candidates.",
        "Approval deadlines and claim leases keep their original times; restore does not renew authority.",
        "Uncertain external effects remain uncertain; no provider call was made or replayed.",
        "Stored enrollment hashes do not prove possession of separately retained agent tokens.",
        "Signing challenge evidence, when supplied, proves the operator-pinned key only; SQLite has no signer binding.",
        "The new destination must remain isolated: main-file publication and sidecar names are not one atomic operation.",
        "A crash or cleanup failure can leave private temporary rehearsal directories; it never activates the candidate.",
        "Switching all local clients to this candidate and verifying external custody remain operator actions."] };
  } catch (error) {
    if (error instanceof SqliteRecoveryError) throw error;
    const failedStage = stage as SqliteRecoveryStage;
    if (error instanceof SqliteBackupPublicationError && failedStage === "publish") throw new SqliteRecoveryError("publication-durability", failedStage, true);
    const code = (error as NodeJS.ErrnoException).code;
    throw new SqliteRecoveryError(code === "EEXIST" ? "destination-exists"
      : failedStage === "snapshot" ? "source-unavailable"
      : failedStage === "verify" || failedStage === "drill" ? "application-integrity" : "io-error", failedStage, published);
  } finally { cleanupOwnedDirectory(temporary); }
}
