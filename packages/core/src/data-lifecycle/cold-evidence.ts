import { resolveActorAccess } from "../access.js";
import { agentIdentityInScope } from "../actors.js";
import { isoInstantToEpochNanos } from "../iso-instant.js";
import type { HubDataset, ToolCallReceipt, UUID } from "../types.js";
import {
  assessColdTierHotDropAuthorization,
  ColdTierObjectNotFoundError,
  ColdTierObjectReadBudgetExceededError,
  listColdTierManifests,
  verifyColdEvidenceObject,
  verifyColdTierManifest,
  type ColdEvidenceRow,
  type ColdTierManifest,
  type ColdTierObjectStore,
  type ColdTierRestoreRecord
} from "./cold-tier.js";

export const COLD_EVIDENCE_LEDGER_TOOLS = [
  "hub_lifecycle_seal_cold_partition", "hub_lifecycle_restore",
  "hub_lifecycle_drop_hot_partition", "hub_lifecycle_verify_hot_cold_coverage"
] as const;
export const COLD_EVIDENCE_LEDGER_LIMIT = 200;
export const COLD_EVIDENCE_MAX_LEDGER_LIMIT = 500;
export const COLD_EVIDENCE_DEFAULT_OBJECT_BYTES = 16 * 1024 * 1024;
export const COLD_EVIDENCE_MAX_OBJECT_BYTES = 256 * 1024 * 1024;

export interface ColdTierManifestLedgerInput {
  workspaceId: UUID;
  projectId?: UUID;
  manifestId?: UUID;
  /** Candidate lookup in sealed provenance; the object still needs a verified row read. */
  receiptId?: UUID;
  limit: number;
}

export interface ColdTierManifestLedgerPage {
  receipts: ToolCallReceipt[];
  /** Only an exact durable count can establish exhaustion despite a server row cap. */
  coverage: "complete" | "truncated" | "unknown";
  totalCount?: number;
}

export interface ColdEvidenceReadStore {
  snapshot(): HubDataset;
  readColdTierManifestReceipts?(input: ColdTierManifestLedgerInput): Promise<ColdTierManifestLedgerPage>;
}

export interface ColdEvidenceScope {
  workspaceId: UUID;
  projectId?: UUID;
  actorId: UUID;
}

export interface ColdEvidenceManifestSummary {
  manifestId: UUID;
  manifestHash: string;
  registryId: string;
  partitionKey: string;
  schemaVersion: string;
  status: ColdTierManifest["status"];
  rowCount: number;
  bytes: number;
  minOccurredAt: string;
  maxOccurredAt: string;
  sealedAt: string;
  hot: {
    source: "runtime-snapshot";
    coverage: "all-observed" | "partially-observed" | "not-observed";
    observedSourceRows: number;
    unobservedSourceRows: number;
    /** Even a hit may be stale after another process retires the hot partition. */
    currentPresenceVerified: false;
    dropRecordedAt?: string;
  };
  cold: {
    currentObjectState: "unchecked";
    uploadVerifiedAt?: string;
    contentHash: string;
    restore?: {
      status: ColdTierRestoreRecord["status"];
      verifiedRows: number;
      observedRows?: number;
      expectedRows: number;
      targetCoverage: NonNullable<ColdTierRestoreRecord["targetCoverage"]>;
      failureStage?: ColdTierRestoreRecord["failureStage"];
      at: string;
      freshness: "recent" | "stale" | "unknown";
    };
  };
  artifactUse: "safe-receipt-projection" | "archive-rows";
  receiptChainIntegrity: "not-verified";
  hotDropAuthorization: ReturnType<typeof assessColdTierHotDropAuthorization>;
}

export interface ColdEvidenceCoverageReport {
  version: "cold-evidence-coverage.v1";
  readOnly: true;
  observedAt: string;
  ledger: {
    source: "durable-scoped-query" | "runtime-snapshot";
    coverage: "complete" | "truncated" | "unknown" | "unavailable";
    receiptRows: number;
    totalCount?: number;
    limit: number;
    discardedReceiptRows?: number;
  };
  manifests: ColdEvidenceManifestSummary[];
  manifestOutputTruncated: boolean;
  receiptLookup?: { receiptId: UUID; match: "source-provenance-only"; status: "candidate-manifests" | "not-observed"; objectContentsVerified: false };
  totals: {
    covers: "returned-manifests";
    /** A row archived in two different manifests is counted once here. */
    uniqueSourceReceiptIds: number;
    archiveRowsAcrossManifests: number;
    archiveBytesAcrossObjects: number;
    droppedManifests: number;
    restoreFailures: number;
    invalidManifests: number;
  };
}

function sameScope(
  row: { workspaceId: UUID; projectId?: UUID },
  scope: { workspaceId: UUID; projectId?: UUID }
): boolean {
  return row.workspaceId === scope.workspaceId && (row.projectId ?? "") === (scope.projectId ?? "");
}

function readSeat(dataset: HubDataset, input: ColdEvidenceScope): void {
  const access = resolveActorAccess(dataset, input.workspaceId, input.actorId);
  if (!access.role || !access.permissions.includes("read") || !access.actor || !agentIdentityInScope(access.actor, input)) {
    throw new Error("Cold evidence requires an active reading seat in the requested workspace.");
  }
}

function boundedInteger(value: number | undefined, fallback: number, max: number, label: string): number {
  const result = value ?? fallback;
  if (!Number.isSafeInteger(result) || result < 1 || result > max) {
    throw new RangeError(`${label} must be an integer between 1 and ${max}.`);
  }
  return result;
}

function observedClock(now?: string): string {
  const result = now ?? new Date().toISOString();
  if (!Number.isFinite(Date.parse(result))) throw new Error("Cold evidence clock must be an ISO timestamp.");
  return result;
}

function scopedManifestReceipts(receipts: ToolCallReceipt[], input: ColdTierManifestLedgerInput): ToolCallReceipt[] {
  const allowedTools: readonly string[] = COLD_EVIDENCE_LEDGER_TOOLS;
  return receipts.filter((receipt) => {
    if (!sameScope(receipt, input) || !allowedTools.includes(receipt.toolName) ||
      (receipt.status !== "executed" && receipt.status !== "failed") ||
      isoInstantToEpochNanos(receipt.completedAt ?? receipt.startedAt) === null) return false;
    const manifest = receipt.metadata?.coldTierManifest as ColdTierManifest | undefined;
    return manifest && sameScope(manifest, input) && typeof manifest.id === "string" &&
      (!input.manifestId || manifest.id === input.manifestId) &&
      (!input.receiptId || (Array.isArray(manifest.sourceReceiptIds) && manifest.sourceReceiptIds.includes(input.receiptId))) &&
      receipt.outputHash === manifest.manifestHash;
  }).sort((a, b) => {
    const left = isoInstantToEpochNanos(a.completedAt ?? a.startedAt)!;
    const right = isoInstantToEpochNanos(b.completedAt ?? b.startedAt)!;
    return left !== right ? left < right ? 1 : -1 : (b.sequence ?? 0) - (a.sequence ?? 0) || (b.id < a.id ? -1 : b.id > a.id ? 1 : 0);
  });
}

async function ledgerRead(store: ColdEvidenceReadStore, input: ColdTierManifestLedgerInput): Promise<{
  receipts: ToolCallReceipt[];
  ledger: ColdEvidenceCoverageReport["ledger"];
}> {
  if (store.readColdTierManifestReceipts) {
    try {
      const page = await store.readColdTierManifestReceipts(input);
      const scoped = scopedManifestReceipts(page.receipts, input);
      const discardedReceiptRows = page.receipts.length - scoped.length;
      const receipts = scoped.slice(0, input.limit);
      return {
        receipts,
        ledger: {
          source: "durable-scoped-query",
          coverage: discardedReceiptRows > 0 ? "unknown" : page.receipts.length > input.limit ? "truncated" : page.coverage,
          receiptRows: receipts.length,
          totalCount: page.totalCount,
          limit: input.limit,
          discardedReceiptRows
        }
      };
    } catch {
      // Do not substitute stale cached success or expose provider error text/credentials.
      return { receipts: [], ledger: { source: "durable-scoped-query", coverage: "unavailable", receiptRows: 0, limit: input.limit } };
    }
  }
  const observed = scopedManifestReceipts(store.snapshot().receipts, input);
  const receipts = observed.slice(0, input.limit);
  return {
    receipts,
    ledger: { source: "runtime-snapshot", coverage: observed.length > input.limit ? "truncated" : "unknown", receiptRows: receipts.length, limit: input.limit }
  };
}

function manifestsFromReceipts(dataset: HubDataset, receipts: ToolCallReceipt[], scope: ColdEvidenceScope): ColdTierManifest[] {
  return listColdTierManifests({ ...dataset, receipts }, scope);
}

function scopedHotReceiptIds(dataset: HubDataset, scope: ColdEvidenceScope): Set<UUID> {
  return new Set(dataset.receipts.filter((row) => sameScope(row, scope)).map((row) => row.id));
}

function manifestSummary(manifest: ColdTierManifest, hotIds: ReadonlySet<UUID>, now: string): ColdEvidenceManifestSummary {
  const sourceIds = new Set(manifest.sourceReceiptIds);
  const observedSourceRows = [...sourceIds].filter((id) => hotIds.has(id)).length;
  const restore = manifest.lastRestore;
  const restoreAge = restore ? Date.parse(now) - Date.parse(restore.verifiedAt) : NaN;
  return {
    manifestId: manifest.id, manifestHash: manifest.manifestHash,
    registryId: manifest.registryId, partitionKey: manifest.partitionKey,
    schemaVersion: manifest.schemaVersion, status: manifest.status,
    rowCount: manifest.rowCount, bytes: manifest.bytes,
    minOccurredAt: manifest.minOccurredAt, maxOccurredAt: manifest.maxOccurredAt, sealedAt: manifest.sealedAt,
    hot: {
      source: "runtime-snapshot",
      coverage: observedSourceRows === sourceIds.size ? "all-observed" : observedSourceRows > 0 ? "partially-observed" : "not-observed",
      observedSourceRows, unobservedSourceRows: sourceIds.size - observedSourceRows,
      currentPresenceVerified: false, dropRecordedAt: manifest.droppedAt
    },
    cold: {
      currentObjectState: "unchecked", uploadVerifiedAt: manifest.uploadVerifiedAt, contentHash: manifest.contentHash,
      restore: restore ? {
        status: restore.status, verifiedRows: restore.rowCount,
        observedRows: restore.observedRowCount, expectedRows: restore.expectedRowCount ?? manifest.rowCount,
        targetCoverage: restore.targetCoverage ?? (restore.status === "verified" ? "complete" : "unknown"),
        failureStage: restore.failureStage, at: restore.verifiedAt,
        freshness: !Number.isFinite(restoreAge) || restoreAge < 0 ? "unknown" : restoreAge > 30 * 86_400_000 ? "stale" : "recent"
      } : undefined
    },
    artifactUse: manifest.schemaVersion === "tool_call_receipts.safe.v1" ? "safe-receipt-projection" : "archive-rows",
    receiptChainIntegrity: "not-verified",
    hotDropAuthorization: assessColdTierHotDropAuthorization(manifest)
  };
}

/** Cheap metadata inspection: no object downloads, restore writes, receipts, or hot deletion. */
export async function inspectColdEvidenceCoverageOnStore(
  store: ColdEvidenceReadStore,
  input: ColdEvidenceScope & { manifestId?: UUID; receiptId?: UUID; limit?: number; now?: string }
): Promise<ColdEvidenceCoverageReport> {
  const dataset = store.snapshot();
  readSeat(dataset, input);
  const limit = boundedInteger(input.limit, 50, 100, "Cold evidence manifest limit");
  const now = observedClock(input.now);
  const { receipts, ledger } = await ledgerRead(store, { ...input, limit: COLD_EVIDENCE_LEDGER_LIMIT });
  const manifests = manifestsFromReceipts(dataset, receipts, input);
  const valid = manifests.filter((manifest) => {
    try { verifyColdTierManifest(manifest); return true; } catch { return false; }
  });
  if (valid.length !== manifests.length) ledger.coverage = "unknown";
  const matching = input.receiptId ? valid.filter((manifest) => manifest.sourceReceiptIds.includes(input.receiptId!)) : valid;
  const selected = matching.slice(0, limit);
  const hotIds = scopedHotReceiptIds(dataset, input);
  const uniqueObjects = new Map(selected.map((manifest) => [
    `${manifest.storageProvider}:${manifest.bucket}:${manifest.objectPath}`, manifest.bytes
  ]));
  return {
    version: "cold-evidence-coverage.v1", readOnly: true, observedAt: now, ledger,
    manifests: selected.map((manifest) => manifestSummary(manifest, hotIds, now)),
    manifestOutputTruncated: matching.length > limit,
    receiptLookup: input.receiptId ? {
      receiptId: input.receiptId, match: "source-provenance-only",
      status: matching.length > 0 ? "candidate-manifests" : "not-observed", objectContentsVerified: false
    } : undefined,
    totals: {
      covers: "returned-manifests",
      uniqueSourceReceiptIds: new Set(selected.flatMap((manifest) => manifest.sourceReceiptIds)).size,
      archiveRowsAcrossManifests: selected.reduce((sum, manifest) => sum + manifest.rowCount, 0),
      archiveBytesAcrossObjects: [...uniqueObjects.values()].reduce((sum, bytes) => sum + bytes, 0),
      droppedManifests: selected.filter((manifest) => manifest.status === "dropped").length,
      restoreFailures: selected.filter((manifest) => manifest.lastRestore?.status === "failed").length,
      invalidManifests: manifests.length - valid.length
    }
  };
}

export interface ColdEvidenceReadResult {
  version: "cold-evidence-read.v1";
  readOnly: true;
  status: "verified" | "unavailable" | "not-found" | "missing-or-inaccessible" | "corrupt" | "over-budget" | "unverified-upload";
  reason?: string;
  observedAt: string;
  ledger: ColdEvidenceCoverageReport["ledger"];
  manifest?: ColdEvidenceManifestSummary;
  object: { state: "unchecked" | "verified" | "missing-or-inaccessible" | "unavailable" | "corrupt"; maxBytes: number; verifiedBytes?: number };
  rows: ColdEvidenceRow[];
  page?: { limit: number; totalMatchingRows: number; returnedRows: number; complete: boolean; nextCursor?: string };
  /** Object/Merkle verification does not reconstruct or verify the full receipt chain. */
  receiptChainIntegrity: "not-verified";
}

/** Freshly verify one immutable archive before returning any bounded page of safe audit rows. */
export async function readColdEvidenceOnStore(
  store: ColdEvidenceReadStore,
  objectStore: ColdTierObjectStore | undefined,
  input: ColdEvidenceScope & { manifestId: UUID; receiptId?: UUID; limit?: number; cursor?: string; maxObjectBytes?: number; now?: string }
): Promise<ColdEvidenceReadResult> {
  const dataset = store.snapshot();
  readSeat(dataset, input);
  const now = observedClock(input.now);
  const limit = boundedInteger(input.limit, 100, 500, "Cold evidence row limit");
  const maxBytes = boundedInteger(input.maxObjectBytes, COLD_EVIDENCE_DEFAULT_OBJECT_BYTES, COLD_EVIDENCE_MAX_OBJECT_BYTES, "Cold evidence object byte budget");
  if (typeof input.manifestId !== "string" || !input.manifestId.trim()) throw new Error("Cold evidence read requires a manifest id.");
  const { receipts, ledger } = await ledgerRead(store, {
    workspaceId: input.workspaceId, projectId: input.projectId, manifestId: input.manifestId,
    limit: COLD_EVIDENCE_MAX_LEDGER_LIMIT
  });
  const current = manifestsFromReceipts(dataset, receipts, input).find((manifest) => manifest.id === input.manifestId);
  const base: ColdEvidenceReadResult = {
    version: "cold-evidence-read.v1", readOnly: true, status: "unavailable", observedAt: now,
    ledger, object: { state: "unchecked", maxBytes }, rows: [], receiptChainIntegrity: "not-verified"
  };
  if (!current) return { ...base, status: ledger.coverage === "complete" ? "not-found" : "unavailable", reason: "manifest-not-observed-in-ledger" };
  try { verifyColdTierManifest(current); } catch {
    return { ...base, status: "corrupt", reason: "sealed-manifest-invalid", object: { state: "corrupt", maxBytes } };
  }
  base.manifest = manifestSummary(current, scopedHotReceiptIds(dataset, input), now);
  if (current.status === "upload-failed" || !current.uploadVerifiedAt) {
    return { ...base, status: "unverified-upload", reason: "no-verified-upload-record" };
  }
  if (current.bytes > maxBytes) return { ...base, status: "over-budget", reason: "archive-exceeds-object-byte-budget" };
  if (!objectStore) return { ...base, reason: "cold-object-store-unavailable", object: { state: "unavailable", maxBytes } };
  if (objectStore.provider !== current.storageProvider || objectStore.bucket !== current.bucket) {
    return { ...base, reason: "cold-object-store-identity-mismatch", object: { state: "unavailable", maxBytes } };
  }
  if (!objectStore.getBounded) return { ...base, reason: "bounded-cold-object-reader-unavailable", object: { state: "unavailable", maxBytes } };
  let offset = 0;
  if (input.cursor) {
    try {
      if (input.cursor.length > 2048) throw new Error();
      const cursor = JSON.parse(Buffer.from(input.cursor, "base64url").toString("utf8")) as Record<string, unknown>;
      if (cursor.version !== 1 || cursor.manifestId !== current.id || cursor.manifestHash !== current.manifestHash ||
        cursor.contentHash !== current.contentHash || cursor.receiptId !== input.receiptId ||
        !Number.isSafeInteger(cursor.offset) || Number(cursor.offset) < 0) throw new Error();
      offset = Number(cursor.offset);
    } catch { throw new Error("Cold evidence cursor does not match the sealed manifest and receipt filter."); }
  }
  let bytes: Uint8Array;
  try { bytes = await objectStore.getBounded(current.objectPath, maxBytes); } catch (error) {
    if (error instanceof ColdTierObjectReadBudgetExceededError) {
      return { ...base, status: "over-budget", reason: "download-exceeds-object-byte-budget" };
    }
    const state = error instanceof ColdTierObjectNotFoundError ? "missing-or-inaccessible" : "unavailable";
    return { ...base, status: state, reason: state === "unavailable" ? "cold-object-read-failed" : "cold-object-not-found-or-inaccessible", object: { state, maxBytes } };
  }
  if (bytes.byteLength > maxBytes) return { ...base, status: "over-budget", reason: "download-exceeds-object-byte-budget" };
  let rows: ColdEvidenceRow[];
  try { rows = verifyColdEvidenceObject(bytes, current); } catch {
    return { ...base, status: "corrupt", reason: "archive-integrity-verification-failed", object: { state: "corrupt", maxBytes } };
  }
  const matching = input.receiptId ? rows.filter((row) => row.id === input.receiptId) : rows;
  if (offset > matching.length) throw new Error("Cold evidence cursor offset exceeds the verified archive selection.");
  const page = matching.slice(offset, offset + limit);
  const nextOffset = offset + page.length;
  return {
    ...base, status: "verified", object: { state: "verified", maxBytes, verifiedBytes: bytes.byteLength }, rows: page,
    page: {
      limit, totalMatchingRows: matching.length, returnedRows: page.length, complete: nextOffset === matching.length,
      nextCursor: nextOffset < matching.length ? Buffer.from(JSON.stringify({
        version: 1, manifestId: current.id, manifestHash: current.manifestHash,
        contentHash: current.contentHash, receiptId: input.receiptId, offset: nextOffset
      })).toString("base64url") : undefined
    }
  };
}
