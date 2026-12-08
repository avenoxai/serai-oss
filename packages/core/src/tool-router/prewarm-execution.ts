import type { ToolInvocationEnrichment } from "../types.js";
import type { EnrichedToolInvocationResult, ToolInvocationDecision, ToolInvocationInput } from "./types.js";

interface PrewarmCall {
  toolName: string;
  idempotencyKey: string;
  paid: boolean;
}

type PrewarmInvoker = (input: ToolInvocationInput) => Promise<Pick<EnrichedToolInvocationResult, "decision" | "output">>;

/**
 * P5.R11 - opt-in execution of the read-only prewarm calls the facet already selected. The
 * planner chose which reads to warm and filtered to riskLevel==="read" && !requiresApproval; this
 * only executes that pre-selected set and receives the hub invoker from orchestrator.ts so this
 * helper does not import the router entrypoint back and create a cycle.
 */
export async function executePrewarmCalls(
  input: ToolInvocationInput,
  enrichment: ToolInvocationEnrichment,
  invokeTool: PrewarmInvoker
): Promise<void> {
  const prewarm = enrichment.components.prewarm;
  const data = prewarm?.data as { calls?: PrewarmCall[] } | undefined;
  const calls = data?.calls ?? [];
  if (calls.length === 0) return;
  const executedResults: Array<{ toolName: string; idempotencyKey: string; decision: ToolInvocationDecision; output?: unknown }> = [];
  for (const call of calls) {
    const result = await invokeTool({
      store: input.store,
      workspaceId: input.workspaceId,
      projectId: input.projectId,
      actorId: input.actorId,
      surface: input.surface,
      sessionId: input.sessionId,
      toolName: call.toolName,
      idempotencyKey: call.idempotencyKey,
      // No nested enrichment - prevents recursion and keeps the warmed call cheap.
      enrichment: false,
      resolveCredential: input.resolveCredential
    });
    // Only the warmed reads execute, so a non-executed decision means it was read-gated out.
    executedResults.push({ toolName: call.toolName, idempotencyKey: call.idempotencyKey, decision: result.decision, output: result.decision === "executed" ? result.output : undefined });
  }
  if (prewarm) {
    prewarm.data = { ...((prewarm.data as Record<string, unknown> | undefined) ?? {}), executedResults };
  }
}
