import { authenticateMcpRequest } from "../auth.js";
import { resolveWorkspaceTuning, type AgentSurface } from "@serai/core";
import { z } from "zod";
import {
  agentSurfaceSchema,
  authInputSchema,
  gatedRiskSchema,
  governedInvocationInputSchema,
  invokeGovernedMcpTool,
  jsonResponse,
  receiptStatusSchema,
  registerTool,
  riskSchema,
} from "../server-context.js";

/** approvals domain tools — registerTool() calls extracted verbatim from the pre-split index.ts. */
export function registerApprovalsTools(): void {


registerTool(
  "hub_request_approval",
  "Create an approval request for a gated action.",
  {
    workspaceId: z.string().optional(),
    projectId: z.string().optional(),
    actorId: z.string().optional(),
    surface: agentSurfaceSchema.default("mcp"),
    sessionId: z.string().optional(),
    runId: z.string().optional(),
    toolName: z.string(),
    reason: z.string(),
    riskLevel: gatedRiskSchema,
    toolInput: z.unknown().optional(),
    idempotencyKey: z.string().optional(),
    ttlMinutes: z.number().int().positive().optional(),
    ...authInputSchema
  },
  async (input, handlerContext) => {
    const auth = authenticateMcpRequest(input);
    if (!auth.actorId) throw new Error("actorId is required for approval requests.");
    const plan = handlerContext.store.requestApproval({
      workspaceId: auth.workspaceId,
      projectId: input.projectId,
      actorId: auth.actorId,
      surface: input.surface as AgentSurface,
      sessionId: input.sessionId,
      runId: input.runId,
      toolName: input.toolName,
      reason: input.reason,
      riskLevel: input.riskLevel,
      idempotencyKey: input.idempotencyKey,
      ttlMinutes: input.ttlMinutes,
      input: input.toolInput
    });

    return jsonResponse(plan);
  }
);


registerTool(
  "hub_list_pending_approvals",
  "P4.R5 async-approval poll: list approvals waiting on a human so a parent agent can park the gated branch and keep working. Read-only and scoped; defaults to status pending. There is no decide path here, the human web or CLI surface owns the verdict.",
  {
    workspaceId: z.string().optional(),
    projectId: z.string().optional(),
    actorId: z.string().optional(),
    sessionId: z.string().optional(),
    runId: z.string().optional(),
    status: z.array(z.enum(["pending", "approved", "rejected", "expired"])).optional(),
    limit: z.number().int().positive().optional(),
    // Optional injected wall-clock; when supplied, a still-pending approval past its
    // expiresAt is reported as expired instead of surfacing under the pending filter.
    now: z.string().optional(),
    ...authInputSchema
  },
  async (input, handlerContext) => {
    const auth = authenticateMcpRequest(input);
    const tuning = await resolveWorkspaceTuning(handlerContext.store, auth.workspaceId);
    const result = handlerContext.store.listPendingApprovals({
      workspaceId: auth.workspaceId,
      projectId: input.projectId,
      actorId: auth.actorId,
      sessionId: input.sessionId,
      runId: input.runId,
      status: input.status,
      limit: input.limit,
      tuning,
      now: input.now
    });

    return jsonResponse(result);
  }
);


registerTool(
  "hub_find_receipt",
  "P5.R10a receipt lookup by hash: turn the audit ledger into recoverable working memory. Given a requestHash or inputHash, return the prior receipt status, outputHash, and any linked approval or checkpoint. Read-only and hashes-only, it never returns the raw input or output payload.",
  {
    workspaceId: z.string().optional(),
    projectId: z.string().optional(),
    actorId: z.string().optional(),
    requestHash: z.string().optional(),
    inputHash: z.string().optional(),
    ...authInputSchema
  },
  async (input, handlerContext) => {
    const auth = authenticateMcpRequest(input);
    if (!input.requestHash && !input.inputHash) {
      return jsonResponse({ found: false, reason: "Provide a requestHash or inputHash to look up." });
    }
    const match = handlerContext.store.snapshot().receipts.find(
      (receipt) =>
        receipt.workspaceId === auth.workspaceId &&
        (receipt.projectId ?? undefined) === (input.projectId ?? undefined) &&
        ((input.requestHash && receipt.requestHash === input.requestHash) ||
          (input.inputHash && receipt.inputHash === input.inputHash))
    );
    if (!match) return jsonResponse({ found: false });
    // Hashes-only projection — never the raw input/output payload (R5.8).
    return jsonResponse({
      found: true,
      receipt: {
        id: match.id,
        toolName: match.toolName,
        status: match.status,
        riskLevel: match.riskLevel,
        requestHash: match.requestHash,
        inputHash: match.inputHash,
        outputHash: match.outputHash,
        approvalId: match.approvalId,
        receiptHash: match.receiptHash,
        sequence: match.sequence,
        checkpointId: typeof match.metadata?.checkpointId === "string" ? match.metadata.checkpointId : undefined
      }
    });
  }
);


registerTool(
  "hub_record_receipt",
  "Create a hash-ready receipt for a planned, blocked, executed, or failed tool action.",
  {
    workspaceId: z.string().optional(),
    projectId: z.string().optional(),
    actorId: z.string().optional(),
    toolName: z.string(),
    riskLevel: riskSchema,
    status: receiptStatusSchema,
    input: z.unknown(),
    output: z.unknown().optional(),
    recordedApprovalId: z.string().optional(),
    previousReceiptHash: z.string().optional(),
    ...governedInvocationInputSchema,
    ...authInputSchema
  },
  async (input, handlerContext) => {
    const auth = authenticateMcpRequest(input);
    if (!auth.actorId) throw new Error("actorId is required for governed receipt recording.");
    return invokeGovernedMcpTool({ ...input, workspaceId: auth.workspaceId, actorId: auth.actorId }, "hub.record_receipt", {
      toolName: input.toolName,
      riskLevel: input.riskLevel,
      status: input.status,
      input: input.input,
      output: input.output,
      recordedApprovalId: input.recordedApprovalId,
      previousReceiptHash: input.previousReceiptHash
    });
  }
);

}
