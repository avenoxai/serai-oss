import { NextResponse } from "next/server";
import { buildHubErrorEnvelope, classifyHubFailure, hubFailureRetryRestrictions, type HubErrorCode } from "@serai/core";

/**
 * Curated route text and HTTP status stay compatible; the shared machine slot is
 * classified here, never copied from provider/request JSON. This creates no receipt
 * or diagnostic reference and does not turn a 403 into an authorization decision.
 */
export function webFailureJson(error: string, status: number, options: {
  code?: HubErrorCode;
  cause?: unknown;
  shape?: "skill";
  message?: string;
  recovery?: string;
} = {}): NextResponse {
  const classified = classifyHubFailure(options.cause ?? error);
  const curatedCode = error === "This action requires a write-capable role." ? "SEAT_ROLE_INSUFFICIENT"
    : error === "That agent identity is not in this workspace scope." ? "RESOURCE_NOT_IN_SCOPE"
    : error === "You do not have access to this workspace." ? "ACTOR_ROLE_INACTIVE"
    : error === "Workspace membership is required." ? "ACTOR_ROLE_INACTIVE"
    : error === "Could not resolve workspace scope." ? "STORE_HYDRATION_FAILED"
    : undefined;
  const code = options.code ?? curatedCode ?? (classified !== "INTERNAL_ERROR" ? classified
    : status === 401 ? "ACTOR_REQUIRED"
    : status === 403 ? "POLICY_BLOCKED"
    : status === 404 ? "RESOURCE_NOT_IN_SCOPE"
    : status === 409 ? "IDEMPOTENCY_CONFLICT"
    : status === 503 ? "STORE_TEMPORARILY_UNAVAILABLE"
    : status === 400 || status === 413 ? "INVALID_TOOL_INPUT"
    : "INTERNAL_ERROR");
  const restrictions = hubFailureRetryRestrictions(options.cause);
  const failure = buildHubErrorEnvelope({
    code,
    message: options.message ?? error,
    ...restrictions,
    recovery: options.recovery ?? restrictions.recovery ?? (code === "ACTOR_REQUIRED" ? "Sign in to the hub, then repeat the request."
      : code === "ACTOR_ROLE_INACTIVE" ? "Ask a workspace owner to grant or restore your access to this workspace."
      : status === 403 && code === "POLICY_BLOCKED" ? "This account is not authorized for this route; ask the operator to review access."
      : code === "MALFORMED_REQUEST_BODY" ? "Send a valid JSON request body, then repeat the request."
      : code === "INVALID_TOOL_INPUT" ? "Correct the request fields or shape described in the error, then repeat the request."
      : status === 409 ? "Inspect the existing resource and resolve the conflict before submitting another request."
      : undefined)
  });
  return NextResponse.json({
    ...(options.shape === "skill" ? { kind: "error", message: error, status } : { error }),
    failure
  }, { status });
}
