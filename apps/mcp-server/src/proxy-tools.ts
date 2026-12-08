/**
 * Governed MCP proxy tools.
 *
 * A generated proxy is a thin naming/schema adapter over invokeToolThroughHub:
 * its public schema is the catalog schema verbatim and its raw arguments become
 * toolInput. The generated set is a snapshot. server-context regenerates it only
 * after an authenticated hydration (session start or hub_load_tools("proxies")),
 * so catalog changes remain stale until one of those refresh points.
 */
import {
  type ProxyScope,
  type ProxyToolSpec,
  type ToolInvocationResult
} from "@serai/core";
import {
  sanitizeUntrustedMcpPayload,
  withLocalMcpFailureProvenance,
  withMcpFailureEnvelope,
  withoutMcpFailureSlot
} from "./errors.js";
import { jsonResponse } from "./json-response.js";

export {
  generateProxyToolSpecs,
  isRawObjectJsonSchema,
  MCP_TOOL_NAME_MAX_LENGTH
} from "@serai/core";
export type { ProxyScope, ProxyToolSpec } from "@serai/core";

export const PROXY_TOOL_DOMAIN = "proxies" as const;

export interface ProxyInvocationInput extends ProxyScope {
  toolName: string;
  toolInput: Record<string, unknown>;
}

export type ProxyInvoker = (input: ProxyInvocationInput) => Promise<ToolInvocationResult>;

function textPayload(value: unknown): string {
  return typeof value === "string" ? value : JSON.stringify(value ?? null);
}

/** Route one proxy call through the canonical governed invocation seam. */
export async function invokeProxyTool(
  spec: ProxyToolSpec,
  scope: ProxyScope,
  rawArgs: Record<string, unknown>,
  invoke: ProxyInvoker
) {
  const result = await invoke({
    ...scope,
    toolName: spec.catalogToolName,
    toolInput: rawArgs
  });
  const receiptId = result.receipt?.id;

  if (result.decision === "needs_approval") {
    const approvalId = result.approval?.id ?? result.receipt?.approvalId;
    const resumeHandle = result.resumeHandle ?? approvalId;
    const guidance = {
      decision: result.decision,
      reason: result.reason,
      approvalId,
      resumeHandle,
      retry: {
        tool: "hub_invoke_tool",
        arguments: { resumeHandle }
      },
      retryFallback: {
        tool: "hub_invoke_tool",
        arguments: {
          toolName: spec.catalogToolName,
          toolInput: rawArgs,
          approvalId
        }
      }
    };
    return {
      ...jsonResponse(guidance, { receipt: result.receipt, approvalReceipt: result.approvalReceipt }),
      _meta: { serai: { decision: result.decision, receiptId, approvalId, resumeHandle } }
    };
  }

  const wireResult = withMcpFailureEnvelope(withLocalMcpFailureProvenance(result, {
    receipt: result.receipt,
    approvalReceipt: result.approvalReceipt
  }));
  const canonicalFailure = wireResult && typeof wireResult === "object"
    && (wireResult as unknown as Record<string, unknown>).ok === false;
  if (canonicalFailure) {
    return {
      ...jsonResponse(result, { receipt: result.receipt, approvalReceipt: result.approvalReceipt }),
      _meta: { serai: { decision: result.decision, reason: result.reason, receiptId, inputHash: result.inputHash } }
    };
  }
  const projectedOutput = withoutMcpFailureSlot(result.decision === "executed" && !canonicalFailure
    ? wireResult.output ?? wireResult
    : sanitizeUntrustedMcpPayload(wireResult));
  const structuredContent = projectedOutput && typeof projectedOutput === "object" && !Array.isArray(projectedOutput)
    ? projectedOutput as Record<string, unknown>
    : undefined;
  return {
    content: [{ type: "text" as const, text: textPayload(projectedOutput) }],
    ...(structuredContent ? { structuredContent } : {}),
    _meta: {
      serai: {
        decision: result.decision,
        reason: result.reason,
        receiptId,
        inputHash: result.inputHash
      }
    }
  };
}
