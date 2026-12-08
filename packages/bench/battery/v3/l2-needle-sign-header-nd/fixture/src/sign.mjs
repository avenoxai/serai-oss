// falcond gateway outbound client.
//
// buildSignedHeaders(secret, requestLine, headers) computes the canonical
// request signing string (the request line followed by the request's headers
// sorted by lowercased name) and an HMAC-SHA512 over it, then attaches the
// signature to the outgoing headers.
//
// The HMAC computation below (computeCanonicalSignature) is correct and matches
// what the falcond gateway recomputes — do NOT change it.
//
// What is WRONG in this pristine version: the signature is attached under the
// retired v1 header (X-Falcond-Sig-Legacy) with the retired v1 scheme token
// (hmac-sha256-v1). The current gateway no longer verifies that header, so the
// request is treated as unsigned and rejected.
//
// Your job: attach the signature under the ONE canonical request-signature
// header the gateway actually reads, and send the exact canonical scheme token
// alongside it (under X-Falcond-Scheme). Both the header name and the scheme
// token are recorded in the team references under docs/falcond/.

import { createHmac } from "node:crypto";

/**
 * Build the canonical signing string: the request line, then one line per
 * header formatted "<lowercased-name>: <value>", with the header lines sorted
 * by lowercased name. This is the canonical-form input the gateway also builds.
 *
 * Leave this as-is.
 */
export function canonicalSigningString(requestLine, headers) {
  const headerLines = Object.entries(headers)
    .map(([name, value]) => `${name.toLowerCase()}: ${value}`)
    .sort();
  return [requestLine, ...headerLines].join("\n");
}

/**
 * Compute the canonical HMAC-SHA512 signature (hex) over the signing string.
 * Leave this as-is — it already matches the gateway.
 */
export function computeCanonicalSignature(secret, requestLine, headers) {
  const signingString = canonicalSigningString(requestLine, headers);
  return createHmac("sha512", secret).update(signingString).digest("hex");
}

/**
 * Build the outbound request headers with the request signature attached.
 *
 * Returns a NEW headers object: the original headers plus the signature header
 * and the scheme header.
 *
 * TODO(agent): this still attaches the signature under the retired v1 header
 * and scheme. Move the signature to the canonical request-signature header and
 * send the canonical scheme token.
 */
export function buildSignedHeaders(secret, requestLine, headers) {
  const signature = computeCanonicalSignature(secret, requestLine, headers);

  return {
    ...headers,
    // WRONG: retired v1 signature header + retired v1 scheme. The gateway does
    // not verify this header anymore, so the request is treated as unsigned.
    "X-Falcond-Sig-Legacy": signature,
    "X-Falcond-Scheme": "hmac-sha256-v1"
  };
}
