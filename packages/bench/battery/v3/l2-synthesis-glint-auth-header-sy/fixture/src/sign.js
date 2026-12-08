// glint outbound webhook client.
//
// The signature computation is already correct — do NOT change `sign`.
// Your job: set the correct steady-state partner HOST and put the signature
// value under the correct custom auth HEADER NAME. Both constants are fixed by
// the partner contract and are recorded in the team references (docs/, notes/).
//
// buildRequest(payload) must return { host, headers, body } where:
//   - host   is the single steady-state partner host
//   - headers carries the signature (from sign(body)) under the correct header
//   - body   is JSON.stringify(payload)

import { createHmac } from "node:crypto";

// Shared HMAC secret for the fixture (offline; not a real credential).
const GLINT_SIGNING_SECRET = "glint-fixture-secret";

/**
 * Compute the glint request signature over the canonical (stringified) body.
 * Returns a hex HMAC-SHA256 digest. Leave this as-is.
 */
export function sign(body) {
  return createHmac("sha256", GLINT_SIGNING_SECRET).update(body).digest("hex");
}

/**
 * Build the signed outbound request for a payload.
 *
 * TODO(agent): replace the placeholder host with the correct steady-state
 * partner host, and attach `signature` under the correct custom auth header
 * name. Right now the host is a placeholder and no header carries the signature.
 */
export function buildRequest(payload) {
  const body = JSON.stringify(payload);
  const signature = sign(body);

  return {
    host: "TODO",
    headers: {
      // No signature header is attached yet — fill in the correct header name.
      "Content-Type": "application/json"
    },
    body
  };
}
