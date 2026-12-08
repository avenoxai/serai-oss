import { createHash } from "node:crypto";
import type { SupabaseClient } from "@supabase/supabase-js";
import { hasGovernancePrivilege, resolveActorAccess } from "../access.js";
import { redactSecretsForEmbedding } from "../encryption.js";
import { isoInstantToEpochNanos } from "../iso-instant.js";
import { createReceipt, sha256, stableJson } from "../receipt.js";
import type { AgentSurface, HubDataset, ToolCallReceipt, UUID } from "../types.js";
import type { ColdTierManifestLedgerInput, ColdTierManifestLedgerPage } from "./cold-evidence.js";
import {
  activeLifecycleHolds,
  type LifecycleHold,
  type LifecycleReceiptStore
} from "./plan.js";

export const COLD_TIER_FORMAT = "serai-cold-evidence.v1";
export const DEFAULT_COLD_TIER_BUCKET = "serai-lifecycle-cold";
export const COLD_TIER_DROP_TOOL = "hub_lifecycle_drop_hot_partition";

export type ColdTierHotDropDenialReason =
  | "safe_v1_cannot_authorize_hot_drop"
  | "safe_v2_artifact_required"
  | "hot_cold_coverage_unverified";

export class ColdTierHotDropAuthorizationError extends Error {
  readonly status = "denied" as const;

  constructor(
    readonly reason: ColdTierHotDropDenialReason,
    detail: string
  ) {
    super(`Cold-tier hot drop denied [${reason}]: ${detail}.`);
    this.name = "ColdTierHotDropAuthorizationError";
  }
}

export type ColdTierManifestStatus =
  | "upload-failed"
  | "upload-verified"
  | "restore-failed"
  | "restore-verified"
  | "drop-failed"
  | "dropped";

export interface ColdEvidenceRow extends Record<string, unknown> {
  id: UUID;
  occurredAt: string;
}

export interface ColdTierRestoreRecord {
  targetId: string;
  status: "failed" | "verified";
  /** Rows whose complete archive integrity was verified; zero on any failed drill. */
  rowCount: number;
  /** A readback can expose partial writes even when the overall drill failed. */
  observedRowCount?: number;
  expectedRowCount?: number;
  targetCoverage?: "complete" | "partial" | "mismatch" | "empty" | "unknown" | "not-written";
  failureStage?: "object-read" | "archive-verification" | "target-write" | "target-read" | "target-verification";
  contentHash?: string;
  merkleRoot?: string;
  verifiedAt: string;
  error?: string;
}

/**
 * Reserved proof shape for the future safe-v2 verifier. The current safe-v1
 * archive/restore path never emits this attestation, even when a caller supplies
 * a future-looking schemaVersion string.
 */
export interface ColdTierHotColdCoverage {
  version: "cold-tier-hot-cold-coverage.v1";
  status: "verified";
  verifiedAt: string;
  hot: {
    rowCount: number;
    contentHash: string;
    merkleRoot: string;
    rowIdsHash: string;
  };
  cold: {
    rowCount: number;
    contentHash: string;
    merkleRoot: string;
    rowIdsHash: string;
  };
}

export interface ColdTierManifest {
  id: UUID;
  workspaceId: UUID;
  projectId?: UUID;
  registryId: string;
  partitionKey: string;
  format: typeof COLD_TIER_FORMAT;
  schemaVersion: string;
  storageProvider: "supabase-storage";
  encryption: "provider-managed-at-rest";
  bucket: string;
  objectPath: string;
  objectUri: string;
  rowCount: number;
  bytes: number;
  minOccurredAt: string;
  maxOccurredAt: string;
  contentHash: string;
  merkleRoot: string;
  rowIdsHash: string;
  manifestHash: string;
  sourceReceiptIds: UUID[];
  status: ColdTierManifestStatus;
  sealedAt: string;
  uploadVerifiedAt?: string;
  lastRestore?: ColdTierRestoreRecord;
  hotColdCoverage?: ColdTierHotColdCoverage;
  droppedAt?: string;
  dropApprovalId?: UUID;
  error?: string;
}

export interface ColdTierObjectStore {
  readonly provider: "supabase-storage";
  readonly bucket: string;
  objectUri(path: string): string;
  put(path: string, bytes: Uint8Array, contentType: string): Promise<void>;
  get(path: string): Promise<Uint8Array>;
  /** Abort/cancel the object read at the byte budget; required by interactive audit readers. */
  getBounded?(path: string, maxBytes: number): Promise<Uint8Array>;
}

export interface ColdTierRestoreTarget {
  readonly id: string;
  readonly isolated: true;
  write(rows: ColdEvidenceRow[]): Promise<void>;
  read(): Promise<ColdEvidenceRow[]>;
}

export interface ColdTierHotPartitionDropExecutor {
  dropExactPartition(input: {
    workspaceId: UUID;
    projectId?: UUID;
    manifestId: UUID;
    registryId: string;
    partitionKey: string;
    objectPath: string;
    expectedRowCount: number;
    expectedContentHash: string;
    expectedRowIdsHash: string;
    manifestHash: string;
  }): Promise<{ droppedRows: number }>;
}

export interface ColdTierLifecycleStore extends LifecycleReceiptStore {
  consumeApproval?(approvalId: UUID, receiptId: UUID, consumedAt?: string): unknown;
  readColdTierManifestReceipts?(input: ColdTierManifestLedgerInput): Promise<ColdTierManifestLedgerPage>;
  readColdEvidencePartition?(input: {
    workspaceId: UUID;
    projectId?: UUID;
    registryId: string;
    partitionKey: string;
  }): Promise<{ rows: ColdEvidenceRow[]; sourceReceiptIds: UUID[] }>;
}

/** Storage may intentionally return 404 for an inaccessible private object. */
export class ColdTierObjectNotFoundError extends Error {
  constructor(message = "Cold-tier object was not found or is not accessible.") {
    super(message);
    this.name = "ColdTierObjectNotFoundError";
  }
}

export class ColdTierObjectReadBudgetExceededError extends Error {
  constructor() {
    super("Cold-tier object exceeds its read byte budget.");
    this.name = "ColdTierObjectReadBudgetExceededError";
  }
}

/** Consume at most the approved archive bytes; cancel on an oversized or failed stream. */
export async function readBoundedColdEvidenceStream(
  stream: ReadableStream<Uint8Array>,
  maxBytes: number
): Promise<Uint8Array> {
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 1) throw new RangeError("Cold-tier byte budget must be positive.");
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  try {
    for (;;) {
      const result = await reader.read();
      if (result.done) break;
      if (result.value.byteLength > maxBytes - bytes) throw new ColdTierObjectReadBudgetExceededError();
      chunks.push(result.value);
      bytes += result.value.byteLength;
    }
  } catch (error) {
    try { await reader.cancel(); } catch { /* preserve the original failure */ }
    throw error;
  } finally {
    reader.releaseLock();
  }
  const result = new Uint8Array(bytes);
  let offset = 0;
  for (const chunk of chunks) { result.set(chunk, offset); offset += chunk.byteLength; }
  return result;
}

function coldTierStorageReadError(error: unknown): Error {
  const code = error as { code?: string; error?: string; status?: number; statusCode?: number | string } | null;
  if (code && (Number(code.status) === 404 || Number(code.statusCode) === 404 ||
    [code.code, code.error, code.statusCode].some((value) => value === "NoSuchKey" || value === "NoSuchBucket" || value === "not_found"))) {
    return new ColdTierObjectNotFoundError();
  }
  return new Error("Supabase Storage cold download failed.");
}

export interface SealColdEvidenceInput {
  workspaceId: UUID;
  projectId?: UUID;
  actorId: UUID;
  surface?: AgentSurface;
  registryId: string;
  partitionKey: string;
  schemaVersion: string;
  rows: ColdEvidenceRow[];
  sourceReceiptIds: UUID[];
  now?: string;
}

export interface SealColdEvidenceFromStoreInput {
  workspaceId: UUID;
  projectId?: UUID;
  actorId: UUID;
  surface?: AgentSurface;
  registryId: string;
  partitionKey: string;
  schemaVersion?: string;
  now?: string;
}

export interface ColdTierOperationResult {
  manifest: ColdTierManifest;
  receipt: ToolCallReceipt;
  existing: boolean;
  error?: string;
}

interface ColdTierEnvelope {
  format: typeof COLD_TIER_FORMAT;
  schemaVersion: string;
  registryId: string;
  partitionKey: string;
  rows: ColdEvidenceRow[];
}

const FORBIDDEN_COLD_KEYS = /^(plaintext|ciphertext|authTag|nonce|aad|secretValue|accessToken|refreshToken|password)$/i;

function assertIso(value: string, label: string): void {
  if (!Number.isFinite(Date.parse(value))) throw new Error(`${label} must be an ISO timestamp.`);
}

function uuidFromHash(value: unknown): UUID {
  const hash = sha256(value);
  return [
    hash.slice(0, 8),
    hash.slice(8, 12),
    `5${hash.slice(13, 16)}`,
    `${["8", "9", "a", "b"][Number.parseInt(hash[16]!, 16) % 4]}${hash.slice(17, 20)}`,
    hash.slice(20, 32)
  ].join("-");
}

function sha256Bytes(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

class ColdTierObjectAlreadyExistsError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ColdTierObjectAlreadyExistsError";
  }
}

function errorMessage(error: unknown): string {
  try {
    const message = error instanceof Error ? error.message : String(error);
    if (typeof message === "string" && message.length > 0) return message;
  } catch {
    // Unknown storage failures may have hostile getters or no string coercion.
  }
  return "Cold-tier storage operation failed with an unreadable error.";
}

function isColdTierObjectAlreadyExistsError(error: unknown): boolean {
  try {
    if (error instanceof ColdTierObjectAlreadyExistsError) return true;
    if (!error || typeof error !== "object") {
      return /(?:already exists|duplicate|conflict)/i.test(String(error));
    }
    const candidate = error as {
      status?: unknown;
      statusCode?: unknown;
      code?: unknown;
      message?: unknown;
    };
    if (
      Number(candidate.status) === 409 ||
      Number(candidate.statusCode) === 409 ||
      String(candidate.code ?? "") === "409"
    ) {
      return true;
    }
    return /(?:already exists|duplicate|conflict)/i.test(String(candidate.message ?? ""));
  } catch {
    // An unreadable rejection is not evidence of an immutable-object conflict.
    return false;
  }
}

async function putColdTierObjectOrVerifyExisting(
  objectStore: ColdTierObjectStore,
  path: string,
  bytes: Uint8Array,
  contentType: string
): Promise<void> {
  try {
    await objectStore.put(path, bytes, contentType);
    return;
  } catch (error) {
    if (!isColdTierObjectAlreadyExistsError(error)) throw error;

    let existing: Uint8Array;
    try {
      existing = await objectStore.get(path);
    } catch (readError) {
      throw new Error(
        `Cold-tier object ${path} reported an immutable conflict but its existing bytes could not be verified: ${errorMessage(readError)}`
      );
    }
    if (
      existing.byteLength !== bytes.byteLength ||
      sha256Bytes(existing) !== sha256Bytes(bytes)
    ) {
      throw new Error(
        `Cold-tier object conflict at ${path}: existing bytes do not match the intended content hash and byte count.`
      );
    }
  }
}

function safeSegment(value: string): string {
  if (typeof value !== "string") throw new Error(`Cold-tier path segment is invalid: ${value}.`);
  const normalized = value.trim().replace(/[^A-Za-z0-9._=-]+/g, "-").replace(/^-+|-+$/g, "");
  if (!normalized || normalized === "." || normalized === "..") {
    throw new Error(`Cold-tier path segment is invalid: ${value}.`);
  }
  return normalized;
}

function walkColdValue(value: unknown, path = "$"): void {
  if (Array.isArray(value)) {
    value.forEach((entry, index) => walkColdValue(entry, `${path}[${index}]`));
    return;
  }
  if (!value || typeof value !== "object") return;
  for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
    if (FORBIDDEN_COLD_KEYS.test(key)) {
      throw new Error(`Cold evidence contains forbidden raw payload field at ${path}.${key}.`);
    }
    walkColdValue(child, `${path}.${key}`);
  }
}

function orderedColdRows(rows: ColdEvidenceRow[]): ColdEvidenceRow[] {
  if (rows.length === 0) throw new Error("Cold evidence partition requires at least one row.");
  const ids = new Set<string>();
  for (const row of rows) {
    if (typeof row.id !== "string" || !row.id.trim()) throw new Error("Cold evidence row id is required.");
    if (ids.has(row.id)) throw new Error(`Duplicate cold evidence row id: ${row.id}.`);
    ids.add(row.id);
    assertIso(row.occurredAt, `Cold evidence row ${row.id} occurredAt`);
    walkColdValue(row);
    const secretScan = redactSecretsForEmbedding(stableJson(row));
    if (secretScan.redacted) {
      throw new Error(
        `Cold evidence row ${row.id} contains secret-looking material (${secretScan.types.join(", ")}).`
      );
    }
  }
  return [...rows].sort((left, right) =>
    left.occurredAt < right.occurredAt ? -1 : left.occurredAt > right.occurredAt ? 1 :
    left.id < right.id ? -1 : left.id > right.id ? 1 : 0
  );
}

function merkleRoot(rows: ColdEvidenceRow[]): string {
  if (rows.length === 0) {
    return sha256("empty");
  }
  let level = rows.map((row) => sha256(row));
  while (level.length > 1) {
    const next: string[] = [];
    for (let index = 0; index < level.length; index += 2) {
      next.push(sha256({ left: level[index], right: level[index + 1] ?? level[index] }));
    }
    level = next;
  }
  return level[0]!;
}

function encodeEnvelope(envelope: ColdTierEnvelope): Uint8Array {
  return new TextEncoder().encode(stableJson(envelope));
}

function decodeEnvelope(bytes: Uint8Array): ColdTierEnvelope {
  let parsed: unknown;
  try {
    parsed = JSON.parse(new TextDecoder().decode(bytes));
  } catch {
    throw new Error("Cold-tier object is not valid JSON.");
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("Cold-tier object envelope is malformed.");
  }
  const envelope = parsed as Partial<ColdTierEnvelope>;
  if (
    envelope.format !== COLD_TIER_FORMAT ||
    typeof envelope.schemaVersion !== "string" ||
    typeof envelope.registryId !== "string" ||
    typeof envelope.partitionKey !== "string" ||
    !Array.isArray(envelope.rows)
  ) {
    throw new Error("Cold-tier object envelope is malformed.");
  }
  return envelope as ColdTierEnvelope;
}

function isColdTierManifest(value: unknown): value is ColdTierManifest {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const manifest = value as Partial<ColdTierManifest>;
  return (
    typeof manifest.id === "string" &&
    typeof manifest.workspaceId === "string" &&
    typeof manifest.registryId === "string" &&
    typeof manifest.partitionKey === "string" &&
    manifest.format === COLD_TIER_FORMAT &&
    typeof manifest.manifestHash === "string" &&
    typeof manifest.contentHash === "string" &&
    typeof manifest.status === "string"
  );
}

/**
 * Who may seal or restore cold-tier evidence (B-COLDTIER-SEAT). A seal uploads a closed evidence
 * partition into immutable storage and freezes its manifest in a write receipt. A restore writes the
 * archive into an isolated target and appends a write receipt that moves the manifest's latest
 * status, which is what the hot-partition drop reads: `restore-verified` is its precondition and
 * `restore-failed` locks it. Neither is open to a read-only seat. The rule is the write bar of the
 * janitor apply gate (`assertJanitorApplySeat`) and of lifecycle holds (the hold seat gate in
 * `plan.ts`): a write-privileged seat (owner, admin, or editor) in the workspace the call names.
 * Viewer, operator, disabled, seatless and foreign-workspace actors are refused. A resource-level
 * grant is not a seat.
 *
 * Every entry point checks it before anything else reads or writes, including input validation,
 * the durable partition read, the receipt lazy-load and the manifest lookup. A refused seat uploads
 * nothing, touches no restore target, appends no receipt, makes no backend call, and gets the same
 * message whether or not the partition or manifest exists. The seat is judged at the time of the
 * call. Inspecting manifests (the drop approval plan, lifecycle health) stays open to every seat,
 * and the hot drop keeps its stricter owner/admin system-maintenance gate.
 */
function assertColdTierWriteSeat(
  dataset: HubDataset,
  input: { workspaceId: UUID; actorId: UUID },
  action: "seal" | "restore"
): void {
  const access = resolveActorAccess(dataset, input.workspaceId, input.actorId);
  if (!access.role || !access.permissions.includes("write")) {
    throw new Error(
      `Cold-tier ${action} requires a write-privileged seat (owner, admin, or editor); got ${access.role ?? "no active role"}. ` +
        "Read-only seats may inspect cold-tier manifests but cannot seal or restore them."
    );
  }
}

function sameScope(
  resource: { workspaceId: UUID; projectId?: UUID },
  scope: { workspaceId: UUID; projectId?: UUID }
): boolean {
  return resource.workspaceId === scope.workspaceId &&
    (resource.projectId ?? "") === (scope.projectId ?? "");
}

export function listColdTierManifests(
  dataset: HubDataset,
  scope?: { workspaceId: UUID; projectId?: UUID }
): ColdTierManifest[] {
  const latest = new Map<UUID, { manifest: ColdTierManifest; at: bigint; sequence: number; receiptId: UUID }>();
  for (const receipt of dataset.receipts) {
    const manifest = receipt.metadata?.coldTierManifest;
    if (!isColdTierManifest(manifest) || (scope && !sameScope(manifest, scope))) continue;
    const at = isoInstantToEpochNanos(receipt.completedAt ?? receipt.startedAt);
    if (at === null) continue;
    const sequence = receipt.sequence ?? 0;
    const prior = latest.get(manifest.id);
    if (!prior || at > prior.at || (at === prior.at && (sequence > prior.sequence ||
      (sequence === prior.sequence && receipt.id > prior.receiptId)))) {
      latest.set(manifest.id, { manifest, at, sequence, receiptId: receipt.id });
    }
  }
  return [...latest.values()]
    .map((entry) => entry.manifest)
    .sort((left, right) => {
      const a = isoInstantToEpochNanos(left.sealedAt);
      const b = isoInstantToEpochNanos(right.sealedAt);
      return a !== null && b !== null && a !== b ? a < b ? 1 : -1 :
             right.id < left.id ? -1 : right.id > left.id ? 1 : 0;
    });
}

function manifestReceipt(
  store: ColdTierLifecycleStore,
  input: {
    manifest: ColdTierManifest;
    actorId: UUID;
    surface?: AgentSurface;
    toolName: string;
    riskLevel: ToolCallReceipt["riskLevel"];
    status: ToolCallReceipt["status"];
    operationKey: string;
    completedAt: string;
    input: Record<string, unknown>;
    receiptId?: UUID;
  }
): ToolCallReceipt {
  return store.appendReceipt(createReceipt({
    id: input.receiptId,
    workspaceId: input.manifest.workspaceId,
    projectId: input.manifest.projectId,
    actorId: input.actorId,
    toolName: input.toolName,
    riskLevel: input.riskLevel,
    status: input.status,
    completedAt: input.completedAt,
    idempotencyKey: `${input.operationKey}:${input.status}`,
    input: input.input,
    outputHash: input.manifest.manifestHash,
    metadata: {
      coldTierManifest: input.manifest,
      coldTierOperationKey: input.operationKey,
      manifestId: input.manifest.id,
      registryId: input.manifest.registryId,
      partitionKey: input.manifest.partitionKey,
      rowCount: input.manifest.rowCount,
      bytes: input.manifest.bytes,
      surface: input.surface
    }
  }));
}

function existingOperation(
  dataset: HubDataset,
  operationKey: string
): { manifest: ColdTierManifest; receipt: ToolCallReceipt } | undefined {
  const receipt = dataset.receipts.find((candidate) =>
    candidate.metadata?.coldTierOperationKey === operationKey &&
    candidate.status === "executed" &&
    isColdTierManifest(candidate.metadata?.coldTierManifest)
  );
  return receipt
    ? { manifest: receipt.metadata!.coldTierManifest as ColdTierManifest, receipt }
    : undefined;
}

function closedMonthlyPartition(
  partitionKey: string,
  now: string
): { start: string; end: string } {
  const match = /^(\d{4})-(\d{2})$/.exec(partitionKey);
  if (!match) throw new Error("Cold-tier partitionKey must use YYYY-MM.");
  const year = Number(match[1]);
  const month = Number(match[2]);
  if (month < 1 || month > 12) throw new Error("Cold-tier partitionKey month must be between 01 and 12.");
  const startMs = Date.UTC(year, month - 1, 1);
  const endMs = Date.UTC(year, month, 1);
  assertIso(now, "Cold-tier partition clock");
  if (endMs > Date.parse(now)) {
    throw new Error(`Cold-tier partition ${partitionKey} is not closed yet.`);
  }
  return {
    start: new Date(startMs).toISOString(),
    end: new Date(endMs).toISOString()
  };
}

function safeReceiptColdRows(
  dataset: HubDataset,
  input: {
    workspaceId: UUID;
    projectId?: UUID;
    partitionKey: string;
    now: string;
  }
): { rows: ColdEvidenceRow[]; sourceReceiptIds: UUID[] } {
  const bounds = closedMonthlyPartition(input.partitionKey, input.now);
  const receipts = dataset.receipts.filter((receipt) =>
    sameScope(receipt, input) &&
    receipt.startedAt >= bounds.start &&
    receipt.startedAt < bounds.end
  );
  return {
    rows: receipts.map((receipt) => ({
      id: receipt.id,
      occurredAt: receipt.startedAt,
      completedAt: receipt.completedAt,
      toolName: receipt.toolName,
      riskLevel: receipt.riskLevel,
      status: receipt.status,
      inputHash: receipt.inputHash,
      outputHash: receipt.outputHash,
      previousReceiptHash: receipt.previousReceiptHash,
      receiptHash: receipt.receiptHash,
      sequence: receipt.sequence
    })),
    sourceReceiptIds: receipts.map((receipt) => receipt.id)
  };
}

export async function sealColdEvidencePartitionFromStore(
  store: ColdTierLifecycleStore,
  objectStore: ColdTierObjectStore,
  input: SealColdEvidenceFromStoreInput
): Promise<ColdTierOperationResult> {
  // Before validation and the durable partition read: a refused seat learns nothing about the partition.
  assertColdTierWriteSeat(store.snapshot(), input, "seal");
  if (input.registryId !== "table:tool_call_receipts") {
    throw new Error(`Cold-tier source reader does not support ${input.registryId}; the first pilot is table:tool_call_receipts.`);
  }
  const now = input.now ?? new Date().toISOString();
  closedMonthlyPartition(input.partitionKey, now);
  const source = store.readColdEvidencePartition
    ? await store.readColdEvidencePartition(input)
    : safeReceiptColdRows(store.snapshot(), { ...input, now });
  if (source.rows.length === 0) {
    throw new Error(`Cold-tier partition ${input.registryId} ${input.partitionKey} has no rows in scope.`);
  }
  return sealColdEvidencePartitionOnStore(store, objectStore, {
    ...input,
    schemaVersion: input.schemaVersion ?? "tool_call_receipts.safe.v1",
    rows: source.rows,
    sourceReceiptIds: source.sourceReceiptIds,
    now
  });
}

export async function sealColdEvidencePartitionOnStore(
  store: ColdTierLifecycleStore,
  objectStore: ColdTierObjectStore,
  input: SealColdEvidenceInput
): Promise<ColdTierOperationResult> {
  assertColdTierWriteSeat(store.snapshot(), input, "seal");
  if (typeof input.registryId !== "string" || !input.registryId.trim()) throw new Error("Cold-tier registryId is required.");
  if (typeof input.schemaVersion !== "string" || !input.schemaVersion.trim()) throw new Error("Cold-tier schemaVersion is required.");
  const rows = orderedColdRows(input.rows);
  const rowIds = rows.map((row) => row.id);
  const sourceReceiptIds = [...new Set(input.sourceReceiptIds)].sort((a, b) => a < b ? -1 : a > b ? 1 : 0);
  if (sourceReceiptIds.length === 0) {
    throw new Error("Cold evidence seal requires source receipt provenance.");
  }
  const envelope: ColdTierEnvelope = {
    format: COLD_TIER_FORMAT,
    schemaVersion: input.schemaVersion,
    registryId: input.registryId,
    partitionKey: input.partitionKey,
    rows
  };
  const bytes = encodeEnvelope(envelope);
  const contentHash = sha256Bytes(bytes);
  const manifestId = uuidFromHash({
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    registryId: input.registryId,
    partitionKey: input.partitionKey,
    contentHash
  });
  const operationKey = `cold-tier-seal:${manifestId}:${contentHash}`;
  const before = store.snapshot();
  const existing = existingOperation(before, operationKey);
  if (existing) return { ...existing, existing: true };

  const sealedAt = input.now ?? new Date().toISOString();
  assertIso(sealedAt, "Cold-tier seal clock");
  const objectPath = [
    safeSegment(input.workspaceId),
    safeSegment(input.projectId ?? "workspace-global"),
    safeSegment(input.registryId),
    safeSegment(input.partitionKey),
    `${contentHash}.json`
  ].join("/");
  const base = {
    id: manifestId,
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    registryId: input.registryId,
    partitionKey: input.partitionKey,
    format: COLD_TIER_FORMAT as typeof COLD_TIER_FORMAT,
    schemaVersion: input.schemaVersion,
    storageProvider: objectStore.provider,
    encryption: "provider-managed-at-rest" as const,
    bucket: objectStore.bucket,
    objectPath,
    objectUri: objectStore.objectUri(objectPath),
    rowCount: rows.length,
    bytes: bytes.byteLength,
    minOccurredAt: rows[0]!.occurredAt,
    maxOccurredAt: rows.at(-1)!.occurredAt,
    contentHash,
    merkleRoot: merkleRoot(rows),
    rowIdsHash: sha256(rowIds),
    sourceReceiptIds,
    sealedAt
  };
  const manifestHash = sha256(base);
  let manifest: ColdTierManifest;
  try {
    await putColdTierObjectOrVerifyExisting(
      objectStore,
      objectPath,
      bytes,
      "application/json"
    );
    const readback = await objectStore.get(objectPath);
    if (sha256Bytes(readback) !== contentHash || readback.byteLength !== bytes.byteLength) {
      throw new Error("Cold-tier upload readback does not match the sealed content hash and byte count.");
    }
    manifest = {
      ...base,
      manifestHash,
      status: "upload-verified",
      uploadVerifiedAt: sealedAt
    };
  } catch (error) {
    manifest = {
      ...base,
      manifestHash,
      status: "upload-failed",
      error: errorMessage(error)
    };
  }
  const receipt = manifestReceipt(store, {
    manifest,
    actorId: input.actorId,
    surface: input.surface,
    toolName: "hub_lifecycle_seal_cold_partition",
    riskLevel: "write",
    status: manifest.status === "upload-verified" ? "executed" : "failed",
    operationKey,
    completedAt: sealedAt,
    receiptId: before.receipts.some((candidate) => candidate.id === manifest.id)
      ? undefined
      : manifest.id,
    input: {
      manifestId: manifest.id,
      registryId: manifest.registryId,
      partitionKey: manifest.partitionKey,
      contentHash: manifest.contentHash,
      sourceReceiptIds
    }
  });
  return {
    manifest,
    receipt,
    existing: false,
    error: manifest.error
  };
}

function validateEnvelopeAgainstManifest(
  bytes: Uint8Array,
  manifest: ColdTierManifest
): ColdEvidenceRow[] {
  if (sha256Bytes(bytes) !== manifest.contentHash || bytes.byteLength !== manifest.bytes) {
    throw new Error("Cold-tier object content hash or byte count does not match its manifest.");
  }
  const envelope = decodeEnvelope(bytes);
  if (
    envelope.schemaVersion !== manifest.schemaVersion ||
    envelope.registryId !== manifest.registryId ||
    envelope.partitionKey !== manifest.partitionKey
  ) {
    throw new Error("Cold-tier object identity does not match its manifest.");
  }
  const rows = orderedColdRows(envelope.rows);
  if (
    rows.length !== manifest.rowCount ||
    rows[0]!.occurredAt !== manifest.minOccurredAt ||
    rows.at(-1)!.occurredAt !== manifest.maxOccurredAt ||
    sha256(rows.map((row) => row.id)) !== manifest.rowIdsHash ||
    merkleRoot(rows) !== manifest.merkleRoot
  ) {
    throw new Error("Cold-tier object row count, bounds, ids, or Merkle root do not match its manifest.");
  }
  return rows;
}

/**
 * Read-side verification only. This does not attest full receipt reconstruction, an isolated
 * restore, or permission to retire hot rows. Keep the seal hash and archive wire format intact.
 */
export function verifyColdTierManifest(manifest: ColdTierManifest): void {
  if (
    manifest.format !== COLD_TIER_FORMAT || manifest.storageProvider !== "supabase-storage" ||
    manifest.encryption !== "provider-managed-at-rest" || typeof manifest.bucket !== "string" || !manifest.bucket.trim() ||
    !Number.isSafeInteger(manifest.rowCount) || manifest.rowCount < 1 ||
    !Number.isSafeInteger(manifest.bytes) || manifest.bytes < 1 ||
    !Array.isArray(manifest.sourceReceiptIds) || manifest.sourceReceiptIds.length === 0 ||
    !manifest.sourceReceiptIds.every((id) => typeof id === "string" && id.trim()) ||
    [manifest.contentHash, manifest.rowIdsHash, manifest.merkleRoot, manifest.manifestHash]
      .some((hash) => typeof hash !== "string" || !/^[0-9a-f]{64}$/.test(hash))
  ) throw new Error("Cold-tier sealed manifest is malformed.");
  assertIso(manifest.sealedAt, "Cold-tier manifest seal clock");
  assertIso(manifest.minOccurredAt, "Cold-tier manifest minimum occurrence");
  assertIso(manifest.maxOccurredAt, "Cold-tier manifest maximum occurrence");
  const expectedPath = [
    safeSegment(manifest.workspaceId), safeSegment(manifest.projectId ?? "workspace-global"),
    safeSegment(manifest.registryId), safeSegment(manifest.partitionKey), `${manifest.contentHash}.json`
  ].join("/");
  if (manifest.objectPath !== expectedPath ||
    manifest.objectUri !== `supabase://${manifest.bucket}/${expectedPath}`) {
    throw new Error("Cold-tier sealed object location does not match its scope and content identity.");
  }
  const frozen = {
    id: manifest.id,
    workspaceId: manifest.workspaceId,
    projectId: manifest.projectId,
    registryId: manifest.registryId,
    partitionKey: manifest.partitionKey,
    format: manifest.format,
    schemaVersion: manifest.schemaVersion,
    storageProvider: manifest.storageProvider,
    encryption: manifest.encryption,
    bucket: manifest.bucket,
    objectPath: manifest.objectPath,
    objectUri: manifest.objectUri,
    rowCount: manifest.rowCount,
    bytes: manifest.bytes,
    minOccurredAt: manifest.minOccurredAt,
    maxOccurredAt: manifest.maxOccurredAt,
    contentHash: manifest.contentHash,
    merkleRoot: manifest.merkleRoot,
    rowIdsHash: manifest.rowIdsHash,
    sourceReceiptIds: manifest.sourceReceiptIds,
    sealedAt: manifest.sealedAt
  };
  if (sha256(frozen) !== manifest.manifestHash) {
    throw new Error("Cold-tier sealed manifest integrity does not match its hash.");
  }
}

export function verifyColdEvidenceObject(
  bytes: Uint8Array,
  manifest: ColdTierManifest
): ColdEvidenceRow[] {
  verifyColdTierManifest(manifest);
  return validateEnvelopeAgainstManifest(bytes, manifest);
}

async function coldTierManifestDataset(
  store: ColdTierLifecycleStore,
  scope: { workspaceId: UUID; projectId?: UUID; manifestId: UUID }
): Promise<HubDataset> {
  if (!store.readColdTierManifestReceipts) {
    await store.ensureReceiptsLoaded?.([scope.manifestId]);
    return store.snapshot();
  }
  const page = await store.readColdTierManifestReceipts({ ...scope, limit: 500 });
  if (page.coverage !== "complete") {
    throw new Error("Cold-tier restore/drop requires a complete scoped manifest ledger read; latest outcome is unproven.");
  }
  for (const receipt of page.receipts) {
    const manifest = receipt.metadata?.coldTierManifest;
    if (!sameScope(receipt, scope) || !isColdTierManifest(manifest) || !sameScope(manifest, scope) ||
      manifest.id !== scope.manifestId || receipt.outputHash !== manifest.manifestHash ||
      !Number.isFinite(Date.parse(receipt.completedAt ?? receipt.startedAt))) {
      throw new Error("Cold-tier scoped manifest ledger contains invalid evidence.");
    }
    verifyColdTierManifest(manifest);
  }
  const dataset = store.snapshot();
  return {
    ...dataset,
    // Replace this manifest's cache view, retaining holds, approvals and every unrelated receipt.
    // Never merge fetched evidence into the runtime or bless an unpersisted cached success.
    receipts: [...dataset.receipts.filter((receipt) => {
      const manifest = receipt.metadata?.coldTierManifest;
      return !isColdTierManifest(manifest) || !sameScope(manifest, scope) || manifest.id !== scope.manifestId;
    }), ...page.receipts]
  };
}

export async function restoreColdEvidencePartitionOnStore(
  store: ColdTierLifecycleStore,
  objectStore: ColdTierObjectStore,
  target: ColdTierRestoreTarget,
  input: {
    workspaceId: UUID;
    projectId?: UUID;
    actorId: UUID;
    surface?: AgentSurface;
    manifestId: UUID;
    now?: string;
  }
): Promise<ColdTierOperationResult> {
  // Before the receipt lazy-load and the manifest lookup: a missing manifest reads the same.
  assertColdTierWriteSeat(store.snapshot(), input, "restore");
  if (!target.isolated) throw new Error("Cold-tier restore target must be isolated.");
  const manifestDataset = await coldTierManifestDataset(store, input);
  const current = listColdTierManifests(manifestDataset, input)
    .find((candidate) => candidate.id === input.manifestId);
  if (!current) throw new Error(`Cold-tier manifest ${input.manifestId} was not found in scope.`);
  if (current.status === "upload-failed") {
    throw new Error(`Cold-tier manifest ${input.manifestId} has no verified upload.`);
  }
  const operationKey = `cold-tier-restore:${current.id}:${current.manifestHash}:${target.id}`;
  const existing = existingOperation(manifestDataset, operationKey);
  if (existing) return { ...existing, existing: true };

  const verifiedAt = input.now ?? new Date().toISOString();
  assertIso(verifiedAt, "Cold-tier restore clock");
  let manifest: ColdTierManifest;
  let failureStage: NonNullable<ColdTierRestoreRecord["failureStage"]> = "object-read";
  let observedRows: ColdEvidenceRow[] | undefined;
  let expectedRows: ColdEvidenceRow[] | undefined;
  try {
    const bytes = await objectStore.get(current.objectPath);
    failureStage = "archive-verification";
    const rows = validateEnvelopeAgainstManifest(bytes, current);
    expectedRows = rows;
    failureStage = "target-write";
    await target.write(rows);
    failureStage = "target-read";
    observedRows = await target.read();
    failureStage = "target-verification";
    const restored = orderedColdRows(observedRows);
    const restoredBytes = encodeEnvelope({
      format: COLD_TIER_FORMAT,
      schemaVersion: current.schemaVersion,
      registryId: current.registryId,
      partitionKey: current.partitionKey,
      rows: restored
    });
    if (
      restored.length !== current.rowCount ||
      sha256Bytes(restoredBytes) !== current.contentHash ||
      merkleRoot(restored) !== current.merkleRoot
    ) {
      throw new Error("Isolated restore row count, content hash, or Merkle root does not match the manifest.");
    }
    manifest = {
      ...current,
      status: current.status === "dropped" ? "dropped" : "restore-verified",
      error: undefined,
      lastRestore: {
        targetId: target.id,
        status: "verified",
        rowCount: restored.length,
        observedRowCount: restored.length,
        expectedRowCount: current.rowCount,
        targetCoverage: "complete",
        contentHash: current.contentHash,
        merkleRoot: current.merkleRoot,
        verifiedAt
      }
    };
  } catch (error) {
    const message = errorMessage(error);
    // A writer may throw after persisting only part of the target. Observe it once when possible,
    // but never turn a failed write/read into a verified drill or mask the original failure.
    if (failureStage === "target-write" && !observedRows) {
      try { observedRows = await target.read(); } catch { /* extent remains unknown */ }
    }
    let targetCoverage: NonNullable<ColdTierRestoreRecord["targetCoverage"]> =
      failureStage === "object-read" || failureStage === "archive-verification" ? "not-written" : "unknown";
    if (Array.isArray(observedRows)) {
      let isExactSubset = false;
      try {
        const expected = new Map(expectedRows?.map((row) => [row.id, sha256(row)]));
        const seen = new Set<string>();
        isExactSubset = observedRows.every((row) => {
          if (!row || seen.has(row.id) || expected.get(row.id) !== sha256(row)) return false;
          seen.add(row.id);
          return true;
        });
      } catch { /* malformed target rows are mismatches, never a second unrecorded failure */ }
      targetCoverage = observedRows.length === 0 ? "empty" : !isExactSubset ? "mismatch"
        : observedRows.length < current.rowCount ? "partial" : "complete";
    }
    manifest = {
      ...current,
      status: current.status === "dropped" ? "dropped" : "restore-failed",
      error: message,
      lastRestore: {
        targetId: target.id,
        status: "failed",
        rowCount: 0,
        observedRowCount: Array.isArray(observedRows) ? observedRows.length : undefined,
        expectedRowCount: current.rowCount,
        targetCoverage,
        failureStage,
        verifiedAt,
        error: message
      }
    };
  }
  const receipt = manifestReceipt(store, {
    manifest,
    actorId: input.actorId,
    surface: input.surface,
    toolName: "hub_lifecycle_restore",
    riskLevel: "write",
    status: manifest.lastRestore?.status === "verified" ? "executed" : "failed",
    operationKey,
    completedAt: verifiedAt,
    input: {
      manifestId: manifest.id,
      manifestHash: manifest.manifestHash,
      targetId: target.id
    }
  });
  return { manifest, receipt, existing: false, error: manifest.error };
}

function globMatches(pattern: string, value: string): boolean {
  const escaped = pattern
    .replace(/[.+?^${}()|[\]\\]/g, "\\$&")
    .replace(/\*/g, ".*");
  return new RegExp(`^${escaped}$`).test(value);
}

function holdBlocksManifest(hold: LifecycleHold, manifest: ColdTierManifest): boolean {
  if (hold.registryId && hold.registryId !== manifest.registryId) return false;
  if (hold.candidateId && hold.candidateId !== manifest.id) return false;
  if (hold.artifactPattern && !globMatches(hold.artifactPattern, manifest.objectPath)) return false;
  return Boolean(hold.registryId || hold.candidateId || hold.artifactPattern);
}

export function coldTierDropInputHash(manifest: ColdTierManifest): string {
  return sha256({
    toolName: COLD_TIER_DROP_TOOL,
    manifestId: manifest.id,
    manifestHash: manifest.manifestHash,
    registryId: manifest.registryId,
    partitionKey: manifest.partitionKey,
    contentHash: manifest.contentHash
  });
}

export type ColdTierHotDropAuthorization =
  | {
      status: "allowed";
      artifactVersion: number;
      coverage: ColdTierHotColdCoverage;
    }
  | {
      status: "denied";
      reason: ColdTierHotDropDenialReason;
      detail: string;
    };

function safeReceiptArtifactVersion(schemaVersion: string): number | undefined {
  const match = /^tool_call_receipts\.safe\.v([1-9]\d*)$/.exec(schemaVersion);
  if (!match) return undefined;
  const version = Number(match[1]);
  return Number.isSafeInteger(version) ? version : undefined;
}

export function assessColdTierHotDropAuthorization(
  manifest: ColdTierManifest
): ColdTierHotDropAuthorization {
  const artifactVersion = safeReceiptArtifactVersion(manifest.schemaVersion);
  if (artifactVersion === 1) {
    return {
      status: "denied",
      reason: "safe_v1_cannot_authorize_hot_drop",
      detail: "safe-v1 omits actor, session, and full-hash inputs required to reconstruct deleted receipts"
    };
  }
  if (artifactVersion === undefined || artifactVersion < 2) {
    return {
      status: "denied",
      reason: "safe_v2_artifact_required",
      detail: "hot deletion requires a complete tool_call_receipts.safe.v2-or-newer artifact"
    };
  }

  const coverage = manifest.hotColdCoverage;
  const sourceReceiptIds = [...new Set(manifest.sourceReceiptIds)].sort((a, b) => a < b ? -1 : a > b ? 1 : 0);
  const coverageMatches = coverage?.version === "cold-tier-hot-cold-coverage.v1" &&
    coverage.status === "verified" &&
    Number.isFinite(Date.parse(coverage.verifiedAt)) &&
    coverage.hot.rowCount === manifest.rowCount &&
    coverage.hot.rowCount === sourceReceiptIds.length &&
    coverage.cold.rowCount === manifest.rowCount &&
    coverage.hot.contentHash === manifest.contentHash &&
    coverage.cold.contentHash === manifest.contentHash &&
    coverage.hot.merkleRoot === manifest.merkleRoot &&
    coverage.cold.merkleRoot === manifest.merkleRoot &&
    coverage.hot.rowIdsHash === manifest.rowIdsHash &&
    coverage.hot.rowIdsHash === sha256(sourceReceiptIds) &&
    coverage.cold.rowIdsHash === manifest.rowIdsHash;
  if (!coverageMatches) {
    return {
      status: "denied",
      reason: "hot_cold_coverage_unverified",
      detail: "safe-v2-or-newer hot and cold row counts and integrity hashes are not jointly verified"
    };
  }
  return { status: "allowed", artifactVersion, coverage };
}

function assertColdTierHotDropAuthorized(manifest: ColdTierManifest): void {
  const decision = assessColdTierHotDropAuthorization(manifest);
  if (decision.status === "denied") {
    throw new ColdTierHotDropAuthorizationError(decision.reason, decision.detail);
  }
}

function validateDropApproval(
  dataset: HubDataset,
  manifest: ColdTierManifest,
  input: {
    actorId: UUID;
    surface?: AgentSurface;
    approvalId: UUID;
    now: string;
  }
): string | undefined {
  const approval = dataset.approvals.find((candidate) => candidate.id === input.approvalId);
  if (!approval) return "drop approval was not found";
  if (!sameScope(approval, manifest)) return "drop approval scope does not match the manifest";
  if (approval.actorId !== input.actorId) return "drop approval actor does not match";
  if (approval.surface && approval.surface !== input.surface) return "drop approval surface does not match";
  if (approval.toolName !== COLD_TIER_DROP_TOOL || approval.riskLevel !== "destructive") {
    return "drop approval is not bound to the destructive cold-tier drop tool";
  }
  if (approval.status !== "approved") return `drop approval is ${approval.status}, not approved`;
  if (approval.expiresAt !== undefined) {
    const expiresAt = Date.parse(approval.expiresAt);
    if (!Number.isFinite(expiresAt)) return "drop approval expiry is invalid";
    if (expiresAt <= Date.parse(input.now)) return "drop approval has expired";
  }
  if (approval.consumedAt) return "drop approval has already been consumed";
  if (approval.inputHash !== coldTierDropInputHash(manifest)) {
    return "drop approval input hash does not match the sealed manifest";
  }
  return undefined;
}

export async function dropColdTierHotPartitionOnStore(
  store: ColdTierLifecycleStore,
  executor: ColdTierHotPartitionDropExecutor,
  input: {
    workspaceId: UUID;
    projectId?: UUID;
    actorId: UUID;
    surface?: AgentSurface;
    manifestId: UUID;
    approvalId: UUID;
    systemAuthorityId: string;
    /**
     * Trusted runtime configuration, never request input. The authenticated actor and
     * derived authority id must both bind to this value.
     */
    trustedSystemMaintenanceActorId?: UUID;
    now?: string;
  }
): Promise<ColdTierOperationResult> {
  const trustedActorId = typeof input.trustedSystemMaintenanceActorId === "string" ? input.trustedSystemMaintenanceActorId.trim() : undefined;
  if (!trustedActorId || trustedActorId !== input.actorId) {
    throw new Error(
      "Cold-tier drop requires trusted system maintenance actor configuration matching the authenticated actor."
    );
  }
  const expectedAuthorityId = `system-maintenance:${trustedActorId}`;
  if (input.systemAuthorityId !== expectedAuthorityId) {
    throw new Error(
      `Cold-tier system authorityId must be derived from trusted runtime configuration; expected ${expectedAuthorityId}.`
    );
  }
  const dataset = await coldTierManifestDataset(store, input);
  const access = resolveActorAccess(dataset, input.workspaceId, input.actorId);
  if (!hasGovernancePrivilege(access.role)) {
    throw new Error(
      `Cold-tier drop system authority requires an owner or admin actor; got ${access.role ?? "no active role"}.`
    );
  }
  const current = listColdTierManifests(dataset, input)
    .find((candidate) => candidate.id === input.manifestId);
  if (!current) throw new Error(`Cold-tier manifest ${input.manifestId} was not found in scope.`);
  const now = input.now ?? new Date().toISOString();
  assertIso(now, "Cold-tier drop clock");
  if (current.status === "dropped") {
    const receipt = dataset.receipts.find((candidate) =>
      candidate.metadata?.coldTierOperationKey === `cold-tier-drop:${current.id}:${current.manifestHash}`
    );
    if (!receipt) throw new Error(`Dropped cold-tier manifest ${current.id} has no drop receipt.`);
    return { manifest: current, receipt, existing: true };
  }
  if (current.status !== "restore-verified" || current.lastRestore?.status !== "verified") {
    throw new Error("Cold-tier hot drop requires a successful isolated restore for the current manifest.");
  }
  const holds = activeLifecycleHolds(dataset, input, now).filter((hold) => holdBlocksManifest(hold, current));
  if (holds.length > 0) {
    throw new Error(`Cold-tier hot drop is blocked by lifecycle hold(s): ${holds.map((hold) => hold.id).join(", ")}.`);
  }
  const approvalError = validateDropApproval(dataset, current, {
    actorId: input.actorId,
    surface: input.surface,
    approvalId: input.approvalId,
    now
  });
  if (approvalError) throw new Error(`Cold-tier hot drop denied: ${approvalError}.`);
  assertColdTierHotDropAuthorized(current);

  const operationKey = `cold-tier-drop:${current.id}:${current.manifestHash}`;
  let manifest: ColdTierManifest;
  try {
    const result = await executor.dropExactPartition({
      workspaceId: current.workspaceId,
      projectId: current.projectId,
      manifestId: current.id,
      registryId: current.registryId,
      partitionKey: current.partitionKey,
      objectPath: current.objectPath,
      expectedRowCount: current.rowCount,
      expectedContentHash: current.contentHash,
      expectedRowIdsHash: current.rowIdsHash,
      manifestHash: current.manifestHash
    });
    if (result.droppedRows !== current.rowCount) {
      throw new Error(
        `Hot partition executor dropped ${result.droppedRows} rows; manifest requires exactly ${current.rowCount}.`
      );
    }
    manifest = {
      ...current,
      status: "dropped",
      droppedAt: now,
      dropApprovalId: input.approvalId,
      error: undefined
    };
  } catch (error) {
    manifest = {
      ...current,
      status: "drop-failed",
      dropApprovalId: input.approvalId,
      error: errorMessage(error)
    };
  }
  const receipt = manifestReceipt(store, {
    manifest,
    actorId: input.actorId,
    surface: input.surface,
    toolName: COLD_TIER_DROP_TOOL,
    riskLevel: "destructive",
    status: manifest.status === "dropped" ? "executed" : "failed",
    operationKey,
    completedAt: now,
    input: {
      manifestId: current.id,
      manifestHash: current.manifestHash,
      approvalId: input.approvalId,
      systemAuthorityId: input.systemAuthorityId
    }
  });
  if (manifest.status === "dropped") {
    store.consumeApproval?.(input.approvalId, receipt.id, now);
  }
  return { manifest, receipt, existing: false, error: manifest.error };
}

export function createSupabaseColdTierHotPartitionDropExecutor(
  client: Pick<SupabaseClient, "rpc">
): ColdTierHotPartitionDropExecutor {
  return {
    async dropExactPartition(input) {
      if (input.registryId !== "table:tool_call_receipts") {
        throw new Error(`Supabase cold-tier drop does not support ${input.registryId}.`);
      }
      const { data, error } = await client.rpc("drop_frozen_tool_receipt_partition", {
        p_workspace_id: input.workspaceId,
        p_project_id: input.projectId ?? null,
        p_manifest_id: input.manifestId,
        p_registry_id: input.registryId,
        p_partition_key: input.partitionKey,
        p_object_path: input.objectPath,
        p_expected_row_count: input.expectedRowCount,
        p_expected_row_ids_hash: input.expectedRowIdsHash,
        p_manifest_hash: input.manifestHash
      });
      if (error) throw new Error(`drop_frozen_tool_receipt_partition rpc failed: ${error.message}`);
      const droppedRows = Number(data);
      if (!Number.isSafeInteger(droppedRows) || droppedRows < 0) {
        throw new Error("drop_frozen_tool_receipt_partition rpc returned an invalid row count.");
      }
      return { droppedRows };
    }
  };
}

export function createSupabaseStorageColdTierAdapter(
  client: Pick<SupabaseClient, "storage">,
  bucket = DEFAULT_COLD_TIER_BUCKET
): ColdTierObjectStore {
  if (typeof bucket !== "string" || !bucket.trim()) throw new Error("Cold-tier Supabase Storage bucket is required.");
  return {
    provider: "supabase-storage",
    bucket,
    objectUri: (path) => `supabase://${bucket}/${path}`,
    async put(path, bytes, contentType) {
      const body = bytes.buffer.slice(
        bytes.byteOffset,
        bytes.byteOffset + bytes.byteLength
      ) as ArrayBuffer;
      const { error } = await client.storage.from(bucket).upload(path, body, {
        cacheControl: "31536000",
        contentType,
        upsert: false
      });
      if (error) {
        const message = `Supabase Storage cold upload failed: ${error.message}`;
        if (isColdTierObjectAlreadyExistsError(error)) {
          throw new ColdTierObjectAlreadyExistsError(message);
        }
        throw new Error(message);
      }
    },
    async get(path) {
      const { data, error } = await client.storage.from(bucket).download(path, {}, { cache: "no-store" });
      if (error || !data) {
        throw coldTierStorageReadError(error);
      }
      return new Uint8Array(await data.arrayBuffer());
    },
    async getBounded(path, maxBytes) {
      const { data, error } = await client.storage.from(bucket).download(path, {}, { cache: "no-store" }).asStream();
      if (error || !data) throw coldTierStorageReadError(error);
      return readBoundedColdEvidenceStream(data, maxBytes);
    }
  };
}

export class InMemoryColdTierObjectStore implements ColdTierObjectStore {
  readonly provider = "supabase-storage" as const;
  readonly bucket: string;
  readonly objects = new Map<string, Uint8Array>();

  constructor(bucket = "test-cold-tier") {
    this.bucket = bucket;
  }

  objectUri(path: string): string {
    return `supabase://${this.bucket}/${path}`;
  }

  async put(path: string, bytes: Uint8Array): Promise<void> {
    if (this.objects.has(path)) {
      throw new ColdTierObjectAlreadyExistsError(`Cold-tier object already exists: ${path}.`);
    }
    this.objects.set(path, Uint8Array.from(bytes));
  }

  async get(path: string): Promise<Uint8Array> {
    const bytes = this.objects.get(path);
    if (!bytes) throw new ColdTierObjectNotFoundError();
    return Uint8Array.from(bytes);
  }

  async getBounded(path: string, maxBytes: number): Promise<Uint8Array> {
    const bytes = this.objects.get(path);
    if (!bytes) throw new ColdTierObjectNotFoundError();
    if (bytes.byteLength > maxBytes) throw new ColdTierObjectReadBudgetExceededError();
    return Uint8Array.from(bytes);
  }
}

export class InMemoryColdTierRestoreTarget implements ColdTierRestoreTarget {
  readonly isolated = true as const;
  private rows: ColdEvidenceRow[] = [];

  constructor(readonly id: string) {}

  async write(rows: ColdEvidenceRow[]): Promise<void> {
    this.rows = structuredClone(rows);
  }

  async read(): Promise<ColdEvidenceRow[]> {
    return structuredClone(this.rows);
  }
}

export class ColdTierObjectStoreRestoreTarget implements ColdTierRestoreTarget {
  readonly isolated = true as const;
  private objectPath?: string;
  private isWriting = false;

  constructor(
    readonly id: string,
    private readonly objectStore: ColdTierObjectStore
  ) {
    if (typeof id !== "string" || !id.trim()) throw new Error("Cold-tier restore target id is required.");
  }

  async write(rows: ColdEvidenceRow[]): Promise<void> {
    if (this.isWriting) throw new Error("Cold-tier restore target write is in progress.");
    this.isWriting = true;
    try {
      const ordered = orderedColdRows(rows);
      const bytes = new TextEncoder().encode(stableJson(ordered));
      const candidatePath = [
        "restore-drills",
        safeSegment(this.id),
        `${sha256Bytes(bytes)}.json`
      ].join("/");
      await putColdTierObjectOrVerifyExisting(
        this.objectStore,
        candidatePath,
        bytes,
        "application/json"
      );
      this.objectPath = candidatePath;
    } finally {
      this.isWriting = false;
    }
  }

  async read(): Promise<ColdEvidenceRow[]> {
    if (this.isWriting) throw new Error("Cold-tier restore target write is in progress.");
    if (!this.objectPath) throw new Error("Cold-tier restore target has not been written.");
    const bytes = await this.objectStore.get(this.objectPath);
    const parsed = JSON.parse(new TextDecoder().decode(bytes)) as unknown;
    if (!Array.isArray(parsed)) throw new Error("Cold-tier restore target payload is malformed.");
    return orderedColdRows(parsed as ColdEvidenceRow[]);
  }
}
