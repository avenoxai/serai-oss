import { authenticateMcpRequest } from "../auth.js";
import {
  CedarPolicyEngine,
  effectiveToolTrustPolicyBundle,
  incrementRetrievalUsage,
  MAX_RETRIEVAL_USAGE_ITEMS_PER_FEEDBACK,
  recordToolEnrichmentFeedback,
  resolveActorAccess,
  resolveToolForScope,
  toolToPolicyResource
} from "@serai/core";
import type { AgentSurface, RetrievalUsageRecord } from "@serai/core";
import { HUB_INVOKE_TOOL_INPUT_FIELD } from "@serai/core/hook";
import { z } from "zod";
import { invokeGovernedTransportTool } from "../http.js";
import { withMcpMemoryEvidenceHint } from "../memory-evidence-hint.js";
import { publicInvocationIdentitySchema } from "../public-invocation.js";
import {
  agentSurfaceSchema,
  authInputSchema,
  jsonResponse,
  registerTool,
  toolEnrichmentFacetSchema,
  toolEnrichmentFeedbackVerdictSchema,
  toolEnrichmentRequestSchema,
  toolExecutorBackendSchema,
  toolInspectionOptionsSchema
} from "../server-context.js";
import { requireTransportCapabilities } from "../tool-loader.js";
import { resolveStdioHostCommandAdapter } from "../server-context.js";
import {
  hostCommandInvocationRequestShape,
  invokeGovernedHostCommand,
  parseHostCommandInvocationInput
} from "./public-invocation.js";

export {
  hostCommandRequestSchema,
  HOST_COMMAND_SCHEMA_PARITY,
  parseHostCommandInvocationInput
} from "./public-invocation.js";

function invocationIdentity(input: {
  workspaceId?: string;
  actorId?: string;
  hubToken?: string;
}): { workspaceId: string; actorId: string } {
  const auth = authenticateMcpRequest(input);
  if (!auth.actorId) throw new Error("actorId is required for invocation tools.");
  return { workspaceId: auth.workspaceId, actorId: auth.actorId };
}

/** invocations domain tools — registerTool() calls extracted verbatim from the pre-split index.ts. */
export function registerInvocationsTools(): void {


registerTool(
  "hub_invoke_tool",
  "Invoke a governed tool through Serai. This resolves the canonical tool, checks scope and approvals, consumes one-time approvals, and records the receipt.",
  {
    workspaceId: z.string().optional(),
    projectId: z.string().optional(),
    actorId: z.string().optional(),
    surface: agentSurfaceSchema.default("mcp"),
    sessionId: z.string().optional().default("session_skeleton"),
    runId: z.string().optional(),
    [HUB_INVOKE_TOOL_INPUT_FIELD]: z.unknown().optional(),
    approvalId: z.string().optional(),
    idempotencyKey: z.string().optional(),
    executorBackend: toolExecutorBackendSchema.optional(),
    enrichment: toolEnrichmentRequestSchema.optional(),
    inspection: toolInspectionOptionsSchema.optional(),
    // Optional cost telemetry the caller attributes to this governed call. Stamped into the
    // final receipt's metadata.usage and summed by `hub roi` reportedCost. Passthrough so a raw
    // provider blob with alias fields (tokensIn/tokensOut/cachedTokens/usd) is also accepted;
    // coerceReceiptUsageReport normalizes and drops anything non-finite/negative.
    usage: z
      .object({
        inputTokens: z.number().nonnegative().optional(),
        outputTokens: z.number().nonnegative().optional(),
        cachedInputTokens: z.number().nonnegative().optional(),
        costUsd: z.number().nonnegative().optional(),
        provider: z.string().optional()
      })
      .passthrough()
      .optional(),
    // Tier-2 grounding rail: agent-confirmed entities this call touched. Normalized (deduped/capped)
    // and stamped into the receipt's metadata.entityRefs + surfaced on the result run event.
    // Best-effort — malformed refs are dropped by normalizeEntityRefs, never failing the call.
    entityRefs: z.array(z.object({ entityType: z.string(), entityId: z.string() })).optional(),
    ...publicInvocationIdentitySchema,
    ...authInputSchema
  },
  async (input, handlerContext) => {
    const auth = invocationIdentity(input);
    const result = await invokeGovernedTransportTool({
      store: handlerContext.store,
      scope: {
        workspaceId: auth.workspaceId,
        projectId: input.projectId,
        actorId: auth.actorId,
        surface: input.surface as AgentSurface
      },
      args: input,
      capabilities: requireTransportCapabilities(handlerContext)
    });
    return jsonResponse(withMcpMemoryEvidenceHint(result), "decision" in result ? {
      receipt: result.receipt,
      approvalReceipt: result.approvalReceipt
    } : undefined);
  }
);

registerTool(
  "hub_invoke_host_command",
  "Invoke a resolver-gated governed host command. Credential references are resolved only after approval and one-time ticket claim, or, under active yolo, at direct execution. Active yolo records policy blocks, approval requests and inspector findings without enforcing them; real credential, schema, transport and executor failures still fail.",
  {
    workspaceId: z.string().optional(),
    projectId: z.string().optional(),
    actorId: z.string().optional(),
    surface: agentSurfaceSchema.default("mcp"),
    sessionId: z.string().optional().default("session_skeleton"),
    runId: z.string().optional(),
    resumeHandle: z.string().min(1).optional(),
    idempotencyKey: z.string().optional(),
    // Authored calls require the complete closed request in the handler. The
    // individual fields stay optional in the public shape so approval resumes
    // can send only the opaque handle, with zero command reconstruction.
    ...hostCommandInvocationRequestShape,
    ...authInputSchema
  },
  async (input, handlerContext) => {
    const auth = invocationIdentity(input);
    const invocation = parseHostCommandInvocationInput(input);
    const result = await invokeGovernedHostCommand({
      store: handlerContext.store,
      scope: {
        workspaceId: auth.workspaceId,
        projectId: input.projectId,
        actorId: auth.actorId,
        surface: input.surface as AgentSurface
      },
      ...("request" in invocation
        ? { request: invocation.request }
        : { resumeHandle: invocation.resumeHandle }),
      sessionId: input.sessionId,
      runId: input.runId,
      idempotencyKey: input.idempotencyKey,
      adapter: resolveStdioHostCommandAdapter()
    });
    return jsonResponse(result);
  },
  { strictInput: true }
);


registerTool(
  "hub_record_enrichment_feedback",
  "Record trace-linked feedback about a hub_invoke_tool enrichment envelope. On a `useful` verdict, pass usedItems — the retrieval items (sourceKind + sourceId from the frame's retrieval.items) that actually helped — so the hub can rank proven-useful sources earlier in future retrievals.",
  {
    workspaceId: z.string().optional(),
    projectId: z.string().optional(),
    actorId: z.string().optional(),
    sessionId: z.string().optional().default("session_skeleton"),
    traceId: z.string(),
    component: toolEnrichmentFacetSchema.optional(),
    verdict: toolEnrichmentFeedbackVerdictSchema,
    comment: z.string().optional(),
    goalId: z.string().optional(),
    retrievalReceiptId: z.string().optional(),
    contextSnapshotId: z.string().optional(),
    sourceReceiptId: z.string().optional(),
    // P2.A5: the retrieval items the agent actually used. Source kinds mirror RetrievalSourceKind.
    usedItems: z.array(z.object({
      sourceKind: z.enum(["docs", "chats", "receipts", "repo_code", "memories", "skills", "tools"]),
      sourceId: z.string().min(1)
    })).max(MAX_RETRIEVAL_USAGE_ITEMS_PER_FEEDBACK).optional(),
    ...authInputSchema
  },
  async (input, handlerContext) => {
    const auth = invocationIdentity(input);
    const result = recordToolEnrichmentFeedback({
      workspaceId: auth.workspaceId,
      projectId: input.projectId,
      actorId: auth.actorId,
      sessionId: input.sessionId,
      traceId: input.traceId,
      component: input.component,
      verdict: input.verdict,
      comment: input.comment,
      goalId: input.goalId,
      retrievalReceiptId: input.retrievalReceiptId,
      contextSnapshotId: input.contextSnapshotId,
      sourceReceiptId: input.sourceReceiptId,
      usedItems: input.usedItems
    });

    // P2.A5: a positive verdict naming the items it used increments the workspace usage
    // aggregates that feed the bounded retrieval ranking boost. Only `useful` counts —
    // negative verdicts must never push a source up.
    let retrievalUsage: RetrievalUsageRecord[] | undefined;
    if (input.verdict === "useful" && result.feedback.usedItems?.length && result.feedback.workspaceId) {
      retrievalUsage = incrementRetrievalUsage({
        existing: handlerContext.store.snapshot().retrievalUsage,
        workspaceId: result.feedback.workspaceId,
        items: result.feedback.usedItems,
        usedAt: result.feedback.createdAt
      });
    }

    result.feedback = handlerContext.store.appendToolEnrichmentFeedback(result.feedback);
    result.receipt = handlerContext.store.appendReceipt(result.receipt);
    retrievalUsage = retrievalUsage?.map((record) => handlerContext.store.appendRetrievalUsage(record));

    return jsonResponse(retrievalUsage ? { ...result, retrievalUsage } : result);
  }
);


registerTool(
  "hub_simulate_policy",
  "P5.R10c pre-flight policy dry-run: front-load which of N planned tool calls will need approval, without writing receipts or consuming approvals. Each case names a tool and an optional approvalPresent flag; results are the policy decisions only. This is advisory pre-flight, never an execution path.",
  {
    workspaceId: z.string().optional(),
    projectId: z.string().optional(),
    actorId: z.string().optional(),
    surface: agentSurfaceSchema.default("mcp"),
    cases: z.array(z.object({
      name: z.string(),
      toolName: z.string(),
      approvalPresent: z.boolean().optional()
    })),
    ...authInputSchema
  },
  async (input, handlerContext) => {
    const auth = invocationIdentity(input);
    const snapshot = handlerContext.store.snapshot();
    const actorAccess = resolveActorAccess(snapshot, auth.workspaceId, auth.actorId);
    const engine = new CedarPolicyEngine();
    const simulationCases = input.cases.flatMap((testCase: { name: string; toolName: string; approvalPresent?: boolean }) => {
      const tool = resolveToolForScope(snapshot, auth.workspaceId, input.projectId, testCase.toolName);
      if (!tool) return [];
      const bundle = effectiveToolTrustPolicyBundle({
        dataset: snapshot,
        workspaceId: auth.workspaceId,
        projectId: input.projectId,
        actorId: auth.actorId,
        actorRole: actorAccess.role,
        surface: input.surface as AgentSurface,
        tool
      });
      return [{
        name: testCase.name,
        input: {
          workspaceId: auth.workspaceId,
          projectId: input.projectId,
          actorId: auth.actorId,
          actorRole: actorAccess.role,
          surface: input.surface as AgentSurface,
          resource: toolToPolicyResource(tool),
          approvalPresent: testCase.approvalPresent,
          bundle
        }
      }];
    });
    const unknownTools = input.cases
      .filter((testCase: { toolName: string }) => !resolveToolForScope(snapshot, auth.workspaceId, input.projectId, testCase.toolName))
      .map((testCase: { toolName: string }) => testCase.toolName);
    // Pure pre-flight: engine.simulate writes nothing — NEVER routed through hub_invoke_tool.
    return jsonResponse({ results: engine.simulate(simulationCases), unknownTools });
  }
);

}
