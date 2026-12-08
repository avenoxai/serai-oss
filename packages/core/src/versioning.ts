import { randomUUID } from "node:crypto";
import { isoInstantToEpochNanos } from "./iso-instant.js";
import { approvalLifetimeState } from "./approvals.js";
import { createReceipt, sha256, type ReceiptVoidOnFailureCapable } from "./receipt.js";
import { versionedResourceKinds } from "./registry/control-verbs.js";
import type {
  CheckpointRollbackPlan,
  FeatureCheckpoint,
  FeatureCheckpointSummary,
  AgentSurface,
  HubDataset,
  ResourceScope,
  ResourceVersionOperation,
  ResourceVersionRecord,
  RollbackPlanAction,
  ToolCallReceipt,
  UUID,
  VersionedResourceKind,
  VersionLedgerSummary
} from "./types.js";

// Defined in the import-free registry leaf (see the note there) and re-exported unchanged.
export { versionedResourceKinds };

export function isVersionedResourceKind(value: string): value is VersionedResourceKind {
  return versionedResourceKinds.includes(value as VersionedResourceKind);
}

function scoped(projectId?: UUID): { scope: ResourceScope; projectId?: UUID } {
  return projectId ? { scope: "project", projectId } : { scope: "global" };
}

function inScope(resource: { workspaceId: UUID; scope: ResourceScope; projectId?: UUID }, workspaceId: UUID, projectId?: UUID): boolean {
  if (resource.workspaceId !== workspaceId) return false;
  if (resource.scope === "global") return true;
  return Boolean(projectId && resource.projectId === projectId);
}

function resourceKey(version: Pick<ResourceVersionRecord, "resourceKind" | "resourceId">): string {
  return `${version.resourceKind}:${version.resourceId}`;
}

function binaryOrder(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

// Unknown stored time is not the epoch: even a valid pre-1970 instant outranks it.
function newestInstantFirst(left: string, right: string): number {
  const a = isoInstantToEpochNanos(left);
  const b = isoInstantToEpochNanos(right);
  if (a !== null && b !== null && a !== b) return a > b ? -1 : 1;
  if ((a === null) !== (b === null)) return a === null ? 1 : -1;
  return 0;
}

function newestResourceFirst(left: ResourceVersionRecord, right: ResourceVersionRecord): number {
  return newestInstantFirst(left.createdAt, right.createdAt) || right.version - left.version || binaryOrder(right.id, left.id);
}

function checkpointTargetIds(checkpoint: FeatureCheckpoint): UUID[] {
  if (!Array.isArray(checkpoint.versionIds) || checkpoint.versionIds.some((id) => typeof id !== "string" || !id.trim())) {
    throw new Error(`Checkpoint ${checkpoint.id} has unavailable or invalid version target evidence.`);
  }
  return checkpoint.versionIds;
}

function versioningPageLimit(limit: number): number {
  return Number.isFinite(limit) ? Math.max(0, Math.floor(limit)) : 0;
}

export function listResourceVersions(
  dataset: HubDataset,
  workspaceId: UUID,
  projectId?: UUID,
  options: { resourceKind?: VersionedResourceKind; resourceId?: UUID; limit?: number } = {}
): ResourceVersionRecord[] {
  const versions = dataset.resourceVersions
    .filter((version) => inScope(version, workspaceId, projectId))
    .filter((version) => !options.resourceKind || version.resourceKind === options.resourceKind)
    .filter((version) => !options.resourceId || version.resourceId === options.resourceId)
    .sort(newestResourceFirst);

  if (options.limit !== undefined) {
    return versions.slice(0, versioningPageLimit(options.limit));
  }
  return versions;
}

export function latestResourceVersions(versions: ResourceVersionRecord[]): ResourceVersionRecord[] {
  const latest = new Map<string, ResourceVersionRecord>();
  for (const version of versions) {
    const key = resourceKey(version);
    const current = latest.get(key);
    if (
      !current ||
      version.version > current.version ||
      (version.version === current.version && newestResourceFirst(version, current) < 0)
    ) {
      latest.set(key, version);
    }
  }

  return Array.from(latest.values()).sort((left, right) =>
    binaryOrder(left.resourceKind, right.resourceKind) || binaryOrder(left.resourceName, right.resourceName) ||
    binaryOrder(left.resourceId, right.resourceId) || binaryOrder(right.id, left.id));
}

export function summarizeCheckpoint(checkpoint: FeatureCheckpoint): FeatureCheckpointSummary {
  return {
    id: checkpoint.id,
    name: checkpoint.name,
    status: checkpoint.status,
    versionCount: checkpointTargetIds(checkpoint).length,
    resourceKinds: checkpoint.resourceKinds,
    createdAt: checkpoint.createdAt,
    checkpointHash: checkpoint.checkpointHash,
    previousCheckpointHash: checkpoint.previousCheckpointHash
  };
}

export function listCheckpoints(dataset: HubDataset, workspaceId: UUID, projectId?: UUID, limit?: number): FeatureCheckpointSummary[] {
  const checkpoints = dataset.checkpoints
    .filter((checkpoint) => inScope(checkpoint, workspaceId, projectId))
    .sort((left, right) => newestInstantFirst(left.createdAt, right.createdAt) || binaryOrder(right.id, left.id))
    .map((checkpoint) => summarizeCheckpoint(checkpoint));

  if (limit !== undefined) {
    return checkpoints.slice(0, versioningPageLimit(limit));
  }
  return checkpoints;
}

export function buildVersionLedger(dataset: HubDataset, workspaceId: UUID, projectId?: UUID, limit = 12): VersionLedgerSummary {
  const pageLimit = versioningPageLimit(limit);
  const scopedVersions = listResourceVersions(dataset, workspaceId, projectId);
  const latestVersions = latestResourceVersions(scopedVersions)
    .sort(newestResourceFirst)
    .slice(0, pageLimit);
  return {
    latestVersions,
    checkpoints: listCheckpoints(dataset, workspaceId, projectId, pageLimit),
    policy: {
      appendOnly: true,
      rollbackCreatesNewVersion: true,
      receiptsRequired: true,
      destructiveRollbackRequiresApproval: true,
      maxContextVersions: pageLimit
    }
  };
}

export function createResourceVersion(input: {
  dataset: HubDataset;
  workspaceId: UUID;
  projectId?: UUID;
  actorId: UUID;
  resourceKind: VersionedResourceKind;
  resourceId?: UUID;
  resourceName: string;
  operation?: ResourceVersionOperation;
  snapshot: Record<string, unknown>;
  changeSummary: string;
  sourceReceiptIds?: UUID[];
}): { version: ResourceVersionRecord; receipt: ToolCallReceipt } {
  const resourceId = input.resourceId ?? randomUUID();
  const parent = latestResourceVersions(
    listResourceVersions(input.dataset, input.workspaceId, input.projectId, {
      resourceKind: input.resourceKind,
      resourceId
    })
  )[0];
  const versionNumber = (parent?.version ?? 0) + 1;
  const now = new Date().toISOString();
  const contentHash = sha256({
    resourceKind: input.resourceKind,
    resourceId,
    resourceName: input.resourceName,
    snapshot: input.snapshot
  });
  const previousContentHash = parent?.contentHash;
  const version: ResourceVersionRecord = {
    id: randomUUID(),
    workspaceId: input.workspaceId,
    ...scoped(input.projectId),
    resourceKind: input.resourceKind,
    resourceId,
    resourceName: input.resourceName,
    version: versionNumber,
    operation: input.operation ?? "update",
    status: "active",
    actorId: input.actorId,
    parentVersionId: parent?.id,
    sourceReceiptIds: input.sourceReceiptIds ?? [],
    contentHash,
    previousContentHash,
    snapshot: input.snapshot,
    changeSummary: input.changeSummary,
    createdAt: now
  };
  const receipt = createReceipt({
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    actorId: input.actorId,
    toolName: "hub_record_resource_version",
    riskLevel: "write",
    status: "planned",
    outputHash: sha256(version),
    input: {
      resourceKind: input.resourceKind,
      resourceId,
      resourceName: input.resourceName,
      operation: version.operation,
      changeSummary: input.changeSummary,
      contentHash,
      previousContentHash
    }
  });

  return { version, receipt };
}

export function createFeatureCheckpoint(input: {
  dataset: HubDataset;
  workspaceId: UUID;
  projectId?: UUID;
  actorId: UUID;
  name: string;
  description?: string;
  resourceKinds?: VersionedResourceKind[];
  sourceReceiptIds?: UUID[];
}): { checkpoint: FeatureCheckpoint; includedVersions: ResourceVersionRecord[]; receipt: ToolCallReceipt } {
  const versions = latestResourceVersions(listResourceVersions(input.dataset, input.workspaceId, input.projectId)).filter(
    (version) => !input.resourceKinds?.length || input.resourceKinds.includes(version.resourceKind)
  );
  const resourceKinds = Array.from(new Set(versions.map((version) => version.resourceKind)));
  const previousCheckpoint = [...input.dataset.checkpoints]
    .filter((checkpoint) => inScope(checkpoint, input.workspaceId, input.projectId))
    .sort((left, right) => newestInstantFirst(left.createdAt, right.createdAt) || binaryOrder(right.id, left.id))[0];
  const previousCheckpointHash = previousCheckpoint?.checkpointHash;
  const checkpointHash = sha256({
    name: input.name,
    versionIds: versions.map((version) => version.id),
    contentHashes: versions.map((version) => version.contentHash),
    previousCheckpointHash
  });
  const checkpoint: FeatureCheckpoint = {
    id: randomUUID(),
    workspaceId: input.workspaceId,
    ...scoped(input.projectId),
    name: input.name,
    description: input.description,
    actorId: input.actorId,
    status: "sealed",
    resourceKinds,
    versionIds: versions.map((version) => version.id),
    sourceReceiptIds: input.sourceReceiptIds ?? [],
    checkpointHash,
    previousCheckpointHash,
    createdAt: new Date().toISOString()
  };
  const receipt = createReceipt({
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    actorId: input.actorId,
    toolName: "hub_create_checkpoint",
    riskLevel: "write",
    status: "planned",
    outputHash: sha256(checkpoint),
    input: {
      name: input.name,
      resourceKinds,
      versionIds: checkpoint.versionIds,
      checkpointHash,
      previousCheckpointHash
    }
  });

  return { checkpoint, includedVersions: versions, receipt };
}

export function planCheckpointRollback(input: {
  dataset: HubDataset;
  workspaceId: UUID;
  projectId?: UUID;
  actorId: UUID;
  checkpointId: UUID;
}): { plan: CheckpointRollbackPlan; receipt: ToolCallReceipt } {
  const checkpoint = input.dataset.checkpoints.find((item) => item.id === input.checkpointId && inScope(item, input.workspaceId, input.projectId));
  if (!checkpoint) {
    throw new Error(`Unknown checkpoint for rollback: ${input.checkpointId}`);
  }

  const versionsById = new Map(input.dataset.resourceVersions.map((version) => [version.id, version]));
  const currentLatest = new Map(latestResourceVersions(listResourceVersions(input.dataset, input.workspaceId, input.projectId)).map((version) => [resourceKey(version), version]));
  const targetVersions = checkpointTargetIds(checkpoint).map((versionId) => {
    const version = versionsById.get(versionId);
    if (!version || !inScope(version, input.workspaceId, input.projectId)) {
      throw new Error(`Missing version ${versionId} in rollback scope; checkpoint ${checkpoint.id} evidence is incomplete.`);
    }
    return version;
  });
  const actions: RollbackPlanAction[] = targetVersions.map((target) => {
    const current = currentLatest.get(resourceKey(target));
    if (current?.id === target.id) {
      return {
        resourceKind: target.resourceKind,
        resourceId: target.resourceId,
        resourceName: target.resourceName,
        fromVersionId: current.id,
        fromVersion: current.version,
        toVersionId: target.id,
        toVersion: target.version,
        action: "no-op",
        reason: "Resource is already at the checkpoint version."
      };
    }

    return {
      resourceKind: target.resourceKind,
      resourceId: target.resourceId,
      resourceName: target.resourceName,
      fromVersionId: current?.id,
      fromVersion: current?.version,
      toVersionId: target.id,
      toVersion: target.version,
      action: current ? "restore" : "recreate",
      reason: current
        ? "Create a new restore version from the checkpoint snapshot; preserve the current version in history."
        : "Resource is missing in current scope; recreate it from the checkpoint snapshot."
    };
  });
  const plan: CheckpointRollbackPlan = {
    checkpoint,
    actions,
    requiresApproval: true,
    riskLevel: "write",
    safety: {
      reversible: true,
      deletesCurrentState: false,
      createsRestoreVersions: true,
      secretsBoundary: "snapshot-metadata-only"
    }
  };
  const receipt = createReceipt({
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    actorId: input.actorId,
    toolName: "hub_plan_checkpoint_rollback",
    riskLevel: "write",
    status: "planned",
    outputHash: sha256(plan),
    input: {
      checkpointId: input.checkpointId,
      actionCount: actions.length
    }
  });

  return { plan, receipt };
}

export interface CheckpointRollbackPlanStore {
  snapshot(): HubDataset;
  appendReceipt(receipt: ToolCallReceipt): ToolCallReceipt;
}

export async function ensureCheckpointRollbackVersions(
  store: {
    snapshot(): HubDataset;
    ensureResourceVersionsLoaded?: (versionIds: UUID[]) => Promise<ResourceVersionRecord[]>;
  },
  input: {
    workspaceId: UUID;
    projectId?: UUID;
    checkpointId?: UUID;
    plan?: CheckpointRollbackPlan;
  }
): Promise<void> {
  const checkpointId = input.checkpointId ?? input.plan?.checkpoint.id;
  const plannedCheckpoint = input.plan?.checkpoint;
  const checkpoint = plannedCheckpoint
    ? (inScope(plannedCheckpoint, input.workspaceId, input.projectId) ? plannedCheckpoint : undefined)
    : store.snapshot().checkpoints.find(
      (item) => item.id === checkpointId && inScope(item, input.workspaceId, input.projectId)
    );
  if (!checkpoint) throw new Error(`Unknown checkpoint for rollback: ${checkpointId}`);
  await store.ensureResourceVersionsLoaded?.(checkpointTargetIds(checkpoint));
}

export function planCheckpointRollbackOnStore(
  store: CheckpointRollbackPlanStore,
  input: Omit<Parameters<typeof planCheckpointRollback>[0], "dataset">
): ReturnType<typeof planCheckpointRollback> {
  const result = planCheckpointRollback({
    ...input,
    dataset: store.snapshot()
  });
  return {
    ...result,
    receipt: store.appendReceipt(result.receipt)
  };
}

// P4.R4: the apply half of checkpoint rollback. The store surface it needs — read the
// snapshot, append a restore version (push-only), append the rollback receipt, and
// consume the approval (releasing the consumption if a write fails, T1-15).
// InMemoryHubStore + SupabaseHubStore both satisfy it.
export interface CheckpointRollbackStore extends ReceiptVoidOnFailureCapable {
  snapshot(): HubDataset;
  appendResourceVersion(version: ResourceVersionRecord): ResourceVersionRecord;
  appendReceipt(receipt: ToolCallReceipt): ToolCallReceipt;
  reserveApprovalConsumption?(approvalId: UUID, reservationId: UUID, consumedAt?: string): Promise<unknown>;
  releaseApprovalConsumptionReservation?(approvalId: UUID, reservationId: UUID): Promise<unknown>;
  consumeApproval(approvalId: UUID, receiptId: UUID, consumedAt?: string): unknown;
  releaseApprovalConsumption(approvalId: UUID, receiptId: UUID): unknown;
}

export interface ApplyCheckpointRollbackInput {
  workspaceId: UUID;
  projectId?: UUID;
  actorId: UUID;
  surface?: AgentSurface;
  sessionId?: UUID;
  runId?: UUID;
  plan: CheckpointRollbackPlan;
  approvedApprovalId: UUID;
  sourceReceiptIds?: UUID[];
  now?: string;
}

export interface ApplyCheckpointRollbackResult {
  restoredVersions: ResourceVersionRecord[];
  receipt: ToolCallReceipt;
}

function rollbackPlanHash(plan: CheckpointRollbackPlan): string {
  return sha256(plan);
}

function assertApprovalMatchesRollbackPlan(input: ApplyCheckpointRollbackInput, approval: HubDataset["approvals"][number]) {
  if ((approval.projectId ?? undefined) !== (input.projectId ?? undefined)) {
    throw new Error(`Approval ${input.approvedApprovalId} project scope does not match this rollback.`);
  }
  if (approval.surface && !input.surface) {
    throw new Error(`Approval ${input.approvedApprovalId} surface is required for this rollback.`);
  }
  if (approval.surface && approval.surface !== input.surface) {
    throw new Error(`Approval ${input.approvedApprovalId} surface does not match this rollback.`);
  }
  if (approval.sessionId && !input.sessionId) {
    throw new Error(`Approval ${input.approvedApprovalId} session is required for this rollback.`);
  }
  if (approval.sessionId && approval.sessionId !== input.sessionId) {
    throw new Error(`Approval ${input.approvedApprovalId} session does not match this rollback.`);
  }
  if (approval.runId && !input.runId) {
    throw new Error(`Approval ${input.approvedApprovalId} run is required for this rollback.`);
  }
  if (approval.runId && approval.runId !== input.runId) {
    throw new Error(`Approval ${input.approvedApprovalId} run does not match this rollback.`);
  }
  if (approval.toolName !== "hub_apply_checkpoint_rollback") {
    throw new Error(`Approval ${input.approvedApprovalId} was issued for ${approval.toolName}; rollback requires hub_apply_checkpoint_rollback.`);
  }
  if (approval.riskLevel !== "write") {
    throw new Error(`Approval ${input.approvedApprovalId} has risk ${approval.riskLevel}; rollback requires a write approval.`);
  }
  if (approval.actorId !== input.actorId) {
    throw new Error(`Approval ${input.approvedApprovalId} belongs to actor ${approval.actorId}; rollback actor is ${input.actorId}.`);
  }
  const expectedInputHash = rollbackPlanHash(input.plan);
  if (!approval.inputHash || approval.inputHash !== expectedInputHash) {
    throw new Error(`Approval ${input.approvedApprovalId} is not bound to this rollback plan.`);
  }
}

function rollbackTargetVersions(input: ApplyCheckpointRollbackInput, dataset: HubDataset): ResourceVersionRecord[] {
  if (!inScope(input.plan.checkpoint, input.workspaceId, input.projectId)) {
    throw new Error(`Rollback checkpoint ${input.plan.checkpoint.id} is not in rollback scope.`);
  }
  const checkpointVersionIds = new Set(checkpointTargetIds(input.plan.checkpoint));
  const versionsById = new Map(dataset.resourceVersions.map((version) => [version.id, version]));
  const targets: ResourceVersionRecord[] = [];
  for (const action of input.plan.actions) {
    if (action.action === "no-op") continue;
    if (!checkpointVersionIds.has(action.toVersionId)) {
      throw new Error(`Rollback target version ${action.toVersionId} is not part of checkpoint ${input.plan.checkpoint.id}.`);
    }
    const target = versionsById.get(action.toVersionId);
    if (!target || !inScope(target, input.workspaceId, input.projectId)) {
      throw new Error(`Rollback target version ${action.toVersionId} not found in rollback scope.`);
    }
    if (target.resourceKind !== action.resourceKind || target.resourceId !== action.resourceId || target.resourceName !== action.resourceName || target.version !== action.toVersion) {
      throw new Error(`Rollback action for ${action.resourceKind}:${action.resourceId} does not match target version ${action.toVersionId}.`);
    }
    targets.push(target);
  }
  return targets;
}

/**
 * The `writer` tag a checkpoint rollback stamps on a skill BODY version it restores
 * (PRLAND-0923-F8). The restore row is a ledger record only — this module never rewrites
 * `skill_candidates` — so it must not keep the target's copied tag (`save`, `sync-accept-local`,
 * ...), which names a writer that did not write it. `skill-body-versions.ts` keeps restore rows
 * out of the skill body history for the same reason: they do not describe the live body.
 */
const CHECKPOINT_ROLLBACK_SKILL_WRITER = "checkpoint-rollback";

function checkpointRestoreSnapshot(target: ResourceVersionRecord, checkpointId: UUID): Record<string, unknown> {
  const snapshot = target.snapshot;
  if (target.resourceKind !== "skill" || typeof snapshot?.draftContent !== "string") return snapshot;
  return {
    ...snapshot,
    writer: CHECKPOINT_ROLLBACK_SKILL_WRITER,
    restoredFromVersionId: target.id,
    checkpointId
  };
}

function assertRollbackApprovalLifetime(approval: HubDataset["approvals"][number], nowMs: number): void {
  const lifetime = approvalLifetimeState(approval, nowMs);
  if (lifetime.expired) {
    throw new Error(`Approval ${approval.id} expired at ${lifetime.deadline ?? approval.expiresAt ?? "an invalid deadline"}; request a new rollback approval.`);
  }
}

/**
 * P4.R4 — apply an APPROVED checkpoint-rollback plan as a real, reversible undo. For each
 * non-no-op action it APPENDS a new restore ResourceVersion built from the checkpoint
 * snapshot (push-only — it NEVER deletes or rewrites a version, honoring the plan's
 * deletesCurrentState:false / createsRestoreVersions:true contract). After validation it records
 * a planned attempt, acquires approval authority, appends restores, and records one executed
 * receipt. HARD INVARIANT: never executes a tool/LLM, never
 * deletes history, and never self-approves — the approval can only reach "approved" via the
 * human/web decideApproval path; a tampered plan or a missing/pending/consumed approval
 * throws before anything is written.
 */
export async function applyCheckpointRollbackOnStore(
  store: CheckpointRollbackStore,
  input: ApplyCheckpointRollbackInput
): Promise<ApplyCheckpointRollbackResult> {
  // Reject a tampered/stale plan up front — honor the planner's safety contract.
  if (input.plan.safety.deletesCurrentState !== false || input.plan.safety.createsRestoreVersions !== true) {
    throw new Error("Rollback plan safety contract violated: deletesCurrentState must be false and createsRestoreVersions must be true.");
  }

  const dataset = store.snapshot();
  const approval = dataset.approvals.find(
    (item) =>
      item.id === input.approvedApprovalId &&
      item.workspaceId === input.workspaceId
  );
  if (!approval) throw new Error(`Approval ${input.approvedApprovalId} not found in rollback scope.`);
  if (approval.status !== "approved") throw new Error(`Approval ${input.approvedApprovalId} is ${approval.status}; rollback requires an approved approval.`);
  if (approval.consumedReceiptId || approval.consumedAt) throw new Error(`Approval ${input.approvedApprovalId} was already consumed.`);
  assertRollbackApprovalLifetime(approval, Date.now());
  assertApprovalMatchesRollbackPlan(input, approval);

  const targetVersions = rollbackTargetVersions(input, dataset);
  const now = input.now ?? new Date().toISOString();
  const planHash = rollbackPlanHash(input.plan);
  const receiptInput = { checkpointId: input.plan.checkpoint.id, actionCount: input.plan.actions.length, planHash, now };
  const receiptOutput = { checkpointId: input.plan.checkpoint.id, approvalId: input.approvedApprovalId, planHash, actionCount: input.plan.actions.length };
  const attemptReceipt = createReceipt({
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    actorId: input.actorId,
    toolName: "hub_apply_checkpoint_rollback",
    riskLevel: "write",
    status: "planned",
    outputHash: sha256(receiptOutput),
    metadata: {
      checkpointId: input.plan.checkpoint.id,
      approvalId: input.approvedApprovalId,
      planHash,
      attemptPurpose: "pre_restore_audit"
    },
    input: receiptInput
  });
  const receipt = createReceipt({
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    actorId: input.actorId,
    toolName: "hub_apply_checkpoint_rollback",
    riskLevel: "write",
    status: "executed",
    outputHash: sha256(receiptOutput),
    metadata: {
      checkpointId: input.plan.checkpoint.id,
      approvalId: input.approvedApprovalId,
      planHash,
      attemptReceiptId: attemptReceipt.id,
      finalizationStage: "final"
    },
    input: receiptInput
  });

  const restoreInputs = targetVersions.map((target) => {
    const action = input.plan.actions.find((item) => item.toVersionId === target.id && item.action !== "no-op");
    if (!action) throw new Error(`Rollback action for target version ${target.id} was not found.`);
    const restoreInput = {
      resourceKind: target.resourceKind,
      resourceId: target.resourceId,
      resourceName: target.resourceName,
      operation: "restore" as const,
      snapshot: checkpointRestoreSnapshot(target, input.plan.checkpoint.id),
      changeSummary: `Rollback ${action.action} of ${target.resourceKind} "${target.resourceName}" to version ${target.version} (checkpoint ${input.plan.checkpoint.id}).`
    };
    // Validate hashing/serialization for the complete restore set before any audit or authority
    // write. The version itself is allocated again after reservation to use fresh lineage.
    createResourceVersion({
      ...restoreInput,
      dataset,
      workspaceId: input.workspaceId,
      projectId: input.projectId,
      actorId: input.actorId,
      sourceReceiptIds: [attemptReceipt.id, ...(input.sourceReceiptIds ?? [])]
    });
    return restoreInput;
  });

  // Append a planned attempt receipt BEFORE consuming the approval, then consume BEFORE the
  // restore versions. The planned receipt satisfies the durable consume FK/precondition and is
  // the surviving audit record if a later restore-version write fails. The final executed receipt
  // is appended only after every restore version lands, so the WORM receipt chain never records a
  // false successful rollback.
  const persistedAttemptReceipt = store.appendReceipt(attemptReceipt);
  const couldNotReserve = () => new Error(`Approval ${input.approvedApprovalId} could not be reserved (expired, revoked or already consumed).`);
  let admissionStage = "approval_reserve_refused";
  try {
    if (store.reserveApprovalConsumption) {
      if (!await store.reserveApprovalConsumption(input.approvedApprovalId, persistedAttemptReceipt.id)) {
        throw couldNotReserve();
      }
      // Supabase's RPC owns acquisition time. A response may arrive after a valid grant
      // lapses; validate its consumedAt, never the caller timestamp or response clock.
      const reserved = store.snapshot().approvals.find((item) => item.id === approval.id);
      const acquiredAt = Date.parse(reserved?.consumedAt ?? "");
      if (!reserved || !Number.isFinite(acquiredAt)
        || (reserved.consumptionReservationId !== persistedAttemptReceipt.id
          && reserved.consumedReceiptId !== persistedAttemptReceipt.id)) throw couldNotReserve();
      assertRollbackApprovalLifetime(reserved, acquiredAt);
    } else {
      admissionStage = "approval_consume_refused";
      assertRollbackApprovalLifetime(approval, Date.now());
    }
    admissionStage = "approval_consume_refused";
    if (!store.consumeApproval(input.approvedApprovalId, persistedAttemptReceipt.id, now)) {
      throw new Error(`Approval ${input.approvedApprovalId} could not be consumed.`);
    }
  } catch (error) {
    const held = store.snapshot().approvals.find((item) => item.id === approval.id);
    const ownsReservation = held?.consumptionReservationId === persistedAttemptReceipt.id
      || held?.consumedReceiptId === persistedAttemptReceipt.id;
    let approvalReleaseFailed = false;
    // A failed RPC can have acquired authority before losing its response. The durable
    // release is owner-checked and is safe even when that acquisition was not hydrated.
    if (ownsReservation || (store.reserveApprovalConsumption && store.releaseApprovalConsumptionReservation)) {
      try {
        const released = store.releaseApprovalConsumptionReservation
          ? await store.releaseApprovalConsumptionReservation(input.approvedApprovalId, persistedAttemptReceipt.id)
          : store.releaseApprovalConsumption(input.approvedApprovalId, persistedAttemptReceipt.id);
        approvalReleaseFailed = ownsReservation && !released;
      } catch {
        approvalReleaseFailed = true;
      }
    }
    store.appendReceipt(createReceipt({
      workspaceId: input.workspaceId,
      projectId: input.projectId,
      actorId: input.actorId,
      toolName: "hub_apply_checkpoint_rollback",
      riskLevel: "write",
      status: "failed",
      input: receiptInput,
      metadata: {
        ...persistedAttemptReceipt.metadata,
        voids: persistedAttemptReceipt.id,
        voidReason: "checkpoint-rollback-approval-admission-failed",
        finalizationStage: admissionStage,
        ...(approvalReleaseFailed ? { approvalReleaseFailed: true } : {})
      }
    }));
    throw error;
  }
  let restoredVersions: ReturnType<typeof store.appendResourceVersion>[];
  try {
    // Reservation can yield to another rollback. Allocate each restore's lineage from the
    // current ledger immediately before appending, after that reservation has completed.
    restoredVersions = restoreInputs.map((restoreInput) => store.appendResourceVersion(createResourceVersion({
      ...restoreInput,
      dataset: store.snapshot(),
      workspaceId: input.workspaceId,
      projectId: input.projectId,
      actorId: input.actorId,
      sourceReceiptIds: [persistedAttemptReceipt.id, ...(input.sourceReceiptIds ?? [])]
    }).version));
  } catch (error) {
    const writeFailure = error instanceof Error ? error.message : String(error);
    try {
      const released = store.releaseApprovalConsumption(input.approvedApprovalId, persistedAttemptReceipt.id);
      if (!released) {
        throw new Error("backend refused finalized-consumption release");
      }
    } catch (releaseError) {
      const releaseFailure = releaseError instanceof Error ? releaseError.message : String(releaseError);
      throw new Error(
        `Checkpoint rollback wrote no complete restore set because a version write failed (${writeFailure}), ` +
        `but approval ${input.approvedApprovalId} remains consumed by attempt receipt ${persistedAttemptReceipt.id} ` +
        `because compensation failed (${releaseFailure}). Do not retry with this approval; inspect partial version history first.`
      );
    }
    throw error;
  }

  let persistedReceipt: ToolCallReceipt;
  try {
    persistedReceipt = store.appendReceipt(receipt);
  } catch (finalReceiptError) {
    // The restore versions are already appended and versions are append-only, so this failure
    // must not read as "nothing happened" — and the approval stays consumed: its one-use action
    // DID apply, so releasing it would license a double-apply. Best-effort: pin the terminal
    // outcome in the WORM chain as a failed-finalization receipt so the audit trail cannot end
    // at "planned" for an applied rollback; if even that append fails, the thrown error carries
    // the reconciliation data (F-VERSIONING-ROLLBACK-FINAL-RECEIPT-GAP).
    const message = finalReceiptError instanceof Error ? finalReceiptError.message : String(finalReceiptError);
    try {
      store.appendReceipt(createReceipt({
        workspaceId: input.workspaceId,
        projectId: input.projectId,
        actorId: input.actorId,
        toolName: "hub_apply_checkpoint_rollback",
        riskLevel: "write",
        status: "failed",
        outputHash: sha256(receiptOutput),
        metadata: {
          checkpointId: input.plan.checkpoint.id,
          approvalId: input.approvedApprovalId,
          planHash,
          attemptReceiptId: persistedAttemptReceipt.id,
          finalizationStage: "final_receipt_failed",
          restoredVersionIds: restoredVersions.map((version) => version.id),
          finalizationError: message
        },
        input: receiptInput
      }));
    } catch {
      // WORM chain unwritable right now — the error below carries what an operator needs.
    }
    throw new Error(
      `Checkpoint rollback applied ${restoredVersions.length} restore version(s) for checkpoint ${input.plan.checkpoint.id} but the final executed receipt could not be appended (${message}). The approval remains consumed (attempt receipt ${persistedAttemptReceipt.id}); do not re-apply the plan.`
    );
  }
  // On enqueue-and-flush stores every append above is only queued; if any durable write in this
  // batch fails at flush, void the executed receipt so the durable WORM chain self-attests the
  // failure instead of silently asserting a completed rollback. No compensate closure: restore
  // versions are append-only history and the consumed approval reflects an action that ran.
  store.enqueueReceiptVoidOnFailure?.({ receipt: persistedReceipt, voidReason: "checkpoint-rollback-durable-write-failed" });
  return { restoredVersions, receipt: persistedReceipt };
}
