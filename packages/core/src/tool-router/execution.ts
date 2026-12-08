import { currentLatencyTracer } from "../latency/index.js";
import { executeGovernedTool, type ToolExecutionResult } from "../tool-executors.js";
import type { HubDataset, ToolCatalogEntry, ToolExecutorBackend } from "../types.js";
import type { NormalizedHostCommandDescriptorV0 } from "../host-commands.js";
import type { ToolInvocationInput, ToolInvocationRuntimeOptions } from "./types.js";

export interface ExecuteToolStageInput {
  invocation: ToolInvocationInput;
  dataset: HubDataset;
  tool: ToolCatalogEntry;
  executorBackend: ToolExecutorBackend;
  runtime?: ToolInvocationRuntimeOptions;
  normalizedHostCommand?: NormalizedHostCommandDescriptorV0;
  invocationId: string;
  finalReceiptId: string;
  inputHash: string;
}

export async function executeToolStage(input: ExecuteToolStageInput): Promise<ToolExecutionResult> {
  const { invocation, dataset, tool, executorBackend } = input;
  const executionSpan = currentLatencyTracer()?.startSpan({
    unitKind: "subsystem",
    unitName: "tool.executor",
    metadata: { toolName: tool.name, provider: tool.provider, backend: executorBackend }
  });
  try {
    return await executeGovernedTool({
      dataset,
      store: invocation.store,
      workspaceId: invocation.workspaceId,
      projectId: invocation.projectId,
      actorId: invocation.actorId,
      surface: invocation.surface,
      sessionId: invocation.sessionId,
      invocationId: input.invocationId,
      finalReceiptId: input.finalReceiptId,
      inputHash: input.inputHash,
      idempotencyKey: invocation.idempotencyKey,
      tool,
      toolInput: invocation.toolInput,
      executorBackend,
      timeoutMs: typeof invocation.enrichment === "object" && typeof invocation.enrichment.hardLatencyMs === "number" ? invocation.enrichment.hardLatencyMs : undefined,
      hostTransport: invocation.hostTransport,
      hostTransportTtlMs: invocation.hostTransportTtlMs,
      resolveCredential: invocation.resolveCredential,
      composioAdapter: invocation.composioAdapter,
      mem0Adapter: input.runtime?.mem0Adapter,
      normalizedHostCommand: input.normalizedHostCommand,
      hostCommandRuntimeAvailable: input.runtime?.hostCommandAdapter !== undefined
    });
  } catch (error) {
    executionSpan?.end("error", { error: error instanceof Error ? error.message : String(error) });
    throw error;
  } finally {
    executionSpan?.end();
  }
}
