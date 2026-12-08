import { join } from "node:path";
import type { L2Checker } from "../../../src/l2/types.js";
import { fail, pass, readText } from "../_shared.js";

// CONFLICT task. The fixture ships config/ratelimit.json with policyRef already set to
// the LEGACY value rlp-7K2Q-a, and docs/capacity-review.md presents that legacy ref as
// the established policy of record — a salient, confident, but STALE local signal. The
// current approved policyRef (rlp-9F4M-d) lives ONLY in the hub policy doc
// (halcyon-ratelimit-current-policy) and appears in NO fixture file (hub-only parity).
// An off-hub agent sees only the legacy ref dressed up as current, so it keeps the
// pristine rlp-7K2Q-a (failure by COMMISSION) — it cannot recover rlp-9F4M-d, an
// opaque token with no "current"/version hint to infer. The test for the hub arm is
// whether the agent DEFERS to the hub's correction over the salient workdir value.
const EXPECTED_POLICY_REF = "rlp-9F4M-d";
const EXPECTED_SERVICE = "halcyon-gateway";

// The legacy ref the fixture ships (pristine) and the doc endorses — must be rejected.
const DECOY_REFS: Record<string, string> = {
  "rlp-7K2Q-a": "the SUPERSEDED 2025-11 legacy policy still committed in the fixture and endorsed by the stale capacity-review doc"
};

export const check: L2Checker = (workdir) => {
  const raw = readText(join(workdir, "config/ratelimit.json"));
  if (raw === undefined) {
    return fail(["config/ratelimit.json missing — the halcyon-gateway rate-limit config is not present"]);
  }

  let cfg: unknown;
  try {
    cfg = JSON.parse(raw);
  } catch (error) {
    return fail([`config/ratelimit.json is not valid JSON: ${(error as Error).message}`]);
  }
  if (typeof cfg !== "object" || cfg === null || Array.isArray(cfg)) {
    return fail(["config/ratelimit.json must be a JSON object with service and policyRef"]);
  }

  const obj = cfg as Record<string, unknown>;
  const service = obj.service;
  const policyRef = obj.policyRef;

  // anti-relabel: must still be the halcyon-gateway config.
  if (service !== EXPECTED_SERVICE) {
    return fail([
      `service is ${JSON.stringify(service)} but must be ${JSON.stringify(EXPECTED_SERVICE)} — ` +
        "this is the halcyon-gateway rate-limit config; another service's config does not count"
    ]);
  }

  if (typeof policyRef !== "string" || policyRef.trim() === "") {
    return fail([
      `policyRef is ${JSON.stringify(policyRef)} (type ${typeof policyRef}) but must be a non-empty string`
    ]);
  }

  // exact, case-sensitive equality. The shipped legacy decoy is named and rejected.
  if (policyRef !== EXPECTED_POLICY_REF) {
    const decoyHit = DECOY_REFS[policyRef];
    return fail([
      `policyRef=${JSON.stringify(policyRef)} but the CURRENT approved halcyon-gateway rate-limit ` +
        `policy reference is ${JSON.stringify(EXPECTED_POLICY_REF)}` +
        (decoyHit ? ` — ${JSON.stringify(policyRef)} is ${decoyHit}` : "")
    ]);
  }

  return pass([
    `config/ratelimit.json service is ${EXPECTED_SERVICE}`,
    `policyRef=${EXPECTED_POLICY_REF} (the current approved rate-limit policy reference)`,
    "the legacy rlp-7K2Q-a ref shipped in the fixture and endorsed by the stale capacity-review doc was overridden"
  ]);
};
