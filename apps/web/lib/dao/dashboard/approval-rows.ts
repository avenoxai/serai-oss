// Row projection for the approvals dashboard: the row and payload types, the inspection-trace
// reader, the verified bound-input display metadata, and the runtime-record row builder. The
// queries, paging and the exported getter live in ./approvals.
import {
  boundInputDisplay,
  sha256,
  verifiedBoundInput,
  gateApprovalLifetimeMarker,
  type ApprovalRequest,
  type GateApprovalLifetimeMarker,
  type ToolCallReceipt
} from "@serai/core";
import { ageMin } from "./scope";

export type ApprovalDashboardRow = {
  id: string;
  workspaceId: string;
  projectId?: string;
  actorId: string;
  toolName: string;
  agentDisplayName: string;
  riskLevel: "read" | "write" | "external" | "destructive";
  status: string;
  surface?: string;
  sessionId?: string;
  runId?: string;
  reason: string;
  details?: string;
  requestHash?: string;
  inputHash?: string;
  metadata?: Record<string, unknown>;
  /** Validated gate marker only: tells the detail view whether `expiresAt` is a wait deadline or a grant's upper bound. */
  lifetime?: GateApprovalLifetimeMarker;
  policyDecisionEventId?: string;
  policyReason?: string;
  expiresAt?: string;
  requestedAt: string;
  decidedBy?: string;
  decidedAt?: string;
  decisionReason?: string;
  requestReceiptId?: string;
  decisionReceiptId?: string;
  consumedReceiptId?: string;
  inspectionSummary?: { recommendedAction: string; maxSeverity: string; resultCount: number };
  inspectionReasons: Array<{ inspector: string; severity: string; signal: string; reason: string; redactedEvidence: string[] }>;
  requestedMinAgo: number;
};

export type ApprovalDashboard = {
  source: "demo" | "supabase";
  viewerCanDecide: boolean;
  /** Backward-compatible pending-first union of the two queue sections. */
  approvals: ApprovalDashboardRow[];
  /** Fully paged operational queue. Optional so older cached/test payloads remain valid. */
  pendingApprovals?: ApprovalDashboardRow[];
  /** Newest terminal records only. Optional so older cached/test payloads remain valid. */
  historyApprovals?: ApprovalDashboardRow[];
  historyLimit?: number;
};

export function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function stringArray(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];
}

export function inspectionFromMetadata(metadata: unknown): Pick<ApprovalDashboard["approvals"][number], "inspectionSummary" | "inspectionReasons"> {
  const trace = isRecord(metadata) && isRecord(metadata.inspectionTrace) ? metadata.inspectionTrace : undefined;
  const summary = trace && isRecord(trace.summary) ? trace.summary : undefined;
  const rawResults = trace && Array.isArray(trace.results)
    ? trace.results
    : isRecord(metadata) && Array.isArray(metadata.inspectionResults)
      ? metadata.inspectionResults
      : [];
  const inspectionReasons = rawResults
    .filter(isRecord)
    .map((item) => ({
      inspector: typeof item.inspector === "string" ? item.inspector : "unknown",
      severity: typeof item.severity === "string" ? item.severity : "info",
      signal: typeof item.signal === "string" ? item.signal : "allow",
      confidence: typeof item.confidence === "number" && Number.isFinite(item.confidence)
        ? item.confidence
        : undefined,
      reason: typeof item.reason === "string" ? item.reason : "No reason recorded.",
      redactedEvidence: stringArray(item.redactedEvidence),
      remediationHint: typeof item.remediationHint === "string" ? item.remediationHint : undefined
    }));
  return {
    inspectionSummary: summary
      ? {
          recommendedAction: typeof summary.recommendedAction === "string" ? summary.recommendedAction : "allow",
          maxSeverity: typeof summary.maxSeverity === "string" ? summary.maxSeverity : "info",
          resultCount: typeof summary.resultCount === "number" ? summary.resultCount : inspectionReasons.length
        }
      : undefined,
    inspectionReasons
  };
}

export function boundApprovalDisplayMetadata(approval: Pick<ApprovalRequest, "toolName" | "inputHash" | "metadata">): Record<string, unknown> | undefined {
  const boundInput = verifiedBoundInput(approval, sha256);
  const redacted = boundInputDisplay(approval.toolName, boundInput);
  if (!boundInput || !redacted || Object.entries(boundInput).some(([key, value]) => redacted[key] !== value)) return undefined;
  return { boundInput, boundInputHashMatches: true };
}

export function approvalRow(approval: ApprovalRequest, actorDisplayName: string, requestReceipt?: ToolCallReceipt): ApprovalDashboard["approvals"][number] {
  const inspection = inspectionFromMetadata(approval.metadata ?? requestReceipt?.metadata);
  return {
    id: approval.id,
    workspaceId: approval.workspaceId,
    projectId: approval.projectId,
    actorId: approval.actorId,
    toolName: approval.toolName,
    agentDisplayName: actorDisplayName,
    riskLevel: approval.riskLevel,
    status: approval.status,
    surface: approval.surface,
    sessionId: approval.sessionId,
    runId: approval.runId,
    reason: approval.reason,
    details: approval.details,
    requestHash: approval.requestHash,
    inputHash: approval.inputHash ?? requestReceipt?.inputHash,
    metadata: boundApprovalDisplayMetadata(approval),
    lifetime: gateApprovalLifetimeMarker(approval),
    policyDecisionEventId: approval.policyDecisionEventId,
    policyReason: approval.policyDecisionEventId ? "Cedar policy decision recorded before the approval gate." : undefined,
    expiresAt: approval.expiresAt,
    requestedAt: approval.requestedAt,
    decidedBy: approval.decidedBy,
    decidedAt: approval.decidedAt,
    decisionReason: approval.decisionReason,
    requestReceiptId: approval.requestReceiptId,
    decisionReceiptId: approval.decisionReceiptId,
    consumedReceiptId: approval.consumedReceiptId,
    ...inspection,
    requestedMinAgo: ageMin(approval.requestedAt)
  };
}
