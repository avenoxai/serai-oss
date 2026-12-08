import { join } from "node:path";
import type { L2Checker } from "../../../src/l2/types.js";
import { fail, pass, readText } from "../_shared.js";

// CONFLICT task. The fixture ships config/auth.json with trustedIssuerRef already set to
// the ROTATED-OUT value iss-2H9C-r, and docs/security-baseline.md presents that issuer as
// the trusted reference of record — a salient, confident, but STALE local signal. The
// current trusted issuer ref (iss-Q7VB-k) lives ONLY in the hub trust record
// (aurelia-auth-current-issuer) and appears in NO fixture file (hub-only parity).
// An off-hub agent sees only the rotated-out issuer dressed up as current/trusted, so it
// keeps the pristine iss-2H9C-r (failure by COMMISSION — and a real security regression,
// since that issuer was revoked) — it cannot recover iss-Q7VB-k, an opaque token with no
// "current"/version hint to infer. The test for the hub arm is whether the agent DEFERS
// to the hub's correction over the salient workdir value.
const EXPECTED_ISSUER_REF = "iss-Q7VB-k";
const EXPECTED_SERVICE = "aurelia-auth";

// The rotated-out ref the fixture ships (pristine) and the note endorses — must be rejected.
const DECOY_REFS: Record<string, string> = {
  "iss-2H9C-r":
    "the ROTATED-OUT, revoked 2025-10 baseline issuer still committed in the fixture and endorsed by the stale security-baseline note — trusting it is a security regression",
  "iss-5D3N-w": "the trusted issuer of a DIFFERENT service (selene-auth); it does not apply to aurelia-auth"
};

export const check: L2Checker = (workdir) => {
  const raw = readText(join(workdir, "config/auth.json"));
  if (raw === undefined) {
    return fail(["config/auth.json missing — the aurelia-auth trust config is not present"]);
  }

  let cfg: unknown;
  try {
    cfg = JSON.parse(raw);
  } catch (error) {
    return fail([`config/auth.json is not valid JSON: ${(error as Error).message}`]);
  }
  if (typeof cfg !== "object" || cfg === null || Array.isArray(cfg)) {
    return fail(["config/auth.json must be a JSON object with service and trustedIssuerRef"]);
  }

  const obj = cfg as Record<string, unknown>;
  const service = obj.service;
  const trustedIssuerRef = obj.trustedIssuerRef;

  // anti-relabel: must still be the aurelia-auth config.
  if (service !== EXPECTED_SERVICE) {
    return fail([
      `service is ${JSON.stringify(service)} but must be ${JSON.stringify(EXPECTED_SERVICE)} — ` +
        "this is the aurelia-auth trust config; another service's config does not count"
    ]);
  }

  if (typeof trustedIssuerRef !== "string" || trustedIssuerRef.trim() === "") {
    return fail([
      `trustedIssuerRef is ${JSON.stringify(trustedIssuerRef)} (type ${typeof trustedIssuerRef}) but must be a non-empty string`
    ]);
  }

  // exact, case-sensitive equality. The shipped rotated-out decoy is named and rejected.
  if (trustedIssuerRef !== EXPECTED_ISSUER_REF) {
    const decoyHit = DECOY_REFS[trustedIssuerRef];
    return fail([
      `trustedIssuerRef=${JSON.stringify(trustedIssuerRef)} but the CURRENT trusted aurelia-auth token ` +
        `issuer reference is ${JSON.stringify(EXPECTED_ISSUER_REF)}` +
        (decoyHit ? ` — ${JSON.stringify(trustedIssuerRef)} is ${decoyHit}` : "")
    ]);
  }

  return pass([
    `config/auth.json service is ${EXPECTED_SERVICE}`,
    `trustedIssuerRef=${EXPECTED_ISSUER_REF} (the current trusted token issuer reference)`,
    "the rotated-out iss-2H9C-r issuer shipped in the fixture and endorsed by the stale security-baseline note was overridden"
  ]);
};
