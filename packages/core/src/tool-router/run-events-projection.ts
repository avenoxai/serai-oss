import type { AppendRunEventInput } from "../run-events.js";
import type { RunEventStatus, ToolInspectionTrace, WorkflowLiveStatus } from "../types.js";
import { emitWarRoomEventOnStore } from "../war-room.js";
import type {
  EnrichedToolInvocationResult,
  ToolInvocationDecision,
  ToolInvocationInput
} from "./types.js";

export function recordInspectionRunEvent(input: ToolInvocationInput, inspection: ToolInspectionTrace): void {
  const status =
    inspection.summary.recommendedAction === "block"
      ? "blocked"
      : inspection.summary.recommendedAction === "needs_approval"
        ? "waiting_approval"
        : "running";
  recordInvocationRunEvent(input, {
    eventType: "ToolInspectionCompleted",
    status,
    title: `${inspection.toolName} inspected`,
    toolName: inspection.toolName,
    safePayload: {
      toolName: inspection.toolName,
      inputHash: inspection.inputHash,
      summary: inspection.summary,
      results: inspection.results.map((item) => ({
        inspector: item.inspector,
        severity: item.severity,
        confidence: item.confidence,
        reason: item.reason,
        redactedEvidence: item.redactedEvidence,
        signal: item.signal,
        remediationHint: item.remediationHint // P5.R10b: static advisory hint
      }))
    },
    idempotencyKey: input.idempotencyKey ? `${input.idempotencyKey}:ToolInspectionCompleted` : undefined
  });
}

/**
 * The war room's live item is the "what is happening right now" row, so its status must be the
 * truth about the call — the UI renders `blocked` as a stopped item that wants a human
 * (apps/web/app/app/activity/war-room-live.tsx statusTone). A `host_execution_ticket` is the
 * SUCCESS path: an already-approved host command handed to the host runner and awaiting its
 * internal pre-spawn claim (tool-router/orchestrator.ts issues it after approval), so it is still
 * `running`, not blocked. Its log LEVEL stays `info` by orchestrator ruling — the level table
 * classifies on `decision`, which this function does not touch (see war-room.test.ts).
 *
 * The switch is exhaustive on purpose: a sixth ToolInvocationDecision becomes a compile error
 * here instead of silently inheriting a wrong status from a trailing `else`.
 */
export function liveItemStatusForDecision(decision: ToolInvocationDecision): WorkflowLiveStatus {
  switch (decision) {
    case "executed":
      return "succeeded";
    case "needs_approval":
      return "waiting_approval";
    case "failed":
      return "failed";
    case "host_execution_ticket":
      return "running";
    case "blocked":
      return "blocked";
  }
}

// Project a governed tool invocation onto the war room as a tool_call_started event
// plus a terminal event. Best-effort and project-scoped (war_room rows require a
// project): a realtime-projection failure must never fail the governed call, and the
// safe payload carries only the tool name / decision / backend - never raw input.
export function projectToolCallToWarRoom(input: ToolInvocationInput, result: EnrichedToolInvocationResult): void {
  if (!input.projectId) return;
  try {
    const title = `${input.surface} → ${input.toolName}`;
    const toolInvocationAttemptId =
      typeof result.receipt.metadata?.toolInvocationAttemptId === "string"
        ? result.receipt.metadata.toolInvocationAttemptId
        : undefined;
    const started = emitWarRoomEventOnStore(input.store, {
      workspaceId: input.workspaceId,
      projectId: input.projectId,
      actorId: input.actorId,
      sessionId: input.sessionId,
      surface: input.surface,
      eventType: "tool_call_started",
      title,
      safePayload: { toolName: input.toolName, risk: result.receipt.riskLevel },
      risk: result.receipt.riskLevel,
      liveItem: { kind: "tool_call", status: "running", toolInvocationAttemptId }
    });
    const status = liveItemStatusForDecision(result.decision);
    const backend = typeof result.receipt.metadata?.executorBackend === "string" ? result.receipt.metadata.executorBackend : undefined;
    emitWarRoomEventOnStore(input.store, {
      workspaceId: input.workspaceId,
      projectId: input.projectId,
      actorId: input.actorId,
      sessionId: input.sessionId,
      surface: input.surface,
      eventType: result.decision === "needs_approval" ? "approval_requested" : "tool_call_finished",
      title,
      safePayload: {
        toolName: input.toolName,
        decision: result.decision,
        ...(backend ? { executorBackend: backend } : {}),
        ...(typeof result.receipt.metadata?.executorOutcome === "string" ? { executorOutcome: result.receipt.metadata.executorOutcome } : {})
      },
      risk: result.receipt.riskLevel,
      receiptId: result.receipt.id,
      approvalId: result.approval?.id ?? result.receipt.approvalId,
      liveItem: { id: started.liveItem?.id, kind: "tool_call", status, toolInvocationAttemptId }
    });
  } catch {
    // War room is a best-effort projection; never fail a governed tool call on it.
  }
}

/**
 * Run-history's badge for a governed call, and — through `recordRunEventOnStore` — the status the
 * whole RUN takes when a `ToolResult` event says `blocked`.
 *
 * JEVFIX-FU7: this used to name three decisions and sweep everything else into `blocked`, so a
 * `host_execution_ticket` (an already-approved host command handed to the host runner, awaiting
 * its pre-spawn claim) was reported as a stopped call that wants a human — rendered with the
 * destructive tone by `apps/web/app/app/activity/run-history.tsx` — and it also flipped its run to
 * `blocked` while that run was proceeding normally. The ticket is in flight, so it is `running`,
 * matching the live-item mapping its sibling `liveItemStatusForDecision` already applies.
 *
 * Exhaustive switch, not a fallthrough: a sixth `ToolInvocationDecision` is a compile error here
 * instead of silently inheriting the loudest status in the set.
 */
export function runEventStatusForDecision(decision: ToolInvocationDecision): RunEventStatus {
  switch (decision) {
    case "executed":
      return "succeeded";
    case "needs_approval":
      return "waiting_approval";
    case "failed":
      return "failed";
    case "host_execution_ticket":
      return "running";
    case "blocked":
      return "blocked";
  }
}

export function recordInvocationRunEvent(
  input: ToolInvocationInput,
  event: Omit<AppendRunEventInput, "workspaceId" | "projectId" | "runId" | "actorId" | "surface" | "sessionId">
): void {
  if (!input.runId) return;
  input.store.recordRunEvent({
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    runId: input.runId,
    actorId: input.actorId,
    surface: input.surface,
    sessionId: input.sessionId,
    ...event
  });
}

export function recordInvocationResultRunEvents(input: ToolInvocationInput, result: EnrichedToolInvocationResult): void {
  if (!input.runId) return;
  const status = runEventStatusForDecision(result.decision);
  const executorBackend = typeof result.receipt.metadata?.executorBackend === "string" ? result.receipt.metadata.executorBackend : undefined;
  const executorOutcome = typeof result.receipt.metadata?.executorOutcome === "string" ? result.receipt.metadata.executorOutcome : undefined;
  const durationMs = typeof result.receipt.metadata?.executorDurationMs === "number" ? result.receipt.metadata.executorDurationMs : undefined;
  // Tier-2 grounding rail: surface the receipt's agent-confirmed entity refs on the result event.
  const entityRefs = Array.isArray(result.receipt.metadata?.entityRefs) ? result.receipt.metadata.entityRefs : undefined;
  const approvalId = result.approval?.id ?? result.receipt.approvalId;
  if (result.decision === "needs_approval") {
    const approvalReceiptId = result.approvalReceipt?.id ?? result.receipt.id;
    recordInvocationRunEvent(input, {
      eventType: "ApprovalRequired",
      status: "waiting_approval",
      title: `${input.toolName} needs approval`,
      toolName: input.toolName,
      risk: result.receipt.riskLevel,
      approvalId,
      receiptId: approvalReceiptId,
      safePayload: {
        toolName: input.toolName,
        reason: result.reason,
        inputHash: result.inputHash,
        inspection: {
          summary: result.inspection.summary,
          reasons: result.inspection.results.map((item) => ({
            inspector: item.inspector,
            severity: item.severity,
            reason: item.reason,
            signal: item.signal,
            remediationHint: item.remediationHint // P5.R10b: static advisory hint
          }))
        }
      },
      idempotencyKey: `${approvalReceiptId}:ApprovalRequired`
    });
  }
  recordInvocationRunEvent(input, {
    eventType: "ReceiptWritten",
    status,
    title: `${input.toolName} receipt written`,
    toolName: input.toolName,
    risk: result.receipt.riskLevel,
    receiptId: result.receipt.id,
    approvalId,
    safePayload: {
      toolName: input.toolName,
      receiptStatus: result.receipt.status,
      receiptHash: result.receipt.receiptHash,
      inputHash: result.inputHash,
      ...(executorBackend ? { executorBackend } : {}),
      ...(executorOutcome ? { executorOutcome } : {}),
      ...(durationMs !== undefined ? { durationMs } : {})
    },
    idempotencyKey: `${result.receipt.id}:ReceiptWritten`
  });
  recordInvocationRunEvent(input, {
    eventType: "ToolResult",
    status,
    title: `${input.toolName} ${result.decision}`,
    toolName: input.toolName,
    risk: result.receipt.riskLevel,
    receiptId: result.receipt.id,
    approvalId,
    safePayload: {
      toolName: input.toolName,
      decision: result.decision,
      reason: result.reason,
      inputHash: result.inputHash,
      ...(executorBackend ? { executorBackend } : {}),
      ...(executorOutcome ? { executorOutcome } : {}),
      ...(durationMs !== undefined ? { durationMs } : {}),
      ...(entityRefs ? { entityRefs } : {})
    },
    idempotencyKey: `${result.receipt.id}:ToolResult`
  });
}
