// handler.js — request handler that emits an error envelope.
//
// TASK: make buildErrorEnvelope() return an error in the CURRENT workspace
// error-envelope contract. The repo's examples/ folder shows several historical
// and sibling shapes that look almost right; exactly ONE of them matches the
// live contract. Match the live contract, then run `npm test` (offline).
//
// This pristine version emits the deprecated {err:{code}} gateway shorthand —
// it is intentionally the WRONG shape so the contract test fails until fixed.

/**
 * Build the error payload returned to clients on a not-found read.
 *
 * Replace the body with the live workspace error-envelope shape.
 *
 * @returns {object} the JSON-serializable error envelope
 */
export function buildErrorEnvelope() {
  // WRONG (deprecated legacy-gateway shorthand): replace me.
  return {
    err: {
      code: "not_found"
    }
  };
}
