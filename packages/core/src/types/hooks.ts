import type { AgentSurface, RiskLevel, UUID } from "./enums.js";


/**
 * Lifecycle events the hub can represent across surfaces (dogfood-recon R6).
 * Claude Code fires the first six; Codex — and Claude Code's own `Agent`
 * subagent tool — additionally fire PermissionRequest, PostCompact,
 * SubagentStart, and SubagentStop. Both hosts' vocabularies are strictly wider
 * than this tuple (Claude Code also fires SessionEnd, Notification, Setup and
 * others; Codex fires SessionEnd), so absence here means "not represented as a
 * hub event", never "the host cannot fire it" — Codex's SessionEnd closeout is
 * recorded under `Stop` and distinguished by `genuineSessionEnd`. Adding a
 * member is not free: `hook_event_name` is a Postgres enum and needs a forward
 * migration plus a schema-contract update. Serai also records hub-owned document
 * lifecycle events in the same audit stream when documents are created or
 * changed. The hub models the *union of representable* events so anything
 * happening inside a subagent, post-compact, or hub document mutation is not
 * invisible to the audit chain. Which events are subscribed by default is a
 * separate concern (see `defaultHookEvents`) — we unify invariants, not
 * lifecycle.
 *
 * This is the single source of truth: the `HookEventName` type, the MCP
 * `hookEventSchema` zod enum, and the Supabase `hook_event_name` enum all derive
 * from / are contract-tested against this tuple.
 */
export const HOOK_EVENT_NAMES = [
  "SessionStart",
  "UserPromptSubmit",
  "PreToolUse",
  "PostToolUse",
  "Stop",
  "PreCompact",
  "PostCompact",
  "PermissionRequest",
  "SubagentStart",
  "SubagentStop",
  "DocumentCreated",
  "DocumentChanged"
] as const;
export type HookEventName = (typeof HOOK_EVENT_NAMES)[number];
export type HookDecision = "allow" | "block" | "needs_approval" | "record";
export type RunStatus = "running" | "waiting_approval" | "blocked" | "succeeded" | "failed" | "cancelled";
export type RunEventStatus = "running" | "waiting_approval" | "blocked" | "succeeded" | "failed" | "cancelled";
export type RunEventKind =
  | "RunStarted"
  | "ContextCompiled"
  | "ToolRequested"
  | "ToolInspectionCompleted"
  | "RecipeLoaded"
  | "RecipeRunStarted"
  | "DelegationStarted"
  | "DelegationResult"
  | "CheckpointWritten"
  | "CompactionArtifactWritten"
  | "ApprovalRequired"
  | "ApprovalDecided"
  | "ReceiptWritten"
  | "ToolResult"
  | "RunFinished"
  | "RunFailed"
  | "RunCancelled"
  | "BatchDelegationStarted"
  | "FanoutJoined"
  | "TriggerFired"
  | "RunLivenessEscalated"
  | "DelegationQuestionAsked"
  | "DelegationQuestionAnswered"
  | "DelegationGuidanceIssued"
  | "DelegationGuidanceAcknowledged"
  | "DelegationProgressNoted";
export type HarnessRunStatus = "succeeded" | "failed" | "blocked" | "cancelled";
export type HarnessRunCheckStatus = "passed" | "failed" | "skipped";
export interface HarnessRunCheck {
  command: string;
  status: HarnessRunCheckStatus;
  durationMs?: number;
  summary?: string;
}
export interface HarnessRunReport {
  schemaVersion: "harness-run-report.v1";
  workspaceId: UUID;
  projectId?: UUID;
  actorId: UUID;
  surface: AgentSurface;
  sessionId?: UUID;
  task?: string;
  status: HarnessRunStatus;
  summary: string;
  receiptIds: UUID[];
  changedFiles: string[];
  checks: HarnessRunCheck[];
  warnings: string[];
  nextActions: string[];
  safeOutput: Record<string, unknown>;
  createdAt: string;
}
export type DiagnosticsRedactionPolicy = "support_safe";
export type DiagnosticsSectionStatus = "available" | "unavailable";
export interface DiagnosticsSection<T = unknown> {
  status: DiagnosticsSectionStatus;
  reason?: string;
  data?: T;
  count?: number;
  truncated?: boolean;
}
export type PolicyTimelineSource =
  | "hook_event"
  | "run_event"
  | "policy_decision"
  | "approval"
  | "receipt"
  | "harness_report"
  | "war_room_event";
export interface PolicyTimelineItem {
  id: UUID;
  source: PolicyTimelineSource;
  occurredAt: string;
  sequence?: number;
  workspaceId: UUID;
  projectId?: UUID;
  runId?: UUID;
  sessionId?: UUID;
  actorId?: UUID;
  surface?: AgentSurface;
  title: string;
  eventType?: RunEventKind;
  status?: string;
  decision?: string;
  reason?: string;
  toolName?: string;
  riskLevel?: RiskLevel;
  receiptId?: UUID;
  approvalId?: UUID;
  policyDecisionEventId?: UUID;
  hookEventId?: UUID;
  warRoomEventId?: UUID;
  contextSnapshotId?: UUID;
  safePayload: Record<string, unknown>;
}
export interface PolicyTimeline {
  generatedAt: string;
  workspaceId: UUID;
  projectId?: UUID;
  runId?: UUID;
  sessionId?: UUID;
  actorId?: UUID;
  surface?: AgentSurface;
  items: PolicyTimelineItem[];
  counts: Record<PolicyTimelineSource, number>;
  truncated: boolean;
}
export interface DiagnosticsBundle {
  id: UUID;
  workspaceId: UUID;
  projectId?: UUID;
  runId?: UUID;
  createdAt: string;
  createdBy: UUID;
  redactionPolicy: DiagnosticsRedactionPolicy;
  sections: {
    doctor: DiagnosticsSection;
    versions: DiagnosticsSection;
    contextFrameHashes: DiagnosticsSection;
    agentWiring: DiagnosticsSection;
    connectorReadiness: DiagnosticsSection;
    policyDecisions: DiagnosticsSection;
    approvals: DiagnosticsSection;
    receipts: DiagnosticsSection;
    recoveryAdvice: DiagnosticsSection;
    hookEvents: DiagnosticsSection;
    runEvents: DiagnosticsSection;
    policyTimeline: DiagnosticsSection<PolicyTimeline>;
    harnessReports: DiagnosticsSection;
    configRedacted: DiagnosticsSection;
  };
  receiptId: UUID;
}
