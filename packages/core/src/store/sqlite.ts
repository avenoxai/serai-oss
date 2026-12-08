import { createHash, randomUUID } from "node:crypto";
import { isoInstantToEpochMs } from "../iso-instant.js";
import { resolve } from "node:path";
import { searchDocuments as searchDocumentsCore } from "../documents/queries.js";
import type { DocumentSearchResult, DocumentSemanticSearchInput } from "../documents/types.js";
import type { LocalDocumentEmbedding, LocalDocumentIndexOptions } from "../documents/local-index.js";
import type { LocalDocumentArchiveBatchInput, LocalDocumentArchiveBatchResult, LocalDocumentIndexBinding, LocalDocumentMaintenanceScope, LocalDocumentPruneBatchInput, LocalDocumentPruneBatchResult } from "../documents/local-index-runtime.js";
export { createEmptyDataset } from "./empty-dataset.js";
import type { ApprovalInput, ApprovalPlan } from "../approvals.js";
import type {
  BenchExperimentEventRecord,
  BenchTraceDecisionKind,
  BenchTraceRecord
} from "../bench-trace/index.js";
import type { CompatibilityEvidence, StoreBackendCapabilities, StoreSchemaCompatibilityReport } from "../contracts/backend-capabilities.js";
import type { AppendPersistOptions } from "../contracts/kernel-ledgers.js";
import type { LatencySpanQuery, LatencySpanRecord } from "../latency/index.js";
import { sha256, stableJson } from "../receipt.js";
import { approvalLifetimeState, hasCommittedApprovalEffect, isHostExecutionTicketApproval } from "../approvals.js";
import {
  activeWorkspaceTuningOverride,
  listWorkspaceTuningOverridesFromRecords,
  type ActivateWorkspaceTuningOverrideInput,
  type ListWorkspaceTuningOverridesInput,
  type ProposeWorkspaceTuningOverrideInput,
  type WorkspaceTuningOverrideRecord
} from "../tuning/index.js";
import type { RevokeAgentEnrollmentInput } from "../agent-enrollment.js";
import type { AgentEnrollment, HubDataset, ToolCallReceipt, UUID } from "../types.js";
import { EventSourcedHubStore } from "./event-sourced.js";
import {
  filterBenchExperimentEvents,
  filterBenchLatencySpans,
  filterBenchTraces
} from "./bench-filters.js";
import type { StoreEvent } from "./jsonl-events.js";
import type { CanonicalEventMigrationEnvelope } from "./sqlite-migration.js";
import { canonicalReceiptTimestamp } from "../receipt.js";
import * as storeInternal from "./internal.js";
import type { DatasetRowSerializations } from "./internal.js";
import { cloneDataset, cloneDatasetReusingRows, hasJsonStableShape, receiptLedgerKey, recomputeReceiptHash } from "./internal.js";
import { capturedReceiptReader, loadSqliteImportBase, readImportManifest, receiptSessionBindings, verifyImportReceiptHash } from "./sqlite-import-base.js";
import { localSchemaCompatibility } from "./schema-compatibility.js";
import { ensureSqliteStoreIdentity } from "./sqlite-identity.js";
import { CHECKPOINT_SCHEMA_SQL, openSqliteDatabase, SQLITE_SCHEMA_VERSION, type SqliteDatabase } from "./sqlite-schema.js";

type ApprovalRecord = ApprovalPlan["approval"];

export interface SqliteHubStoreOptions {
  clone?: boolean;
  busyTimeoutMs?: number;
  /** See SqliteSchemaOptions.createIfMissing. Defaults to true. */
  createIfMissing?: boolean;
}

interface StoreEventRow {
  sequence: number;
  transaction_id: string;
  transaction_sequence: number;
  event_type: string;
  payload_json: string;
  payload_hash: string;
}

interface ProjectionCheckpointRow {
  format_version: number;
  schema_signature: string;
  seed_hash: string;
  event_sequence: number;
  event_hash: string | null;
  dataset_json: string;
  dataset_hash: string;
}

const CHECKPOINT_FORMAT_VERSION = 2;
// Increment when replay/applyJournalEvent semantics change.
const CHECKPOINT_SCHEMA_SIGNATURE = "hub-dataset-v3-bound-lineage";
const CHECKPOINT_REPLAY_THRESHOLD = 32;

interface ReceiptRow {
  id: string;
  workspace_id: string;
  project_id: string | null;
  actor_id: string;
  session_id: string | null;
  approval_id: string | null;
  tool_name: string;
  risk: ToolCallReceipt["riskLevel"];
  input_hash: string;
  output_hash: string | null;
  status: ToolCallReceipt["status"];
  previous_receipt_hash: string | null;
  receipt_hash: string;
  idempotency_key: string | null;
  request_hash: string | null;
  sequence: number;
  safe_summary_json: string | null;
  metadata_json: string;
  metadata_present: number;
  started_at: string;
  completed_at: string | null;
  origin: "seed" | "journal";
}

interface ApprovalRow {
  id: string;
  workspace_id: string;
  project_id: string | null;
  actor_id: string;
  session_id: string | null;
  tool_name: string;
  reason: string;
  decision_note: string | null;
  risk: ApprovalRecord["riskLevel"];
  status: ApprovalRecord["status"];
  surface: ApprovalRecord["surface"] | null;
  run_id: string | null;
  policy_decision_event_id: string | null;
  request_receipt_id: string | null;
  request_hash: string | null;
  input_hash: string | null;
  reusable: number;
  requested_at: string;
  decided_by: string | null;
  decided_at: string | null;
  decision_reason: string | null;
  decision_receipt_id: string | null;
  expires_at: string | null;
  metadata_json: string;
  metadata_present: number;
  origin: "seed" | "journal";
}

interface ReservationRow {
  approval_id: string;
  reservation_id: string;
  reserved_at: string;
  released_at: string | null;
}

interface ConsumptionRow {
  approval_id: string;
  reservation_id: string;
  receipt_id: string;
  consumed_at: string;
}

type SqliteSidecarKind =
  | "bench-trace"
  | "bench-experiment"
  | "bench-latency-span"
  | "workspace-tuning-override";

interface SidecarRow {
  sequence: number;
  payload_json: string;
  payload_hash: string;
}

interface SidecarRecord {
  id: string;
  workspaceId: UUID;
  projectId?: UUID;
  at?: string;
  proposedAt?: string;
  activatedAt?: string;
  supersededAt?: string;
}

function sidecarRecordedAt(kind: SqliteSidecarKind, record: SidecarRecord): string {
  const recordedAt = kind === "workspace-tuning-override"
    ? record.activatedAt ?? record.supersededAt ?? record.proposedAt
    : record.at;
  if (!recordedAt) throw new Error(`SQLite sidecar ${kind} record ${record.id} is missing its timestamp.`);
  return recordedAt;
}


function optional(value: string | null): string | undefined {
  return value ?? undefined;
}

function jsonValue<T>(value: string | null, fallback: T): T {
  if (value === null || value === "") return fallback;
  return JSON.parse(value) as T;
}

function receiptFromRow(row: ReceiptRow): ToolCallReceipt {
  return {
    id: row.id,
    workspaceId: row.workspace_id,
    projectId: optional(row.project_id),
    actorId: row.actor_id,
    sessionId: optional(row.session_id),
    approvalId: optional(row.approval_id),
    toolName: row.tool_name,
    riskLevel: row.risk,
    inputHash: row.input_hash,
    outputHash: optional(row.output_hash),
    status: row.status,
    previousReceiptHash: optional(row.previous_receipt_hash),
    receiptHash: row.receipt_hash,
    idempotencyKey: optional(row.idempotency_key),
    requestHash: optional(row.request_hash),
    sequence: row.sequence,
    safeSummary: jsonValue<ToolCallReceipt["safeSummary"]>(row.safe_summary_json, undefined),
    metadata: row.metadata_present
      ? jsonValue<Record<string, unknown>>(row.metadata_json, {})
      : undefined,
    // Sqlite stores the text verbatim, but a row can arrive here through the Supabase mirror or a
    // legacy migration that carried PostgREST's `+00:00` spelling. One canonical form everywhere.
    startedAt: canonicalReceiptTimestamp(row.started_at),
    completedAt: canonicalReceiptTimestamp(optional(row.completed_at))
  };
}

function approvalFromRow(
  row: ApprovalRow,
  reservation?: ReservationRow,
  consumption?: ConsumptionRow
): ApprovalRecord {
  return {
    id: row.id,
    workspaceId: row.workspace_id,
    projectId: optional(row.project_id),
    actorId: row.actor_id,
    sessionId: optional(row.session_id),
    toolName: row.tool_name,
    reason: row.reason,
    details: optional(row.decision_note),
    riskLevel: row.risk,
    status: row.status,
    surface: row.surface ?? undefined,
    runId: optional(row.run_id),
    policyDecisionEventId: optional(row.policy_decision_event_id),
    requestReceiptId: optional(row.request_receipt_id),
    requestHash: optional(row.request_hash),
    inputHash: optional(row.input_hash),
    reusable: Boolean(row.reusable),
    requestedAt: row.requested_at,
    decidedBy: optional(row.decided_by),
    decidedAt: optional(row.decided_at),
    decisionReason: optional(row.decision_reason),
    decisionReceiptId: optional(row.decision_receipt_id),
    expiresAt: optional(row.expires_at),
    consumedAt: consumption?.consumed_at ?? reservation?.reserved_at,
    consumedReceiptId: consumption?.receipt_id,
    consumptionReservationId: consumption?.reservation_id ?? reservation?.reservation_id,
    metadata: row.metadata_present
      ? jsonValue<Record<string, unknown>>(row.metadata_json, {})
      : undefined
  };
}

function approvalAuditState(approval: ApprovalRecord): Record<string, unknown> {
  return {
    id: approval.id,
    workspaceId: approval.workspaceId,
    projectId: approval.projectId,
    actorId: approval.actorId,
    sessionId: approval.sessionId,
    toolName: approval.toolName,
    reason: approval.reason,
    details: approval.details,
    riskLevel: approval.riskLevel,
    status: approval.status,
    surface: approval.surface,
    runId: approval.runId,
    policyDecisionEventId: approval.policyDecisionEventId,
    requestReceiptId: approval.requestReceiptId,
    requestHash: approval.requestHash,
    inputHash: approval.inputHash,
    reusable: Boolean(approval.reusable),
    requestedAt: approval.requestedAt,
    decidedBy: approval.decidedBy,
    decidedAt: approval.decidedAt,
    decisionReason: approval.decisionReason,
    decisionReceiptId: approval.decisionReceiptId,
    expiresAt: approval.expiresAt,
    metadata: approval.metadata
  };
}

function replaceDataset(
  target: HubDataset,
  source: HubDataset,
  reusable?: HubDataset,
  reusableSerializations?: DatasetRowSerializations
): DatasetRowSerializations | undefined {
  // Build the copy before touching `target`: `target` may be `reusable` itself.
  const reused = reusable && reusableSerializations
    ? cloneDatasetReusingRows(source, reusable, reusableSerializations)
    : undefined;
  const next = reused?.dataset ?? storeInternal.cloneDataset(source);
  const mutable = target as unknown as Record<string, unknown>;
  for (const key of Object.keys(mutable)) delete mutable[key];
  Object.assign(mutable, next);
  return reused?.rowSerializations;
}

function eventEntityId(event: StoreEvent): string | undefined {
  if ("record" in event && event.record && typeof event.record === "object" && "id" in event.record) {
    const id = (event.record as { id?: unknown }).id;
    if (typeof id === "string") return id;
  }
  for (const key of [
    "approvalId",
    "handoffId",
    "candidateId",
    "keyId",
    "payloadId",
    "registrationId",
    "enrollmentId"
  ] as const) {
    const value = (event as unknown as Record<string, unknown>)[key];
    if (typeof value === "string") return value;
  }
  return undefined;
}

/**
 * SQLite-backed event-sourced store.
 *
 * store_events is the canonical full StoreEvent journal. Receipt and approval
 * tables are constrained projections maintained in the same transaction as
 * their canonical event. BEGIN IMMEDIATE plus projection catch-up serializes
 * workflow claims and trigger dispatches across processes sharing this file.
 */
export class SqliteHubStore extends EventSourcedHubStore {
  override readonly capabilities: StoreBackendCapabilities = {
    backendKind: "sqlite",
    approvalReservationAtomicity: "local-file-linearizable",
    workflowClaimAtomicity: "local-file-linearizable",
    triggerDispatchAtomicity: "local-file-linearizable"
  };

  private sqliteCompatibilityEvidence: readonly CompatibilityEvidence[] = [];

  override getSchemaCompatibility(): StoreSchemaCompatibilityReport {
    return localSchemaCompatibility("sqlite", this.sqliteCompatibilityEvidence);
  }

  private readonly database: SqliteDatabase;
  private readonly sourcePath: string;
  private localDocumentIndex: LocalDocumentIndexBinding | undefined;
  private transactionDepth = 0;
  private transactionId: string | undefined;
  private transactionEventSequence = 0;
  private lastEventSequence = 0;
  private replayCountTowardCheckpoint = 0;
  private readonly seedHash: string;
  private checkpointSeedHash: string;
  private observedDataVersion = 0;
  private committedProjection!: HubDataset;
  // JSON identity travels with the private, detached image. Live snapshot rows remain mutable;
  // every boundary still compares them, but unchanged retained rows need no new parsed copy.
  private committedRowSerializations!: DatasetRowSerializations;
  private poisoned = false;
  // Receipt index over `dataset.receipts`: first position per id and last row per ledger, the
  // two answers the duplicate-id and chain-continuity checks used to get by scanning the array.
  // It is valid for exactly one array at one length. A new array (seed, rollback, sync) or a
  // length it did not produce itself (a row appended or removed by anything other than
  // mergeReceipt) rebuilds it from the rows, so a stale index can never hide a duplicate id or
  // hand the chain check a predecessor that is no longer the ledger head.
  private rowsRef: ToolCallReceipt[] | undefined;
  private rowsLength = 0;
  private readonly byId = new Map<string, number>();
  // Compatibility is pinned to immutable imported genesis, never granted to new journal events.
  private readonly importedLegacyReceiptDigests = new Map<string, string>();
  private readonly heads = new Map<string, ToolCallReceipt>();

  private indexReceipts(): void {
    const rows = this.dataset.receipts;
    if (this.rowsRef === rows && this.rowsLength === rows.length) return;
    this.byId.clear();
    this.heads.clear();
    rows.forEach((r, i) => {
      if (!this.byId.has(r.id)) this.byId.set(r.id, i);
      this.heads.set(receiptLedgerKey(r), r);
    });
    this.rowsRef = rows;
    this.rowsLength = rows.length;
  }
  // Mirror of the two sidecar kinds that are projected into the dataset, as of one sequence of
  // the append-only store_sidecar_records table. `undefined` means "not built, or no longer
  // trusted": the next hydrate then reads the whole table again. The mirror's rows are never
  // handed out; the dataset gets copies, so an edit to a live row cannot outlive the next write.
  private hydratedSidecarSequence: number | undefined;
  private readonly latencySpansById = new Map<string, LatencySpanRecord>();
  private readonly tuningOverridesById = new Map<string, WorkspaceTuningOverrideRecord>();

  constructor(seed: HubDataset, filePath: string, options: SqliteHubStoreOptions = {}) {
    super(seed, { clone: options.clone });
    this.sourcePath = resolve(filePath);
    this.seedHash = sha256(this.dataset);
    this.checkpointSeedHash = this.seedHash;
    const startupProjection = cloneDataset(this.dataset);
    this.database = openSqliteDatabase(filePath, { busyTimeoutMs: options.busyTimeoutMs, createIfMissing: options.createIfMissing });
    try {
      // Startup must observe one coherent canonical/projection snapshot. BEGIN
      // IMMEDIATE also serializes first-open seed materialization across processes.
      this.database.exec("BEGIN IMMEDIATE");
      try {
        ensureSqliteStoreIdentity(this.database, this.seedHash);
        const importManifest = loadSqliteImportBase(this.database, this.dataset);
        // Imported stores intentionally use the same empty runtime seed. Their immutable
        // genesis must also match before a checkpoint can replace the loaded projection.
        if (importManifest) this.checkpointSeedHash = sha256({
          seedHash: this.seedHash, importManifestHash: sha256(importManifest)
        });
        if (readImportManifest(this.database)) {
          const bindings = receiptSessionBindings(this.dataset.sessions);
          const captured = capturedReceiptReader(this.database);
          for (const receipt of this.dataset.receipts) {
            const raw = captured(receipt.id);
            const evidence = raw && verifyImportReceiptHash(receipt, bindings.get(receipt.sessionId ?? ""), raw);
            if (!evidence) throw new Error(`Captured receipt ${receipt.id} failed chain/hash verification.`);
            if (!evidence.native) this.importedLegacyReceiptDigests.set(receipt.id, sha256(receipt));
          }
        }
        this.validateSeedReceiptChains();
        this.materializeSeedProjections();
        const checkpoint = this.readProjectionCheckpoint();
        if (checkpoint && this.validateCanonicalEventsThrough(checkpoint.eventSequence) === checkpoint.journalHash) {
          // Checkpoint hashes detect accidental corruption, not intentional changes by a process
          // that can write the file; the same limitation applies to journal payload hashes.
          const preCheckpointProjection = cloneDataset(this.dataset);
          replaceDataset(this.dataset, checkpoint.dataset);
          // Sidecars have their own append-only history, outside the canonical event prefix.
          // Rebuild latency spans from genuine genesis and verified rows in this database;
          // an otherwise valid checkpoint must not introduce a span from another sidecar file.
          this.dataset.benchLatencySpans = preCheckpointProjection.benchLatencySpans;
          this.lastEventSequence = checkpoint.eventSequence;
          try {
            this.finishStartupProjection();
          } catch {
            replaceDataset(this.dataset, preCheckpointProjection);
            this.lastEventSequence = 0;
            this.hydratedSidecarSequence = undefined;
            this.latencySpansById.clear();
            this.tuningOverridesById.clear();
            this.finishStartupProjection();
          }
        } else {
          this.finishStartupProjection();
        }
        if (options.clone === false) {
          // Shared caller seeds may retain custom JSON hooks. Preserve their full-clone semantics.
          this.committedProjection = cloneDataset(this.dataset);
          this.committedRowSerializations = storeInternal.datasetRowSerializations(this.committedProjection);
        } else {
          // Normalized seeds and replayed rows are JSON data. Build the detached rollback image
          // and its row cache together, without an additional dataset-sized JSON string at startup.
          const committedImage = storeInternal.cloneDatasetWithRowSerializations(this.dataset);
          this.committedProjection = committedImage.dataset;
          this.committedRowSerializations = committedImage.rowSerializations;
        }
        this.observedDataVersion = this.dataVersion();
        this.database.exec("COMMIT");
        this.sqliteCompatibilityEvidence = [{
          class: "sqlite-schema-compatibility",
          state: "verified",
          scope: "opened-sqlite-file",
          schemaVersion: SQLITE_SCHEMA_VERSION,
          detail: "The current binary accepted the local schema version and migration markers on open."
        }, {
          class: "sqlite-engine-integrity",
          state: "unknown",
          scope: "opened-sqlite-file",
          detail: "Runtime open did not run PRAGMA integrity_check or foreign_key_check; store-verify reports those separately."
        }, {
          class: "sqlite-import-genesis",
          state: importManifest ? "verified" : "not-applicable",
          scope: "runtime-import-base",
          ...(importManifest ? { manifestVersion: importManifest.version, manifestHash: sha256(importManifest) } : {}),
          detail: importManifest
            ? "Runtime loaded the hash-checked manifest and compatible domain base; full archive/domain parity belongs to store-verify."
            : "This file has no imported genesis."
        }];
        this.writeProjectionCheckpointBestEffort();
      } catch (error) {
        let rollbackError: unknown;
        try {
          if (this.database.inTransaction) this.database.exec("ROLLBACK");
        } catch (caught) {
          rollbackError = caught;
        } finally {
          replaceDataset(this.dataset, startupProjection);
        }
        if (rollbackError) {
          this.poisoned = true;
          try { this.database.close(); } catch { /* already poisoned */ }
          throw new AggregateError([error, rollbackError], "SQLite startup rollback failed; store was closed.");
        }
        throw error;
      }
    } catch (error) {
      try { this.database.close(); } catch { /* preserve the startup error */ }
      throw error;
    }
  }

  private finishStartupProjection(): void {
    this.catchUpCanonicalEvents();
    this.overlayApprovalReservations();
    this.hydrateSidecarProjections();
    this.validateReceiptProjectionParity(true);
  }

  private readProjectionCheckpoint(): { dataset: HubDataset; eventSequence: number; journalHash: string } | undefined {
    try {
      const row = this.database.prepare(
        "SELECT format_version, schema_signature, seed_hash, event_sequence, event_hash, " +
        "dataset_json, dataset_hash FROM store_projection_checkpoint WHERE singleton = 1"
      ).get() as ProjectionCheckpointRow | undefined;
      if (!row || row.format_version !== CHECKPOINT_FORMAT_VERSION ||
          row.schema_signature !== CHECKPOINT_SCHEMA_SIGNATURE || row.seed_hash !== this.checkpointSeedHash ||
          typeof row.event_hash !== "string" || !/^[a-f0-9]{64}$/.test(row.event_hash) ||
          !Number.isSafeInteger(row.event_sequence) || row.event_sequence < 0) return undefined;
      const journal = this.database.prepare("SELECT max(sequence) AS maximum FROM store_events")
        .get() as { maximum: number | null };
      if (row.event_sequence > (journal.maximum ?? 0)) return undefined;
      const boundary = row.event_sequence === 0 ? undefined : this.database.prepare(
        "SELECT payload_json, payload_hash FROM store_events WHERE sequence = ?"
      ).get(row.event_sequence) as { payload_json: string; payload_hash: string } | undefined;
      const boundaryHash = boundary ? sha256(JSON.parse(boundary.payload_json)) : null;
      if ((row.event_sequence > 0 && !boundary) || (boundary?.payload_hash ?? null) !== boundaryHash ||
          sha256(row.dataset_json) !== row.dataset_hash) return undefined;
      const successor = this.database.prepare(
        "SELECT sequence FROM store_events WHERE sequence > ? ORDER BY sequence LIMIT 1"
      ).get(row.event_sequence) as { sequence: number } | undefined;
      if (successor && successor.sequence !== row.event_sequence + 1) return undefined;
      const dataset = JSON.parse(row.dataset_json) as HubDataset;
      if (!this.hasCompatibleDatasetShape(dataset)) return undefined;
      return { dataset, eventSequence: row.event_sequence, journalHash: row.event_hash };
    } catch {
      return undefined;
    }
  }

  private hasCompatibleDatasetShape(candidate: unknown): candidate is HubDataset {
    if (!candidate || typeof candidate !== "object" || Array.isArray(candidate)) return false;
    const checkpoint = candidate as Record<string, unknown>;
    const current = this.dataset as unknown as Record<string, unknown>;
    const checkpointKeys = Object.keys(checkpoint).sort();
    const currentKeys = Object.keys(current).sort();
    if (stableJson(checkpointKeys) !== stableJson(currentKeys)) return false;
    return currentKeys.every((key) => {
      const expected = current[key];
      const actual = checkpoint[key];
      if (Array.isArray(expected)) {
        return Array.isArray(actual) && actual.every(
          (item) => item !== null && typeof item === "object" && !Array.isArray(item)
        );
      }
      if (expected !== null && typeof expected === "object") {
        return actual !== null && typeof actual === "object" && !Array.isArray(actual);
      }
      if (expected === null) return actual === null;
      return typeof actual === typeof expected && !Array.isArray(actual);
    });
  }

  private writeProjectionCheckpointBestEffort(): void {
    if (this.replayCountTowardCheckpoint < CHECKPOINT_REPLAY_THRESHOLD || this.lastEventSequence === 0) return;
    try {
      this.database.exec(CHECKPOINT_SCHEMA_SQL);
      const boundary = this.database.prepare("SELECT payload_hash FROM store_events WHERE sequence = ?")
        .get(this.lastEventSequence) as { payload_hash: string } | undefined;
      if (!boundary) return;
      const journalHash = this.checkpointJournalHash(this.lastEventSequence);
      const datasetJson = JSON.stringify(this.committedProjection);
      this.database.prepare(
        "INSERT INTO store_projection_checkpoint(singleton, format_version, schema_signature, seed_hash, " +
        "event_sequence, event_hash, dataset_json, dataset_hash, created_at) VALUES (1, ?, ?, ?, ?, ?, ?, ?, ?) " +
        "ON CONFLICT(singleton) DO UPDATE SET format_version=excluded.format_version, " +
        "schema_signature=excluded.schema_signature, seed_hash=excluded.seed_hash, " +
        "event_sequence=excluded.event_sequence, event_hash=excluded.event_hash, " +
        "dataset_json=excluded.dataset_json, dataset_hash=excluded.dataset_hash, created_at=excluded.created_at"
      ).run(CHECKPOINT_FORMAT_VERSION, CHECKPOINT_SCHEMA_SIGNATURE, this.checkpointSeedHash,
        this.lastEventSequence, journalHash, datasetJson,
        sha256(datasetJson), new Date().toISOString());
    } catch {
      // A checkpoint is only an acceleration hint; the canonical journal remains authoritative.
    }
  }

  private assertReceiptIntegrity(
    receipt: ToolCallReceipt,
    prior: ToolCallReceipt | undefined,
    label: string
  ): void {
    const expectedSequence = (prior?.sequence ?? 0) + 1;
    const expectedPrevious = prior?.receiptHash;
    if (receipt.sequence !== expectedSequence || receipt.previousReceiptHash !== expectedPrevious) {
      throw new Error(`${label} breaks receipt-chain continuity.`);
    }
    if (recomputeReceiptHash(receipt).receiptHash !== receipt.receiptHash
        && this.importedLegacyReceiptDigests.get(receipt.id) !== sha256(receipt)) {
      throw new Error(`${label} failed internal receipt-hash verification.`);
    }
  }

  private validateSeedReceiptChains(): void {
    const heads = new Map<string, ToolCallReceipt>();
    const ids = new Set<string>();
    for (const receipt of this.dataset.receipts) {
      if (ids.has(receipt.id)) throw new Error(`SQLite seed contains duplicate receipt ${receipt.id}.`);
      ids.add(receipt.id);
      const key = receiptLedgerKey(receipt);
      this.assertReceiptIntegrity(receipt, heads.get(key), `SQLite seed receipt ${receipt.id}`);
      heads.set(key, receipt);
    }
  }

  private assertNextReceipt(receipt: ToolCallReceipt, label: string): void {
    this.indexReceipts();
    if (this.byId.has(receipt.id)) {
      throw new Error(`${label} duplicates receipt id ${receipt.id}.`);
    }
    this.assertReceiptIntegrity(receipt, this.heads.get(receiptLedgerKey(receipt)), label);
  }

  private materializeSeedProjections(): void {
    for (const approval of this.dataset.approvals) {
      const existing = this.approvalById(approval.id);
      if (!existing) {
        this.upsertApprovalProjection(approval, {
          allowForwardReceiptRefs: true,
          origin: "seed"
        });
      } else if (existing.origin !== "seed") {
        throw new Error(`SQLite seed approval ${approval.id} collides with a journal projection.`);
      }
    }
    for (const receipt of this.dataset.receipts) {
      const existing = this.receiptById(receipt.id);
      if (!existing) {
        this.insertReceiptProjection(receipt, "seed");
      } else if (existing.origin !== "seed" ||
                 stableJson(receiptFromRow(existing)) !== stableJson(receipt)) {
        throw new Error(`SQLite seed receipt ${receipt.id} does not match its constrained projection.`);
      }
    }
    for (const approval of this.dataset.approvals) {
      if (!approval.consumptionReservationId && !approval.consumedReceiptId) continue;
      if (this.database.prepare("SELECT 1 FROM approval_reservations WHERE approval_id=? LIMIT 1").get(approval.id)) continue;
      const reservationId = approval.consumptionReservationId ?? approval.consumedReceiptId!;
      if (approval.consumedReceiptId) {
        this.insertConsumptionProjection(approval.id, approval.consumedReceiptId, approval.consumedAt!);
      } else {
        this.insertReservationProjection(approval.id, reservationId, approval.consumedAt!);
      }
    }
    // The two sidecar-backed collections the seed also carries need the same projection. Their
    // read path is the sidecar table alone (listWorkspaceTuningOverrides / listBenchLatencySpans
    // and hydrateSidecarProjections both read it), so a seed record with no row is invisible: the
    // dataset's copy is replaced by the table's on the next hydrate, and the record is then gone
    // from every read path and unrecoverable — while ensureSqliteStoreIdentity still pins the
    // file to a seed hash that contains it, so the store cannot even be reopened without it.
    // appendSidecarRecords dedupes by record hash and by id, so re-materializing an unchanged
    // seed on every open inserts nothing; tuning overrides pass allowRecordVersions because a
    // status transition is a new version of the same id.
    this.appendSidecarRecords("workspace-tuning-override", this.dataset.workspaceTuningOverrides, true);
    this.appendSidecarRecords("bench-latency-span", this.dataset.benchLatencySpans);
  }

  private validateReceiptProjectionParity(full: boolean): void {
    const count = this.database.prepare(
      "SELECT count(*) AS value FROM tool_call_receipts"
    ).get() as { value: number };
    if (count.value !== this.dataset.receipts.length) {
      throw new Error(
        `SQLite receipt projection count ${count.value} does not match canonical count ${this.dataset.receipts.length}.`
      );
    }
    if (!full) return;

    const rows = this.database.prepare(
      "SELECT * FROM tool_call_receipts " +
      "ORDER BY workspace_id, project_id, actor_id, session_id, sequence"
    ).iterate() as Iterable<ReceiptRow>;
    this.indexReceipts();
    const heads = new Map<string, ToolCallReceipt>();
    for (const row of rows) {
      const receipt = receiptFromRow(row);
      const position = this.byId.get(receipt.id);
      const expected = position === undefined ? undefined : this.dataset.receipts[position];
      if (!expected || stableJson(expected) !== stableJson(receipt)) {
        throw new Error(`SQLite receipt projection ${receipt.id} diverges from canonical state.`);
      }
      const key = receiptLedgerKey(receipt);
      this.assertReceiptIntegrity(receipt, heads.get(key), `SQLite receipt projection ${receipt.id}`);
      heads.set(key, receipt);
    }
  }

  close(): void {
    this.localDocumentIndex?.close();
    this.database.close();
  }

  /** Explicit optional binding. Initial live-row indexing is maintenance, never a hidden provider call. */
  async configureLocalDocumentIndex(path: string, options: Pick<LocalDocumentIndexOptions, "tables" | "bits"> = {}): Promise<void> {
    const { LocalDocumentIndexBinding, sqliteDocumentIndexSourceIdentity } = await import("../documents/local-index-runtime.js");
    this.syncFromDisk();
    const binding = new LocalDocumentIndexBinding(this.database, this.dataset, path, {
      ...options, sourceIdentity: sqliteDocumentIndexSourceIdentity(this.database, this.sourcePath)
    });
    this.localDocumentIndex?.close();
    this.localDocumentIndex = binding;
  }

  /** Bounded vector updates; a new revision needs a matching content-addressed embedding. */
  updateLocalDocumentIndex(records: readonly LocalDocumentEmbedding[], scope?: LocalDocumentMaintenanceScope): { updated: number; stale: number } {
    this.syncFromDisk();
    if (!this.localDocumentIndex) throw new Error("Configure a local document index before updating it.");
    return this.localDocumentIndex.updateBatch(records, scope);
  }

  /** One bounded immutable archive page. Repeating a cursor safely replaces the same vector keys. */
  importLocalDocumentIndex(input: LocalDocumentArchiveBatchInput = {}): LocalDocumentArchiveBatchResult {
    this.syncFromDisk();
    if (!this.localDocumentIndex) throw new Error("Configure a local document index before importing archived embeddings.");
    return this.localDocumentIndex.importArchiveBatch(input);
  }

  /** Explicit maintenance after a large peer catch-up or an operator reshaping a live snapshot. */
  refreshLocalDocumentIndex(): void {
    this.syncFromDisk();
    if (!this.localDocumentIndex) throw new Error("Configure a local document index before refreshing it.");
    this.localDocumentIndex.refreshRows();
  }

  pruneLocalDocumentIndex(input: LocalDocumentPruneBatchInput = {}): LocalDocumentPruneBatchResult {
    this.syncFromDisk();
    if (!this.localDocumentIndex) throw new Error("Configure a local document index before pruning it.");
    return this.localDocumentIndex.pruneBatch(input);
  }

  override async searchDocumentsSemantic(input: Omit<DocumentSemanticSearchInput, "dataset" | "hits">): Promise<DocumentSearchResult> {
    // Canonical corruption refusal stays outside the optional-index degradation catch.
    this.syncFromDisk();
    let result: DocumentSearchResult | undefined;
    let unavailable: string | undefined;
    if (input.queryEmbedding && this.localDocumentIndex) {
      try {
        result = this.localDocumentIndex.search({ ...input, queryEmbedding: input.queryEmbedding });
      } catch {
        unavailable = "local-document-index-unavailable";
      }
    } else if (input.queryEmbedding) unavailable = "local-document-index-unbound";
    if (!result) {
      result = searchDocumentsCore({ ...input, dataset: this.dataset });
      if (unavailable) result.retrievalReceipt.metadata = {
        ...result.retrievalReceipt.metadata,
        localDocumentIndex: { status: "degraded", reason: unavailable, fallback: "lexical" }
      };
    }
    result.retrievalReceipt = this.appendRetrievalReceipt(result.retrievalReceipt);
    return result;
  }

  /**
   * Fold externally committed journal and sidecar rows into RAM without taking a writer lock.
   *
   * Deliberately NOT exposed as `refresh()`. The runtimes duck-type that name to mean "this
   * store can be re-hydrated in the middle of a governed invocation" and call it between the
   * router's phases; on this backend that swaps the approval view under an invocation that has
   * already resolved its resume handle, and the loser of a two-process resume race then re-requests
   * the approval instead of being refused at the reservation (the local-SQLite approval-resume
   * wire test pins that classification). Until the router owns that transition, peers are folded
   * in here, at the points that already asked for it, and inside every write transaction.
   */
  syncFromDisk(): void {
    if (this.transactionDepth > 0) return;
    if (this.poisoned) throw new Error("SQLite store is poisoned after a rollback failure and cannot be reused.");

    // Read before BEGIN: a peer commit landing between this read and the snapshot the deferred
    // transaction takes is then folded in under the older version, so the next call sees a
    // changed version and reads again. The other order could record a version newer than the
    // snapshot and skip a commit for good.
    const dataVersion = this.dataVersion();
    if (dataVersion === this.observedDataVersion) return;

    // Capture rollback state before BEGIN: serialization itself may throw, and must never
    // strand this connection in a transaction.
    const rollbackClone = storeInternal.cloneDatasetWithRowSerializations(this.dataset, {
      dataset: this.committedProjection,
      rowSerializations: this.committedRowSerializations
    });
    const rollbackProjection = rollbackClone.dataset;
    const rollbackSerializations = rollbackClone.rowSerializations;
    const rollbackSequence = this.lastEventSequence;
    const rollbackSidecarSequence = this.hydratedSidecarSequence;
    // Deferred, and every statement below is a SELECT, so under WAL this holds one read snapshot
    // for the journal, the projections and the sidecars together and never asks for the writer
    // lock.
    this.database.exec("BEGIN");
    try {
      this.catchUpCanonicalEvents();
      this.hydrateSidecarProjections();
      this.validateReceiptProjectionParity(false);
      const committedImage = cloneDatasetReusingRows(this.dataset, rollbackProjection, rollbackSerializations);
      this.database.exec("COMMIT");
      this.committedProjection = committedImage.dataset;
      this.committedRowSerializations = committedImage.rowSerializations;
      this.observedDataVersion = dataVersion;
    } catch (error) {
      let rollbackError: unknown;
      try {
        if (this.database.inTransaction) this.database.exec("ROLLBACK");
      } catch (caught) {
        rollbackError = caught;
      } finally {
        replaceDataset(this.dataset, rollbackProjection);
        this.lastEventSequence = rollbackSequence;
        this.restoreSidecarMirror(rollbackSidecarSequence);
        this.committedProjection = rollbackProjection;
        this.committedRowSerializations = rollbackSerializations;
      }
      if (rollbackError) {
        this.poisoned = true;
        try { this.database.close(); } catch { /* already poisoned */ }
        throw new AggregateError([error, rollbackError], "SQLite rollback failed; store was closed.");
      }
      throw error;
    }
  }

  /** Peers are folded in under a read snapshot; an unchanged file costs one PRAGMA. */
  protected override syncForRead(): void {
    this.syncFromDisk();
  }

  private dataVersion(): number {
    return (this.database.prepare("PRAGMA data_version").get() as { data_version: number }).data_version;
  }

  /**
   * Revoking a still-provisional enrollment retires its holding-pen workspace and cascades every
   * row parented to it out of the dataset. Receipts and approvals are the exception here: their
   * tables are WORM projections with no delete path, so the canonical state keeps them too.
   * Dropping them would leave the projection ahead of the canonical state, and the parity check
   * would then refuse every later write and every later open of the file (issue #307). The pen
   * (workspace, project, actor and all other rows) is still retired; only the audit trail
   * outlives it, which is what an audit trail is for.
   */
  protected override applyAgentEnrollmentRevoke(input: RevokeAgentEnrollmentInput): AgentEnrollment {
    const receipts = this.dataset.receipts;
    const approvals = this.dataset.approvals;
    const result = super.applyAgentEnrollmentRevoke(input);
    this.dataset.receipts = receipts;
    this.dataset.approvals = approvals;
    return result;
  }

  private readonly replayRowIndexes = new Map<string, { rows: unknown[]; length: number; positions: Map<string, number> }>();

  protected override applyJournalEvent(event: StoreEvent): void {
    // These hot audit rows are pure id-upserts. Replaying N distinct hook events must not
    // perform N array scans; that was quadratic even after receipt indexing was fixed.
    if (event.type === "hook_event" || event.type === "policy_decision_event") {
      const rows = event.type === "hook_event" ? this.dataset.hookEvents : this.dataset.policyDecisionEvents;
      let index = this.replayRowIndexes.get(event.type);
      if (!index || index.rows !== rows || index.length !== rows.length) {
        index = { rows, length: rows.length, positions: new Map(rows.map((row, position) => [row.id, position])) };
        this.replayRowIndexes.set(event.type, index);
      }
      const position = index.positions.get(event.record.id);
      // The two event types have different records, but each uses this same pure upsert rule.
      const target = rows as unknown as typeof event.record[];
      if (position === undefined) { index.positions.set(event.record.id, target.length); target.push(event.record); }
      else target[position] = event.record;
      index.length = rows.length;
      return;
    }
    if (event.type === "receipt") {
      this.mergeReceipt(event.record);
      return;
    }
    super.applyJournalEvent(event);
  }

  protected override journal(event: StoreEvent): void {
    if (this.transactionDepth > 0) {
      this.appendCanonicalEvent(event);
      return;
    }

    // EventSourcedHubStore's simple append methods mutate RAM immediately before
    // calling journal(). Re-anchor to the last committed projection, then apply
    // exactly the canonical event inside the SQLite transaction.
    replaceDataset(this.dataset, this.committedProjection);
    this.mutate(() => {
      const detachedEvent = JSON.parse(JSON.stringify(event)) as StoreEvent;
      this.applyJournalEvent(detachedEvent);
      this.appendCanonicalEvent(detachedEvent);
    });
  }

  protected override mutate<T>(operation: () => T): T {
    if (this.poisoned) throw new Error("SQLite store is poisoned after a rollback failure and cannot be reused.");
    if (this.transactionDepth > 0) return operation();

    const beforeBeginClone = storeInternal.cloneDatasetWithRowSerializations(this.dataset, {
      dataset: this.committedProjection,
      rowSerializations: this.committedRowSerializations
    });
    const beforeBegin = beforeBeginClone.dataset;
    const beforeSequence = this.lastEventSequence;
    const beforeBenchTraces = [...this.benchTraces];
    const beforeBenchExperimentEvents = [...this.benchExperimentEvents];
    this.database.exec("BEGIN IMMEDIATE");
    this.transactionDepth = 1;
    this.transactionId = randomUUID();
    this.transactionEventSequence = 0;

    const rollbackProjection = beforeBegin;
    let rollbackSerializations = beforeBeginClone.rowSerializations;
    let rollbackSequence = beforeSequence;
    let rollbackSidecarSequence = this.hydratedSidecarSequence;
    try {
      this.catchUpCanonicalEvents();
      this.hydrateSidecarProjections();
      // The pre-BEGIN image remains detached during catch-up. Update it with peer
      // changes without copying its unchanged rows a second time.
      if (this.lastEventSequence !== beforeSequence) {
        const caughtUpSerializations = replaceDataset(
          rollbackProjection, this.dataset, rollbackProjection, rollbackSerializations
        );
        if (caughtUpSerializations) rollbackSerializations = caughtUpSerializations;
      } else {
        // Sidecars can advance without a canonical event. Preserve the hydrated
        // values on operation failure, just as the former post-catch-up snapshot did.
        const nextSerializations = new Map(rollbackSerializations);
        const latencySpanSerializations = this.dataset.benchLatencySpans
          .map((row) => JSON.stringify(row) ?? "null");
        nextSerializations.set("benchLatencySpans", latencySpanSerializations);
        rollbackProjection.benchLatencySpans = latencySpanSerializations.map((row) => JSON.parse(row));
        const tuningOverrideSerializations = this.dataset.workspaceTuningOverrides
          .map((row) => JSON.stringify(row) ?? "null");
        nextSerializations.set("workspaceTuningOverrides", tuningOverrideSerializations);
        rollbackProjection.workspaceTuningOverrides = tuningOverrideSerializations
          .map((row) => JSON.parse(row));
        rollbackSerializations = nextSerializations;
      }
      rollbackSequence = this.lastEventSequence;
      rollbackSidecarSequence = this.hydratedSidecarSequence;
      // The version of the snapshot the catch-up above just folded in. It has to be read here,
      // while the writer lock keeps every peer out: this connection's own commit does not move
      // its data_version, so the value still describes the file right after COMMIT, whereas a
      // reading taken after COMMIT could already include a peer commit nothing has read, and
      // recording that would make syncFromDisk skip the commit for good.
      const caughtUpDataVersion = this.dataVersion();
      const result = operation();
      // Receipt appends return a live row (including idempotent replay). Keep callers
      // from changing the ledger through the returned receipt's nested metadata.
      const returned = this.dataset.receipts.includes(result as unknown as ToolCallReceipt)
        ? JSON.parse(JSON.stringify(result)) as T : result;
      const committedImage = cloneDatasetReusingRows(this.dataset, rollbackProjection, rollbackSerializations);
      this.database.exec("COMMIT");
      this.committedProjection = committedImage.dataset;
      this.committedRowSerializations = committedImage.rowSerializations;
      // Only a committed write records the version: a rolled-back one leaves the gate where it
      // was, so the next sync reads the file again rather than trusting a failed transaction.
      this.observedDataVersion = caughtUpDataVersion;
      return returned;
    } catch (error) {
      let rollbackError: unknown;
      try {
        if (this.database.inTransaction) this.database.exec("ROLLBACK");
      } catch (caught) {
        rollbackError = caught;
      } finally {
        replaceDataset(this.dataset, rollbackProjection);
        this.benchTraces.splice(0, this.benchTraces.length, ...beforeBenchTraces);
        this.benchExperimentEvents.splice(
          0,
          this.benchExperimentEvents.length,
          ...beforeBenchExperimentEvents
        );
        this.lastEventSequence = rollbackSequence;
        this.restoreSidecarMirror(rollbackSidecarSequence);
        this.committedProjection = rollbackProjection;
        this.committedRowSerializations = rollbackSerializations;
      }
      if (rollbackError) {
        this.poisoned = true;
        try { this.database.close(); } catch { /* already poisoned */ }
        throw new AggregateError([error, rollbackError], "SQLite rollback failed; store was closed.");
      }
      throw error;
    } finally {
      this.transactionDepth = 0;
      this.transactionId = undefined;
      this.transactionEventSequence = 0;
    }
  }

  private catchUpCanonicalEvents(): void {
    const rows = this.database.prepare(
      "SELECT sequence, transaction_id, transaction_sequence, " +
      "event_type, payload_json, payload_hash " +
      "FROM store_events WHERE sequence > ? ORDER BY sequence"
    ).iterate(this.lastEventSequence) as Iterable<StoreEventRow>;

    const transactionSequences = new Map<string, number>();
    for (const row of rows) {
      this.replayCountTowardCheckpoint += 1;
      const event = this.validateCanonicalEventRow(row, transactionSequences);
      if (event.type === "receipt") {
        this.assertNextReceipt(event.record, `canonical event ${row.sequence}`);
        const projection = this.receiptById(event.record.id);
        if (!projection || projection.origin !== "journal" ||
            stableJson(receiptFromRow(projection)) !== stableJson(event.record)) {
          throw new Error(`SQLite canonical receipt event ${row.sequence} does not match its constrained projection.`);
        }
      }
      this.applyJournalEvent(event);
      this.lastEventSequence = row.sequence;
    }
    this.validateReceiptProjectionParity(false);
    this.overlayApprovalReservations();
  }

  private validateCanonicalEventsThrough(eventSequence: number): string {
    return this.checkpointJournalHash(eventSequence, true);
  }

  /** Bind the entire ordered prefix, not just its final payload. This streams the same
   * canonical rows already verified on checkpointed open and retains no journal buffer. */
  private checkpointJournalHash(eventSequence: number, validate = false): string {
    const rows = this.database.prepare(
      "SELECT sequence, transaction_id, transaction_sequence, " +
      // Writing a hint only needs envelope identities. Do not allocate the full payload
      // strings again while the materialized runtime and its rollback image are retained.
      (validate ? "event_type, payload_json, payload_hash " : "event_type, payload_hash ") +
      "FROM store_events WHERE sequence <= ? ORDER BY sequence"
    ).iterate(eventSequence) as Iterable<StoreEventRow>;
    const transactionSequences = new Map<string, number>();
    const hash = createHash("sha256");
    for (const row of rows) {
      if (validate) this.validateCanonicalEventRow(row, transactionSequences);
      hash.update(stableJson([
        row.sequence, row.transaction_id, row.transaction_sequence, row.event_type, row.payload_hash
      ])).update("\n");
    }
    return hash.digest("hex");
  }

  private validateCanonicalEventRow(
    row: StoreEventRow,
    transactionSequences: Map<string, number>
  ): StoreEvent {
    const expectedTransactionSequence = transactionSequences.get(row.transaction_id) ?? 0;
    if (row.transaction_sequence !== expectedTransactionSequence) {
      throw new Error(
        `SQLite transaction ${row.transaction_id} has a non-contiguous event sequence.`
      );
    }
    transactionSequences.set(row.transaction_id, expectedTransactionSequence + 1);
    const event = JSON.parse(row.payload_json) as StoreEvent;
    if (!event || typeof event !== "object" || event.type !== row.event_type) {
      throw new Error(`SQLite canonical event ${row.sequence} has a mismatched envelope.`);
    }
    if (sha256(event) !== row.payload_hash) {
      throw new Error(`SQLite canonical event ${row.sequence} failed payload hash verification.`);
    }
    return event;
  }

  private appendCanonicalEvent(event: StoreEvent): void {
    if (!this.transactionId) {
      throw new Error("SQLite canonical event append requires an active transaction.");
    }
    this.projectCriticalEvent(event);
    const payloadJson = JSON.stringify(event);
    const result = this.database.prepare(
      "INSERT INTO store_events(" +
      "transaction_id, transaction_sequence, event_type, entity_id, " +
      "payload_json, payload_hash, created_at" +
      ") VALUES (?, ?, ?, ?, ?, ?, ?)"
    ).run(
      this.transactionId,
      this.transactionEventSequence++,
      event.type,
      eventEntityId(event) ?? null,
      payloadJson,
      // Hash what is stored. An event journaled inside an open transaction arrives as the
      // caller's live object, and a value that serialises differently from its in-memory shape
      // (a Date, anything with toJSON) would otherwise leave a row whose stored text cannot
      // reproduce its hash: the next open would refuse the file. An ordinary event is already in
      // its stored form and is hashed as handed in.
      sha256(hasJsonStableShape(event) ? event : JSON.parse(payloadJson)),
      new Date().toISOString()
    );
    this.lastEventSequence = Number(result.lastInsertRowid);
  }

  /** Migration-only exact-envelope import. The target must be a pristine journal. */
  importCanonicalEventEnvelopes(
    envelopes: readonly CanonicalEventMigrationEnvelope[]
  ): void {
    if (envelopes.length === 0) return;
    this.mutate(() => {
      const existing = this.database.prepare(
        "SELECT count(*) AS value FROM store_events"
      ).get() as { value: number };
      if (existing.value !== 0) {
        throw new Error("SQLite canonical migration import requires an empty event journal.");
      }
      const transactionId = `migration:${randomUUID()}`;
      const insert = this.database.prepare(
        "INSERT INTO store_events(" +
        "transaction_id, transaction_sequence, event_type, entity_id, " +
        "payload_json, payload_hash, created_at" +
        ") VALUES (?, ?, ?, ?, ?, ?, ?)"
      );
      for (let index = 0; index < envelopes.length; index += 1) {
        const envelope = envelopes[index]!;
        if (envelope.ordinal !== index || envelope.eventType !== envelope.event.type) {
          throw new Error(`SQLite canonical migration envelope ${index} has invalid ordering or type.`);
        }
        let parsed: StoreEvent;
        try {
          parsed = JSON.parse(envelope.payloadJson) as StoreEvent;
        } catch {
          throw new Error(`SQLite canonical migration envelope ${index} contains invalid JSON.`);
        }
        if (stableJson(parsed) !== stableJson(envelope.event) ||
            sha256(parsed) !== envelope.payloadHash) {
          throw new Error(`SQLite canonical migration envelope ${index} failed payload parity.`);
        }
        if (envelope.event.type === "receipt") {
          this.assertNextReceipt(envelope.event.record, `migration envelope ${index}`);
        }
        this.projectCriticalEvent(envelope.event);
        const result = insert.run(
          transactionId,
          envelope.ordinal,
          envelope.eventType,
          eventEntityId(envelope.event) ?? null,
          envelope.payloadJson,
          envelope.payloadHash,
          new Date().toISOString()
        );
        this.applyJournalEvent(envelope.event);
        this.lastEventSequence = Number(result.lastInsertRowid);
      }
      this.validateReceiptProjectionParity(false);
      this.overlayApprovalReservations();
    });
  }

  importWorkspaceTuningOverrideVersions(
    records: readonly WorkspaceTuningOverrideRecord[]
  ): void {
    if (records.length === 0) return;
    this.mutate(() => {
      this.appendSidecarRecords("workspace-tuning-override", records, true);
      this.hydrateSidecarProjections();
    });
  }

  private projectCriticalEvent(event: StoreEvent): void {
    switch (event.type) {
      case "receipt":
        this.insertReceiptProjection(event.record, "journal");
        break;
      case "approval":
        // Request receipts are appended later in the same deferred-FK transaction.
        this.upsertApprovalProjection(event.record, { allowForwardReceiptRefs: true });
        break;
      case "approval_decided":
        this.upsertApprovalProjection(event.record);
        break;
      case "approval_reserved":
        this.insertReservationProjection(event.approvalId, event.reservationId, event.reservedAt);
        break;
      case "approval_consumed":
        this.insertConsumptionProjection(event.approvalId, event.receiptId, event.consumedAt);
        break;
      case "approval_released":
        this.releaseReservationProjection(
          event.approvalId,
          event.receiptId,
          event.releasedAt ?? new Date().toISOString(),
          event.reason ?? "execution-did-not-finalize"
        );
        break;
    }
  }

  private readSidecarRecords<T extends SidecarRecord>(
    kind: SqliteSidecarKind,
    workspaceId?: UUID
  ): T[] {
    const rows = this.database.prepare(
      "SELECT sequence, payload_json, record_hash AS payload_hash " +
      "FROM store_sidecar_records WHERE kind = ? " +
      (workspaceId ? "AND workspace_id = ? " : "") +
      "ORDER BY sequence"
    ).all(...(workspaceId ? [kind, workspaceId] : [kind])) as SidecarRow[];

    return rows.map((row) => this.verifiedSidecarRecord<T>(kind, row));
  }

  private verifiedSidecarRecord<T extends SidecarRecord>(kind: SqliteSidecarKind, row: SidecarRow): T {
    const record = JSON.parse(row.payload_json) as T;
    if (!record || typeof record !== "object" || sha256(record) !== row.payload_hash) {
      throw new Error(`SQLite sidecar ${kind} sequence ${row.sequence} failed payload hash verification.`);
    }
    return record;
  }

  private readLatestSidecarRecords<T extends SidecarRecord>(
    kind: SqliteSidecarKind,
    workspaceId?: UUID
  ): T[] {
    const latest = new Map<string, T>();
    for (const record of this.readSidecarRecords<T>(kind, workspaceId)) {
      latest.set(record.id, record);
    }
    return [...latest.values()];
  }

  private appendSidecarRecords<T extends SidecarRecord>(
    kind: SqliteSidecarKind,
    records: readonly T[],
    allowRecordVersions = false
  ): T[] {
    if (records.length === 0) return [];
    const byId = this.database.prepare(
      "SELECT 1 FROM store_sidecar_records WHERE kind = ? AND record_id = ? LIMIT 1"
    );
    const byHash = this.database.prepare(
      "SELECT 1 FROM store_sidecar_records WHERE kind = ? AND record_hash = ? LIMIT 1"
    );
    const insert = this.database.prepare(
      "INSERT INTO store_sidecar_records(" +
      "kind, record_id, record_hash, workspace_id, project_id, recorded_at, payload_json" +
      ") VALUES (?, ?, ?, ?, ?, ?, ?)"
    );
    const appended: T[] = [];
    for (const record of records) {
      const recordHash = sha256(record);
      if (byHash.get(kind, recordHash)) continue;
      if (!allowRecordVersions && byId.get(kind, record.id)) continue;
      insert.run(
        kind,
        record.id,
        recordHash,
        record.workspaceId,
        record.projectId ?? null,
        sidecarRecordedAt(kind, record),
        JSON.stringify(record)
      );
      appended.push(record);
    }
    return appended;
  }

  /** Highest sequence of any sidecar row; the table is keyed on it, so this is one seek. */
  private latestSidecarSequence(): number {
    const row = this.database.prepare(
      "SELECT max(sequence) AS sequence FROM store_sidecar_records"
    ).get() as { sequence: number | null };
    return row.sequence ?? 0;
  }

  /**
   * After a rollback: keep the mirror if no hydrate touched it since `sequence` was captured,
   * otherwise distrust it. A hydrate inside the failed transaction may have folded in rows the
   * rollback just removed, and re-reading the table is simpler to prove right than undoing them.
   */
  private restoreSidecarMirror(sequence: number | undefined): void {
    if (this.hydratedSidecarSequence !== sequence) this.hydratedSidecarSequence = undefined;
  }

  /**
   * Project the latency-span and tuning-override sidecars into the dataset.
   *
   * The result is what reading the whole table gives: latency spans are the dataset's own spans
   * overlaid by the table's, one per id, and tuning overrides are the table's latest version
   * per id in first-seen order. The first call, and the first after a distrusted mirror, reads
   * the whole table. Later calls read only rows past the last sequence seen: the table is
   * append-only (update and delete are refused by triggers), its sequence is AUTOINCREMENT, and
   * every insert runs under the writer lock, so a row committed later always has a higher
   * sequence than any row already read and a cursor cannot miss one.
   */
  private hydrateSidecarProjections(): void {
    const latest = this.latestSidecarSequence();
    let previous = this.hydratedSidecarSequence;
    // An exception below leaves the mirror distrusted instead of half-updated.
    this.hydratedSidecarSequence = undefined;
    if (previous === undefined || latest < previous) {
      this.latencySpansById.clear();
      this.tuningOverridesById.clear();
      const ownSpans = JSON.parse(JSON.stringify(this.dataset.benchLatencySpans)) as LatencySpanRecord[];
      for (const record of ownSpans) this.latencySpansById.set(record.id, record);
      previous = 0;
    }
    if (latest > previous) {
      // The unary plus keeps the planner on the sequence range instead of a per-kind index
      // scan, so the read costs the rows added since the last write, not the rows of the kind.
      const rows = this.database.prepare(
        "SELECT sequence, kind, payload_json, record_hash AS payload_hash " +
        "FROM store_sidecar_records WHERE sequence > ? AND sequence <= ? " +
        "AND +kind IN ('bench-latency-span', 'workspace-tuning-override') ORDER BY sequence"
      ).all(previous, latest) as Array<SidecarRow & { kind: "bench-latency-span" | "workspace-tuning-override" }>;
      for (const row of rows) {
        if (row.kind === "bench-latency-span") {
          const record = this.verifiedSidecarRecord<LatencySpanRecord>(row.kind, row);
          this.latencySpansById.set(record.id, record);
        } else {
          const record = this.verifiedSidecarRecord<WorkspaceTuningOverrideRecord>(row.kind, row);
          this.tuningOverridesById.set(record.id, record);
        }
      }
    }
    this.dataset.benchLatencySpans = JSON.parse(JSON.stringify([...this.latencySpansById.values()]));
    this.dataset.workspaceTuningOverrides = JSON.parse(JSON.stringify([...this.tuningOverridesById.values()]));
    this.hydratedSidecarSequence = latest;
  }

  override async appendBenchTraces(records: BenchTraceRecord[]): Promise<void> {
    if (records.length === 0) return;
    this.mutate(() => {
      const appended = this.appendSidecarRecords("bench-trace", records);
      this.appendBenchTracesCore(appended);
    });
  }

  override async appendBenchExperimentEvents(records: BenchExperimentEventRecord[]): Promise<void> {
    if (records.length === 0) return;
    this.mutate(() => {
      const appended = this.appendSidecarRecords("bench-experiment", records);
      this.appendBenchExperimentEventsCore(appended);
    });
  }

  override async appendBenchLatencySpans(records: LatencySpanRecord[]): Promise<void> {
    if (records.length === 0) return;
    this.mutate(() => {
      const appended = this.appendSidecarRecords("bench-latency-span", records);
      this.appendBenchLatencySpansCore(appended);
    });
  }

  override async listBenchTraces(query: {
    workspaceId: UUID;
    projectId?: UUID;
    sessionRef?: string;
    decisionKind?: BenchTraceDecisionKind;
    since?: string;
    limit?: number;
  }): Promise<BenchTraceRecord[]> {
    return filterBenchTraces(
      this.readSidecarRecords<BenchTraceRecord>("bench-trace", query.workspaceId),
      query
    );
  }

  override async listBenchExperimentEvents(query: {
    workspaceId: UUID;
    scenarioId?: string;
    since?: string;
    limit?: number;
  }): Promise<BenchExperimentEventRecord[]> {
    return filterBenchExperimentEvents(
      this.readSidecarRecords<BenchExperimentEventRecord>("bench-experiment", query.workspaceId),
      query
    );
  }

  override async listBenchLatencySpans(query: LatencySpanQuery): Promise<LatencySpanRecord[]> {
    return filterBenchLatencySpans(
      this.readSidecarRecords<LatencySpanRecord>("bench-latency-span", query.workspaceId),
      query
    );
  }

  override async proposeWorkspaceTuningOverride(
    input: ProposeWorkspaceTuningOverrideInput
  ): ReturnType<EventSourcedHubStore["proposeWorkspaceTuningOverride"]> {
    return this.mutate(() => {
      const result = this.proposeWorkspaceTuningOverrideCore(input);
      this.appendSidecarRecords("workspace-tuning-override", [result.override], true);
      return result;
    });
  }

  override async activateWorkspaceTuningOverride(
    input: ActivateWorkspaceTuningOverrideInput
  ): ReturnType<EventSourcedHubStore["activateWorkspaceTuningOverride"]> {
    return this.mutate(() => {
      const result = this.activateWorkspaceTuningOverrideCore(input);
      this.appendSidecarRecords(
        "workspace-tuning-override",
        [result.override, ...result.superseded],
        true
      );
      return result;
    });
  }

  override async listWorkspaceTuningOverrides(
    query: ListWorkspaceTuningOverridesInput
  ): Promise<WorkspaceTuningOverrideRecord[]> {
    return listWorkspaceTuningOverridesFromRecords(
      this.readLatestSidecarRecords<WorkspaceTuningOverrideRecord>(
        "workspace-tuning-override",
        query.workspaceId
      ),
      query
    );
  }

  override async getActiveWorkspaceTuningOverride(
    workspaceId: UUID
  ): Promise<WorkspaceTuningOverrideRecord | undefined> {
    return activeWorkspaceTuningOverride(
      this.readLatestSidecarRecords<WorkspaceTuningOverrideRecord>(
        "workspace-tuning-override",
        workspaceId
      ),
      workspaceId
    );
  }

  private receiptById(id: string | undefined): ReceiptRow | undefined {
    if (!id) return undefined;
    return this.database.prepare("SELECT * FROM tool_call_receipts WHERE id = ?").get(id) as
      | ReceiptRow
      | undefined;
  }

  private idempotentReceipt(receipt: ToolCallReceipt): ReceiptRow | undefined {
    if (!receipt.idempotencyKey) return undefined;
    return this.database.prepare(
      "SELECT * FROM tool_call_receipts " +
      "WHERE workspace_id = ? AND project_id IS ? AND actor_id = ? " +
      "AND session_id IS ? AND idempotency_key = ?"
    ).get(
      receipt.workspaceId,
      receipt.projectId ?? null,
      receipt.actorId,
      receipt.sessionId ?? null,
      receipt.idempotencyKey
    ) as ReceiptRow | undefined;
  }

  private priorReceipt(receipt: ToolCallReceipt): ReceiptRow | undefined {
    return this.database.prepare(
      "SELECT * FROM tool_call_receipts " +
      "WHERE workspace_id = ? AND project_id IS ? AND actor_id = ? AND session_id IS ? " +
      "ORDER BY sequence DESC LIMIT 1"
    ).get(
      receipt.workspaceId,
      receipt.projectId ?? null,
      receipt.actorId,
      receipt.sessionId ?? null
    ) as ReceiptRow | undefined;
  }

  private mergeReceipt(receipt: ToolCallReceipt): ToolCallReceipt {
    this.indexReceipts();
    const rows = this.dataset.receipts;
    const index = this.byId.get(receipt.id);
    if (index !== undefined) {
      rows[index] = receipt;
      this.rowsRef = undefined;
      this.indexReceipts();
    } else {
      this.byId.set(receipt.id, rows.length);
      rows.push(receipt);
      this.heads.set(receiptLedgerKey(receipt), receipt);
      this.rowsLength = rows.length;
    }
    return receipt;
  }

  override appendReceipt(receipt: ToolCallReceipt, _options?: AppendPersistOptions): ToolCallReceipt {
    return this.mutate(() => {
      const replay = this.idempotentReceipt(receipt);
      if (replay) {
        const canonical = this.dataset.receipts.find((candidate) => candidate.id === replay.id);
        if (!canonical || stableJson(canonical) !== stableJson(receiptFromRow(replay))) {
          throw new Error(`SQLite idempotent receipt ${replay.id} diverges from canonical state.`);
        }
        return canonical;
      }

      const prior = this.priorReceipt(receipt);
      // Sign the JSON form: that is what the journal and the projection store and what every
      // later open re-verifies. See EventSourcedHubStore.appendReceipt.
      const sequenced = recomputeReceiptHash({
        ...(JSON.parse(JSON.stringify(receipt)) as ToolCallReceipt),
        previousReceiptHash: prior?.receipt_hash ?? undefined,
        sequence: (prior?.sequence ?? 0) + 1
      });
      this.mergeReceipt(sequenced);
      this.journal({ type: "receipt", record: sequenced });
      return sequenced;
    });
  }

  private insertReceiptProjection(
    receipt: ToolCallReceipt,
    origin: "seed" | "journal"
  ): void {
    if (!receipt.receiptHash || !receipt.sequence) {
      throw new Error("SQLite receipt projection requires a hash and sequence.");
    }
    this.database.prepare(
      "INSERT INTO tool_call_receipts(" +
      "id, workspace_id, project_id, actor_id, session_id, approval_id, " +
      "tool_name, risk, input_hash, output_hash, status, previous_receipt_hash, " +
      "receipt_hash, idempotency_key, request_hash, sequence, safe_summary_json, " +
      "metadata_json, metadata_present, started_at, completed_at, origin" +
      ") VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)"
    ).run(
      receipt.id,
      receipt.workspaceId,
      receipt.projectId ?? null,
      receipt.actorId,
      receipt.sessionId ?? null,
      this.receiptReference(receipt.approvalId),
      receipt.toolName,
      receipt.riskLevel,
      receipt.inputHash,
      receipt.outputHash ?? null,
      receipt.status,
      receipt.previousReceiptHash ?? null,
      receipt.receiptHash,
      receipt.idempotencyKey ?? null,
      receipt.requestHash ?? null,
      receipt.sequence,
      receipt.safeSummary === undefined ? null : JSON.stringify(receipt.safeSummary),
      JSON.stringify(receipt.metadata ?? {}),
      receipt.metadata === undefined ? 0 : 1,
      receipt.startedAt,
      receipt.completedAt ?? null,
      origin
    );
  }

  private receiptReference(id: string | undefined): string | null {
    if (!id) return null;
    const approval = this.database.prepare("SELECT id FROM approval_requests WHERE id = ?").get(id);
    if (!approval) {
      // Fail closed: nulling the projection column would bypass the deferred FK,
      // desync the canonical event from its projection, and permanently brick the
      // store on the next open (canonical/projection parity check in catch-up).
      throw new Error(
        `SQLite receipt projection references unknown approval ${id}; rejecting the write fail-closed.`
      );
    }
    return id;
  }

  private upsertApprovalProjection(
    approval: ApprovalRecord,
    options: {
      allowForwardReceiptRefs?: boolean;
      origin?: "seed" | "journal";
    } = {}
  ): void {
    const requestReceiptId = options.allowForwardReceiptRefs
      ? approval.requestReceiptId ?? null
      : approval.requestReceiptId && this.receiptById(approval.requestReceiptId)
        ? approval.requestReceiptId
        : null;
    const decisionReceiptId = options.allowForwardReceiptRefs
      ? approval.decisionReceiptId ?? null
      : approval.decisionReceiptId && this.receiptById(approval.decisionReceiptId)
        ? approval.decisionReceiptId
        : null;
    this.database.prepare(
      "INSERT INTO approval_requests(" +
      "id, workspace_id, project_id, actor_id, session_id, tool_name, reason, " +
      "decision_note, risk, status, surface, run_id, policy_decision_event_id, " +
      "request_receipt_id, request_hash, input_hash, reusable, requested_at, " +
      "decided_by, decided_at, decision_reason, decision_receipt_id, expires_at, " +
      "metadata_json, metadata_present, origin" +
      ") VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) " +
      "ON CONFLICT(id) DO UPDATE SET " +
      "session_id=excluded.session_id, tool_name=excluded.tool_name, reason=excluded.reason, " +
      "decision_note=excluded.decision_note, risk=excluded.risk, status=excluded.status, " +
      "surface=excluded.surface, run_id=excluded.run_id, " +
      "policy_decision_event_id=excluded.policy_decision_event_id, " +
      "request_receipt_id=coalesce(excluded.request_receipt_id, approval_requests.request_receipt_id), " +
      "request_hash=excluded.request_hash, input_hash=excluded.input_hash, reusable=excluded.reusable, " +
      "requested_at=excluded.requested_at, decided_by=excluded.decided_by, " +
      "decided_at=excluded.decided_at, decision_reason=excluded.decision_reason, " +
      "decision_receipt_id=coalesce(excluded.decision_receipt_id, approval_requests.decision_receipt_id), " +
      "expires_at=excluded.expires_at, metadata_json=excluded.metadata_json, " +
      "metadata_present=excluded.metadata_present"
    ).run(
      approval.id,
      approval.workspaceId,
      approval.projectId ?? null,
      approval.actorId,
      approval.sessionId ?? null,
      approval.toolName,
      approval.reason,
      approval.details ?? null,
      approval.riskLevel,
      approval.status,
      approval.surface ?? null,
      approval.runId ?? null,
      approval.policyDecisionEventId ?? null,
      requestReceiptId,
      approval.requestHash ?? null,
      approval.inputHash ?? null,
      approval.reusable ? 1 : 0,
      approval.requestedAt,
      approval.decidedBy ?? null,
      approval.decidedAt ?? null,
      approval.decisionReason ?? null,
      decisionReceiptId,
      approval.expiresAt ?? null,
      JSON.stringify(approval.metadata ?? {}),
      approval.metadata === undefined ? 0 : 1,
      options.origin ?? "journal"
    );
  }

  private approvalById(id: string): ApprovalRow | undefined {
    return this.database.prepare("SELECT * FROM approval_requests WHERE id = ?").get(id) as
      | ApprovalRow
      | undefined;
  }

  private activeReservation(approvalId: string): ReservationRow | undefined {
    return this.database.prepare(
      "SELECT approval_id, reservation_id, reserved_at, released_at " +
      "FROM approval_reservations WHERE approval_id = ? AND released_at IS NULL"
    ).get(approvalId) as ReservationRow | undefined;
  }

  private consumption(approvalId: string): ConsumptionRow | undefined {
    return this.database.prepare(
      "SELECT approval_id, reservation_id, receipt_id, consumed_at " +
      "FROM approval_consumptions WHERE approval_id = ?"
    ).get(approvalId) as ConsumptionRow | undefined;
  }

  private hydratedApproval(id: string): ApprovalRecord | undefined {
    const canonical = this.dataset.approvals.find((approval) => approval.id === id);
    if (!canonical) return undefined;
    const row = this.approvalById(id);
    if (!row) throw new Error(`SQLite approval ${id} is missing its constrained projection.`);
    const projected = approvalFromRow(row, this.activeReservation(id), this.consumption(id));
    if (stableJson(approvalAuditState(projected)) !== stableJson(approvalAuditState(canonical))) {
      throw new Error(`SQLite approval projection ${id} diverges from canonical state.`);
    }
    return {
      ...canonical,
      consumedAt: projected.consumedAt,
      consumedReceiptId: projected.consumedReceiptId,
      consumptionReservationId: projected.consumptionReservationId
    };
  }

  private mergeApproval(approval: ApprovalRecord): ApprovalRecord {
    const index = this.dataset.approvals.findIndex((item) => item.id === approval.id);
    if (index >= 0) this.dataset.approvals[index] = approval;
    else this.dataset.approvals.push(approval);
    return approval;
  }

  private overlayApprovalReservations(): void {
    const rows = this.database.prepare("SELECT * FROM approval_requests").iterate() as Iterable<ApprovalRow>;
    const count = (this.database.prepare("SELECT count(*) AS value FROM approval_requests").get() as { value: number }).value;
    if (count !== this.dataset.approvals.length) {
      throw new Error(
        `SQLite approval projection count ${count} does not match canonical count ${this.dataset.approvals.length}.`
      );
    }
    const approvalsById = new Map(this.dataset.approvals.map((approval, index) => [approval.id, index]));
    for (const row of rows) {
      const position = approvalsById.get(row.id);
      const canonical = position === undefined ? undefined : this.dataset.approvals[position];
      if (!canonical) throw new Error(`SQLite approval projection ${row.id} has no canonical record.`);
      const projected = approvalFromRow(
        row,
        this.activeReservation(row.id),
        this.consumption(row.id)
      );
      if (stableJson(approvalAuditState(projected)) !== stableJson(approvalAuditState(canonical))) {
        throw new Error(`SQLite approval projection ${row.id} diverges from canonical state.`);
      }
      this.dataset.approvals[position!] = {
        ...canonical,
        consumedAt: projected.consumedAt,
        consumedReceiptId: projected.consumedReceiptId,
        consumptionReservationId: projected.consumptionReservationId
      };
    }
  }

  override requestApproval(input: ApprovalInput): ApprovalPlan {
    return this.mutate(() => super.requestApproval(input));
  }


  private reservableApproval(approval: ApprovalRecord | undefined): approval is ApprovalRecord {
    // Upstream contract: host execution tickets stay "pending" so they never enter
    // human approval queues, yet remain reservable/consumable for one-time
    // finalization. Everything else must be a decided "approved" request.
    if (!approval) return false;
    if (approval.status === "approved") return true;
    return approval.status === "pending" && isHostExecutionTicketApproval(approval);
  }
  async reserveApprovalConsumption(
    approvalId: UUID,
    reservationId: UUID,
    consumedAt = new Date().toISOString()
  ): Promise<ApprovalRecord | undefined> {
    return this.mutate(() => {
      const approval = this.hydratedApproval(approvalId);
      if (!this.reservableApproval(approval)) return undefined;
      const consumed = this.consumption(approvalId);
      if (consumed) return consumed.receipt_id === reservationId ? this.mergeApproval(approval) : undefined;
      const active = this.activeReservation(approvalId);
      if (active) return active.reservation_id === reservationId
        ? this.mergeApproval(this.hydratedApproval(approvalId)!)
        : undefined;

      // The transaction owns admission: validation before acquiring the writer lock and
      // caller-supplied timestamps cannot extend approval authority. Existing reservations
      // above retain their owner, including finalization after expiry.
      const hubClockMs = Date.now();
      const consumedAtMs = isoInstantToEpochMs(consumedAt);
      if (consumedAtMs === null || approvalLifetimeState(approval, hubClockMs).expired
        || approvalLifetimeState(approval, Math.max(hubClockMs, consumedAtMs)).expired) return undefined;

      const merged = this.mergeApproval({
        ...approval,
        consumedAt,
        consumedReceiptId: undefined,
        consumptionReservationId: reservationId
      });
      this.journal({
        type: "approval_reserved",
        approvalId,
        reservationId,
        reservedAt: consumedAt
      });
      return merged;
    });
  }

  override consumeApproval(
    approvalId: UUID,
    receiptId: UUID,
    consumedAt = new Date().toISOString()
  ): ApprovalRecord | undefined {
    return this.mutate(() => {
      const approval = this.hydratedApproval(approvalId);
      if (!this.reservableApproval(approval) || !this.receiptById(receiptId)) return undefined;
      const existing = this.consumption(approvalId);
      if (existing) return existing.receipt_id === receiptId ? this.mergeApproval(approval) : undefined;
      const active = this.activeReservation(approvalId);
      if (active && active.reservation_id !== receiptId) return undefined;
      const hubClockMs = Date.now();
      const consumedAtMs = isoInstantToEpochMs(consumedAt);
      if (!active
        && (consumedAtMs === null || approvalLifetimeState(approval, hubClockMs).expired
          || approvalLifetimeState(approval, Math.max(hubClockMs, consumedAtMs)).expired)) return undefined;

      const merged = this.mergeApproval({
        ...approval,
        consumedAt,
        consumedReceiptId: receiptId,
        consumptionReservationId: receiptId
      });
      this.journal({ type: "approval_consumed", approvalId, receiptId, consumedAt });
      return merged;
    });
  }

  private insertReservationProjection(
    approvalId: UUID,
    reservationId: UUID,
    reservedAt: string
  ): void {
    const active = this.activeReservation(approvalId);
    if (active) {
      if (active.reservation_id !== reservationId) {
        throw new Error(`Approval ${approvalId} is reserved by a different receipt.`);
      }
      return;
    }
    this.database.prepare(
      "INSERT INTO approval_reservations(approval_id, reservation_id, reserved_at) VALUES (?, ?, ?)"
    ).run(approvalId, reservationId, reservedAt);
  }

  private insertConsumptionProjection(
    approvalId: UUID,
    receiptId: UUID,
    consumedAt: string
  ): void {
    const active = this.activeReservation(approvalId);
    if (active && active.reservation_id !== receiptId) {
      throw new Error(`Approval ${approvalId} is reserved by a different receipt.`);
    }
    if (!active) this.insertReservationProjection(approvalId, receiptId, consumedAt);
    if (!this.consumption(approvalId)) {
      this.database.prepare(
        "INSERT INTO approval_consumptions(approval_id, reservation_id, receipt_id, consumed_at) " +
        "VALUES (?, ?, ?, ?)"
      ).run(approvalId, receiptId, receiptId, consumedAt);
    }
  }

  private releaseReservation(
    approvalId: UUID,
    reservationId: UUID
  ): ApprovalRecord | undefined {
    const approval = this.hydratedApproval(approvalId);
    const active = this.activeReservation(approvalId);
    if (!approval || !active || active.reservation_id !== reservationId || this.consumption(approvalId)) {
      return undefined;
    }
    // Final/recovery receipts or observed outbox effects can precede consume finalization.
    // Their exact reservation binding must prevent release through the direct store port too.
    if (hasCommittedApprovalEffect(this.dataset, approval, reservationId)) return undefined;
    const releasedAt = new Date().toISOString();
    const reason = "execution-did-not-finalize";
    const merged = this.mergeApproval({
      ...approval,
      consumedAt: undefined,
      consumedReceiptId: undefined,
      consumptionReservationId: undefined
    });
    this.journal({
      type: "approval_released",
      approvalId,
      receiptId: reservationId,
      releasedAt,
      reason
    });
    return merged;
  }

  private releaseReservationProjection(
    approvalId: UUID,
    reservationId: UUID,
    releasedAt: string,
    reason: string
  ): void {
    const result = this.database.prepare(
      "UPDATE approval_reservations SET released_at = ?, release_reason = ? " +
      "WHERE approval_id = ? AND reservation_id = ? AND released_at IS NULL"
    ).run(releasedAt, reason, approvalId, reservationId);
    if (result.changes !== 1) {
      throw new Error(`Approval ${approvalId} reservation release was not durable.`);
    }
  }

  override releaseApprovalConsumption(
    approvalId: UUID,
    receiptId: UUID
  ): ApprovalRecord | undefined {
    return this.mutate(() => this.releaseReservation(approvalId, receiptId));
  }

  async releaseApprovalConsumptionReservation(
    approvalId: UUID,
    reservationId: UUID
  ): Promise<ApprovalRecord | undefined> {
    return this.mutate(() => this.releaseReservation(approvalId, reservationId));
  }
}
