// The governance kernel's mint primitives — the substrate every capability composes
// against and NEVER owns. The proof these are kernel, not capability: the organic
// narrow ports (WorkflowTaskStore, AudienceMutableStore, RecipeStore,
// DelegationMessageStore, ModeStore) each independently re-declare appendReceipt and
// friends. Under the future plugin model these members are exactly what a capability
// handler's deps must NOT expose: the handler DESCRIBES its mutations and the kernel
// mints the receipt/version/event artifacts. contracts-conformance.test.ts pins that
// invariant at the type level today.
//
// This module is type-only by design: tier-0 contracts carry no runtime code.

import type { ApprovalInput, ApprovalPlan, ExpireApprovalStoreInput, ListPendingApprovalsInput, ListPendingApprovalsResult } from "../approvals.js";
import type {
  AppendRunEventInput,
  CancelRunInput,
  FailRunInput,
  FinishRunInput,
  RunLifecycleResult,
  StartRunInput
} from "../run-events.js";
import type {
  OwnerElevationGrant,
  PolicyDecisionEvent,
  ResourceVersionRecord,
  RunEventRecord,
  RunRecord,
  ToolCallReceipt,
  UUID,
  VersionedResourceKind,
  WarRoomEvent,
  WorkflowLiveItem
} from "../types.js";
import type { createFeatureCheckpoint, createResourceVersion } from "../versioning.js";
import type { EmitWarRoomEventInput, EmitWarRoomEventResult } from "../war-room.js";

/**
 * The receipt mint. Owns the per-scope hash chain (sequence + previousReceiptHash,
 * shared primitive in store/internal.ts) — the hub's integrity claim. Kernel-private
 * w.r.t. minting: no capability or surface may fork the chain.
 */
export interface AppendPersistOptions {
  /** Re-enqueue an idempotent durable write even when this store already holds the record. */
  forcePersist?: boolean;
}

export interface ReceiptLedger {
  appendReceipt(receipt: ToolCallReceipt, options?: AppendPersistOptions): ToolCallReceipt;
  ensureReceiptsLoaded?(receiptIds: UUID[]): Promise<ToolCallReceipt[]>;
  /**
   * Pull ONE receipt into the snapshot by its idempotency scope. Backends that hydrate the
   * whole ledger may omit this — the caller falls back to scanning the snapshot, which is
   * equivalent there. Supabase must implement it: since 2026-07-25 the delegation diets no
   * longer carry the `receipts` facet (tool_call_receipts is too large to hydrate inside the
   * default statement timeout), so a snapshot scan for a caller-supplied idempotency key finds
   * nothing and a retried batch would mint a fresh fanOutGroupId instead of rejoining its own.
   * A returned receipt is durable authority, never merely an optimistic process-cache hit.
   * Exact-session reads resolve against the unique index from
   * 20260529000300_receipt_idempotency_scope; session-agnostic reads resolve against the ordered
   * lookup index from 20260831020000_receipt_idempotency_replay_lookup_index.
   */
  ensureReceiptLoadedByIdempotencyKey?(scope: {
    workspaceId: UUID;
    projectId?: UUID;
    actorId: UUID;
    sessionId?: UUID;
    /**
     * Session handling for the durable read. `"exact"` (the default) keeps the full ledger key
     * including session_id. `"any"` drops the session filter for callers whose dedupe contract is
     * per-actor rather than per-session — notably tool-router idempotent replay, where the retry
     * being deduped is a restarted process that necessarily carries a NEW session id.
     */
    sessionScope?: "exact" | "any";
    idempotencyKey: string;
  }): Promise<ToolCallReceipt | undefined>;
  /**
   * Pull ONE receipt into the snapshot by id, SCOPED to the caller's workspace/project/actor.
   *
   * Required whenever the id came from outside the process (a `--idempotencyKey` reconciliation
   * key, an agent-supplied reference): `ensureReceiptsLoaded` reads `.in("id", ids)` with no
   * tenant predicate over a service-role client, so a caller-supplied id there is a cross-tenant
   * read. Backends that cannot answer authoritatively simply omit this — the caller must then
   * report `unknown` rather than fall back to a snapshot scan, because a snapshot hit proves
   * nothing about the durable row.
   */
  ensureScopedReceiptLoadedById?(scope: {
    workspaceId: UUID;
    projectId?: UUID;
    actorId: UUID;
    receiptId: UUID;
  }): Promise<ToolCallReceipt | undefined>;
}

/** Optional compare-and-set request for one resource-version write. */
export interface AppendResourceVersionOptions {
  /**
   * Request the backend's CAS against this lineage head for a new append (0 = empty lineage).
   * Supabase sends the expected-parent parameter; it NEVER retries an unchecked append when
   * the signature is missing. Existing immutable-id replays remain no-ops, not a fresh head
   * assertion. Unsupported writers refuse synchronously. A stale head raises
   * ResourceVersionConflictError; migration lag raises ResourceVersionCapabilityError.
   *
   * A malformed value (non-integer, negative, `NaN`) is REFUSED with a `RangeError` rather than
   * treated as "no CAS requested": a guard you can switch off with a typo is not a guard.
   *
   * Sending this request is not proof of the deployed SQL body. A successful RPC proves shape
   * acceptance only. Inspect getSchemaCompatibility(), and set requireEnforcementProof when the
   * caller requires verified enforcement before it may mutate. Queued writes become durable
   * only after flush succeeds.
   */
  expectedParentVersion?: number;
  /**
   * Refuse before any mutation unless this backend has evidence of enforced CAS, not merely
   * signature presence or one observed rejection. Requires expectedParentVersion. Runtime
   * Supabase probes currently leave enforcement unknown; SQLite schema/import verification
   * does not prove this guarantee either. No live enforcement attestation is invented.
   */
  requireEnforcementProof?: boolean;
}

/** Resource-version and checkpoint allocation. */
export interface VersionLedger {
  // Persist a pre-built resource_version WITHOUT minting a new receipt. The unified
  // mutation envelope (applyGraphMutation) uses this to attach a version to the single
  // receipt produced by the dispatched mutator, instead of createResourceVersion which
  // would mint a second receipt.
  appendResourceVersion(
    version: ResourceVersionRecord,
    options?: AppendResourceVersionOptions
  ): ResourceVersionRecord;
  ensureResourceVersionsLoaded?(versionIds: UUID[]): Promise<ResourceVersionRecord[]>;
  listResourceVersionHistory?(input: {
    workspaceId: UUID;
    projectId?: UUID;
    resourceKind: VersionedResourceKind;
    resourceId: UUID;
    limit?: number;
  }): Promise<ResourceVersionRecord[]>;
  createResourceVersion(
    input: Parameters<typeof createResourceVersion>[0],
    options?: AppendResourceVersionOptions
  ): ReturnType<typeof createResourceVersion>;
  createFeatureCheckpoint(input: Parameters<typeof createFeatureCheckpoint>[0]): ReturnType<typeof createFeatureCheckpoint>;
}

/** The run lifecycle + run-event bus (append-only causality, never an executor). */
export interface RunEventBus {
  appendRun(run: RunRecord): RunRecord;
  appendRunEvent(event: RunEventRecord): RunEventRecord;
  startRun(input: StartRunInput): RunLifecycleResult;
  recordRunEvent(input: AppendRunEventInput, options?: AppendPersistOptions): RunEventRecord;
  finishRun(input: FinishRunInput): RunLifecycleResult;
  failRun(input: FailRunInput): RunLifecycleResult;
  cancelRun(input: CancelRunInput): RunLifecycleResult;
}

/** Live-activity emission (war room): the kernel's broadcast side of the envelope. */
export interface WarRoomBus {
  appendWorkflowLiveItem(item: WorkflowLiveItem): WorkflowLiveItem;
  appendWarRoomEvent(event: WarRoomEvent): WarRoomEvent;
  emitWarRoomEvent(input: EmitWarRoomEventInput, options?: AppendPersistOptions): EmitWarRoomEventResult;
}

export interface DecideApprovalStoreInput {
  workspaceId: UUID;
  projectId?: UUID;
  actorId: UUID;
  /** Durable session owned by the deciding actor in the exact decision scope. */
  sessionId?: UUID;
  approvalId: UUID;
  decision: "approved" | "rejected";
  decidedBy?: UUID;
  reason?: string;
  /**
   * Explicit owner override for separation-of-duties. When the deciding user owns the actor that
   * requested the approval (a self-approval), the decision is rejected unless this is set. When set
   * to literal true on a self-approval, the decision proceeds and the override is recorded on the
   * decision receipt. The acting principal still needs its current owner/admin role and scope.
   */
  ownerOverride?: boolean;
  /** Canonicalized event clock; a grant is capped at the hub clock and cannot precede its request. */
  now?: string;
}

/** The approval lifecycle: request, decide, consume — the human gate of the pipeline. */
export interface ApprovalLedger {
  appendApproval(approval: ApprovalPlan["approval"]): ApprovalPlan["approval"];
  requestApproval(input: ApprovalInput): ApprovalPlan;
  consumeApproval(approvalId: UUID, receiptId: UUID, consumedAt?: string): ApprovalPlan["approval"] | undefined;
  /**
   * One-time-approval reservation — PER-BACKEND ATOMICITY CONTRACT.
   *
   * True compare-and-swap atomicity is guaranteed ONLY on the Supabase backend
   * (the `consume_approval_once` RPC + unique index make the reserve a real CAS
   * across processes/instances). InMemoryHubStore and JsonlHubStore mutate an
   * in-process snapshot: for them this is a SINGLE-WRITER guarantee valid only
   * within one process — an in-process Map cannot provide cross-instance
   * atomicity, and pretending otherwise would ship a headline guarantee that is
   * silently false off Supabase. Multi-instance deployment on the in-memory or
   * JSONL backends is unsupported for one-time-approval enforcement; the future
   * kernel composition root must refuse that configuration at startup.
   */
  reserveApprovalConsumption?(approvalId: UUID, reservationId: UUID, consumedAt?: string): Promise<ApprovalPlan["approval"] | undefined>;
  releaseApprovalConsumption(approvalId: UUID, receiptId: UUID): ApprovalPlan["approval"] | undefined;
  /** Releases a reservation taken by {@link reserveApprovalConsumption}; same per-backend atomicity contract. */
  releaseApprovalConsumptionReservation?(approvalId: UUID, reservationId: UUID): Promise<ApprovalPlan["approval"] | undefined>;
  decideApproval(input: DecideApprovalStoreInput): { approval: ApprovalPlan["approval"]; receipt: ToolCallReceipt };
  expireApproval(input: ExpireApprovalStoreInput): { approval: ApprovalPlan["approval"]; receipt: ToolCallReceipt };
  listPendingApprovals(input: ListPendingApprovalsInput): ListPendingApprovalsResult;
}

/** Policy-decision audit events: kernel audit, not a capability collection. */
export interface PolicyLedger {
  appendPolicyDecisionEvent(event: PolicyDecisionEvent): PolicyDecisionEvent;
}

/**
 * Owner elevation (sudo) grants — a tenant-anchor ledger: grants are kernel-private,
 * never re-homed with an agent's work, and never reachable from a capability.
 */
export interface OwnerElevationLedger {
  appendOwnerElevationGrant(grant: OwnerElevationGrant): OwnerElevationGrant;
}

/**
 * The non-pluggable governance spine. Capabilities compose AGAINST these ledgers
 * (through the kernel-owned pipeline) and never implement or reach them directly.
 */
export interface KernelLedgers
  extends ReceiptLedger,
    VersionLedger,
    RunEventBus,
    WarRoomBus,
    ApprovalLedger,
    PolicyLedger,
    OwnerElevationLedger {}
