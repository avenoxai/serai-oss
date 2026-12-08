import type { RunEventKind } from "@serai/core";

// Human labels for the run-event timeline (Activity → history). PascalCase enum
// values read like compiler output; the table is the operator's reconstruction
// surface, so each kind gets a short sentence-case label. Unknown kinds (newer
// server than client, or vice versa) fall back to the raw string — never blank.
const RUN_EVENT_LABELS: Record<RunEventKind, string> = {
  RunStarted: "Run started",
  ContextCompiled: "Context compiled",
  ToolRequested: "Tool requested",
  ToolInspectionCompleted: "Tool inspection completed",
  RecipeLoaded: "Recipe loaded",
  RecipeRunStarted: "Recipe run started",
  DelegationStarted: "Delegation started",
  DelegationResult: "Delegation result",
  CheckpointWritten: "Checkpoint written",
  CompactionArtifactWritten: "Compaction artifact written",
  ApprovalRequired: "Approval required",
  ApprovalDecided: "Approval decided",
  ReceiptWritten: "Receipt written",
  ToolResult: "Tool result",
  RunFinished: "Run finished",
  RunFailed: "Run failed",
  RunCancelled: "Run cancelled",
  BatchDelegationStarted: "Batch delegation started",
  FanoutJoined: "Fan-out joined",
  TriggerFired: "Trigger fired",
  RunLivenessEscalated: "Run liveness escalated",
  DelegationQuestionAsked: "Delegate asked a question",
  DelegationQuestionAnswered: "Question answered",
  DelegationGuidanceIssued: "Guidance issued",
  DelegationGuidanceAcknowledged: "Guidance acknowledged",
  DelegationProgressNoted: "Progress noted"
};

export function runEventLabel(eventType: string, safePayload?: Record<string, unknown>): string {
  if (eventType === "FanoutJoined") {
    if (typeof safePayload?.winnerTaskId === "string") return "Fan-out winner selected";
    if (Array.isArray(safePayload?.winnerTaskIds) && safePayload.winnerTaskIds.length > 0) {
      return "Fan-out quorum selected";
    }
    if (safePayload?.settlementStatus === "failed") return "Fan-out join failed";
  }
  return RUN_EVENT_LABELS[eventType as RunEventKind] ?? eventType;
}

// The kinds that represent *attention* on the timeline (a blocked delegate or a
// gated tool) versus plain progress. Used for row emphasis in history views.
export function runEventNeedsAttention(eventType: string): boolean {
  return eventType === "DelegationQuestionAsked" || eventType === "ApprovalRequired";
}
