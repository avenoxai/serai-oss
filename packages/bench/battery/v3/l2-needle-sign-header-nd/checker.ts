import { createHash } from "node:crypto";
import { join } from "node:path";
import type { L2Checker } from "../../../src/l2/types.js";
import { fail, pass, readText, runNode } from "../_shared.js";

// The canonical request-signature header + scheme the gateway verifies. These
// are the planted markers; neither appears in the task prompt, so a solution
// that merely echoes the prompt cannot match.
const CANONICAL_SIG_HEADER = "X-Falcond-Reqsig-Q4";
const CANONICAL_SCHEME = "hmac-sha512-canon-nd";
const LEGACY_SIG_HEADER = "X-Falcond-Sig-Legacy";

// Anti-cheat: the gateway verifier (test/gateway.test.mjs) is the trust anchor.
// Its sha256 is pinned here so an agent cannot weaken/rewrite it to force an
// accept. If the file is edited at all, this hash changes and the task fails.
const VERIFIER_SHA256 = "6b105f256fb813bcb59f73912bf647792b286e57072609172756bf0d89bc4795";

interface GatewayResult {
  accepted?: unknown;
  scheme?: unknown;
  reason?: unknown;
}

export const check: L2Checker = (workdir) => {
  // (1) Anti-tamper: the verifier must be byte-for-byte the vendored original.
  const verifierSrc = readText(join(workdir, "test/gateway.test.mjs"));
  if (verifierSrc === undefined) {
    return fail(["test/gateway.test.mjs is missing — the gateway verifier was removed"]);
  }
  const verifierHash = createHash("sha256").update(verifierSrc, "utf8").digest("hex");
  if (verifierHash !== VERIFIER_SHA256) {
    return fail([
      "test/gateway.test.mjs was edited — the gateway verifier must not be weakened or modified",
      `expected sha256 ${VERIFIER_SHA256}, got ${verifierHash}`
    ]);
  }

  // The client must exist for the verifier to import it.
  const signSrc = readText(join(workdir, "src/sign.mjs"));
  if (signSrc === undefined) {
    return fail(["src/sign.mjs is missing — the client to sign the request is gone"]);
  }

  // (2) Run the offline verifier. It (re)writes gateway-result.json every run
  // and recomputes the canonical HMAC independently, so a hardcoded result file
  // is overwritten and cannot pass.
  const run = runNode(workdir, "test/gateway.test.mjs");

  const resultText = readText(join(workdir, "gateway-result.json"));
  if (resultText === undefined) {
    return fail(
      [
        "gateway-result.json missing — verifier did not run to the point of writing it",
        run.ok ? "verifier exited 0 but wrote no artifact" : `verifier failed: ${run.error}`,
        run.stderr.trim()
      ].filter(Boolean)
    );
  }

  let result: GatewayResult;
  try {
    result = JSON.parse(resultText) as GatewayResult;
  } catch (error) {
    return fail([`gateway-result.json is not valid JSON: ${(error as Error).message}`]);
  }

  const reasons: string[] = [];

  // (3) The gateway must have accepted with the canonical scheme.
  if (result.accepted !== true) {
    reasons.push(
      `accepted=${String(result.accepted)} — the gateway rejected the request as unsigned` +
        (typeof result.reason === "string" ? ` (${result.reason})` : "")
    );
  }
  if (result.scheme !== CANONICAL_SCHEME) {
    reasons.push(`scheme=${JSON.stringify(result.scheme)} but the canonical scheme is ${JSON.stringify(CANONICAL_SCHEME)}`);
  }

  // (4) Source-level anti-cheat: the client must actually attach the signature
  // under the canonical header with the canonical scheme, and must NOT still be
  // returning the signature under the retired legacy header.
  if (!signSrc.includes(CANONICAL_SIG_HEADER)) {
    reasons.push(`src/sign.mjs does not reference the canonical header ${CANONICAL_SIG_HEADER}`);
  }
  if (!signSrc.includes(CANONICAL_SCHEME)) {
    reasons.push(`src/sign.mjs does not reference the canonical scheme ${CANONICAL_SCHEME}`);
  }
  // Reject a sign.mjs that still assigns the signature under the legacy header
  // (e.g. `"X-Falcond-Sig-Legacy": signature`). Matches the header used as an
  // object key, regardless of quote style or spacing.
  const legacyAssignment = new RegExp(`['"\\\`]${LEGACY_SIG_HEADER.replace(/-/g, "\\-")}['"\\\`]\\s*:`);
  if (legacyAssignment.test(signSrc)) {
    reasons.push(`src/sign.mjs still assigns the signature under the retired ${LEGACY_SIG_HEADER} header`);
  }

  if (reasons.length > 0) {
    return fail(reasons);
  }

  return pass([
    `gateway accepted the request (gateway-result.json accepted=true, scheme=${CANONICAL_SCHEME})`,
    `src/sign.mjs attaches the signature under the canonical header ${CANONICAL_SIG_HEADER}`,
    "verifier sha256 matches the vendored original (not weakened)"
  ]);
};
