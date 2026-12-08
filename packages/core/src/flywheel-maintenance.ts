import { sweepExpiredDelegationQuestionsOnStore, type DelegationMessageStore } from "./delegation-messages.js";
import { redactDiagnosticsText } from "./diagnostics-redaction.js";
import { FLYWHEEL_MAINTENANCE_POLICY, type FlywheelMaintenancePolicy } from "./flywheel-policy.js";
import {
  createReceipt,
  receiptVoidScopeKey,
  sha256,
  type ReceiptVoidOnFailureCapable
} from "./receipt.js";
import { transientErrorMessage } from "./store/transient-retry.js";
import { isTerminalWorkflowTaskStatus } from "./workflow-runs.js";
import type { createFeatureCheckpoint } from "./versioning.js";
import type {
  AgentSurface,
  DelegationRecord,
  HubDataset,
  SkillForgeCluster,
  ToolCallReceipt,
  TriggerRegistration,
  UUID,
  WorkflowLiveItem
} from "./types.js";

export const FLYWHEEL_RECONCILIATION_TOOL = "hub_reconcile_delegation";

type FlywheelCandidateKind =
  | "delegation-drift"
  | "question-expiry"
  | "guidance-expiry"
  | "live-item-archive"
  | "forge-no-skill-settlement"
  | "forge-anonymous-rejection"
  | "forge-update-expiry"
  | "trigger-orphan-stamp"
  | "trigger-orphan-disable"
  | "trigger-orphan-restore";

export interface FlywheelReconciliationCandidate {
  kind: FlywheelCandidateKind;
  id: UUID;
  reason: string;
  sourceUpdatedAt: string;
  taskId?: UUID;
}

export interface FlywheelReconciliationPlan {
  generatedAt: string;
  disabled: boolean;
  candidates: FlywheelReconciliationCandidate[];
  counts: Partial<Record<FlywheelCandidateKind, number>>;
}

export interface FlywheelSettledItem {
  kind: FlywheelCandidateKind;
  id: UUID;
  receiptId: UUID;
}

export interface FlywheelBlockedItem {
  kind: FlywheelCandidateKind;
  id: UUID;
  reason: string;
}

export interface FlywheelDigestDecision {
  kind: "stale-goal";
  id: UUID;
  title: string;
  reason: string;
}

export interface FlywheelDigestRefusal {
  kind: "scratchpad-resolution" | "skill-promotion" | "forge-update-lesson" | "question-without-default";
  count: number;
  reason: string;
}

export interface FlywheelWeeklyDigest {
  generatedAt: string;
  windowStart: string;
  summary: {
    driftFound: number;
    autoSettled: number;
    blocked: number;
    evidenceRefused: number;
    decisions: number;
  };
  autoSettled: Array<{ receiptId: UUID; kind: string; resourceId?: UUID }>;
  blocked: FlywheelBlockedItem[];
  evidenceRefused: FlywheelDigestRefusal[];
  decisions: FlywheelDigestDecision[];
  markdown: string;
}

export interface FlywheelReconciliationResult {
  dryRun: boolean;
  disabled: boolean;
  found: number;
  settled: number;
  candidates: FlywheelReconciliationCandidate[];
  settledItems: FlywheelSettledItem[];
  blocked: FlywheelBlockedItem[];
  receiptIds: UUID[];
  checkpoint?: { id: UUID; receiptId: UUID };
  digest: FlywheelWeeklyDigest;
}

export interface ReconcileFlywheelInput {
  workspaceId: UUID;
  projectId?: UUID;
  actorId: UUID;
  surface: AgentSurface;
  apply?: boolean;
  now?: string;
  policy?: FlywheelMaintenancePolicy;
}

export interface FlywheelMaintenanceStore extends DelegationMessageStore, ReceiptVoidOnFailureCapable {
  appendDelegationRecord(record: DelegationRecord): DelegationRecord;
  appendWorkflowLiveItem(item: WorkflowLiveItem): WorkflowLiveItem;
  appendSkillForgeCluster(cluster: SkillForgeCluster): SkillForgeCluster;
  appendTriggerRegistration(registration: TriggerRegistration): TriggerRegistration;
  createFeatureCheckpoint?(
    input: Parameters<typeof createFeatureCheckpoint>[0]
  ): ReturnType<typeof createFeatureCheckpoint>;
}

function inScope(
  item: { workspaceId: UUID; projectId?: UUID },
  input: { workspaceId: UUID; projectId?: UUID }
): boolean {
  return item.workspaceId === input.workspaceId && (item.projectId ?? null) === (input.projectId ?? null);
}

function safeFlywheelFailureReason(error: unknown): string {
  const raw = transientErrorMessage(error) || "Flywheel maintenance failed without a safe error message.";
  return redactDiagnosticsText(raw) || "Flywheel maintenance failed without a safe error message.";
}

function voidedFlywheelReceiptIds(
  receipts: ToolCallReceipt[],
  input: { workspaceId: UUID; projectId?: UUID }
): Set<UUID> {
  const scopeKey = receiptVoidScopeKey(input);
  return new Set(receipts.flatMap((receipt) =>
    receipt.status === "failed" &&
    receipt.metadata?.receiptVoidScopeKey === scopeKey &&
    typeof receipt.metadata?.voids === "string"
      ? [receipt.metadata.voids]
      : []
  ));
}

function scopeCovers(
  item: { workspaceId: UUID; projectId?: UUID },
  input: { workspaceId: UUID; projectId?: UUID }
): boolean {
  return item.workspaceId === input.workspaceId && (!item.projectId || item.projectId === input.projectId);
}

function isMaintenanceDisabled(dataset: HubDataset, input: ReconcileFlywheelInput): boolean {
  if (input.policy?.enabled === false) return true;
  return (dataset.harnessProfiles ?? []).some((profile) =>
    profile.enabled &&
    scopeCovers(profile, input) &&
    (profile.surface === "all" || profile.surface === input.surface) &&
    profile.rules.mode === "maintenance:off"
  );
}

function delegationStatusForTask(task: HubDataset["workflowTasks"][number]): DelegationRecord["status"] {
  return task.status;
}

function flywheelSettlement(cluster: SkillForgeCluster): Record<string, unknown> | undefined {
  const value = cluster.metadata?.flywheelSettlement;
  return value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

function clusterCandidateName(cluster: SkillForgeCluster): string | undefined {
  for (const value of [cluster.metadata?.candidateName, cluster.metadata?.candidateSlug]) {
    if (typeof value === "string" && value.trim()) return value.trim();
  }
  return undefined;
}

function clusterAuthoredLesson(cluster: SkillForgeCluster): string | undefined {
  const value = cluster.metadata?.authoredLesson;
  if (typeof value !== "string" || /[\r\n]/.test(value)) return undefined;
  const lesson = value.replace(/\s+/g, " ").trim();
  return lesson || undefined;
}

function triggerTargetResolves(dataset: HubDataset, trigger: TriggerRegistration): boolean {
  if (trigger.kind === "gardener-pass" && !trigger.targetToolName && !trigger.targetWorkflowId) return true;
  if (trigger.targetWorkflowId) return true;
  if (!trigger.targetToolName) return false;
  return dataset.tools.some((tool) =>
    tool.name === trigger.targetToolName &&
    tool.workspaceId === trigger.workspaceId &&
    (!tool.projectId || tool.projectId === trigger.projectId) &&
    tool.status !== "disabled"
  );
}

function pushCandidate(
  candidates: FlywheelReconciliationCandidate[],
  candidate: FlywheelReconciliationCandidate
): void {
  candidates.push(candidate);
}

export function planFlywheelReconciliation(
  dataset: HubDataset,
  input: ReconcileFlywheelInput
): FlywheelReconciliationPlan {
  const now = input.now ?? new Date().toISOString();
  const policy = input.policy ?? FLYWHEEL_MAINTENANCE_POLICY;
  if (isMaintenanceDisabled(dataset, { ...input, policy })) {
    return { generatedAt: now, disabled: true, candidates: [], counts: {} };
  }

  const nowMs = Date.parse(now);
  const candidates: FlywheelReconciliationCandidate[] = [];
  const scopedTasks = (dataset.workflowTasks ?? []).filter((task) => inScope(task, input));
  const tasksById = new Map(scopedTasks.map((task) => [task.id, task]));

  for (const delegation of dataset.delegationRecords ?? []) {
    if (!inScope(delegation, input)) continue;
    const task = tasksById.get(delegation.taskId);
    if (!task || !isTerminalWorkflowTaskStatus(task.status)) continue;
    if (delegation.status === delegationStatusForTask(task)) continue;
    pushCandidate(candidates, {
      kind: "delegation-drift",
      id: delegation.id,
      taskId: task.id,
      sourceUpdatedAt: `${delegation.updatedAt}:${task.updatedAt}`,
      reason: `Terminal task ${task.id} is ${task.status} while delegation is ${delegation.status}.`
    });
  }

  for (const message of dataset.delegationMessages ?? []) {
    if (!inScope(message, input) || message.status !== "pending") continue;
    if (
      message.kind === "question" &&
      message.proposedDefault !== undefined &&
      message.expiresAt !== undefined &&
      Date.parse(message.expiresAt) <= nowMs
    ) {
      pushCandidate(candidates, {
        kind: "question-expiry",
        id: message.id,
        taskId: message.taskId,
        sourceUpdatedAt: message.updatedAt,
        reason: `Question TTL elapsed at ${message.expiresAt}; settle to its stated default.`
      });
      continue;
    }
    const task = tasksById.get(message.taskId);
    if (message.kind === "guidance" && task && isTerminalWorkflowTaskStatus(task.status)) {
      pushCandidate(candidates, {
        kind: "guidance-expiry",
        id: message.id,
        taskId: message.taskId,
        sourceUpdatedAt: `${message.updatedAt}:${task.updatedAt}`,
        reason: `Guidance is pending after task ${task.id} became ${task.status}; expire without acknowledgment.`
      });
    }
  }

  for (const item of dataset.workflowLiveItems ?? []) {
    if (!inScope(item, input) || item.archivedAt || item.status === "archived") continue;
    if (Date.parse(item.expiresLiveAt) > nowMs) continue;
    pushCandidate(candidates, {
      kind: "live-item-archive",
      id: item.id,
      sourceUpdatedAt: item.updatedAt,
      reason: `Live projection expired at ${item.expiresLiveAt}.`
    });
  }

  const updateExpiryMs = policy.forgeUpdateSuggestionExpiryDays * 24 * 60 * 60 * 1_000;
  for (const cluster of dataset.skillForgeClusters ?? []) {
    if (!inScope(cluster, input) || flywheelSettlement(cluster)) continue;
    if (cluster.recommendedAction === "record-no-skill") {
      pushCandidate(candidates, {
        kind: "forge-no-skill-settlement",
        id: cluster.id,
        sourceUpdatedAt: cluster.updatedAt,
        reason: "The cluster already carries a record-no-skill outcome."
      });
      continue;
    }
    if (!clusterCandidateName(cluster)) {
      pushCandidate(candidates, {
        kind: "forge-anonymous-rejection",
        id: cluster.id,
        sourceUpdatedAt: cluster.updatedAt,
        reason: "Anonymous clusters have no semantic candidate body and are not promotable."
      });
      continue;
    }
    if (
      cluster.recommendedAction === "update-existing-skill" &&
      !clusterAuthoredLesson(cluster) &&
      nowMs - Date.parse(cluster.updatedAt) >= updateExpiryMs
    ) {
      pushCandidate(candidates, {
        kind: "forge-update-expiry",
        id: cluster.id,
        sourceUpdatedAt: cluster.updatedAt,
        reason: `Update suggestion exceeded ${policy.forgeUpdateSuggestionExpiryDays} days without an authored one-line lesson.`
      });
    }
  }

  const triggerDisableMs = policy.triggerOrphanDisableDays * 24 * 60 * 60 * 1_000;
  for (const trigger of dataset.triggerRegistrations ?? []) {
    if (!inScope(trigger, input) || trigger.status === "archived" || trigger.status === "paused") continue;
    const resolves = triggerTargetResolves(dataset, trigger);
    if (resolves && trigger.status === "orphaned") {
      pushCandidate(candidates, {
        kind: "trigger-orphan-restore",
        id: trigger.id,
        sourceUpdatedAt: trigger.updatedAt,
        reason: "The trigger target resolves again; restore the reversible orphan marker."
      });
      continue;
    }
    if (resolves) continue;
    if (trigger.status !== "orphaned" || !trigger.orphanedAt) {
      pushCandidate(candidates, {
        kind: "trigger-orphan-stamp",
        id: trigger.id,
        sourceUpdatedAt: trigger.updatedAt,
        reason: "The trigger target does not resolve; stamp the orphan clock."
      });
      continue;
    }
    if (nowMs - Date.parse(trigger.orphanedAt) >= triggerDisableMs) {
      pushCandidate(candidates, {
        kind: "trigger-orphan-disable",
        id: trigger.id,
        sourceUpdatedAt: trigger.updatedAt,
        reason: `The target has remained orphaned for at least ${policy.triggerOrphanDisableDays} days.`
      });
    }
  }

  candidates.sort((left, right) => left.kind.localeCompare(right.kind) || left.id.localeCompare(right.id));
  const counts: Partial<Record<FlywheelCandidateKind, number>> = {};
  for (const candidate of candidates) counts[candidate.kind] = (counts[candidate.kind] ?? 0) + 1;
  return { generatedAt: now, disabled: false, candidates, counts };
}

function actionReceipt(
  store: FlywheelMaintenanceStore,
  input: ReconcileFlywheelInput,
  candidate: FlywheelReconciliationCandidate,
  output: Record<string, unknown>,
  job: "J1" | "J3" | "J4"
): ToolCallReceipt {
  const scopeKey = receiptVoidScopeKey(input);
  const idempotencyBase = `flywheel:${scopeKey}:${candidate.kind}:${candidate.id}:${candidate.sourceUpdatedAt}`;
  const receipts = store.snapshot().receipts;
  const voidedReceiptIds = voidedFlywheelReceiptIds(receipts, input);
  const attempts = receipts.filter((receipt) =>
    receipt.toolName === FLYWHEEL_RECONCILIATION_TOOL &&
    (receipt.idempotencyKey === idempotencyBase || receipt.idempotencyKey?.startsWith(`${idempotencyBase}:retry:`))
  );
  const existing = [...attempts].reverse().find((receipt) =>
    receipt.status === "executed" && !voidedReceiptIds.has(receipt.id)
  );
  if (existing) return existing;
  const idempotencyKey = attempts.length === 0
    ? idempotencyBase
    : `${idempotencyBase}:retry:${attempts.length}`;
  return store.appendReceipt(createReceipt({
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    actorId: input.actorId,
    toolName: FLYWHEEL_RECONCILIATION_TOOL,
    riskLevel: "write",
    status: "executed",
    idempotencyKey,
    input: { kind: candidate.kind, resourceId: candidate.id, reason: candidate.reason },
    outputHash: sha256(output),
    safeSummary: {
      decision: candidate.reason,
      resultDigest: `${candidate.kind}:${candidate.id}`
    },
    metadata: {
      flywheelJob: job,
      flywheelAction: candidate.kind,
      flywheelAttempt: attempts.length + 1,
      receiptVoidScopeKey: scopeKey,
      resourceId: candidate.id,
      taskId: candidate.taskId
    }
  }));
}

function appendActionFailureReceipt(
  store: FlywheelMaintenanceStore,
  input: ReconcileFlywheelInput,
  candidate: FlywheelReconciliationCandidate,
  executedReceipt: ToolCallReceipt,
  error: unknown
): ToolCallReceipt {
  const failure = transientErrorMessage(error);
  return store.appendReceipt(createReceipt({
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    actorId: input.actorId,
    toolName: FLYWHEEL_RECONCILIATION_TOOL,
    riskLevel: "write",
    status: "failed",
    completedAt: new Date().toISOString(),
    input: { kind: candidate.kind, resourceId: candidate.id, reason: candidate.reason },
    safeSummary: {
      decision: "Flywheel resource append failed; the preceding executed receipt is void.",
      resultDigest: `${candidate.kind}:${candidate.id}:failed`
    },
    metadata: {
      ...(executedReceipt.metadata ?? {}),
      voids: executedReceipt.id,
      voidReason: "flywheel-resource-append-failed",
      failureDigest: sha256(failure)
    }
  }));
}

function applyReceiptedMutation(
  store: FlywheelMaintenanceStore,
  input: ReconcileFlywheelInput,
  candidate: FlywheelReconciliationCandidate,
  output: Record<string, unknown>,
  job: "J1" | "J3" | "J4",
  write: (receipt: ToolCallReceipt) => void,
  compensate: () => void
): ToolCallReceipt {
  const guard = store.beginReceiptVoidGuard?.();
  const receipt = actionReceipt(store, input, candidate, output, job);
  try {
    write(receipt);
  } catch (error) {
    let compensationError: unknown;
    try {
      // A synchronous store can mutate its projection and then throw. Re-appending the frozen
      // pre-mutation value makes that partial failure retryable and mirrors the deferred guard.
      compensate();
    } catch (caught) {
      compensationError = caught;
    }
    let voidError: unknown;
    try {
      appendActionFailureReceipt(store, input, candidate, receipt, error);
    } catch (caught) {
      voidError = caught;
    }
    if (compensationError || voidError) {
      const writeFailure = safeFlywheelFailureReason(error);
      const compensationFailure = compensationError
        ? `; projection compensation failed (${safeFlywheelFailureReason(compensationError)})`
        : "";
      const voidFailure = voidError
        ? `; executed receipt ${receipt.id} could not be voided (${safeFlywheelFailureReason(voidError)})`
        : "";
      throw new Error(
        `Flywheel resource append failed (${writeFailure})${compensationFailure}${voidFailure}.`,
        { cause: error }
      );
    }
    throw error;
  }
  // Supabase appenders enqueue their durable writes, so the synchronous try/catch above cannot
  // observe a later flush failure. Guard the receipt + resource batch and restore the prior
  // projection before the store appends its chained failed/void receipt.
  store.enqueueReceiptVoidOnFailure?.({
    receipt,
    guard,
    voidReason: `flywheel-${candidate.kind}-durable-write-failed`,
    compensate
  });
  return receipt;
}

function applyCandidate(
  store: FlywheelMaintenanceStore,
  input: ReconcileFlywheelInput,
  candidate: FlywheelReconciliationCandidate,
  now: string
): FlywheelSettledItem | FlywheelBlockedItem {
  const dataset = store.snapshot();
  if (candidate.kind === "question-expiry") {
    const swept = sweepExpiredDelegationQuestionsOnStore(store, {
      workspaceId: input.workspaceId,
      projectId: input.projectId,
      actorId: input.actorId,
      surface: input.surface,
      candidateIds: [candidate.id],
      now
    }).swept[0];
    const receiptId = swept?.receipt?.id ?? swept?.message.resolutionReceiptId;
    return receiptId
      ? { kind: candidate.kind, id: candidate.id, receiptId }
      : { kind: candidate.kind, id: candidate.id, reason: "Question changed before the point write could settle it." };
  }

  if (candidate.kind === "delegation-drift") {
    const delegation = dataset.delegationRecords.find((item) => item.id === candidate.id && inScope(item, input));
    const task = delegation ? dataset.workflowTasks.find((item) => item.id === delegation.taskId && inScope(item, input)) : undefined;
    if (!delegation || !task || !isTerminalWorkflowTaskStatus(task.status)) {
      return { kind: candidate.kind, id: candidate.id, reason: "Delegation or terminal task changed before settlement." };
    }
    const receipt = applyReceiptedMutation(
      store,
      input,
      candidate,
      { status: task.status },
      "J1",
      (receipt) => store.appendDelegationRecord({
        ...delegation,
        status: delegationStatusForTask(task),
        resultReceiptId: task.resultReceiptId,
        completedAt: task.completedAt ?? task.cancelledAt ?? task.updatedAt,
        updatedAt: now,
        metadata: {
          ...(delegation.metadata ?? {}),
          flywheelMaintenance: { action: candidate.kind, receiptId: receipt.id, settledAt: now }
        }
      }),
      () => { store.appendDelegationRecord(delegation); }
    );
    return { kind: candidate.kind, id: candidate.id, receiptId: receipt.id };
  }

  if (candidate.kind === "guidance-expiry") {
    const message = dataset.delegationMessages.find((item) => item.id === candidate.id && inScope(item, input));
    const task = message ? dataset.workflowTasks.find((item) => item.id === message.taskId && inScope(item, input)) : undefined;
    if (!message || message.kind !== "guidance" || message.status !== "pending" || !task || !isTerminalWorkflowTaskStatus(task.status)) {
      return { kind: candidate.kind, id: candidate.id, reason: "Guidance or terminal task changed before expiry." };
    }
    const receipt = applyReceiptedMutation(
      store,
      input,
      candidate,
      { status: "expired" },
      "J1",
      (receipt) => store.appendDelegationMessage({
        ...message,
        status: "expired",
        resolution: undefined,
        resolvedByActorId: input.actorId,
        resolvedSurface: input.surface,
        resolvedAt: now,
        resolutionReceiptId: receipt.id,
        updatedAt: now,
        metadata: {
          ...(message.metadata ?? {}),
          flywheelMaintenance: { action: candidate.kind, reason: "terminal-task", receiptId: receipt.id }
        }
      }),
      () => { store.appendDelegationMessage(message); }
    );
    return { kind: candidate.kind, id: candidate.id, receiptId: receipt.id };
  }

  if (candidate.kind === "live-item-archive") {
    const item = dataset.workflowLiveItems.find((entry) => entry.id === candidate.id && inScope(entry, input));
    if (!item || item.archivedAt || item.status === "archived" || Date.parse(item.expiresLiveAt) > Date.parse(now)) {
      return { kind: candidate.kind, id: candidate.id, reason: "Live item changed before archival." };
    }
    const receipt = applyReceiptedMutation(
      store,
      input,
      candidate,
      { status: "archived" },
      "J1",
      (receipt) => store.appendWorkflowLiveItem({
        ...item,
        status: "archived",
        archivedAt: now,
        updatedAt: now,
        safeSummary: { ...item.safeSummary, flywheelArchivedByReceiptId: receipt.id }
      }),
      () => { store.appendWorkflowLiveItem(item); }
    );
    return { kind: candidate.kind, id: candidate.id, receiptId: receipt.id };
  }

  if (
    candidate.kind === "forge-no-skill-settlement" ||
    candidate.kind === "forge-anonymous-rejection" ||
    candidate.kind === "forge-update-expiry"
  ) {
    const cluster = dataset.skillForgeClusters.find((item) => item.id === candidate.id && inScope(item, input));
    if (!cluster || flywheelSettlement(cluster)) {
      return { kind: candidate.kind, id: candidate.id, reason: "Forge cluster changed before settlement." };
    }
    const status = candidate.kind === "forge-no-skill-settlement"
      ? "settled"
      : candidate.kind === "forge-anonymous-rejection"
        ? "rejected"
        : "expired";
    const receipt = applyReceiptedMutation(
      store,
      input,
      candidate,
      { status },
      "J3",
      (receipt) => store.appendSkillForgeCluster({
        ...cluster,
        revision: (cluster.revision ?? 1) + 1,
        updatedAt: now,
        metadata: {
          ...(cluster.metadata ?? {}),
          flywheelSettlement: { status, reason: candidate.reason, receiptId: receipt.id, settledAt: now }
        }
      }),
      () => { store.appendSkillForgeCluster(cluster); }
    );
    return { kind: candidate.kind, id: candidate.id, receiptId: receipt.id };
  }

  const trigger = dataset.triggerRegistrations.find((item) => item.id === candidate.id && inScope(item, input));
  if (!trigger) return { kind: candidate.kind, id: candidate.id, reason: "Trigger changed before reconciliation." };
  const receipt = applyReceiptedMutation(
    store,
    input,
    candidate,
    { action: candidate.kind },
    "J4",
    (receipt) => {
      const metadata = {
        ...(trigger.metadata ?? {}),
        flywheelMaintenance: { action: candidate.kind, receiptId: receipt.id, settledAt: now }
      };
      if (candidate.kind === "trigger-orphan-restore") {
        const { orphanedAt: _orphanedAt, ...rest } = trigger;
        store.appendTriggerRegistration({ ...rest, status: "active", updatedAt: now, metadata });
      } else if (candidate.kind === "trigger-orphan-disable") {
        store.appendTriggerRegistration({ ...trigger, status: "paused", updatedAt: now, metadata });
      } else {
        store.appendTriggerRegistration({ ...trigger, status: "orphaned", orphanedAt: trigger.orphanedAt ?? now, updatedAt: now, metadata });
      }
    },
    () => { store.appendTriggerRegistration(trigger); }
  );
  return { kind: candidate.kind, id: candidate.id, receiptId: receipt.id };
}

function receiptAction(receipt: ToolCallReceipt): { kind: string; resourceId?: UUID } | undefined {
  const action = receipt.metadata?.flywheelAction;
  const resourceId = receipt.metadata?.resourceId;
  if (receipt.toolName === FLYWHEEL_RECONCILIATION_TOOL && typeof action === "string") {
    return { kind: action, ...(typeof resourceId === "string" ? { resourceId } : {}) };
  }
  if (receipt.metadata?.sweptBy === "janitor" && receipt.metadata?.resolution === "expired-with-default") {
    const messageId = receipt.metadata?.messageId;
    return { kind: "question-expiry", ...(typeof messageId === "string" ? { resourceId: messageId } : {}) };
  }
  return undefined;
}

interface ProjectedFlywheelSettlement {
  receiptId: UUID;
  kind: string;
  resourceId: UUID;
  settledAt: string;
}

function objectValue(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

function projectedFlywheelSettlements(
  dataset: HubDataset,
  input: { workspaceId: UUID; projectId?: UUID }
): ProjectedFlywheelSettlement[] {
  const projected: ProjectedFlywheelSettlement[] = [];
  const add = (
    resourceId: UUID,
    value: Record<string, unknown> | undefined,
    fallbackKind?: string,
    fallbackSettledAt?: string
  ) => {
    const receiptId = value?.receiptId;
    const kind = value?.action ?? fallbackKind;
    const settledAt = value?.settledAt ?? fallbackSettledAt;
    if (typeof receiptId === "string" && typeof kind === "string" && typeof settledAt === "string") {
      projected.push({ receiptId, kind, resourceId, settledAt });
    }
  };

  for (const cluster of dataset.skillForgeClusters ?? []) {
    if (!inScope(cluster, input)) continue;
    const settlement = objectValue(cluster.metadata?.flywheelSettlement);
    const status = settlement?.status;
    const kind = status === "settled"
      ? "forge-no-skill-settlement"
      : status === "rejected"
        ? "forge-anonymous-rejection"
        : status === "expired"
          ? "forge-update-expiry"
          : undefined;
    add(cluster.id, settlement, kind);
  }
  for (const delegation of dataset.delegationRecords ?? []) {
    if (inScope(delegation, input)) {
      add(delegation.id, objectValue(delegation.metadata?.flywheelMaintenance), "delegation-drift");
    }
  }
  for (const message of dataset.delegationMessages ?? []) {
    if (!inScope(message, input)) continue;
    add(message.id, objectValue(message.metadata?.flywheelMaintenance), message.kind === "guidance" ? "guidance-expiry" : undefined, message.resolvedAt);
    if (
      message.kind === "question" &&
      message.resolution === "expired-with-default" &&
      message.resolutionReceiptId &&
      message.resolvedAt
    ) {
      projected.push({
        receiptId: message.resolutionReceiptId,
        kind: "question-expiry",
        resourceId: message.id,
        settledAt: message.resolvedAt
      });
    }
  }
  for (const item of dataset.workflowLiveItems ?? []) {
    if (!inScope(item, input) || !item.archivedAt) continue;
    const receiptId = item.safeSummary.flywheelArchivedByReceiptId;
    if (typeof receiptId === "string") {
      projected.push({
        receiptId,
        kind: "live-item-archive",
        resourceId: item.id,
        settledAt: item.archivedAt
      });
    }
  }
  for (const trigger of dataset.triggerRegistrations ?? []) {
    if (inScope(trigger, input)) {
      add(trigger.id, objectValue(trigger.metadata?.flywheelMaintenance));
    }
  }
  return projected;
}

function oneLine(value: string): string {
  return value.replace(/\s+/g, " ").trim();
}

export function projectFlywheelWeeklyDigest(
  dataset: HubDataset,
  input: {
    workspaceId: UUID;
    projectId?: UUID;
    now?: string;
    policy?: FlywheelMaintenancePolicy;
    reconciliation?: Pick<FlywheelReconciliationResult, "found" | "blocked">;
  }
): FlywheelWeeklyDigest {
  const now = input.now ?? new Date().toISOString();
  const policy = input.policy ?? FLYWHEEL_MAINTENANCE_POLICY;
  const windowStart = new Date(Date.parse(now) - policy.digestWindowDays * 24 * 60 * 60 * 1_000).toISOString();
  const voidedReceiptIds = voidedFlywheelReceiptIds(dataset.receipts, input);
  const settlementByReceipt = new Map<UUID, FlywheelWeeklyDigest["autoSettled"][number]>();
  for (const item of projectedFlywheelSettlements(dataset, input)) {
    if (!voidedReceiptIds.has(item.receiptId) && item.settledAt >= windowStart && item.settledAt <= now) {
      settlementByReceipt.set(item.receiptId, {
        receiptId: item.receiptId,
        kind: item.kind,
        resourceId: item.resourceId
      });
    }
  }
  for (const receipt of dataset.receipts) {
    if (
      receipt.status !== "executed" ||
      voidedReceiptIds.has(receipt.id) ||
      !inScope(receipt, input) ||
      receipt.startedAt < windowStart ||
      receipt.startedAt > now
    ) continue;
    const action = receiptAction(receipt);
    if (!action) continue;
    settlementByReceipt.set(receipt.id, {
      receiptId: receipt.id,
      ...action,
      ...(settlementByReceipt.get(receipt.id) ?? {})
    });
  }
  const allAutoSettled = [...settlementByReceipt.values()]
    .sort((left, right) => left.receiptId.localeCompare(right.receiptId));
  const autoSettled = allAutoSettled.slice(0, policy.digestReceiptLimit);

  const evidenceRefused: FlywheelDigestRefusal[] = [];
  const openScratchpad = (dataset.scratchpadNotes ?? []).filter((note) =>
    inScope(note, input) &&
    (note.status === "open" || note.status === "triaged") &&
    !note.duplicateOfId
  ).length;
  if (openScratchpad > 0) evidenceRefused.push({
    kind: "scratchpad-resolution",
    count: openScratchpad,
    reason: "No landed-commit plus no-recurrence evidence was supplied; notes remain open."
  });

  const unsettledForge = (dataset.skillForgeClusters ?? []).filter((cluster) =>
    inScope(cluster, input) && !flywheelSettlement(cluster) && cluster.recommendedAction !== "record-no-skill"
  );
  const lessonBlocked = unsettledForge.filter((cluster) =>
    cluster.recommendedAction === "update-existing-skill" && !clusterAuthoredLesson(cluster)
  ).length;
  if (lessonBlocked > 0) evidenceRefused.push({
    kind: "forge-update-lesson",
    count: lessonBlocked,
    reason: "Update suggestions require an authored one-line lesson before any skill edit."
  });
  const promotionBlocked = unsettledForge.filter((cluster) =>
    Boolean(clusterCandidateName(cluster)) && !(cluster.recommendedAction === "update-existing-skill" && !clusterAuthoredLesson(cluster))
  ).length;
  if (promotionBlocked > 0) evidenceRefused.push({
    kind: "skill-promotion",
    count: promotionBlocked,
    reason: "Automatic promotion remains disabled until one manual promotion round validates the written gate."
  });

  const expiredWithoutDefault = (dataset.delegationMessages ?? []).filter((message) =>
    inScope(message, input) &&
    message.kind === "question" &&
    message.status === "pending" &&
    message.expiresAt !== undefined &&
    Date.parse(message.expiresAt) <= Date.parse(now) &&
    message.proposedDefault === undefined
  ).length;
  if (expiredWithoutDefault > 0) evidenceRefused.push({
    kind: "question-without-default",
    count: expiredWithoutDefault,
    reason: "Maintenance refuses to invent an answer for an expired question with no stated default."
  });

  const staleGoalCutoff = Date.parse(now) - policy.goalStaleDays * 24 * 60 * 60 * 1_000;
  const decisions: FlywheelDigestDecision[] = (dataset.goalProfiles ?? [])
    .filter((goal) => inScope(goal, input) && goal.status === "active" && Date.parse(goal.updatedAt) <= staleGoalCutoff)
    .sort((left, right) => left.updatedAt.localeCompare(right.updatedAt) || left.id.localeCompare(right.id))
    .slice(0, policy.digestDecisionLimit)
    .map((goal) => ({
      kind: "stale-goal",
      id: goal.id,
      title: oneLine(goal.name),
      reason: `No goal update for at least ${policy.goalStaleDays} days; closing remains a human decision.`
    }));

  const blocked = input.reconciliation?.blocked ?? [];
  const summary = {
    driftFound: input.reconciliation?.found ?? allAutoSettled.length,
    autoSettled: allAutoSettled.length,
    blocked: blocked.length,
    evidenceRefused: evidenceRefused.reduce((sum, item) => sum + item.count, 0),
    decisions: decisions.length
  };
  const markdown = [
    "# Flywheel weekly digest",
    "",
    `Generated ${now}. Window starts ${windowStart}.`,
    "",
    "## Summary",
    `- Drift found: ${summary.driftFound}`,
    `- Auto-settled: ${summary.autoSettled}`,
    `- Blocked: ${summary.blocked}`,
    `- Evidence gates refused: ${summary.evidenceRefused}`,
    `- Human decisions: ${summary.decisions}/${policy.digestDecisionLimit}`,
    "",
    "## Auto-settled",
    ...(autoSettled.length
      ? autoSettled.map((item) => `- ${item.kind}${item.resourceId ? ` ${item.resourceId}` : ""} — receipt ${item.receiptId}`)
      : ["- None."]),
    ...(allAutoSettled.length > autoSettled.length
      ? [`- ${allAutoSettled.length - autoSettled.length} additional receipts omitted by the compact digest cap.`]
      : []),
    "",
    "## Evidence gates refused",
    ...(evidenceRefused.length
      ? evidenceRefused.map((item) => `- ${item.kind}: ${item.count} — ${item.reason}`)
      : ["- None."]),
    "",
    "## Decisions",
    ...(decisions.length
      ? decisions.map((item) => `- ${item.title} (${item.id}) — ${item.reason}`)
      : ["- None."])
  ].join("\n");

  return { generatedAt: now, windowStart, summary, autoSettled, blocked, evidenceRefused, decisions, markdown };
}

export function reconcileFlywheelOnStore(
  store: FlywheelMaintenanceStore,
  input: ReconcileFlywheelInput
): FlywheelReconciliationResult {
  const now = input.now ?? new Date().toISOString();
  const policy = input.policy ?? FLYWHEEL_MAINTENANCE_POLICY;
  const plan = planFlywheelReconciliation(store.snapshot(), { ...input, now, policy });
  const base = {
    dryRun: input.apply !== true,
    disabled: plan.disabled,
    found: plan.candidates.length,
    candidates: plan.candidates
  };
  if (plan.disabled || input.apply !== true) {
    const resultWithoutDigest = { ...base, settled: 0, settledItems: [], blocked: [], receiptIds: [] };
    return {
      ...resultWithoutDigest,
      digest: projectFlywheelWeeklyDigest(store.snapshot(), {
        workspaceId: input.workspaceId,
        projectId: input.projectId,
        now,
        policy,
        reconciliation: resultWithoutDigest
      })
    };
  }

  let checkpoint: FlywheelReconciliationResult["checkpoint"];
  if (plan.candidates.length > policy.checkpointBatchThreshold) {
    if (!store.createFeatureCheckpoint) {
      const blocked: FlywheelBlockedItem[] = plan.candidates.map((candidate) => ({
        kind: candidate.kind,
        id: candidate.id,
        reason: "Batch exceeds the checkpoint threshold and this store cannot create a checkpoint."
      }));
      const resultWithoutDigest = { ...base, settled: 0, settledItems: [], blocked, receiptIds: [] };
      return {
        ...resultWithoutDigest,
        digest: projectFlywheelWeeklyDigest(store.snapshot(), {
          workspaceId: input.workspaceId,
          projectId: input.projectId,
          now,
          policy,
          reconciliation: resultWithoutDigest
        })
      };
    }
    try {
      const created = store.createFeatureCheckpoint({
        dataset: store.snapshot(),
        workspaceId: input.workspaceId,
        projectId: input.projectId,
        actorId: input.actorId,
        name: `Before flywheel reconciliation ${now}`,
        description: `Checkpoint before ${plan.candidates.length} mechanical maintenance writes.`
      });
      checkpoint = { id: created.checkpoint.id, receiptId: created.receipt.id };
    } catch (error) {
      const reason = `Checkpoint creation deferred the batch: ${safeFlywheelFailureReason(error)}`;
      const blocked: FlywheelBlockedItem[] = plan.candidates.map((candidate) => ({
        kind: candidate.kind,
        id: candidate.id,
        reason
      }));
      const resultWithoutDigest = { ...base, settled: 0, settledItems: [], blocked, receiptIds: [] };
      return {
        ...resultWithoutDigest,
        digest: projectFlywheelWeeklyDigest(store.snapshot(), {
          workspaceId: input.workspaceId,
          projectId: input.projectId,
          now,
          policy,
          reconciliation: resultWithoutDigest
        })
      };
    }
  }

  const settledItems: FlywheelSettledItem[] = [];
  const blocked: FlywheelBlockedItem[] = [];
  for (const candidate of plan.candidates) {
    try {
      const outcome = applyCandidate(store, { ...input, policy }, candidate, now);
      if ("receiptId" in outcome) settledItems.push(outcome);
      else blocked.push(outcome);
    } catch (error) {
      blocked.push({
        kind: candidate.kind,
        id: candidate.id,
        reason: safeFlywheelFailureReason(error)
      });
    }
  }

  const resultWithoutDigest = {
    ...base,
    settled: settledItems.length,
    settledItems,
    blocked,
    receiptIds: settledItems.map((item) => item.receiptId),
    ...(checkpoint ? { checkpoint } : {})
  };
  return {
    ...resultWithoutDigest,
    digest: projectFlywheelWeeklyDigest(store.snapshot(), {
      workspaceId: input.workspaceId,
      projectId: input.projectId,
      now,
      policy,
      reconciliation: resultWithoutDigest
    })
  };
}
