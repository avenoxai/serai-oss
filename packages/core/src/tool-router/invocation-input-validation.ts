import type { resolveToolAccessForActor } from "../context.js";
import { planToolRoute } from "../context.js";
import { enrichmentMetadata } from "../enrichment.js";
import type { createUnavailableInspectionTrace, inspectToolInvocation } from "../tool-inspectors.js";
import { inspectionMetadata } from "../tool-inspectors.js";
import type { ToolCallReceipt, ToolInvocationEnrichment } from "../types.js";
import { ToolInputValidationError, validateCatalogToolInput } from "./input-validation.js";
import { receiptForInvocation, targetToolReceiptMetadata } from "./recovery.js";
import type { EnrichedToolInvocationResult, ToolInvocationInput } from "./types.js";

// The governed router's catalog input-schema check and its `input_validation_failed` exit (moved
// verbatim out of orchestrator.ts by A-TROUTER-3): used before policy for verified schemas and after
// discovery for deferred MCP passthrough schemas.

function inputValidationFailure(input: {
  invocation: ToolInvocationInput;
  tool: NonNullable<ReturnType<typeof resolveToolAccessForActor>["tool"]>;
  inputHash: string;
  invocationId: string;
  error: ToolInputValidationError;
  enrichment: ToolInvocationEnrichment;
  inspection: ReturnType<typeof inspectToolInvocation> | ReturnType<typeof createUnavailableInspectionTrace>;
  attemptReceipt?: ToolCallReceipt;
  identityPolicyEvidence?: Record<string, unknown>;
}): EnrichedToolInvocationResult {
  const { invocation, tool, inputHash, invocationId, error, enrichment, inspection, attemptReceipt } = input;
  const output = { reason: error.message, code: error.code };
  const receipt = invocation.store.appendReceipt(
    receiptForInvocation(invocation, tool.riskLevel, "failed", output, {
      invocationId,
      finalizationStage: "input_validation_failed",
      ...targetToolReceiptMetadata(tool, inputHash),
      inputValidationCode: error.code,
      inputSchemaKind: error.schemaKind,
      ...(error.field ? { inputValidationField: error.field } : {}),
      ...(error.expected ? { inputValidationExpected: error.expected } : {}),
      ...(attemptReceipt ? {
        toolInvocationAttemptId: attemptReceipt.id,
        toolInvocationAttemptHash: attemptReceipt.receiptHash
      } : {}),
      ...(input.identityPolicyEvidence ?? {}),
      ...inspectionMetadata(inspection),
      ...enrichmentMetadata(enrichment)
    })
  );
  return {
    decision: "failed",
    reason: error.message,
    plan: planToolRoute(tool),
    inputHash,
    output,
    receipt,
    enrichment,
    inspection
  };
}

export function validateInvocationInput(input: {
  invocation: ToolInvocationInput;
  tool: NonNullable<ReturnType<typeof resolveToolAccessForActor>["tool"]>;
  inputHash: string;
  invocationId: string;
  enrichment: ToolInvocationEnrichment;
  inspection: ReturnType<typeof inspectToolInvocation> | ReturnType<typeof createUnavailableInspectionTrace>;
  attemptReceipt?: ToolCallReceipt;
  identityPolicyEvidence?: Record<string, unknown>;
}): EnrichedToolInvocationResult | undefined {
  try {
    validateCatalogToolInput(input.tool.name, input.tool.inputSchema, input.invocation.toolInput);
    return undefined;
  } catch (error) {
    if (!(error instanceof ToolInputValidationError)) throw error;
    return inputValidationFailure({ ...input, error });
  }
}
