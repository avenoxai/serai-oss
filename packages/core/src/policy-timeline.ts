import { redactDiagnosticsRecord } from "./diagnostics-redaction.js";
import { isoInstantToEpochNanos } from "./iso-instant.js";
import type {
  AgentSurface,
  ApprovalRequest,
  HubDataset,
  PolicyDecisionEvent,
  PolicyTimeline,
  PolicyTimelineItem,
  PolicyTimelineSource,
  RunEventRecord,
  ToolCallReceipt,
  UUID,
  WarRoomEvent
} from "./types.js";

export interface PolicyTimelineInput {
  workspaceId: UUID;
  projectId?: UUID;
  runId?: UUID;
  sessionId?: UUID;
  actorId?: UUID;
  surface?: AgentSurface;
  limit?: number;
  now?: Date;
}

const sourceOrder: Record<PolicyTimelineSource, number> = {
  hook_event: 10,
  run_event: 20,
  policy_decision: 30,
  approval: 40,
  receipt: 50,
  harness_report: 60,
  war_room_event: 70
};

function inScope(record: { workspaceId: UUID; projectId?: UUID; scope?: string }, input: Pick<PolicyTimelineInput, "workspaceId" | "projectId">): boolean {
  if (record.workspaceId !== input.workspaceId) return false;
  if (!input.projectId) return true;
  if (record.scope === "global") return true;
  return record.projectId === input.projectId;
}

function runInScope(event: RunEventRecord, input: PolicyTimelineInput): boolean {
  if (!inScope(event, input)) return false;
  if (input.runId && event.runId !== input.runId) return false;
  if (input.sessionId && event.sessionId !== input.sessionId) return false;
  if (input.actorId && event.actorId !== input.actorId) return false;
  if (input.surface && event.surface !== input.surface) return false;
  return true;
}

function receiptInScope(receipt: ToolCallReceipt, input: PolicyTimelineInput, linkedReceiptIds: Set<UUID>): boolean {
  if (receipt.workspaceId !== input.workspaceId) return false;
  if (input.projectId && receipt.projectId && receipt.projectId !== input.projectId) return false;
  if (input.runId && !linkedReceiptIds.has(receipt.id)) return false;
  if (input.sessionId && receipt.sessionId !== input.sessionId) return false;
  if (input.actorId && receipt.actorId !== input.actorId) return false;
  return true;
}

function approvalInScope(approval: ApprovalRequest, input: PolicyTimelineInput, linkedApprovalIds: Set<UUID>): boolean {
  if (!inScope(approval, input)) return false;
  if (input.runId && approval.runId !== input.runId && !linkedApprovalIds.has(approval.id)) return false;
  if (input.sessionId && approval.sessionId !== input.sessionId) return false;
  if (input.actorId && approval.actorId !== input.actorId) return false;
  if (input.surface && approval.surface !== input.surface) return false;
  return true;
}

function policyInScope(policy: PolicyDecisionEvent, input: PolicyTimelineInput, linkedPolicyIds: Set<UUID>): boolean {
  if (!inScope(policy, input)) return false;
  if (input.runId && !linkedPolicyIds.has(policy.id)) return false;
  if (input.sessionId && policy.sessionId !== input.sessionId) return false;
  if (input.actorId && policy.actorId !== input.actorId) return false;
  return true;
}

function warRoomInScope(event: WarRoomEvent, input: PolicyTimelineInput, linkedReceiptIds: Set<UUID>, linkedApprovalIds: Set<UUID>): boolean {
  if (!inScope(event, input)) return false;
  if (input.runId && !event.receiptId && !event.approvalId) return false;
  if (input.runId && event.receiptId && !linkedReceiptIds.has(event.receiptId)) return false;
  if (input.runId && event.approvalId && !linkedApprovalIds.has(event.approvalId)) return false;
  if (input.sessionId && event.sessionId !== input.sessionId) return false;
  if (input.actorId && event.actorId !== input.actorId) return false;
  if (input.surface && event.surface !== input.surface) return false;
  return true;
}

function redactedPayload(value: Record<string, unknown>): Record<string, unknown> {
  return redactDiagnosticsRecord(value);
}

function receiptTitle(receipt: ToolCallReceipt): string {
  return `${receipt.toolName} receipt ${receipt.status}`;
}

function approvalTitle(approval: ApprovalRequest): string {
  if (approval.status === "pending") return `${approval.toolName} approval requested`;
  return `${approval.toolName} approval ${approval.status}`;
}

function harnessReportItems(events: WarRoomEvent[]): PolicyTimelineItem[] {
  return events
    .filter((event) => event.safePayload.schemaVersion === "harness-run-report.v1")
    .map((event) => ({
      id: event.id,
      source: "harness_report" as const,
      occurredAt: event.occurredAt,
      sequence: event.sequence,
      workspaceId: event.workspaceId,
      projectId: event.projectId,
      sessionId: event.sessionId,
      actorId: event.actorId,
      surface: event.surface,
      title: event.safeTitle,
      status: typeof event.safePayload.status === "string" ? event.safePayload.status : undefined,
      riskLevel: event.risk,
      receiptId: event.receiptId,
      approvalId: event.approvalId,
      warRoomEventId: event.id,
      safePayload: redactedPayload(event.safePayload)
    }));
}

export function buildPolicyTimeline(dataset: HubDataset, input: PolicyTimelineInput): PolicyTimeline {
  const limit = typeof input.limit === "number" && Number.isFinite(input.limit) ? input.limit : 200;
  const runEvents = (dataset.runEvents ?? []).filter((event) => runInScope(event, input));
  const linkedReceiptIds = new Set(runEvents.map((event) => event.receiptId).filter(Boolean) as UUID[]);
  const linkedApprovalIds = new Set(runEvents.map((event) => event.approvalId).filter(Boolean) as UUID[]);
  const linkedPolicyIds = new Set(runEvents.map((event) => event.policyDecisionEventId).filter(Boolean) as UUID[]);
  const linkedHookIds = new Set(runEvents.map((event) => event.hookEventId).filter(Boolean) as UUID[]);

  const approvals = (dataset.approvals ?? []).filter((approval) => approvalInScope(approval, input, linkedApprovalIds));
  for (const approval of approvals) {
    if (approval.requestReceiptId) linkedReceiptIds.add(approval.requestReceiptId);
    if (approval.decisionReceiptId) linkedReceiptIds.add(approval.decisionReceiptId);
    if (approval.policyDecisionEventId) linkedPolicyIds.add(approval.policyDecisionEventId);
  }

  const hooks = (dataset.hookEvents ?? []).filter((event) => {
    if (!inScope(event, input)) return false;
    if (input.runId && !linkedHookIds.has(event.id)) return false;
    if (input.sessionId && event.sessionId !== input.sessionId) return false;
    if (input.actorId && event.actorId !== input.actorId) return false;
    if (input.surface && event.surface !== input.surface) return false;
    return true;
  });
  const policies = (dataset.policyDecisionEvents ?? []).filter((policy) => policyInScope(policy, input, linkedPolicyIds));
  const receipts = (dataset.receipts ?? []).filter((receipt) => receiptInScope(receipt, input, linkedReceiptIds));
  const warRoomEvents = (dataset.warRoomEvents ?? []).filter((event) => warRoomInScope(event, input, linkedReceiptIds, linkedApprovalIds));

  const items: PolicyTimelineItem[] = [
    ...hooks.map((event) => ({
      id: event.id,
      source: "hook_event" as const,
      occurredAt: event.createdAt,
      workspaceId: event.workspaceId,
      projectId: event.projectId,
      sessionId: event.sessionId,
      actorId: event.actorId,
      surface: event.surface,
      title: `${event.eventName} hook ${event.decision}`,
      decision: event.decision,
      reason: event.reason,
      toolName: event.toolName,
      receiptId: event.receiptId,
      approvalId: event.approvalId,
      hookEventId: event.id,
      safePayload: redactedPayload({ payloadHash: event.payloadHash, metadata: event.metadata ?? {} })
    })),
    ...runEvents.map((event) => ({
      id: event.id,
      source: "run_event" as const,
      occurredAt: event.occurredAt,
      sequence: event.sequence,
      workspaceId: event.workspaceId,
      projectId: event.projectId,
      runId: event.runId,
      sessionId: event.sessionId,
      actorId: event.actorId,
      surface: event.surface,
      title: event.title ?? event.eventType,
      eventType: event.eventType,
      status: event.status,
      toolName: event.toolName,
      riskLevel: event.risk,
      receiptId: event.receiptId,
      approvalId: event.approvalId,
      policyDecisionEventId: event.policyDecisionEventId,
      hookEventId: event.hookEventId,
      warRoomEventId: event.warRoomEventId,
      contextSnapshotId: event.contextSnapshotId,
      safePayload: redactedPayload(event.safePayload)
    })),
    ...policies.map((event) => ({
      id: event.id,
      source: "policy_decision" as const,
      occurredAt: event.createdAt,
      workspaceId: event.workspaceId,
      projectId: event.projectId,
      sessionId: event.sessionId,
      actorId: event.actorId,
      title: `${event.actionFamily} policy ${event.decision}`,
      decision: event.decision,
      reason: event.matchedPolicyIds.join(", ") || "no matching policy ids",
      riskLevel: event.riskLevel,
      policyDecisionEventId: event.id,
      safePayload: redactedPayload({
        bundleKey: event.bundleKey,
        bundleVersion: event.bundleVersion,
        resourceKind: event.resourceKind,
        resourceId: event.resourceId,
        inputHash: event.inputHash,
        slicedPolicyIds: event.slicedPolicyIds,
        evaluationMs: event.evaluationMs,
        metadata: event.metadata ?? {}
      })
    })),
    ...approvals.map((approval) => ({
      id: approval.id,
      source: "approval" as const,
      occurredAt: approval.decidedAt ?? approval.requestedAt,
      workspaceId: approval.workspaceId,
      projectId: approval.projectId,
      runId: approval.runId,
      sessionId: approval.sessionId,
      actorId: approval.actorId,
      surface: approval.surface,
      title: approvalTitle(approval),
      status: approval.status,
      reason: approval.decisionReason ?? approval.reason,
      toolName: approval.toolName,
      riskLevel: approval.riskLevel,
      receiptId: approval.decisionReceiptId ?? approval.requestReceiptId,
      approvalId: approval.id,
      policyDecisionEventId: approval.policyDecisionEventId,
      safePayload: redactedPayload({
        details: approval.details,
        requestHash: approval.requestHash,
        inputHash: approval.inputHash,
        requestReceiptId: approval.requestReceiptId,
        decisionReceiptId: approval.decisionReceiptId,
        expiresAt: approval.expiresAt,
        metadata: approval.metadata ?? {}
      })
    })),
    ...receipts.map((receipt) => ({
      id: receipt.id,
      source: "receipt" as const,
      occurredAt: receipt.completedAt ?? receipt.startedAt,
      workspaceId: receipt.workspaceId,
      projectId: receipt.projectId,
      sessionId: receipt.sessionId,
      actorId: receipt.actorId,
      title: receiptTitle(receipt),
      status: receipt.status,
      toolName: receipt.toolName,
      riskLevel: receipt.riskLevel,
      receiptId: receipt.id,
      approvalId: receipt.approvalId,
      safePayload: redactedPayload({
        inputHash: receipt.inputHash,
        outputHash: receipt.outputHash,
        requestHash: receipt.requestHash,
        sequence: receipt.sequence,
        metadata: receipt.metadata ?? {}
      })
    })),
    ...harnessReportItems(warRoomEvents),
    ...warRoomEvents
      .filter((event) => event.safePayload.schemaVersion !== "harness-run-report.v1")
      .map((event) => ({
        id: event.id,
        source: "war_room_event" as const,
        occurredAt: event.occurredAt,
        sequence: event.sequence,
        workspaceId: event.workspaceId,
        projectId: event.projectId,
        sessionId: event.sessionId,
        actorId: event.actorId,
        surface: event.surface,
        title: event.safeTitle,
        riskLevel: event.risk,
        receiptId: event.receiptId,
        approvalId: event.approvalId,
        warRoomEventId: event.id,
        safePayload: redactedPayload(event.safePayload)
      }))
  ];

  const sorted = items.sort((left, right) => {
    const leftTime = isoInstantToEpochNanos(left.occurredAt);
    const rightTime = isoInstantToEpochNanos(right.occurredAt);
    // An unavailable timestamp is not epoch zero. Keep it outside valid chronology,
    // before dated rows so a newest-tail limit retains the genuinely newest items.
    if ((leftTime === null) !== (rightTime === null)) return leftTime === null ? -1 : 1;
    if (leftTime !== null && rightTime !== null && leftTime !== rightTime) return leftTime < rightTime ? -1 : 1;
    const source = sourceOrder[left.source] - sourceOrder[right.source];
    if (source !== 0) return source;
    const sequence = (left.sequence ?? 0) - (right.sequence ?? 0);
    if (sequence !== 0) return sequence;
    return left.id < right.id ? -1 : left.id > right.id ? 1 : 0;
  });
  const truncated = sorted.length > limit;
  const limited = truncated ? sorted.slice(sorted.length - limit) : sorted;
  const counts = Object.fromEntries(
    (Object.keys(sourceOrder) as PolicyTimelineSource[]).map((source) => [source, 0])
  ) as Record<PolicyTimelineSource, number>;
  for (const item of sorted) counts[item.source] += 1;

  return {
    generatedAt: (input.now ?? new Date()).toISOString(),
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    runId: input.runId,
    sessionId: input.sessionId,
    actorId: input.actorId,
    surface: input.surface,
    items: limited,
    counts,
    truncated
  };
}
