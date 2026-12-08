import {
  buildHubErrorEnvelope,
  hubFailureCodeForResult,
  hubFailureProjection,
  hubFailureRecoveryForResult,
  hubFailureRetryRestrictions,
  type HubErrorEnvelope
} from "@serai/core";

// Preserve existing direct imports; boot-required problem helpers live with their callers.
export { cliProblemFailure, retainCliFailureClassification } from "./cli-problem.js";

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

/** Only call with the invocation returned by the local governed router/host adapter. */
export function cliInvocationFailure(result: unknown): HubErrorEnvelope | undefined {
  const invocation = record(result);
  if (!invocation) return undefined;
  const code = hubFailureCodeForResult(invocation);
  if (!code) return undefined;
  const output = record(invocation.output);
  const restrictions = { ...hubFailureRetryRestrictions(invocation), ...hubFailureRetryRestrictions(output) };
  const unsafeReplay = restrictions.doNotRetrySameRoute === true;
  const receipt = record(invocation.receipt) ?? record(invocation.approvalReceipt);
  return buildHubErrorEnvelope({
    code,
    message: code === "APPROVAL_REQUIRED" ? "This tool call requires operator approval."
      : code === "INTERNAL_ERROR" ? "The hub could not complete the invocation."
      : typeof invocation.reason === "string" ? invocation.reason : "The invocation did not execute.",
    ...(typeof receipt?.id === "string" ? { receiptId: receipt.id } : {}),
    ...restrictions,
    ...(unsafeReplay ? {
      doNotRetrySameRoute: true,
      recovery: "Do not repeat this call: the provider may already have applied it. Inspect the failed receipt's providerFailure before any new attempt."
    } : {}),
    ...(hubFailureRecoveryForResult(invocation) ? { recovery: hubFailureRecoveryForResult(invocation) } : {})
  });
}

/** Dispatcher-owned output seam; preserves approval/resume bodies and every legacy exit rule. */
export function withCliInvocationFailure<T>(payload: T, options: {
  nested?: boolean;
  locallyClassifiedFailure?: HubErrorEnvelope;
} = {}): T {
  const outer = record(payload);
  if (!outer) return payload;
  const source = options.nested ? record(outer.invocation) : outer;
  if (!source) return payload;
  const { failure: _untrustedFailure, ...legacy } = outer;
  const failure = options.locallyClassifiedFailure ?? cliInvocationFailure(source);
  return (failure ? { ...legacy, ...hubFailureProjection(failure) } : legacy) as T;
}
