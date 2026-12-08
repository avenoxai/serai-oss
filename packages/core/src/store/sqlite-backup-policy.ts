import { createHash, randomUUID } from "node:crypto";
import { closeSync, fstatSync, fsyncSync, lstatSync, mkdtempSync, realpathSync, openSync, rmSync, statfsSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { HubDataset } from "../types.js";
import { fsyncDirectory, removeLockFileIfStale } from "./file-lock.js";
import { backupSqliteStore, SqliteBackupPublicationError } from "./sqlite-backup.js";
import { parseSqliteRecoveryIdentity, rehearseSqliteRestore, SqliteRecoveryError } from "./sqlite-recovery.js";
import type { SqliteRecoveryCustodyDeclaration, SqliteRecoveryIdentity, SqliteRestoreRehearsalResult } from "./sqlite-recovery.js";
import { validRecoveryEvidence } from "./sqlite-backup-policy-evidence.js";
import { assertDirectoryUnchanged, checkPrivateDirectory, checkedPath, checkRegularFile, directoryInventory, fileEntry, hashPolicyFile, policyFailure, policyJsonBytes, publishPolicyJson, readPolicyJson, safePolicyFailure, sameFile, SqliteBackupPolicyError } from "./sqlite-backup-policy-files.js";

export { SqliteBackupPolicyError } from "./sqlite-backup-policy-files.js";

const DESCRIPTOR = ".serai-backup-policy.json";
const LOCK = ".serai-backup-policy.lock";
const DESCRIPTOR_BYTES = 16 * 1024;
const MANIFEST_BYTES = 128 * 1024;
const COMMIT_BYTES = 4096;
const HASH = /^[a-f0-9]{64}$/u;
const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/u;
const GENERATION = /^(\d{13})-([a-f0-9-]{36})$/u;

export interface SqliteBackupPolicy {
  id: string;
  directory: string;
  /** Conservative freshness uses the start of the completed snapshot's capture interval. */
  maxAgeMs: number;
  /** Maximum desired completed generations. At least the latest usable point is preserved. */
  retainedGenerations: number;
  /** Advisory: includes observed foreign/partial files; never overrides preservation rules. */
  diskBudgetBytes: number;
}

export interface SqliteBackupInspectionLimits {
  /** Default 2048; an incomplete inventory disables retention. */
  maxEntries?: number;
  /** Default 1 GiB across backup files, newest first; unhashed backups are not called usable. */
  maxHashBytes?: number;
}

type RecoveryEvidence = Pick<SqliteRestoreRehearsalResult, "identity" | "recoveryPoint" | "verification" | "drill" | "custody">;

interface PolicyDescriptor {
  formatVersion: 1;
  ownerId: string;
  policyId: string;
  sourcePathHash: string;
  identity: SqliteRecoveryIdentity;
  createdAt: string;
}

export interface SqliteBackupGenerationManifest {
  formatVersion: 1;
  ownerId: string;
  policyId: string;
  generationId: string;
  sourcePathHash: string;
  identity: SqliteRecoveryIdentity;
  runtimeVersion: string;
  snapshotStartedAt: string;
  snapshotCompletedAt: string;
  verifiedAt: string;
  snapshot: { file: string; bytes: number; sha256: string };
  policy: Omit<SqliteBackupPolicy, "directory">;
  recoveryEvidence: RecoveryEvidence;
}

interface GenerationCommit {
  formatVersion: 1;
  ownerId: string;
  policyId: string;
  generationId: string;
  manifestSha256: string;
}

export interface SqliteBackupGenerationInspection {
  generationId: string;
  status: "usable" | "incomplete" | "tampered" | "unverified_limit" | "unavailable";
  reason?: string;
  manifest?: SqliteBackupGenerationManifest;
}

export interface SqliteBackupPolicyInspection {
  status: "ready" | "stale" | "unavailable" | "limited";
  policy: SqliteBackupPolicy;
  identity: SqliteRecoveryIdentity;
  latestUsable: null | {
    generationId: string;
    path: string;
    snapshotStartedAt: string;
    snapshotCompletedAt: string;
    verifiedAt: string;
    ageMs: number;
    freshness: "fresh" | "stale" | "clock_skew";
    applicationVerification: "recorded_for_identical_bytes";
    runtimeVersion: string;
    recoveryEvidence: RecoveryEvidence;
  };
  generations: SqliteBackupGenerationInspection[];
  preservedUnknownEntries: number;
  concurrentRun: boolean;
  disk: { budgetMode: "advisory"; budgetBytes: number; observedBytes: number; overBudget: boolean; unmeasuredEntries: number; availableBytes: number | null };
  inspection: { readOnly: true; entriesInspected: number; maxEntries: number; truncated: boolean; hashedBytes: number; maxHashBytes: number; complete: boolean };
  limits: string[];
}

export interface InspectSqliteBackupPolicyOptions {
  policy: SqliteBackupPolicy;
  /** Independently retained identity. A manifest never supplies its own trust anchor. */
  expectedIdentity: SqliteRecoveryIdentity;
  limits?: SqliteBackupInspectionLimits;
}

export type SqliteBackupPolicyStage = "locked" | "snapshot-created" | "application-verified" | "manifest-published" | "completed" | "retention-started";

export interface RunSqliteBackupPolicyOptions extends InspectSqliteBackupPolicyOptions {
  source: string;
  seed: HubDataset;
  custody?: SqliteRecoveryCustodyDeclaration;
  /** Exact immutable build/revision recommended; missing provenance stays visible. */
  runtimeVersion?: string;
  signal?: AbortSignal;
  onStage?: (stage: SqliteBackupPolicyStage) => void | Promise<void>;
}

export interface SqliteBackupPolicyRunResult {
  status: "completed";
  generation: SqliteBackupGenerationManifest;
  retention: { status: "applied" | "deferred"; deleted: string[]; reason?: string };
  inspection: SqliteBackupPolicyInspection;
}

function object(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
function integer(value: unknown, minimum: number, maximum = Number.MAX_SAFE_INTEGER): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= minimum && value <= maximum;
}
function timestamp(value: unknown): value is string {
  return typeof value === "string" && value.length <= 30 && Number.isFinite(Date.parse(value));
}
function digest(value: unknown): string { return createHash("sha256").update(JSON.stringify(value)).digest("hex"); }
function fileNames(id: string) { return { snapshot: `serai-backup-${id}.sqlite`, manifest: `serai-backup-${id}.manifest.json`, complete: `serai-backup-${id}.complete.json` }; }

export function parseSqliteBackupPolicy(value: unknown): SqliteBackupPolicy {
  if (!object(value) || Object.keys(value).some((key) => !["id", "directory", "maxAgeMs", "retainedGenerations", "diskBudgetBytes"].includes(key))
    || typeof value.id !== "string" || !/^[A-Za-z0-9][A-Za-z0-9_-]{0,79}$/u.test(value.id)
    || typeof value.directory !== "string" || value.directory.trim() === "" || value.directory.includes("\0")
    || !integer(value.maxAgeMs, 1) || !integer(value.retainedGenerations, 1, 1000) || !integer(value.diskBudgetBytes, 1)) {
    policyFailure("invalid_policy", "A policy requires id, directory, positive maxAgeMs and diskBudgetBytes, and retainedGenerations between 1 and 1000; unknown fields are refused.");
  }
  return { id: value.id, directory: resolve(value.directory), maxAgeMs: value.maxAgeMs, retainedGenerations: value.retainedGenerations, diskBudgetBytes: value.diskBudgetBytes };
}

function identity(value: unknown): value is SqliteRecoveryIdentity {
  try { parseSqliteRecoveryIdentity(value); return true; } catch { return false; }
}

function identityKey(value: SqliteRecoveryIdentity): string {
  return digest([value.formatVersion, value.seedHash, value.seedCreatedAt, value.importManifestHash, value.scopeHash]);
}

function validatedOptions(options: InspectSqliteBackupPolicyOptions) {
  const policy = parseSqliteBackupPolicy(options.policy);
  if (!identity(options.expectedIdentity)) policyFailure("invalid_identity", "An independently captured recovery identity is required; capture it from a trusted source before configuring a policy.");
  const maxEntries = options.limits?.maxEntries ?? 2048;
  const maxHashBytes = options.limits?.maxHashBytes ?? 1024 ** 3;
  if (!integer(maxEntries, 1, 100_000) || !integer(maxHashBytes, 1)) policyFailure("invalid_limits", "Inspection limits must be positive integers; maxEntries cannot exceed 100000.");
  return { policy, maxEntries, maxHashBytes };
}

function descriptorAt(policy: SqliteBackupPolicy, expected: SqliteRecoveryIdentity): PolicyDescriptor {
  const raw = readPolicyJson(join(policy.directory, DESCRIPTOR), DESCRIPTOR_BYTES).value;
  if (!object(raw) || raw.formatVersion !== 1 || typeof raw.ownerId !== "string" || !UUID.test(raw.ownerId)
    || raw.policyId !== policy.id || typeof raw.sourcePathHash !== "string" || !HASH.test(raw.sourcePathHash) || !identity(raw.identity) || !timestamp(raw.createdAt)) {
    policyFailure("untrusted_policy", "The directory does not contain a valid owned policy descriptor; preserve it and choose a new private directory.");
  }
  if (identityKey(raw.identity) !== identityKey(expected)) policyFailure("identity_mismatch", "The policy belongs to another store or scope. Verify the independently retained identity and use a new policy directory for an intentional store or scope change.");
  return raw as unknown as PolicyDescriptor;
}

function validManifest(raw: unknown, id: string, owner: PolicyDescriptor): raw is SqliteBackupGenerationManifest {
  if (!object(raw) || Object.keys(raw).sort().join(",") !== "formatVersion,generationId,identity,ownerId,policy,policyId,recoveryEvidence,runtimeVersion,snapshot,snapshotCompletedAt,snapshotStartedAt,sourcePathHash,verifiedAt"
    || raw.formatVersion !== 1 || raw.ownerId !== owner.ownerId || raw.policyId !== owner.policyId || raw.generationId !== id
    || raw.sourcePathHash !== owner.sourcePathHash || !identity(raw.identity) || identityKey(raw.identity) !== identityKey(owner.identity)
    || typeof raw.runtimeVersion !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._:/@+~-]{0,159}$/u.test(raw.runtimeVersion)
    || !timestamp(raw.snapshotStartedAt) || !timestamp(raw.snapshotCompletedAt) || !timestamp(raw.verifiedAt)
    || Date.parse(raw.snapshotCompletedAt) < Date.parse(raw.snapshotStartedAt) || Date.parse(raw.verifiedAt) < Date.parse(raw.snapshotCompletedAt)
    || Number(id.slice(0, 13)) !== Date.parse(raw.snapshotStartedAt)
    || !object(raw.snapshot) || Object.keys(raw.snapshot).sort().join(",") !== "bytes,file,sha256" || raw.snapshot.file !== fileNames(id).snapshot || !integer(raw.snapshot.bytes, 1) || typeof raw.snapshot.sha256 !== "string" || !HASH.test(raw.snapshot.sha256)
    || !object(raw.recoveryEvidence) || !identity(raw.recoveryEvidence.identity) || identityKey(raw.recoveryEvidence.identity) !== identityKey(owner.identity)
    || !validRecoveryEvidence(raw.recoveryEvidence)) return false;
  if (!object(raw.policy) || Object.keys(raw.policy).sort().join(",") !== "diskBudgetBytes,id,maxAgeMs,retainedGenerations") return false;
  try { if (parseSqliteBackupPolicy({ ...raw.policy, directory: "/policy" }).id !== owner.policyId) return false; }
  catch { return false; }
  const verified = raw.recoveryEvidence.verification as Record<string, unknown>;
  if (verified.sourceRead !== "verified-sealed-copy" || !object(verified.sourceSnapshot)
    || verified.sourceSnapshot.sha256 !== raw.snapshot.sha256 || verified.sourceSnapshot.bytes !== raw.snapshot.bytes) return false;
  return true;
}

function inspectGeneration(directory: string, id: string, owner: PolicyDescriptor, hashBudget: number): { row: SqliteBackupGenerationInspection; hashedBytes: number } {
  const names = fileNames(id);
  let chargedBytes = 0;
  if (![names.snapshot, names.manifest, names.complete].every((name) => fileEntry(join(directory, name)))) {
    return { row: { generationId: id, status: "incomplete", reason: "completion_evidence_missing" }, hashedBytes: 0 };
  }
  try {
    const commit = readPolicyJson(join(directory, names.complete), COMMIT_BYTES).value;
    const manifestRead = readPolicyJson(join(directory, names.manifest), MANIFEST_BYTES);
    if (!object(commit) || commit.formatVersion !== 1 || commit.ownerId !== owner.ownerId || commit.policyId !== owner.policyId || commit.generationId !== id
      || commit.manifestSha256 !== manifestRead.hash || !validManifest(manifestRead.value, id, owner)) {
      return { row: { generationId: id, status: "tampered", reason: "manifest_or_ownership_mismatch" }, hashedBytes: 0 };
    }
    const manifest = manifestRead.value;
    // Any sidecar means this is not the immutable, closed snapshot whose bytes were proven.
    if (["-wal", "-shm", "-journal"].some((suffix) => fileEntry(join(directory, names.snapshot + suffix)))) {
      return { row: { generationId: id, status: "tampered", reason: "snapshot_has_sidecars" }, hashedBytes: 0 };
    }
    const bytes = hashPolicyFile(join(directory, names.snapshot), hashBudget, (attemptedBytes) => { chargedBytes = attemptedBytes; });
    if (bytes.bytes !== manifest.snapshot.bytes || bytes.hash !== manifest.snapshot.sha256) {
      return { row: { generationId: id, status: "tampered", reason: "snapshot_hash_mismatch" }, hashedBytes: bytes.bytes };
    }
    return { row: { generationId: id, status: "usable", manifest }, hashedBytes: bytes.bytes };
  } catch (error) {
    const code = error instanceof SqliteBackupPolicyError ? error.code : "file_unavailable";
    return { row: { generationId: id, status: code === "inspection_limit" ? "unverified_limit" : "unavailable", reason: code }, hashedBytes: chargedBytes };
  }
}

function availableBytes(directory: string): number | null {
  try { const fs = statfsSync(directory); return fs.bavail * fs.bsize; } catch { return null; }
}

/** Read-only inspection: no SQLite open, WAL negotiation, projection refresh, or lock acquisition. */
export function inspectSqliteBackupPolicy(options: InspectSqliteBackupPolicyOptions): SqliteBackupPolicyInspection {
  try { return inspectPolicy(options); }
  catch (error) {
    if (error instanceof SqliteBackupPolicyError) throw error;
    policyFailure("inspection_failed", "Policy inspection could not read complete evidence. No files were changed; check the explicit paths and permissions.");
  }
}

function inspectPolicy(options: InspectSqliteBackupPolicyOptions): SqliteBackupPolicyInspection {
  const { policy, maxEntries, maxHashBytes } = validatedOptions(options);
  const directory = checkedPath(policy.directory, "directory");
  const original = checkPrivateDirectory(directory);
  const owner = descriptorAt(policy, options.expectedIdentity);
  const inventory = directoryInventory(directory, maxEntries);
  const ids = new Set<string>(); let preservedUnknownEntries = 0;
  for (const name of inventory.entries.keys()) {
    if (name === DESCRIPTOR || name === LOCK) continue;
    const match = /^serai-backup-(.+)\.(?:sqlite|manifest\.json|complete\.json)$/u.exec(name);
    if (match?.[1] && GENERATION.test(match[1])) ids.add(match[1]); else preservedUnknownEntries++;
  }
  const generations: SqliteBackupGenerationInspection[] = []; let hashedBytes = 0;
  for (const id of [...ids].sort().reverse()) {
    const result = inspectGeneration(directory, id, owner, maxHashBytes - hashedBytes);
    generations.push(result.row); hashedBytes += result.hashedBytes;
  }
  assertDirectoryUnchanged(directory, original);
  const nextOwner = descriptorAt(policy, options.expectedIdentity);
  if (digest(owner) !== digest(nextOwner)) policyFailure("directory_changed", "The policy descriptor changed during inspection; retry after the writer exits.");
  const latest = generations.find((row) => row.status === "usable")?.manifest;
  const ageMs = latest ? Date.now() - Date.parse(latest.snapshotStartedAt) : 0;
  const freshness = ageMs < 0 ? "clock_skew" : ageMs <= policy.maxAgeMs ? "fresh" : "stale";
  const complete = !inventory.truncated && !generations.some((row) => row.status === "unverified_limit");
  return {
    status: !latest ? (complete ? "unavailable" : "limited") : !complete ? "limited" : freshness === "fresh" ? "ready" : "stale",
    policy, identity: owner.identity,
    latestUsable: latest ? { generationId: latest.generationId, path: join(directory, latest.snapshot.file), snapshotStartedAt: latest.snapshotStartedAt,
      snapshotCompletedAt: latest.snapshotCompletedAt, verifiedAt: latest.verifiedAt, ageMs, freshness, applicationVerification: "recorded_for_identical_bytes",
      runtimeVersion: latest.runtimeVersion, recoveryEvidence: latest.recoveryEvidence } : null,
    generations, preservedUnknownEntries, concurrentRun: inventory.entries.has(LOCK),
    disk: { budgetMode: "advisory", budgetBytes: policy.diskBudgetBytes, observedBytes: inventory.observedBytes, overBudget: inventory.observedBytes > policy.diskBudgetBytes,
      unmeasuredEntries: inventory.unmeasuredEntries + Number(inventory.truncated), availableBytes: availableBytes(directory) },
    inspection: { readOnly: true, entriesInspected: inventory.entries.size, maxEntries, truncated: inventory.truncated, hashedBytes, maxHashBytes, complete },
    limits: ["Application evidence was recorded by an isolated restore rehearsal; status rehashes those bytes but does not repeat the runtime drill.",
      "Checksums detect damage; they are not an authenticity signature against a process able to rewrite this private directory.",
      "The recovery point is within the completed snapshot capture interval; later committed source writes are not included.",
      "Encryption/signing custody and external provider state require separate recovery evidence; declarations are not key-recovery proof.",
      "The byte budget is advisory. Foreign, incomplete, changed, or last-usable generations are never removed to satisfy it.",
      ...(latest?.runtimeVersion === "unrecorded" ? ["The recovery binary/build identity was not recorded; retain the exact compatible runtime separately."] : []),
      ...(inventory.truncated || inventory.unmeasuredEntries ? ["Disk usage is a bounded regular-file scan; directories and uninspected entries may use additional bytes."] : [])]
  };
}

interface PolicyLock { formatVersion: 1; policyId: string; pid: number; nonce: string; createdAt: string }
function validLock(raw: unknown, policyId: string): raw is PolicyLock {
  return object(raw) && raw.formatVersion === 1 && raw.policyId === policyId && integer(raw.pid, 1) && typeof raw.nonce === "string" && UUID.test(raw.nonce) && timestamp(raw.createdAt);
}
function processAlive(pid: number): boolean {
  try { process.kill(pid, 0); return true; } catch (error) { return (error as NodeJS.ErrnoException).code !== "ESRCH"; }
}

async function withPolicyLock<T>(policy: SqliteBackupPolicy, operation: (assertOwned: () => void) => Promise<T>): Promise<T> {
  const lockPath = join(policy.directory, LOCK);
  let fd: number;
  try { fd = openSync(lockPath, "wx", 0o600); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    let previous: unknown;
    try { previous = readPolicyJson(lockPath, COMMIT_BYTES).value; } catch { policyFailure("untrusted_lock", "The policy lock is incomplete or unsafe; preserve it and confirm all policy writers have stopped before an operator removes it."); }
    if (!validLock(previous, policy.id)) policyFailure("untrusted_lock", "The policy lock does not match this policy; it was preserved.");
    if (processAlive(previous.pid)) policyFailure("policy_busy", "Another live process holds the policy lock. Retry after it exits; no backup or retention was started.");
    const nonce = previous.nonce;
    const removed = removeLockFileIfStale(lockPath, (candidate) => {
      try { const current = readPolicyJson(candidate, COMMIT_BYTES, true).value; return validLock(current, policy.id) && current.nonce === nonce && !processAlive(current.pid); }
      catch { return false; }
    });
    if (removed !== "removed" && removed !== "gone") policyFailure("policy_busy", "The interrupted policy lock could not be safely reclaimed; it was preserved.");
    try { fd = openSync(lockPath, "wx", 0o600); }
    catch { policyFailure("policy_busy", "Another process acquired the policy lock; retry after it exits."); }
  }
  const entry = fstatSync(fd);
  const lock: PolicyLock = { formatVersion: 1, policyId: policy.id, pid: process.pid, nonce: randomUUID(), createdAt: new Date().toISOString() };
  const assertOwned = () => {
    const current = readPolicyJson(lockPath, COMMIT_BYTES);
    if (!sameFile(current.entry, entry) || !validLock(current.value, policy.id) || current.value.nonce !== lock.nonce) policyFailure("lock_lost", "The policy lock changed; no further publication or retention is allowed.");
  };
  try {
    writeFileSync(fd, policyJsonBytes(lock, COMMIT_BYTES)); fsyncSync(fd); fsyncDirectory(policy.directory);
    return await operation(assertOwned);
  } finally {
    closeSync(fd);
    try { assertOwned(); unlinkSync(lockPath); } catch { /* An unknown/replacement lock belongs to somebody else. */ }
  }
}

function ensureDescriptor(policy: SqliteBackupPolicy, expected: SqliteRecoveryIdentity, source: string): PolicyDescriptor {
  const sourcePathHash = digest(source);
  if (!fileEntry(join(policy.directory, DESCRIPTOR))) {
    const entries = directoryInventory(policy.directory, 3);
    if (entries.truncated || [...entries.entries.keys()].some((entry) => entry !== LOCK)) policyFailure("unowned_directory", "A new policy requires an empty private directory. Existing files were preserved; use another directory.");
    const descriptor: PolicyDescriptor = { formatVersion: 1, ownerId: randomUUID(), policyId: policy.id, sourcePathHash, identity: expected, createdAt: new Date().toISOString() };
    publishPolicyJson(join(policy.directory, DESCRIPTOR), descriptor, DESCRIPTOR_BYTES);
  }
  const descriptor = descriptorAt(policy, expected);
  if (descriptor.sourcePathHash !== sourcePathHash) policyFailure("source_changed", "This policy is bound to a different source path. Use a new policy directory for an intentional rebind; the existing recovery points were preserved.");
  return descriptor;
}

function retainOwnedGenerations(options: InspectSqliteBackupPolicyOptions, inspection: SqliteBackupPolicyInspection, newId: string, assertOwned: () => void): SqliteBackupPolicyRunResult["retention"] {
  if (!inspection.inspection.complete || !inspection.generations.some((row) => row.generationId === newId && row.status === "usable")) {
    return { status: "deferred", deleted: [], reason: "A complete inventory and freshly rehashed new recovery point are required before retention." };
  }
  const usable = inspection.generations.filter((row) => row.status === "usable" && row.manifest);
  let retained = usable.length; let observedBytes = inspection.disk.observedBytes;
  const removed: string[] = [];
  const owner = descriptorAt(inspection.policy, options.expectedIdentity);
  const anchor = usable.find((row) => row.generationId === newId)!.manifest;
  for (const row of [...usable].reverse()) {
    if (row.generationId === newId || retained <= 1) continue;
    if (retained <= inspection.policy.retainedGenerations && observedBytes <= inspection.policy.diskBudgetBytes) break;
    assertOwned();
    const current = inspectGeneration(inspection.policy.directory, row.generationId, owner, Number.MAX_SAFE_INTEGER);
    if (current.row.status !== "usable" || digest(current.row.manifest) !== digest(row.manifest)) continue;
    const names = fileNames(row.generationId);
    const paths = [names.complete, names.snapshot, names.manifest].map((name) => join(inspection.policy.directory, name));
    const entries = paths.map((path) => checkRegularFile(path));
    assertOwned();
    if (!paths.every((path, index) => sameFile(entries[index]!, lstatSync(path)))) continue;
    // The point we keep must still be usable NOW. A valid deletion candidate is not evidence
    // that its replacement survived damage after the original inventory was assembled.
    const retainedAnchor = inspectGeneration(inspection.policy.directory, newId, owner, Number.MAX_SAFE_INTEGER);
    if (retainedAnchor.row.status !== "usable" || digest(retainedAnchor.row.manifest) !== digest(anchor)) {
      return { status: "deferred", deleted: removed, reason: "The retained recovery point changed; older usable backups were preserved." };
    }
    assertOwned();
    // Recheck deletion candidates AFTER the potentially large retained-anchor hash. Matching
    // inodes before that scan cannot establish that those names/bytes still belong to us now.
    if (!paths.every((path, index) => {
      const now = checkRegularFile(path); const before = entries[index]!;
      return sameFile(now, before) && now.size === before.size && now.mtimeMs === before.mtimeMs && now.ctimeMs === before.ctimeMs;
    })) continue;
    // Retire completion evidence first. A crash cannot leave a marker pointing at a removed backup.
    unlinkSync(paths[0]!); fsyncDirectory(inspection.policy.directory);
    unlinkSync(paths[1]!); unlinkSync(paths[2]!); fsyncDirectory(inspection.policy.directory);
    removed.push(row.generationId); retained--; observedBytes -= entries.reduce((sum, entry) => sum + entry.size, 0);
  }
  return { status: "applied", deleted: removed };
}

/** Explicit online snapshot, isolated application rehearsal, completed evidence, then conservative retention. */
export async function runSqliteBackupPolicy(options: RunSqliteBackupPolicyOptions): Promise<SqliteBackupPolicyRunResult> {
  const progress: { stage: string; directory?: string; generationId?: string } = { stage: "validate" };
  try { return await runPolicy(options, progress); }
  catch (error) {
    let snapshotExists: boolean | undefined; let completedEvidenceExists: boolean | undefined;
    if (progress.directory && progress.generationId) {
      const names = fileNames(progress.generationId);
      try { snapshotExists = Boolean(fileEntry(join(progress.directory, names.snapshot))); completedEvidenceExists = Boolean(fileEntry(join(progress.directory, names.complete))); }
      catch { /* Unknown is distinct from claiming no published path exists. */ }
    }
    const detail = { stage: progress.stage, generationId: progress.generationId, snapshotExists, completedEvidenceExists };
    const rawCode = (error as NodeJS.ErrnoException | null)?.code;
    if (error instanceof SqliteBackupPolicyError) {
      const sanitized = safePolicyFailure(rawCode);
      throw new SqliteBackupPolicyError(sanitized.code, sanitized.message, detail);
    }
    const knownRecovery = error instanceof SqliteRecoveryError && ["invalid-input", "source-unavailable", "destination-exists", "unsupported-schema", "identity-mismatch", "engine-integrity", "application-integrity", "custody-failed", "aborted", "io-error", "publication-durability"].includes(error.code);
    const code = error instanceof SqliteBackupPublicationError ? "publication_durability"
      : knownRecovery ? `recovery_${error.code.replace(/-/gu, "_")}`
      : rawCode === "ENOSPC" ? "disk_full" : rawCode === "EIO" ? "disk_io" : rawCode === "EACCES" || rawCode === "EPERM" ? "permission_denied"
      : rawCode === "EEXIST" ? "destination_occupied" : rawCode === "SQLITE_BUSY" || rawCode === "SQLITE_LOCKED" ? "store_busy" : "operation_failed";
    // Driver errors may embed stored table names, SQL or constraint details. Callback bodies
    // are arbitrary too. Keep only this category and observed publication facts, never cause.
    throw new SqliteBackupPolicyError(code, "The backup policy could not complete this stage. Preserve any published files; no incomplete generation authorizes retention or cutover.", detail);
  }
}

async function runPolicy(options: RunSqliteBackupPolicyOptions, progress: { stage: string; directory?: string; generationId?: string }): Promise<SqliteBackupPolicyRunResult> {
  const { policy } = validatedOptions(options);
  if (options.signal?.aborted) policyFailure("interrupted", "The policy run was cancelled before any copy or retention work started.");
  const runtimeVersion = options.runtimeVersion ?? "unrecorded";
  if (!/^[A-Za-z0-9][A-Za-z0-9._:/@+~-]{0,159}$/u.test(runtimeVersion)) policyFailure("invalid_runtime_version", "Runtime version must be a safe immutable version/revision token of at most 160 characters.");
  const source = checkedPath(options.source, "file");
  const sourceEntry = lstatSync(source);
  const directory = checkedPath(policy.directory, "directory", true);
  const directoryEntry = checkPrivateDirectory(directory);
  progress.directory = directory; progress.stage = "lock";
  const check = (assertOwned: () => void) => {
    if (options.signal?.aborted) policyFailure("interrupted", "The policy run was interrupted. Published partial files were preserved and do not replace a completed recovery point.");
    assertDirectoryUnchanged(directory, directoryEntry); assertOwned();
    checkedPath(source, "file");
    if (!sameFile(sourceEntry, lstatSync(source))) policyFailure("source_changed", "The source file was renamed or replaced during backup; existing recovery points were preserved.");
  };
  const result = await withPolicyLock(policy, async (assertOwned) => {
    const owner = ensureDescriptor(policy, options.expectedIdentity, source);
    const stage = async (value: SqliteBackupPolicyStage) => {
      try { await options.onStage?.(value); }
      catch { policyFailure("observer_failed", "A policy progress observer failed; its error body was withheld and any published evidence was preserved."); }
      check(assertOwned);
    };
    await stage("locked");
    const snapshotStartedAt = new Date().toISOString();
    const generationId = `${Date.parse(snapshotStartedAt)}-${randomUUID()}`;
    progress.generationId = generationId; progress.stage = "snapshot";
    const names = fileNames(generationId);
    const snapshotPath = join(directory, names.snapshot);
    await backupSqliteStore(source, snapshotPath);
    const snapshotCompletedAt = new Date().toISOString();
    check(assertOwned);
    const before = hashPolicyFile(snapshotPath, Number.MAX_SAFE_INTEGER);
    await stage("snapshot-created");
    progress.stage = "application-verification";
    const rehearsalDirectory = realpathSync(mkdtempSync(join(tmpdir(), "serai-backup-policy-drill-")));
    const rehearsalEntry = checkPrivateDirectory(rehearsalDirectory);
    let proof: SqliteRestoreRehearsalResult;
    try {
      // The shared sealed-source mode copies only this CLOSED, SHA-pinned online snapshot to
      // its private candidate. SQLite read-only connections may still create WAL/SHM beside
      // their input, so a completed generation must never receive a subsequent SQLite open.
      if (["-wal", "-shm", "-journal"].some((suffix) => fileEntry(snapshotPath + suffix))) policyFailure("snapshot_changed", "The closed snapshot acquired sidecars before rehearsal; it was preserved without completion evidence.");
      proof = await rehearseSqliteRestore({ source: snapshotPath, sourceSnapshot: { sha256: before.hash, bytes: before.bytes }, destination: join(rehearsalDirectory, "candidate.sqlite"), seed: options.seed,
        expectedIdentity: options.expectedIdentity, custody: options.custody, signal: options.signal });
    } finally {
      // This directory was created by this invocation solely for disposable drill copies.
      if (sameFile(rehearsalEntry, lstatSync(rehearsalDirectory))) rmSync(rehearsalDirectory, { recursive: true, force: true });
    }
    check(assertOwned);
    const after = hashPolicyFile(snapshotPath, Number.MAX_SAFE_INTEGER);
    if (after.hash !== before.hash || !sameFile(before.entry, after.entry)) policyFailure("snapshot_changed", "The snapshot changed while its application proof was recorded; it is not a completed generation.");
    await stage("application-verified");
    const assertSnapshot = () => {
      const current = hashPolicyFile(snapshotPath, Number.MAX_SAFE_INTEGER);
      if (current.hash !== after.hash || !sameFile(current.entry, after.entry)
        || ["-wal", "-shm", "-journal"].some((suffix) => fileEntry(snapshotPath + suffix))) policyFailure("snapshot_changed", "The proven snapshot changed before completion; it was preserved without authorizing retention.");
    };
    assertSnapshot();
    const manifest: SqliteBackupGenerationManifest = {
      formatVersion: 1, ownerId: owner.ownerId, policyId: policy.id, generationId, sourcePathHash: owner.sourcePathHash,
      identity: proof.identity, runtimeVersion, snapshotStartedAt, snapshotCompletedAt, verifiedAt: new Date().toISOString(),
      snapshot: { file: names.snapshot, bytes: after.bytes, sha256: after.hash },
      policy: { id: policy.id, maxAgeMs: policy.maxAgeMs, retainedGenerations: policy.retainedGenerations, diskBudgetBytes: policy.diskBudgetBytes },
      recoveryEvidence: { identity: proof.identity, recoveryPoint: proof.recoveryPoint, verification: proof.verification, drill: proof.drill, custody: proof.custody }
    };
    if (!validManifest(manifest, generationId, owner)) policyFailure("invalid_evidence", "The rehearsal did not return complete compatible recovery evidence; no completed generation was published.");
    progress.stage = "manifest-publication";
    const manifestSha256 = publishPolicyJson(join(directory, names.manifest), manifest, MANIFEST_BYTES);
    await stage("manifest-published");
    assertSnapshot(); progress.stage = "completion-publication";
    const commit: GenerationCommit = { formatVersion: 1, ownerId: owner.ownerId, policyId: policy.id, generationId, manifestSha256 };
    publishPolicyJson(join(directory, names.complete), commit, COMMIT_BYTES);
    await stage("completed");
    const inspectOptions = { policy, expectedIdentity: options.expectedIdentity, limits: options.limits };
    const beforeRetention = inspectSqliteBackupPolicy(inspectOptions);
    await stage("retention-started");
    progress.stage = "retention";
    const retention = retainOwnedGenerations(inspectOptions, beforeRetention, generationId, () => check(assertOwned));
    return { status: "completed" as const, generation: manifest, retention, inspection: inspectSqliteBackupPolicy(inspectOptions) };
  });
  // The inspection was taken under this invocation's own cooperative lock. It did not observe
  // a competing writer, and that lock has been released before the result is returned.
  result.inspection.concurrentRun = false;
  return result;
}
