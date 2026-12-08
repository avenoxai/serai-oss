import { HUB_ERROR_TAXONOMY, type HubErrorCode, type HubErrorEnvelope } from "@serai/core";

/** Assert the complete additive wire shape against the public taxonomy, without using its builder. */
export function expectedPublicFailure(code: HubErrorCode, message: string, recovery?: string): HubErrorEnvelope {
  const defaults = HUB_ERROR_TAXONOMY[code];
  return {
    ok: false,
    code,
    category: defaults.category,
    message,
    retryable: defaults.retryable,
    restartRequired: defaults.restartRequired,
    recovery: recovery ?? (code === "MALFORMED_REQUEST_BODY" ? "Send a valid JSON request body, then repeat the request."
      : code === "INVALID_TOOL_INPUT" ? "Correct the request fields or shape described in the error, then repeat the request."
      : defaults.recovery),
    doNotRetrySameRoute: defaults.doNotRetrySameRoute
  };
}
