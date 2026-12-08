import { randomUUID } from "node:crypto";
import { hasGovernancePrivilege, resolveActorAccess, type ActorAccessSummary } from "../access.js";
import { isIsoInstant } from "../iso-instant.js";
import { createReceipt, isTrustedExecutionReceipt, sha256, stableJson } from "../receipt.js";
import type { AgentSurface, HubDataset, SeatRole, ToolCallReceipt, UUID } from "../types.js";
import {
  DATA_LIFECYCLE_POLICY_HASH,
  DATA_LIFECYCLE_POLICY_VERSION
} from "./policy.js";
import { assertDataLifecyclePlanRegistryOperation } from "./registry.js";

export interface LifecyclePolicyIdentity {
  policyVersion?: string;
  policyHash?: string;
}

export interface CurrentLifecyclePolicyIdentity {
  policyVersion: string;
  policyHash: string;
}

export const JANITOR_PLAN_REQUEST_FINGERPRINT_VERSION = "janitor-plan-request.v1";

export interface LifecyclePlanRequestFingerprint {
  /** Optional only because pre-request-binding receipts remain visible for diagnosis. */
  requestFingerprintVersion?: string;
  /** Optional only because pre-request-binding receipts remain visible for diagnosis. */
  requestFingerprint?: string;
}

export interface CurrentLifecyclePlanRequestFingerprint {
  requestFingerprintVersion: typeof JANITOR_PLAN_REQUEST_FINGERPRINT_VERSION;
  requestFingerprint: string;
}

export type LifecyclePolicyIdentityStatus = "current" | "missing" | "mismatched";

export const CURRENT_LIFECYCLE_POLICY_IDENTITY: Readonly<CurrentLifecyclePolicyIdentity> = Object.freeze({
  policyVersion: DATA_LIFECYCLE_POLICY_VERSION,
  policyHash: DATA_LIFECYCLE_POLICY_HASH
});

export function lifecyclePolicyIdentityStatus(
  value: LifecyclePolicyIdentity
): LifecyclePolicyIdentityStatus {
  if (
    typeof value.policyVersion !== "string" ||
    !value.policyVersion.trim() ||
    typeof value.policyHash !== "string" ||
    !value.policyHash.trim()
  ) {
    return "missing";
  }
  return value.policyVersion === DATA_LIFECYCLE_POLICY_VERSION &&
    value.policyHash === DATA_LIFECYCLE_POLICY_HASH
    ? "current"
    : "mismatched";
}

export function assertCurrentLifecyclePolicyIdentity(
  value: LifecyclePolicyIdentity,
  label: string
): asserts value is CurrentLifecyclePolicyIdentity {
  const status = lifecyclePolicyIdentityStatus(value);
  if (status === "current") return;
  const received = `${value.policyVersion ?? "<missing>"}@${value.policyHash ?? "<missing>"}`;
  throw new Error(
    `${label} re-plan required: lifecycle policy identity ${status}; ` +
    `expected ${DATA_LIFECYCLE_POLICY_VERSION}@${DATA_LIFECYCLE_POLICY_HASH}, received ${received}.`
  );
}

export function resolveCurrentLifecyclePolicyIdentity(
  value: LifecyclePolicyIdentity,
  label: string
): CurrentLifecyclePolicyIdentity {
  if (value.policyVersion === undefined && value.policyHash === undefined) {
    return { ...CURRENT_LIFECYCLE_POLICY_IDENTITY };
  }
  assertCurrentLifecyclePolicyIdentity(value, label);
  return {
    policyVersion: value.policyVersion,
    policyHash: value.policyHash
  };
}

type LifecyclePlanRequestFingerprintStatus = "current" | "missing" | "mismatched";

function lifecyclePlanRequestFingerprintStatus(
  value: LifecyclePlanRequestFingerprint
): LifecyclePlanRequestFingerprintStatus {
  if (value.requestFingerprintVersion === undefined && value.requestFingerprint === undefined) {
    return "missing";
  }
  if (
    value.requestFingerprintVersion !== JANITOR_PLAN_REQUEST_FINGERPRINT_VERSION ||
    typeof value.requestFingerprint !== "string" ||
    !/^[a-f0-9]{64}$/i.test(value.requestFingerprint)
  ) {
    return "mismatched";
  }
  return "current";
}

function assertCurrentLifecyclePlanRequestFingerprint(
  value: LifecyclePlanRequestFingerprint,
  label: string
): asserts value is CurrentLifecyclePlanRequestFingerprint {
  const status = lifecyclePlanRequestFingerprintStatus(value);
  if (status === "current") return;
  const received = `${value.requestFingerprintVersion ?? "<missing>"}@${value.requestFingerprint ?? "<missing>"}`;
  throw new Error(
    `${label} re-plan required: lifecycle plan request fingerprint ${status}; ` +
    `expected ${JANITOR_PLAN_REQUEST_FINGERPRINT_VERSION}@<SHA-256>, received ${received}.`
  );
}

export type LifecyclePlanAuthority =
  | { kind: "tenant-lifecycle" }
  | { kind: "system-maintenance"; authorityId: string };

export interface LifecyclePlanScope {
  workspaceId: UUID;
  projectId?: UUID;
  level: "project" | "workspace" | "system";
}

export interface LifecyclePlanItem {
  id: UUID;
  registryId: string;
  operation: string;
  cutoff?: string;
  queryId: string;
  selectorHash: string;
  candidateIds: UUID[];
  eligibleRows: number;
  estimatedBytes: number | null;
  estimateStatus: "estimated" | "unavailable";
  applyEnabled: boolean;
  blockedCandidateIds: UUID[];
  holdIds: UUID[];
  metadata?: Record<string, unknown>;
}

export interface LifecyclePlan {
  id: UUID;
  hash: string;
  /** Optional only because pre-binding receipts remain visible for diagnosis. */
  policyVersion?: string;
  /** Optional only because pre-binding receipts remain visible for diagnosis. */
  policyHash?: string;
  /** Optional only because pre-request-binding receipts remain visible for diagnosis. */
  requestFingerprintVersion?: string;
  /** Optional only because pre-request-binding receipts remain visible for diagnosis. */
  requestFingerprint?: string;
  authority: LifecyclePlanAuthority;
  scope: LifecyclePlanScope;
  actorId: UUID;
  surface?: AgentSurface;
  createdAt: string;
  expiresAt: string;
  idempotencyKey: string;
  items: LifecyclePlanItem[];
  totals: {
    eligibleRows: number;
    estimatedBytes: number | null;
    /**
     * Rows the plan named AND froze a per-row candidate id for, that a hold or a planner
     * refusal blocks. It is a ROW count over `blockedCandidateIds`, so an item the plan
     * refused SQL-globally (no frozen candidate ids) contributes zero here. Read
     * `refusedItems` alongside it — never instead of it.
     */
    blockedRows: number;
    /**
     * Items the plan named but will never apply (`applyEnabled === false`), with the frozen
     * refusal reason. Additive and independent of `blockedRows`: a SQL-global refusal has no
     * per-row candidate ids to block, so it is invisible in that count. Optional only because
     * plans frozen before this field existed remain hydratable for diagnosis.
     */
    refusedItems?: LifecyclePlanRefusal[];
  };
}

/** One plan item the plan refuses to apply, with the reason the planner froze into it. */
export interface LifecyclePlanRefusal {
  itemId: UUID;
  registryId: string;
  operation: string;
  /**
   * The planner's frozen `metadata.applyBlock` when it named one, else `apply-disabled`.
   * Never derived from runtime state — a refusal reason is part of the frozen plan.
   */
  reason: string;
  /**
   * Eligible rows the plan named for this item that `blockedRows` does not already count,
   * i.e. the rows a SQL-global refusal silently drops from the blocked total.
   */
  planOnlyRows: number;
}

/** Derive the refusal list from frozen items. The single definition used to build and to verify. */
function deriveLifecyclePlanRefusals(items: readonly LifecyclePlanItem[]): LifecyclePlanRefusal[] {
  return items
    .filter((item) => item.applyEnabled === false)
    .map((item) => ({
      itemId: item.id,
      registryId: item.registryId,
      operation: item.operation,
      reason: typeof item.metadata?.applyBlock === "string" && item.metadata.applyBlock.trim()
        ? item.metadata.applyBlock
        : "apply-disabled",
      planOnlyRows: Math.max(0, item.eligibleRows - item.blockedCandidateIds.length)
    }));
}

interface LifecyclePlanRowTotals {
  eligibleRows: number;
  estimatedBytes: number | null;
}

/**
 * HUBREV-P9-FU7: plan totals count each registry relation once. Two items can name one relation
 * (the bench compactor's hydrated window and the bench-span retention backlog both target
 * `table:bench_latency_spans`), and their rows overlap, so the relation contributes its largest
 * item rather than the sum. A readout only (`lifecycle.health.due_rows`, receipt metadata): apply
 * acts on the frozen items, whose own counts are untouched.
 */
function deriveLifecyclePlanRowTotals(items: readonly LifecyclePlanItem[]): LifecyclePlanRowTotals {
  const eligibleRowsByRegistry = new Map<string, number>();
  const estimatedBytesByRegistry = new Map<string, number>();
  for (const item of items) {
    eligibleRowsByRegistry.set(
      item.registryId,
      Math.max(eligibleRowsByRegistry.get(item.registryId) ?? 0, item.eligibleRows)
    );
    if (item.estimatedBytes !== null) {
      estimatedBytesByRegistry.set(
        item.registryId,
        Math.max(estimatedBytesByRegistry.get(item.registryId) ?? 0, item.estimatedBytes)
      );
    }
  }
  return {
    eligibleRows: [...eligibleRowsByRegistry.values()].reduce((sum, value) => sum + value, 0),
    estimatedBytes: items.every((item) => item.estimatedBytes !== null)
      ? [...estimatedBytesByRegistry.values()].reduce((sum, value) => sum + value, 0)
      : null
  };
}

/** The per-item sum every plan frozen before HUBREV-P9-FU7 carries in its hash-bound totals. */
function deriveLegacyLifecyclePlanRowTotals(items: readonly LifecyclePlanItem[]): LifecyclePlanRowTotals {
  return {
    eligibleRows: items.reduce((sum, item) => sum + item.eligibleRows, 0),
    estimatedBytes: items.every((item) => item.estimatedBytes !== null)
      ? items.reduce<number>((sum, item) => sum + (item.estimatedBytes ?? 0), 0)
      : null
  };
}

export type CurrentLifecyclePlan = LifecyclePlan &
  CurrentLifecyclePolicyIdentity &
  CurrentLifecyclePlanRequestFingerprint;

export interface LifecycleExecutionItem {
  planItemId: UUID;
  registryId: string;
  deleted: number;
  compacted: number;
  skipped: number;
  blocked: number;
  failed: number;
  estimatedReusableBytes: number | null;
  receiptId?: UUID;
  errors?: string[];
}

export interface LifecycleExecution {
  id: UUID;
  planId: UUID;
  planHash: string;
  /** Optional only because pre-binding receipts remain visible for diagnosis. */
  policyVersion?: string;
  /** Optional only because pre-binding receipts remain visible for diagnosis. */
  policyHash?: string;
  scope: LifecyclePlanScope;
  actorId: UUID;
  status: "succeeded" | "partial" | "failed";
  startedAt: string;
  completedAt: string;
  items: LifecycleExecutionItem[];
  totals: {
    deleted: number;
    compacted: number;
    skipped: number;
    blocked: number;
    failed: number;
    estimatedReusableBytes: number | null;
  };
}

export type CurrentLifecycleExecution = LifecycleExecution & CurrentLifecyclePolicyIdentity;

export interface LifecycleHold {
  id: UUID;
  workspaceId: UUID;
  projectId?: UUID;
  registryId?: string;
  candidateId?: UUID;
  artifactPattern?: string;
  reason: string;
  createdBy: UUID;
  createdAt: string;
  expiresAt?: string;
  sourceReceiptId?: UUID;
}

export interface LifecycleReceiptStore {
  snapshot(): HubDataset;
  appendReceipt(receipt: ToolCallReceipt): ToolCallReceipt;
  ensureReceiptsLoaded?(receiptIds: UUID[]): Promise<ToolCallReceipt[]>;
  ensureReceiptLoadedByIdempotencyKey?(scope: {
    workspaceId: UUID;
    projectId?: UUID;
    actorId: UUID;
    sessionId?: UUID;
    sessionScope?: "exact" | "any";
    idempotencyKey: string;
  }): Promise<ToolCallReceipt | undefined>;
}

export interface BuildLifecyclePlanInput {
  planId?: UUID;
  policyVersion?: string;
  policyHash?: string;
  requestFingerprintVersion: string;
  requestFingerprint: string;
  authority: LifecyclePlanAuthority;
  scope: LifecyclePlanScope;
  actorId: UUID;
  surface?: AgentSurface;
  createdAt: string;
  expiresAt: string;
  idempotencyKey: string;
  items: Array<Omit<LifecyclePlanItem, "selectorHash"> & { selectorHash?: string }>;
}

function assertIso(value: string, label: string): void {
  if (!Number.isFinite(Date.parse(value))) throw new Error(`${label} must be an ISO timestamp.`);
}

function sameScope(
  left: { workspaceId: UUID; projectId?: UUID },
  right: { workspaceId: UUID; projectId?: UUID }
): boolean {
  return left.workspaceId === right.workspaceId && left.projectId === right.projectId;
}

function planHashPayload(plan: Omit<LifecyclePlan, "hash">): unknown {
  return plan;
}

export function assertLifecyclePlanContentHash(plan: LifecyclePlan): void {
  const { hash, ...withoutHash } = plan;
  if (sha256(planHashPayload(withoutHash)) !== hash) {
    throw new Error(`Lifecycle plan ${plan.id} content hash mismatch.`);
  }
}

function assertStringArray(values: unknown, label: string): asserts values is string[] {
  if (!Array.isArray(values) || values.some((value) => typeof value !== "string" || !value.trim())) {
    throw new Error(`${label} must contain non-empty identifiers.`);
  }
  if (new Set(values).size !== values.length) throw new Error(`${label} must not contain duplicates.`);
}

function assertNonNegativeSafeInteger(value: unknown, label: string): asserts value is number {
  if (!Number.isSafeInteger(value) || Number(value) < 0) {
    throw new Error(`${label} must be a non-negative safe integer.`);
  }
}

function assertLifecyclePlanSemantics(plan: LifecyclePlan): void {
  if (!plan.id.trim() || !plan.actorId.trim() || !plan.scope.workspaceId.trim()) {
    throw new Error(`Lifecycle plan ${plan.id || "<missing>"} requires id, actorId, and workspaceId.`);
  }
  assertIso(plan.createdAt, `Lifecycle plan ${plan.id} createdAt`);
  assertIso(plan.expiresAt, `Lifecycle plan ${plan.id} expiresAt`);
  if (Date.parse(plan.expiresAt) <= Date.parse(plan.createdAt)) {
    throw new Error(`Lifecycle plan ${plan.id} expiresAt must be later than createdAt.`);
  }
  if (!plan.idempotencyKey.trim()) throw new Error(`Lifecycle plan ${plan.id} idempotencyKey is required.`);
  if (!["project", "workspace", "system"].includes(plan.scope.level)) {
    throw new Error(`Lifecycle plan ${plan.id} scope level is invalid.`);
  }
  if (plan.scope.level === "project" && !plan.scope.projectId?.trim()) {
    throw new Error(`Lifecycle plan ${plan.id} project scope requires projectId.`);
  }
  if (plan.scope.level !== "project" && plan.scope.projectId !== undefined) {
    throw new Error(`Lifecycle plan ${plan.id} non-project scope cannot carry projectId.`);
  }
  if (plan.authority.kind === "system-maintenance") {
    if (!plan.authority.authorityId?.trim()) {
      throw new Error(`Lifecycle plan ${plan.id} system maintenance authorityId is required.`);
    }
    if (plan.scope.level !== "system") {
      throw new Error(`Lifecycle plan ${plan.id} system maintenance authority requires system scope.`);
    }
  } else if (plan.authority.kind === "tenant-lifecycle") {
    if (plan.scope.level === "system") {
      throw new Error(`Lifecycle plan ${plan.id} tenant authority cannot carry system scope.`);
    }
  } else {
    throw new Error(`Lifecycle plan ${plan.id} authority kind is invalid.`);
  }

  const itemIds = new Set<string>();
  for (const item of plan.items) {
    if (!item.id?.trim() || itemIds.has(item.id)) {
      throw new Error(`Lifecycle plan ${plan.id} contains a missing or duplicate item id.`);
    }
    itemIds.add(item.id);
    if (!item.registryId?.trim() || !item.operation?.trim() || !item.queryId?.trim()) {
      throw new Error(`Lifecycle plan item ${item.id} requires registryId, operation, and queryId.`);
    }
    assertDataLifecyclePlanRegistryOperation(item);
    if (!/^[a-f0-9]{64}$/i.test(item.selectorHash)) {
      throw new Error(`Lifecycle plan item ${item.id} selectorHash must be a SHA-256 digest.`);
    }
    assertStringArray(item.candidateIds, `Lifecycle plan item ${item.id} candidateIds`);
    assertStringArray(item.blockedCandidateIds, `Lifecycle plan item ${item.id} blockedCandidateIds`);
    assertStringArray(item.holdIds, `Lifecycle plan item ${item.id} holdIds`);
    assertNonNegativeSafeInteger(item.eligibleRows, `Lifecycle plan item ${item.id} eligibleRows`);
    if (item.candidateIds.length > 0 && item.eligibleRows !== item.candidateIds.length) {
      throw new Error(`Lifecycle plan item ${item.id} eligibleRows must match its frozen candidate count.`);
    }
    if (item.estimatedBytes !== null) {
      assertNonNegativeSafeInteger(item.estimatedBytes, `Lifecycle plan item ${item.id} estimatedBytes`);
    }
    if (!["estimated", "unavailable"].includes(item.estimateStatus) || typeof item.applyEnabled !== "boolean") {
      throw new Error(`Lifecycle plan item ${item.id} estimate or apply boundary is invalid.`);
    }
    if (item.cutoff !== undefined) assertIso(item.cutoff, `Lifecycle plan item ${item.id} cutoff`);
  }

  assertNonNegativeSafeInteger(plan.totals.eligibleRows, `Lifecycle plan ${plan.id} totals.eligibleRows`);
  assertNonNegativeSafeInteger(plan.totals.blockedRows, `Lifecycle plan ${plan.id} totals.blockedRows`);
  if (plan.totals.estimatedBytes !== null) {
    assertNonNegativeSafeInteger(plan.totals.estimatedBytes, `Lifecycle plan ${plan.id} totals.estimatedBytes`);
  }
  // A plan frozen before HUBREV-P9-FU7 carries the per-item sum. Both derivations are pure
  // functions of the hash-bound items, so accepting either never admits totals the items do not
  // support; refusing the legacy one would make listLifecyclePlans silently drop every stored plan
  // that named one relation twice (health's latest/stalled plans, load for apply).
  const rowTotalsMatch = (derived: LifecyclePlanRowTotals) =>
    plan.totals.eligibleRows === derived.eligibleRows && plan.totals.estimatedBytes === derived.estimatedBytes;
  if (
    !(rowTotalsMatch(deriveLifecyclePlanRowTotals(plan.items)) ||
      rowTotalsMatch(deriveLegacyLifecyclePlanRowTotals(plan.items))) ||
    plan.totals.blockedRows !== plan.items.reduce((sum, item) => sum + item.blockedCandidateIds.length, 0)
  ) {
    throw new Error(`Lifecycle plan ${plan.id} totals do not match its frozen items.`);
  }
  // Absent on plans frozen before the field existed; when present it must match the items exactly,
  // so a hydrated plan can never claim a refusal set its own items do not support.
  if (plan.totals.refusedItems !== undefined) {
    const derived = deriveLifecyclePlanRefusals(plan.items);
    if (stableJson(plan.totals.refusedItems) !== stableJson(derived)) {
      throw new Error(`Lifecycle plan ${plan.id} refused-item summary does not match its frozen items.`);
    }
  }
}

export function assertCurrentLifecyclePlan(
  plan: LifecyclePlan
): asserts plan is CurrentLifecyclePlan {
  assertLifecyclePlanContentHash(plan);
  assertCurrentLifecyclePolicyIdentity(plan, `Lifecycle plan ${plan.id}`);
  assertCurrentLifecyclePlanRequestFingerprint(plan, `Lifecycle plan ${plan.id}`);
  assertLifecyclePlanSemantics(plan);
}

export function assertCurrentLifecycleExecution(
  execution: LifecycleExecution
): asserts execution is CurrentLifecycleExecution {
  assertCurrentLifecyclePolicyIdentity(execution, `Lifecycle execution ${execution.id}`);
  assertLifecycleExecutionSemantics(execution);
}

function assertLifecycleExecutionSemantics(execution: LifecycleExecution): void {
  if (
    !execution.id.trim() ||
    !execution.planId.trim() ||
    !execution.planHash.trim() ||
    !execution.actorId.trim() ||
    !execution.scope.workspaceId.trim()
  ) {
    throw new Error(`Lifecycle execution ${execution.id || "<missing>"} has an invalid principal or plan binding.`);
  }
  if (!/^[a-f0-9]{64}$/i.test(execution.planHash)) {
    throw new Error(`Lifecycle execution ${execution.id} planHash must be a SHA-256 digest.`);
  }
  if (!["project", "workspace", "system"].includes(execution.scope.level)) {
    throw new Error(`Lifecycle execution ${execution.id} scope level is invalid.`);
  }
  if (execution.scope.level === "project" && !execution.scope.projectId?.trim()) {
    throw new Error(`Lifecycle execution ${execution.id} project scope requires projectId.`);
  }
  if (execution.scope.level !== "project" && execution.scope.projectId !== undefined) {
    throw new Error(`Lifecycle execution ${execution.id} non-project scope cannot carry projectId.`);
  }
  assertIso(execution.startedAt, `Lifecycle execution ${execution.id} startedAt`);
  assertIso(execution.completedAt, `Lifecycle execution ${execution.id} completedAt`);
  if (Date.parse(execution.completedAt) < Date.parse(execution.startedAt)) {
    throw new Error(`Lifecycle execution ${execution.id} completedAt cannot precede startedAt.`);
  }
  const planItemIds = new Set<string>();
  const counters = ["deleted", "compacted", "skipped", "blocked", "failed"] as const;
  for (const item of execution.items) {
    if (!item.planItemId?.trim() || planItemIds.has(item.planItemId) || !item.registryId?.trim()) {
      throw new Error(`Lifecycle execution ${execution.id} has a missing or duplicate item binding.`);
    }
    planItemIds.add(item.planItemId);
    for (const counter of counters) {
      assertNonNegativeSafeInteger(item[counter], `Lifecycle execution item ${item.planItemId} ${counter}`);
    }
    if (item.estimatedReusableBytes !== null) {
      assertNonNegativeSafeInteger(
        item.estimatedReusableBytes,
        `Lifecycle execution item ${item.planItemId} estimatedReusableBytes`
      );
    }
    if (item.receiptId !== undefined && !item.receiptId.trim()) {
      throw new Error(`Lifecycle execution item ${item.planItemId} receiptId cannot be empty.`);
    }
    if (item.errors !== undefined && (
      !Array.isArray(item.errors) ||
      item.errors.some((error) => typeof error !== "string" || !error.trim())
    )) {
      throw new Error(`Lifecycle execution item ${item.planItemId} errors are invalid.`);
    }
  }
  for (const counter of counters) {
    assertNonNegativeSafeInteger(execution.totals[counter], `Lifecycle execution ${execution.id} totals.${counter}`);
    const itemTotal = execution.items.reduce((sum, item) => sum + item[counter], 0);
    if (execution.totals[counter] !== itemTotal) {
      throw new Error(`Lifecycle execution ${execution.id} totals.${counter} does not match its items.`);
    }
  }
  if (execution.totals.estimatedReusableBytes !== null) {
    assertNonNegativeSafeInteger(
      execution.totals.estimatedReusableBytes,
      `Lifecycle execution ${execution.id} totals.estimatedReusableBytes`
    );
  }
  const estimatedReusableBytes = execution.items.every((item) => item.estimatedReusableBytes !== null)
    ? execution.items.reduce<number>((sum, item) => sum + (item.estimatedReusableBytes ?? 0), 0)
    : null;
  if (execution.totals.estimatedReusableBytes !== estimatedReusableBytes) {
    throw new Error(`Lifecycle execution ${execution.id} reusable-byte total does not match its items.`);
  }
  const expectedStatus: LifecycleExecution["status"] = execution.totals.failed > 0
    ? execution.totals.deleted + execution.totals.compacted > 0 ? "partial" : "failed"
    : execution.totals.blocked > 0 ? "partial" : "succeeded";
  if (execution.status !== expectedStatus) {
    throw new Error(`Lifecycle execution ${execution.id} status does not match its totals.`);
  }
}

export function buildLifecyclePlan(input: BuildLifecyclePlanInput): CurrentLifecyclePlan {
  assertIso(input.createdAt, "Lifecycle plan createdAt");
  assertIso(input.expiresAt, "Lifecycle plan expiresAt");
  if (Date.parse(input.expiresAt) <= Date.parse(input.createdAt)) {
    throw new Error("Lifecycle plan expiresAt must be later than createdAt.");
  }
  if (!input.idempotencyKey.trim()) throw new Error("Lifecycle plan idempotencyKey is required.");
  assertCurrentLifecyclePlanRequestFingerprint(input, "Lifecycle plan build");
  if (input.authority.kind === "system-maintenance") {
    if (!input.authority.authorityId.trim()) throw new Error("System maintenance authorityId is required.");
    if (input.scope.projectId || input.scope.level !== "system") {
      throw new Error("System maintenance lifecycle plans require system scope and cannot carry project scope.");
    }
  } else if (input.scope.level === "system") {
    throw new Error("Tenant lifecycle authority cannot create a system-scoped plan.");
  }

  const itemIds = new Set<string>();
  const items = input.items.map((item) => {
    if (itemIds.has(item.id)) throw new Error(`Duplicate lifecycle plan item id: ${item.id}.`);
    itemIds.add(item.id);
    if (!item.registryId.trim() || !item.queryId.trim()) {
      throw new Error(`Lifecycle plan item ${item.id} requires registryId and queryId.`);
    }
    assertDataLifecyclePlanRegistryOperation(item);
    const candidateIds = [...new Set(item.candidateIds)].sort();
    const blockedCandidateIds = [...new Set(item.blockedCandidateIds)].sort();
    const holdIds = [...new Set(item.holdIds)].sort();
    if (item.eligibleRows !== candidateIds.length && candidateIds.length > 0) {
      throw new Error(
        `Lifecycle plan item ${item.id} eligibleRows (${item.eligibleRows}) must match its frozen candidate count (${candidateIds.length}).`
      );
    }
    if (!Number.isSafeInteger(item.eligibleRows) || item.eligibleRows < 0) {
      throw new Error(`Lifecycle plan item ${item.id} eligibleRows must be a non-negative safe integer.`);
    }
    if (item.estimatedBytes !== null && (!Number.isSafeInteger(item.estimatedBytes) || item.estimatedBytes < 0)) {
      throw new Error(`Lifecycle plan item ${item.id} estimatedBytes must be null or a non-negative safe integer.`);
    }
    const selector = {
      registryId: item.registryId,
      operation: item.operation,
      cutoff: item.cutoff,
      queryId: item.queryId,
      candidateIds
    };
    return {
      ...item,
      candidateIds,
      blockedCandidateIds,
      holdIds,
      selectorHash: item.selectorHash ?? sha256(selector)
    };
  });

  const rowTotals = deriveLifecyclePlanRowTotals(items);
  const policyIdentity = resolveCurrentLifecyclePolicyIdentity(input, "Lifecycle plan build");
  const withoutHash: Omit<CurrentLifecyclePlan, "hash"> = {
    id: input.planId ?? randomUUID(),
    ...policyIdentity,
    requestFingerprintVersion: input.requestFingerprintVersion,
    requestFingerprint: input.requestFingerprint,
    authority: input.authority,
    scope: input.scope,
    actorId: input.actorId,
    surface: input.surface,
    createdAt: input.createdAt,
    expiresAt: input.expiresAt,
    idempotencyKey: input.idempotencyKey,
    items,
    totals: {
      eligibleRows: rowTotals.eligibleRows,
      estimatedBytes: rowTotals.estimatedBytes,
      blockedRows: items.reduce((sum, item) => sum + item.blockedCandidateIds.length, 0),
      refusedItems: deriveLifecyclePlanRefusals(items)
    }
  };
  const plan = { ...withoutHash, hash: sha256(planHashPayload(withoutHash)) };
  assertCurrentLifecyclePlan(plan);
  return plan;
}

export interface LifecycleIdempotencyScope {
  workspaceId: UUID;
  projectId?: UUID;
  actorId: UUID;
  sessionId?: UUID;
  idempotencyKey: string;
}

function exactIdempotencyScope(
  receipt: ToolCallReceipt,
  scope: LifecycleIdempotencyScope
): boolean {
  return receipt.workspaceId === scope.workspaceId &&
    receipt.projectId === scope.projectId &&
    receipt.actorId === scope.actorId &&
    receipt.sessionId === scope.sessionId &&
    receipt.idempotencyKey === scope.idempotencyKey;
}

function assertExactIdempotencyScope(
  receipt: ToolCallReceipt,
  scope: LifecycleIdempotencyScope,
  label: string
): void {
  if (!exactIdempotencyScope(receipt, scope)) {
    throw new Error(
      `${label} idempotency collision: hydrated receipt ${receipt.id} has a different principal, scope, or session.`
    );
  }
}

function exactIdempotencyOwner(
  dataset: HubDataset,
  scope: LifecycleIdempotencyScope
): ToolCallReceipt | undefined {
  return dataset.receipts.find((receipt) => exactIdempotencyScope(receipt, scope));
}

type LifecyclePlanEnvelopeGeneration = "pre-policy" | "policy-bound" | "request-bound";

function lifecyclePlanInput(
  plan: LifecyclePlan,
  generation: LifecyclePlanEnvelopeGeneration = "request-bound"
): Record<string, unknown> {
  return {
    policyVersion: plan.policyVersion,
    ...(generation !== "pre-policy" ? { policyHash: plan.policyHash } : {}),
    ...(generation === "request-bound" ? {
      requestFingerprintVersion: plan.requestFingerprintVersion,
      requestFingerprint: plan.requestFingerprint
    } : {}),
    authority: plan.authority.kind,
    scope: plan.scope,
    itemSelectorHashes: plan.items.map((item) => item.selectorHash)
  };
}

function lifecycleExecutionInput(execution: LifecycleExecution, legacy = false): Record<string, unknown> {
  return {
    planId: execution.planId,
    planHash: execution.planHash,
    ...(!legacy
      ? { policyVersion: execution.policyVersion, policyHash: execution.policyHash }
      : {})
  };
}

function lifecyclePlanReceipt(plan: CurrentLifecyclePlan): ToolCallReceipt {
  return createReceipt({
    id: plan.id,
    workspaceId: plan.scope.workspaceId,
    projectId: plan.scope.projectId,
    actorId: plan.actorId,
    toolName: "hub_lifecycle_plan",
    riskLevel: "read",
    status: "planned",
    idempotencyKey: plan.idempotencyKey,
    outputHash: plan.hash,
    input: lifecyclePlanInput(plan),
    metadata: {
      lifecyclePlan: plan,
      policyVersion: plan.policyVersion,
      policyHash: plan.policyHash,
      requestFingerprintVersion: plan.requestFingerprintVersion,
      requestFingerprint: plan.requestFingerprint,
      eligibleRows: plan.totals.eligibleRows,
      estimatedBytes: plan.totals.estimatedBytes,
      blockedRows: plan.totals.blockedRows,
      refusedItems: plan.totals.refusedItems?.length ?? 0
    }
  });
}

type LifecyclePlanReplayContract = Pick<
  CurrentLifecyclePlan,
  | "policyVersion"
  | "policyHash"
  | "requestFingerprintVersion"
  | "requestFingerprint"
  | "authority"
  | "scope"
  | "actorId"
  | "surface"
  | "createdAt"
  | "expiresAt"
  | "idempotencyKey"
>;

function planReplayContract(plan: LifecyclePlanReplayContract) {
  return {
    policyVersion: plan.policyVersion,
    policyHash: plan.policyHash,
    requestFingerprintVersion: plan.requestFingerprintVersion,
    requestFingerprint: plan.requestFingerprint,
    authority: plan.authority,
    scope: {
      workspaceId: plan.scope.workspaceId,
      projectId: plan.scope.projectId ?? null,
      level: plan.scope.level
    },
    actorId: plan.actorId,
    surface: plan.surface ?? null,
    createdAt: plan.createdAt,
    expiresAt: plan.expiresAt,
    idempotencyKey: plan.idempotencyKey
  };
}

function assertPlanReplayContract(
  existing: CurrentLifecyclePlan,
  requested: LifecyclePlanReplayContract,
  label: string
): void {
  if (sha256(planReplayContract(existing)) !== sha256(planReplayContract(requested))) {
    throw new Error(`${label} idempotency collision: request fingerprint or exact replay contract differs.`);
  }
}

/**
 * Upgrade boundary, self-clearing: `totals` goes in verbatim, so a plan frozen BEFORE
 * `totals.refusedItems` existed and a rebuild of the same request after it does not compare
 * equal. That can only surface on the append race path — a re-plan under an already-owned
 * idempotency key — and only for plans frozen across the deploy that added the field; the
 * janitor's replay path returns the stored plan before reaching here, and its default key
 * embeds the planning instant, so a fresh request never collides with a pre-change plan.
 * Including `totals` is deliberate: a candidate that reports different totals for the same
 * frozen items is a different candidate, and must not be silently accepted as a replay.
 */
function planCandidateContract(plan: CurrentLifecyclePlan): unknown {
  return {
    ...planReplayContract(plan),
    items: plan.items.map(({ id: _id, ...item }) => item),
    totals: plan.totals
  };
}

function assertPlanCandidateContract(
  existing: CurrentLifecyclePlan,
  proposed: CurrentLifecyclePlan,
  label: string
): void {
  if (sha256(planCandidateContract(existing)) !== sha256(planCandidateContract(proposed))) {
    throw new Error(`${label} idempotency collision: frozen lifecycle candidate contract differs.`);
  }
}

export function appendLifecyclePlan(store: LifecycleReceiptStore, plan: LifecyclePlan): {
  plan: CurrentLifecyclePlan;
  receipt: ToolCallReceipt;
  existing: boolean;
} {
  assertCurrentLifecyclePlan(plan);
  const keyScope: LifecycleIdempotencyScope = {
    workspaceId: plan.scope.workspaceId,
    projectId: plan.scope.projectId,
    actorId: plan.actorId,
    sessionId: undefined,
    idempotencyKey: plan.idempotencyKey
  };
  const owner = exactIdempotencyOwner(store.snapshot(), keyScope);
  if (owner) {
    const existing = lifecyclePlanFromReceipt(owner);
    if (!existing) {
      throw new Error(`Lifecycle plan idempotency collision: receipt ${owner.id} is not an exact enclosing plan receipt.`);
    }
    assertCurrentLifecyclePlan(existing);
    assertPlanCandidateContract(existing, plan, "Lifecycle plan");
    return { plan: existing, receipt: owner, existing: true };
  }

  const expectedReceipt = lifecyclePlanReceipt(plan);
  const receipt = store.appendReceipt(expectedReceipt);
  assertExactIdempotencyScope(receipt, keyScope, "Lifecycle plan");
  const persisted = lifecyclePlanFromReceipt(receipt);
  if (!persisted) {
    throw new Error(`Lifecycle plan idempotency collision: receipt ${receipt.id} is not an exact enclosing plan receipt.`);
  }
  assertCurrentLifecyclePlan(persisted);
  assertPlanCandidateContract(persisted, plan, "Lifecycle plan append race");
  const existing = persisted.id !== plan.id || persisted.hash !== plan.hash;
  return { plan: persisted, receipt, existing };
}

function isLifecyclePlan(value: unknown): value is LifecyclePlan {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const plan = value as Partial<LifecyclePlan>;
  return (
    typeof plan.id === "string" &&
    typeof plan.hash === "string" &&
    typeof plan.actorId === "string" &&
    typeof plan.idempotencyKey === "string" &&
    typeof plan.createdAt === "string" &&
    typeof plan.expiresAt === "string" &&
    Array.isArray(plan.items) &&
    Boolean(plan.authority && typeof plan.authority.kind === "string") &&
    Boolean(plan.totals && typeof plan.totals === "object") &&
    Boolean(plan.scope && typeof plan.scope.workspaceId === "string")
  );
}

function isLifecycleExecution(value: unknown): value is LifecycleExecution {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const execution = value as Partial<LifecycleExecution>;
  return (
    typeof execution.id === "string" &&
    typeof execution.planId === "string" &&
    typeof execution.planHash === "string" &&
    typeof execution.actorId === "string" &&
    typeof execution.startedAt === "string" &&
    typeof execution.completedAt === "string" &&
    ["succeeded", "partial", "failed"].includes(String(execution.status)) &&
    Array.isArray(execution.items) &&
    Boolean(execution.totals && typeof execution.totals === "object") &&
    Boolean(execution.scope && typeof execution.scope.workspaceId === "string")
  );
}

function lifecyclePlanFromReceipt(receipt: ToolCallReceipt): LifecyclePlan | undefined {
  const plan = receipt.metadata?.lifecyclePlan;
  if (!isLifecyclePlan(plan)) return undefined;
  try {
    assertLifecyclePlanContentHash(plan);
    assertLifecyclePlanSemantics(plan);
  } catch {
    return undefined;
  }
  const identityStatus = lifecyclePolicyIdentityStatus(plan);
  const requestFieldsAbsent = plan.requestFingerprintVersion === undefined &&
    plan.requestFingerprint === undefined;
  const requestFieldsBound = plan.requestFingerprintVersion === JANITOR_PLAN_REQUEST_FINGERPRINT_VERSION &&
    typeof plan.requestFingerprint === "string" &&
    /^[a-f0-9]{64}$/i.test(plan.requestFingerprint);
  const prePolicyEnvelope =
    identityStatus === "missing" &&
    requestFieldsAbsent &&
    receipt.metadata?.policyVersion === undefined &&
    receipt.metadata?.policyHash === undefined &&
    receipt.metadata?.requestFingerprintVersion === undefined &&
    receipt.metadata?.requestFingerprint === undefined &&
    receipt.inputHash === sha256(lifecyclePlanInput(plan, "pre-policy"));
  const policyBoundEnvelope =
    identityStatus !== "missing" &&
    requestFieldsAbsent &&
    receipt.metadata?.policyVersion === plan.policyVersion &&
    receipt.metadata?.policyHash === plan.policyHash &&
    receipt.metadata?.requestFingerprintVersion === undefined &&
    receipt.metadata?.requestFingerprint === undefined &&
    receipt.inputHash === sha256(lifecyclePlanInput(plan, "policy-bound"));
  const requestBoundEnvelope =
    identityStatus !== "missing" &&
    requestFieldsBound &&
    receipt.metadata?.policyVersion === plan.policyVersion &&
    receipt.metadata?.policyHash === plan.policyHash &&
    receipt.metadata?.requestFingerprintVersion === plan.requestFingerprintVersion &&
    receipt.metadata?.requestFingerprint === plan.requestFingerprint &&
    receipt.inputHash === sha256(lifecyclePlanInput(plan, "request-bound"));
  if (
    receipt.metadata?.origin === "manual" ||
    receipt.toolName !== "hub_lifecycle_plan" ||
    receipt.status !== "planned" ||
    receipt.riskLevel !== "read" ||
    receipt.id !== plan.id ||
    receipt.actorId !== plan.actorId ||
    !sameScope(receipt, plan.scope) ||
    receipt.outputHash !== plan.hash ||
    receipt.idempotencyKey !== plan.idempotencyKey ||
    receipt.sessionId !== undefined ||
    (!prePolicyEnvelope && !policyBoundEnvelope && !requestBoundEnvelope)
  ) {
    return undefined;
  }
  return plan;
}

function lifecycleExecutionFromReceipt(receipt: ToolCallReceipt): LifecycleExecution | undefined {
  const execution = receipt.metadata?.lifecycleExecution;
  if (!isLifecycleExecution(execution)) return undefined;
  try {
    assertLifecycleExecutionSemantics(execution);
  } catch {
    return undefined;
  }
  const expectedStatus = execution.status === "failed" ? "failed" : "executed";
  const identityStatus = lifecyclePolicyIdentityStatus(execution);
  const historicalEnvelope =
    identityStatus === "missing" &&
    receipt.metadata?.policyVersion === undefined &&
    receipt.metadata?.policyHash === undefined &&
    receipt.inputHash === sha256(lifecycleExecutionInput(execution, true));
  const boundEnvelope =
    identityStatus !== "missing" &&
    receipt.metadata?.policyVersion === execution.policyVersion &&
    receipt.metadata?.policyHash === execution.policyHash &&
    receipt.inputHash === sha256(lifecycleExecutionInput(execution));
  if (
    receipt.metadata?.origin === "manual" ||
    receipt.toolName !== "hub_lifecycle_apply" ||
    receipt.status !== expectedStatus ||
    receipt.riskLevel !== "write" ||
    receipt.id !== execution.id ||
    receipt.actorId !== execution.actorId ||
    !sameScope(receipt, execution.scope) ||
    receipt.outputHash !== sha256(execution.totals) ||
    receipt.idempotencyKey !== `lifecycle-apply:${execution.planId}:${execution.planHash}` ||
    receipt.sessionId !== undefined ||
    receipt.metadata?.planId !== execution.planId ||
    receipt.metadata?.planHash !== execution.planHash ||
    (!historicalEnvelope && !boundEnvelope)
  ) {
    return undefined;
  }
  return execution;
}

export function lifecycleExecutionReceiptPolicyIdentityStatus(
  receipt: ToolCallReceipt
): LifecyclePolicyIdentityStatus {
  const execution = lifecycleExecutionFromReceipt(receipt);
  if (execution) return lifecyclePolicyIdentityStatus(execution);
  const nested = receipt.metadata?.lifecycleExecution;
  const nestedStatus = isLifecycleExecution(nested)
    ? lifecyclePolicyIdentityStatus(nested)
    : "missing";
  const metadataStatus = lifecyclePolicyIdentityStatus({
    policyVersion: typeof receipt.metadata?.policyVersion === "string"
      ? receipt.metadata.policyVersion
      : undefined,
    policyHash: typeof receipt.metadata?.policyHash === "string"
      ? receipt.metadata.policyHash
      : undefined
  });
  return nestedStatus === "missing" && metadataStatus === "missing"
    ? "missing"
    : "mismatched";
}

function isLifecycleHold(value: unknown): value is LifecycleHold {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const hold = value as Partial<LifecycleHold>;
  return (
    typeof hold.id === "string" &&
    Boolean(hold.id.trim()) &&
    typeof hold.workspaceId === "string" &&
    Boolean(hold.workspaceId.trim()) &&
    (hold.projectId === undefined || (typeof hold.projectId === "string" && Boolean(hold.projectId.trim()))) &&
    (hold.registryId === undefined || (typeof hold.registryId === "string" && Boolean(hold.registryId.trim()))) &&
    (hold.candidateId === undefined || (typeof hold.candidateId === "string" && Boolean(hold.candidateId.trim()))) &&
    (hold.artifactPattern === undefined || (typeof hold.artifactPattern === "string" && Boolean(hold.artifactPattern.trim()))) &&
    Boolean(hold.registryId || hold.candidateId || hold.artifactPattern) &&
    typeof hold.reason === "string" &&
    Boolean(hold.reason.trim()) &&
    typeof hold.createdBy === "string" &&
    Boolean(hold.createdBy.trim()) &&
    typeof hold.createdAt === "string" &&
    Boolean(hold.createdAt.trim()) &&
    (hold.expiresAt === undefined || typeof hold.expiresAt === "string")
  );
}

function lifecycleHoldFromReceipt(receipt: ToolCallReceipt): LifecycleHold | undefined {
  if (receipt.toolName !== "hub_lifecycle_hold_create" || !isTrustedExecutionReceipt(receipt)) return undefined;
  const hold = receipt.metadata?.lifecycleHold;
  if (!isLifecycleHold(hold)) return undefined;
  if (!sameScope(receipt, hold) || receipt.actorId !== hold.createdBy) return undefined;
  return { ...hold, sourceReceiptId: receipt.id };
}

interface LifecycleHoldRelease {
  holdId: UUID;
  reason: string;
  releasedAt: string;
  workspaceId: UUID;
  projectId?: UUID;
}

function lifecycleHoldReleaseFromReceipt(receipt: ToolCallReceipt): LifecycleHoldRelease | undefined {
  if (receipt.toolName !== "hub_lifecycle_hold_release" || !isTrustedExecutionReceipt(receipt)) return undefined;
  const value = receipt.metadata?.lifecycleHoldRelease;
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const release = value as { holdId?: unknown; reason?: unknown; releasedAt?: unknown };
  if (
    typeof release.holdId !== "string" ||
    !release.holdId.trim() ||
    typeof release.reason !== "string" ||
    !release.reason.trim() ||
    typeof release.releasedAt !== "string" ||
    !Number.isFinite(Date.parse(release.releasedAt))
  ) {
    return undefined;
  }
  return {
    holdId: release.holdId,
    reason: release.reason,
    releasedAt: release.releasedAt,
    workspaceId: receipt.workspaceId,
    projectId: receipt.projectId
  };
}

export function listLifecyclePlans(dataset: HubDataset, scope?: { workspaceId: UUID; projectId?: UUID }): LifecyclePlan[] {
  return dataset.receipts
    .map(lifecyclePlanFromReceipt)
    .filter((plan): plan is LifecyclePlan => Boolean(plan))
    .filter((plan) => !scope || sameScope(plan.scope, scope))
    .sort((left, right) => right.createdAt.localeCompare(left.createdAt));
}

export function listLifecycleExecutions(
  dataset: HubDataset,
  scope?: { workspaceId: UUID; projectId?: UUID }
): LifecycleExecution[] {
  return dataset.receipts
    .map(lifecycleExecutionFromReceipt)
    .filter((execution): execution is LifecycleExecution => Boolean(execution))
    .filter((execution) => !scope || sameScope(execution.scope, scope))
    .sort((left, right) => right.completedAt.localeCompare(left.completedAt));
}

async function pointLoadLifecycleReceipt(
  store: LifecycleReceiptStore,
  scope: LifecycleIdempotencyScope,
  label: string
): Promise<ToolCallReceipt | undefined> {
  const hydrated = await store.ensureReceiptLoadedByIdempotencyKey?.(scope);
  if (hydrated) {
    assertExactIdempotencyScope(hydrated, scope, label);
    return hydrated;
  }
  return exactIdempotencyOwner(store.snapshot(), scope);
}

/**
 * The post-apply health receipt one lifecycle execution owns. Keyed so an idempotent apply retry
 * can ask the durable ledger (not only the hydrated window) whether that observation landed.
 */
export function lifecyclePostApplyHealthIdempotencyKey(executionId: UUID): string {
  return `lifecycle-apply-health:${executionId}`;
}

export async function loadLifecyclePostApplyHealthReceipt(
  store: LifecycleReceiptStore,
  execution: { id: UUID; actorId: UUID; scope: { workspaceId: UUID; projectId?: UUID } }
): Promise<ToolCallReceipt | undefined> {
  return pointLoadLifecycleReceipt(store, {
    workspaceId: execution.scope.workspaceId,
    projectId: execution.scope.projectId,
    actorId: execution.actorId,
    sessionId: undefined,
    idempotencyKey: lifecyclePostApplyHealthIdempotencyKey(execution.id)
  }, "Lifecycle post-apply health");
}

export async function assertLifecycleReceiptIdempotencyKeyAvailable(
  store: LifecycleReceiptStore,
  scope: LifecycleIdempotencyScope,
  label: string
): Promise<void> {
  const owner = await pointLoadLifecycleReceipt(store, scope, label);
  if (owner) {
    throw new Error(`${label} idempotency collision: receipt ${owner.id} already owns the deterministic evidence key.`);
  }
}

export function appendExactLifecycleReceipt(
  store: LifecycleReceiptStore,
  expected: ToolCallReceipt,
  label: string
): ToolCallReceipt {
  if (!expected.idempotencyKey) throw new Error(`${label} requires an idempotency key.`);
  const scope: LifecycleIdempotencyScope = {
    workspaceId: expected.workspaceId,
    projectId: expected.projectId,
    actorId: expected.actorId,
    sessionId: expected.sessionId,
    idempotencyKey: expected.idempotencyKey
  };
  const persisted = store.appendReceipt(expected);
  assertExactIdempotencyScope(persisted, scope, label);
  if (
    persisted.id !== expected.id ||
    persisted.toolName !== expected.toolName ||
    persisted.riskLevel !== expected.riskLevel ||
    persisted.status !== expected.status ||
    persisted.inputHash !== expected.inputHash ||
    persisted.outputHash !== expected.outputHash ||
    sha256(persisted.metadata) !== sha256(expected.metadata)
  ) {
    throw new Error(`${label} append race returned different lifecycle evidence.`);
  }
  return persisted;
}

export async function loadLifecyclePlanByIdempotencyKey(
  store: LifecycleReceiptStore,
  input: {
    workspaceId: UUID;
    projectId?: UUID;
    actorId: UUID;
    surface?: AgentSurface;
    idempotencyKey: string;
    authority: LifecyclePlanAuthority;
    scopeLevel: LifecyclePlanScope["level"];
    createdAt: string;
    expiresAt: string;
    requestFingerprintVersion: typeof JANITOR_PLAN_REQUEST_FINGERPRINT_VERSION;
    requestFingerprint: string;
  }
): Promise<{ plan: CurrentLifecyclePlan; receipt: ToolCallReceipt } | undefined> {
  const keyScope: LifecycleIdempotencyScope = {
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    actorId: input.actorId,
    sessionId: undefined,
    idempotencyKey: input.idempotencyKey
  };
  const receipt = await pointLoadLifecycleReceipt(store, keyScope, "Lifecycle plan");
  if (!receipt) return undefined;
  const plan = lifecyclePlanFromReceipt(receipt);
  if (!plan) {
    throw new Error(`Lifecycle plan idempotency collision: receipt ${receipt.id} is not an exact enclosing plan receipt.`);
  }
  assertCurrentLifecyclePlan(plan);
  assertPlanReplayContract(plan, {
    policyVersion: DATA_LIFECYCLE_POLICY_VERSION,
    policyHash: DATA_LIFECYCLE_POLICY_HASH,
    requestFingerprintVersion: input.requestFingerprintVersion,
    requestFingerprint: input.requestFingerprint,
    authority: input.authority,
    scope: {
      workspaceId: input.workspaceId,
      projectId: input.projectId,
      level: input.scopeLevel
    },
    actorId: input.actorId,
    surface: input.surface,
    createdAt: input.createdAt,
    idempotencyKey: input.idempotencyKey,
    expiresAt: input.expiresAt
  }, "Lifecycle plan replay");
  return { plan, receipt };
}

export async function loadLifecycleExecutionByIdempotencyKey(
  store: LifecycleReceiptStore,
  input: {
    workspaceId: UUID;
    projectId?: UUID;
    actorId: UUID;
    planId: UUID;
    planHash: string;
  }
): Promise<{ execution: CurrentLifecycleExecution; receipt: ToolCallReceipt } | undefined> {
  const idempotencyKey = `lifecycle-apply:${input.planId}:${input.planHash}`;
  const keyScope: LifecycleIdempotencyScope = {
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    actorId: input.actorId,
    sessionId: undefined,
    idempotencyKey
  };
  const receipt = await pointLoadLifecycleReceipt(store, keyScope, "Lifecycle execution");
  if (!receipt) return undefined;
  const execution = lifecycleExecutionFromReceipt(receipt);
  if (!execution) {
    throw new Error(`Lifecycle execution idempotency collision: receipt ${receipt.id} is not an exact enclosing apply receipt.`);
  }
  assertCurrentLifecycleExecution(execution);
  return { execution, receipt };
}

export async function loadLifecyclePlan(
  store: LifecycleReceiptStore,
  input: { workspaceId: UUID; projectId?: UUID; planId: UUID; planHash: string }
): Promise<CurrentLifecyclePlan> {
  await store.ensureReceiptsLoaded?.([input.planId]);
  const plan = listLifecyclePlans(store.snapshot()).find((candidate) =>
    candidate.id === input.planId && sameScope(candidate.scope, input)
  );
  if (!plan) throw new Error(`Lifecycle plan ${input.planId} was not found in scope.`);
  if (plan.hash !== input.planHash) throw new Error(`Lifecycle plan hash mismatch for ${input.planId}.`);
  assertCurrentLifecyclePlan(plan);
  return plan;
}

export function appendLifecycleExecution(
  store: LifecycleReceiptStore,
  execution: LifecycleExecution
): { execution: CurrentLifecycleExecution; receipt: ToolCallReceipt; existing: boolean } {
  assertCurrentLifecycleExecution(execution);
  const idempotencyKey = `lifecycle-apply:${execution.planId}:${execution.planHash}`;
  const keyScope: LifecycleIdempotencyScope = {
    workspaceId: execution.scope.workspaceId,
    projectId: execution.scope.projectId,
    actorId: execution.actorId,
    sessionId: undefined,
    idempotencyKey
  };
  const owner = exactIdempotencyOwner(store.snapshot(), keyScope);
  if (owner) {
    const existing = lifecycleExecutionFromReceipt(owner);
    if (!existing) {
      throw new Error(`Lifecycle execution idempotency collision: receipt ${owner.id} is not an exact enclosing apply receipt.`);
    }
    assertCurrentLifecycleExecution(existing);
    if (existing.scope.level !== execution.scope.level) {
      throw new Error(`Lifecycle execution idempotency collision: scope level differs from the request.`);
    }
    if (sha256(existing) !== sha256(execution)) {
      throw new Error(`Lifecycle execution idempotency collision: existing evidence differs from the execution candidate.`);
    }
    return { execution: existing, receipt: owner, existing: true };
  }
  const expectedReceipt = createReceipt({
    id: execution.id,
    workspaceId: execution.scope.workspaceId,
    projectId: execution.scope.projectId,
    actorId: execution.actorId,
    toolName: "hub_lifecycle_apply",
    riskLevel: "write",
    status: execution.status === "failed" ? "failed" : "executed",
    idempotencyKey,
    outputHash: sha256(execution.totals),
    input: lifecycleExecutionInput(execution),
    metadata: {
      lifecycleExecution: execution,
      planId: execution.planId,
      planHash: execution.planHash,
      policyVersion: execution.policyVersion,
      policyHash: execution.policyHash,
      ...execution.totals
    }
  });
  const receipt = store.appendReceipt(expectedReceipt);
  assertExactIdempotencyScope(receipt, keyScope, "Lifecycle execution");
  const persisted = lifecycleExecutionFromReceipt(receipt);
  if (!persisted) {
    throw new Error(`Lifecycle execution idempotency collision: receipt ${receipt.id} is not an exact enclosing apply receipt.`);
  }
  assertCurrentLifecycleExecution(persisted);
  if (sha256(persisted) !== sha256(execution)) {
    throw new Error(`Lifecycle execution append race returned a different execution candidate.`);
  }
  return { execution: persisted, receipt, existing: false };
}

/**
 * Who may change a lifecycle hold (B-LIFECYCLE-HOLD-SEAT). A hold is the safety brake on
 * destructive lifecycle work: it blocks matching janitor plan candidates, cache artifacts, and
 * cold-tier partition drops, and an active hold anywhere stops system maintenance. Releasing one
 * lets the next janitor apply delete what it protected, and creating one can stop maintenance, so
 * neither is open to a read-only seat. The rule reuses the write bar of the janitor apply gate
 * (`assertJanitorApplySeat`) and of approval expiry (`resolveApprovalExpiryAuthority`, rule 2):
 *
 *  1. Creating a hold, or releasing one's own, needs a write-privileged seat (owner, admin, or
 *     editor) in the hold's workspace. Viewer, operator, disabled, seatless and foreign-workspace
 *     actors are refused. A resource-level grant is not a seat.
 *  2. Releasing a hold another member created needs an owner or admin seat, the seats that may
 *     decide outright (`resolveApprovalExpiryAuthority`, rule 3; the cold-tier drop). A hold is a
 *     member's own when an agent of the same workspace member created it: seats belong to members
 *     and an agent inherits its owning member's seat. When the creating agent can no longer be
 *     resolved in the workspace, ownership is unproven and only an owner or admin may release.
 *
 * Rule 1 runs before anything else reads or writes, including input validation and the hold
 * lookup, so a refused seat appends nothing and learns nothing about which holds exist. Rule 2
 * runs after the scoped lookup; the actor it refuses already holds a writing seat and may read
 * active holds through lifecycle status. The seat is judged at the time of the change, so a
 * member demoted after taking a hold can no longer release it.
 */
function assertLifecycleHoldWriteSeat(
  dataset: HubDataset,
  input: { workspaceId: UUID; actorId: UUID },
  action: "creation" | "release"
): ActorAccessSummary & { role: SeatRole } {
  const access = resolveActorAccess(dataset, input.workspaceId, input.actorId);
  if (!access.role || !access.permissions.includes("write")) {
    throw new Error(
      `Lifecycle hold ${action} requires a write-privileged seat (owner, admin, or editor); got ${access.role ?? "no active role"}. ` +
        "Read-only seats may read lifecycle holds but cannot create or release them."
    );
  }
  return { ...access, role: access.role };
}

/** Rule 2 of the hold seat gate: whether the releasing actor's member created the hold. */
function isOwnLifecycleHold(
  dataset: HubDataset,
  hold: LifecycleHold,
  releaser: { actorId: UUID; userId?: UUID }
): boolean {
  if (hold.createdBy === releaser.actorId) return true;
  if (!releaser.userId) return false;
  const creator = dataset.actors.find((candidate) =>
    candidate.workspaceId === hold.workspaceId && candidate.id === hold.createdBy
  );
  return Boolean(creator?.ownerId) && creator?.ownerId === releaser.userId;
}

export function createLifecycleHold(
  store: LifecycleReceiptStore,
  input: Omit<LifecycleHold, "id" | "createdAt"> & { id?: UUID; createdAt?: string }
): { hold: LifecycleHold; receipt: ToolCallReceipt } {
  assertLifecycleHoldWriteSeat(store.snapshot(), { workspaceId: input.workspaceId, actorId: input.createdBy }, "creation");
  if (!input.registryId && !input.candidateId && !input.artifactPattern) {
    throw new Error("Lifecycle hold requires registryId, candidateId, or artifactPattern.");
  }
  if (!input.reason.trim()) throw new Error("Lifecycle hold reason is required.");
  const hold: LifecycleHold = {
    ...input,
    id: input.id ?? randomUUID(),
    createdAt: input.createdAt ?? new Date().toISOString()
  };
  assertIso(hold.createdAt, "Lifecycle hold createdAt");
  // Date.parse is not a validator: it moves 2026-02-30 to March 2nd and reads a zone-less time as
  // host-local time, so the hold would end at a different instant than the one the caller wrote.
  if (hold.expiresAt !== undefined && !isIsoInstant(hold.expiresAt)) {
    throw new Error("Lifecycle hold expiresAt must be an ISO-8601 timestamp with a zone.");
  }
  const receipt = store.appendReceipt(createReceipt({
    workspaceId: hold.workspaceId,
    projectId: hold.projectId,
    actorId: hold.createdBy,
    toolName: "hub_lifecycle_hold_create",
    riskLevel: "write",
    status: "executed",
    idempotencyKey: `lifecycle-hold:${hold.id}`,
    outputHash: sha256(hold),
    input: {
      holdId: hold.id,
      registryId: hold.registryId,
      candidateId: hold.candidateId,
      artifactPattern: hold.artifactPattern
    },
    metadata: { lifecycleHold: hold }
  }));
  return { hold: { ...hold, sourceReceiptId: receipt.id }, receipt };
}

export function releaseLifecycleHold(
  store: LifecycleReceiptStore,
  input: {
    workspaceId: UUID;
    projectId?: UUID;
    actorId: UUID;
    holdId: UUID;
    reason: string;
    releasedAt?: string;
  }
): ToolCallReceipt {
  const dataset = store.snapshot();
  // Before the lookup: a refused seat learns nothing about which holds exist.
  const access = assertLifecycleHoldWriteSeat(dataset, input, "release");
  const hold = activeLifecycleHolds(dataset, input).find((candidate) => candidate.id === input.holdId);
  if (!hold) throw new Error(`Active lifecycle hold ${input.holdId} was not found in scope.`);
  if (!hasGovernancePrivilege(access.role) && !isOwnLifecycleHold(dataset, hold, { actorId: input.actorId, userId: access.userId })) {
    throw new Error(
      `Lifecycle hold ${hold.id} was created by another member; only an owner or admin may release it (got ${access.role}).`
    );
  }
  if (!input.reason.trim()) throw new Error("Lifecycle hold release reason is required.");
  const releasedAt = input.releasedAt ?? new Date().toISOString();
  assertIso(releasedAt, "Lifecycle hold releasedAt");
  return store.appendReceipt(createReceipt({
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    actorId: input.actorId,
    toolName: "hub_lifecycle_hold_release",
    riskLevel: "write",
    status: "executed",
    idempotencyKey: `lifecycle-hold-release:${input.holdId}`,
    outputHash: sha256({ holdId: input.holdId, releasedAt }),
    input: { holdId: input.holdId },
    metadata: {
      lifecycleHoldRelease: {
        holdId: input.holdId,
        reason: input.reason,
        releasedAt
      }
    }
  }));
}

export function activeLifecycleHolds(
  dataset: HubDataset,
  scope: { workspaceId: UUID; projectId?: UUID },
  now = new Date().toISOString()
): LifecycleHold[] {
  return activeLifecycleHoldsAcrossScopes(dataset, now)
    .filter((hold) => sameScope(hold, scope));
}

/**
 * System maintenance spans every tenant, so its legal-hold guard cannot be
 * scoped to the workspace that happens to anchor the operator receipt.
 */
export function activeLifecycleHoldsAcrossScopes(
  dataset: HubDataset,
  now = new Date().toISOString()
): LifecycleHold[] {
  assertIso(now, "Lifecycle hold clock");
  const releases = dataset.receipts
    .map(lifecycleHoldReleaseFromReceipt)
    .filter((release): release is LifecycleHoldRelease => Boolean(release));
  const nowMs = Date.parse(now);
  return dataset.receipts
    .map(lifecycleHoldFromReceipt)
    .filter((hold): hold is LifecycleHold => Boolean(hold))
    .filter((hold) => !releases.some((release) =>
      release.holdId === hold.id &&
      sameScope(release, hold) &&
      Number.isFinite(Date.parse(hold.createdAt)) &&
      Date.parse(release.releasedAt) >= Date.parse(hold.createdAt)
    ))
    // Malformed creation/expiry timestamps on an otherwise authentic lifecycle receipt
    // fail closed: the hold stays active and cannot be silently expired or discharged.
    .filter((hold) => {
      if (!Number.isFinite(Date.parse(hold.createdAt))) return true;
      if (!hold.expiresAt) return true;
      const expiresAtMs = Date.parse(hold.expiresAt);
      return !Number.isFinite(expiresAtMs) || expiresAtMs > nowMs;
    })
    .sort((left, right) => left.createdAt.localeCompare(right.createdAt));
}

export function lifecycleHoldMatchesItem(
  hold: LifecycleHold,
  item: Pick<LifecyclePlanItem, "registryId" | "candidateIds">
): boolean {
  if (hold.registryId && hold.registryId !== item.registryId) return false;
  if (hold.candidateId && !item.candidateIds.includes(hold.candidateId)) return false;
  return Boolean(hold.registryId || hold.candidateId);
}

export function summarizeLifecycleStatus(
  dataset: HubDataset,
  scope: { workspaceId: UUID; projectId?: UUID },
  now = new Date().toISOString()
): {
  plans: LifecyclePlan[];
  executions: LifecycleExecution[];
  holds: LifecycleHold[];
  latestPlan?: LifecyclePlan;
  latestExecution?: LifecycleExecution;
  expiredUnappliedPlans: number;
} {
  const plans = listLifecyclePlans(dataset, scope);
  const executions = listLifecycleExecutions(dataset, scope);
  const applied = new Set(executions.map((execution) => execution.planId));
  return {
    plans,
    executions,
    holds: activeLifecycleHolds(dataset, scope, now),
    latestPlan: plans[0],
    latestExecution: executions[0],
    expiredUnappliedPlans: plans.filter((plan) => Date.parse(plan.expiresAt) <= Date.parse(now) && !applied.has(plan.id)).length
  };
}
