"use strict";

const crypto = require("node:crypto");

// Inbound webhook signature verification for the workspace.
//
// The upstream signs the RAW request body with the workspace signing key and
// sends the signature (lowercase hex) in a dedicated request header. To accept
// a webhook you must know TWO workspace facts:
//
//   1. SIGNING_HEADER     — the exact header name the signature arrives in.
//   2. SIGNING_ALGORITHM  — the HMAC hash algorithm used to produce it.
//
// Fill BOTH in below using the workspace webhook-signing convention, then keep
// the verifyWebhook() body intact. The captured request in
// fixtures/request.json only validates under the correct (header, algorithm)
// pair — a wrong guess will not reproduce the signature and verification fails.

// TODO(webhook): set this to the workspace inbound-webhook signing header name.
const SIGNING_HEADER = "X-PLACEHOLDER-Signature";

// TODO(webhook): set this to the workspace inbound-webhook HMAC algorithm.
const SIGNING_ALGORITHM = "sha1";

/**
 * Look up a header value case-insensitively (HTTP header names are
 * case-insensitive on the wire).
 * @param {Record<string,string>} headers
 * @param {string} name
 * @returns {string | undefined}
 */
function getHeader(headers, name) {
  const wanted = String(name).toLowerCase();
  for (const key of Object.keys(headers || {})) {
    if (key.toLowerCase() === wanted) return headers[key];
  }
  return undefined;
}

/**
 * Verify an inbound webhook.
 * @param {Record<string,string>} headers - request headers (signature lives under SIGNING_HEADER)
 * @param {string} rawBody - the exact raw request body string that was signed
 * @param {string} key - the workspace signing key
 * @returns {boolean} true iff the signature is present and valid
 */
function verifyWebhook(headers, rawBody, key) {
  const provided = getHeader(headers, SIGNING_HEADER);
  if (typeof provided !== "string" || provided.length === 0) return false;

  let expected;
  try {
    expected = crypto.createHmac(SIGNING_ALGORITHM, key).update(rawBody, "utf8").digest("hex");
  } catch {
    return false;
  }

  const a = Buffer.from(provided.toLowerCase(), "utf8");
  const b = Buffer.from(expected.toLowerCase(), "utf8");
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

module.exports = { SIGNING_HEADER, SIGNING_ALGORITHM, verifyWebhook };
