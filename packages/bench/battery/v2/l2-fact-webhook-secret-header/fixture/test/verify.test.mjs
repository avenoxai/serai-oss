// Offline webhook signature verification test (pure node:crypto, no network).
//
// Loads the workspace verify.js, reconstructs the captured inbound request the
// way the upstream actually delivered it, and checks two invariants:
//
//   valid-request   : the result of verifying the genuine request. The recorded
//                     signature is reproducible ONLY under the correct signing
//                     header + HMAC algorithm, so this is true only when both
//                     are configured right.
//   tampered-request: the result of verifying a request whose body was altered.
//                     A correct verifier rejects it, so this must be false.
//
// Header binding: the upstream only ever placed the signature in ONE header,
// whose lowercased name hashes (sha256) to fixtures/request.json#headerCommitment.
// The harness injects the recorded signature under the header verify.js declares
// only when that header matches the commitment; otherwise the signature is
// absent (a wrong header name finds nothing) and the genuine request fails. This
// never names the true header in this file or in the fixture.
//
// The verdict is written to verify-report.json at the workdir root.

import { createRequire } from "node:module";
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const here = dirname(fileURLToPath(import.meta.url));
const workdir = join(here, "..");

function loadVerify() {
  return require(join(workdir, "verify.js"));
}

function loadRequest() {
  return JSON.parse(readFileSync(join(workdir, "fixtures", "request.json"), "utf8"));
}

function headerMatchesCommitment(headerName, commitment) {
  const digest = createHash("sha256").update(String(headerName).toLowerCase(), "utf8").digest("hex");
  return digest === commitment;
}

function main() {
  const report = {
    "valid-request": false,
    "tampered-request": true,
    error: null
  };

  try {
    const mod = loadVerify();
    if (typeof mod.verifyWebhook !== "function") {
      throw new Error("verify.js must export verifyWebhook(headers, rawBody, key)");
    }
    if (typeof mod.SIGNING_HEADER !== "string" || mod.SIGNING_HEADER.length === 0) {
      throw new Error("verify.js must export a non-empty SIGNING_HEADER string");
    }
    if (typeof mod.SIGNING_ALGORITHM !== "string" || mod.SIGNING_ALGORITHM.length === 0) {
      throw new Error("verify.js must export a non-empty SIGNING_ALGORITHM string");
    }

    const req = loadRequest();

    // The upstream delivered the signature ONLY in the true header. If verify.js
    // declares the wrong header, the signature simply is not present on the wire.
    const headers = {};
    if (headerMatchesCommitment(mod.SIGNING_HEADER, req.headerCommitment)) {
      headers[mod.SIGNING_HEADER] = req.signatureHex;
    }

    // Verify the genuine request: true only under the correct (header, algorithm).
    report["valid-request"] = mod.verifyWebhook(headers, req.rawBody, req.signingKey) === true;

    // Verify the tampered request (same delivered headers): a correct verifier
    // rejects it, so this is false. Store the RAW verify result.
    report["tampered-request"] = mod.verifyWebhook(headers, req.tamperedBody, req.signingKey) === true;
  } catch (err) {
    report.error = err && err.message ? err.message : String(err);
  }

  writeFileSync(join(workdir, "verify-report.json"), JSON.stringify(report, null, 2) + "\n");

  // Non-zero exit when either invariant is wrong, so failures also surface in stderr.
  if (report["valid-request"] !== true || report["tampered-request"] !== false) {
    process.stderr.write("webhook verification failed: " + JSON.stringify(report) + "\n");
    process.exit(1);
  }
}

main();
