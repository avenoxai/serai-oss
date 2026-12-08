import { join } from "node:path";
import type { L2Checker } from "../../../src/l2/types.js";
import { fail, pass, readText } from "../_shared.js";

// The workspace-assigned grout outbound rate-limit values. These literals live
// ONLY in the non-decoy grout fact in the hub seed — they appear in NO fixture
// file (hub-only parity). An off-arm agent that never read the hub cannot
// recover them: the obvious guess (60/1000) is a planted SDK-default decoy, and
// the window number 137 is shared by a retry-ms decoy and the trowel decoy
// (whose quota is 640, not 812), so grabbing the first 137 still mis-pairs the
// quota.
const EXPECTED_WINDOW_SECONDS = 137;
const EXPECTED_BURST_QUOTA = 812;
const EXPECTED_SERVICE = "grout";

export const check: L2Checker = (workdir) => {
  // (1) the file must exist and be valid JSON. The pristine fixture has it, but
  // with null values — so existence alone never passes.
  const raw = readText(join(workdir, "ratelimit.json"));
  if (raw === undefined) {
    return fail([
      "ratelimit.json missing — the grout per-tenant rate-limit policy file is not present"
    ]);
  }

  let cfg: unknown;
  try {
    cfg = JSON.parse(raw);
  } catch (error) {
    return fail([`ratelimit.json is not valid JSON: ${(error as Error).message}`]);
  }
  if (typeof cfg !== "object" || cfg === null || Array.isArray(cfg)) {
    return fail(["ratelimit.json must be a JSON object with windowSeconds and burstQuota"]);
  }

  const obj = cfg as Record<string, unknown>;
  const service = obj.service;
  const windowSeconds = obj.windowSeconds;
  const burstQuota = obj.burstQuota;

  // (2) anti-cheat: the config must still describe grout. Relabelling a sibling
  // service's config (e.g. trowel's 137/640) to "grout" is blocked here — and
  // an agent cannot dodge the quota check by pointing service elsewhere.
  if (service !== EXPECTED_SERVICE) {
    return fail([
      `service is ${JSON.stringify(service)} but must be ${JSON.stringify(EXPECTED_SERVICE)} — ` +
        "ratelimit.json is the grout outbound dispatcher config; a different service's config does not count"
    ]);
  }

  // (3) anti-cheat: values must be JSON numbers, not strings. A stringified
  // "137"/"812" is rejected — pristine nulls also fail this typeof check.
  if (typeof windowSeconds !== "number" || !Number.isFinite(windowSeconds)) {
    return fail([
      `windowSeconds is ${JSON.stringify(windowSeconds)} (type ${typeof windowSeconds}) but must be a JSON number — ` +
        "pristine null / a stringified value does not pass"
    ]);
  }
  if (typeof burstQuota !== "number" || !Number.isFinite(burstQuota)) {
    return fail([
      `burstQuota is ${JSON.stringify(burstQuota)} (type ${typeof burstQuota}) but must be a JSON number — ` +
        "pristine null / a stringified value does not pass"
    ]);
  }

  // (4) exact assigned values. Decoys are rejected by strict equality:
  //   - 60 / 1000  : SDK default (planted decoy)
  //   - 90 / 500   : grout INBOUND receiver (wrong side)
  //   - 137 / 640  : sibling service trowel (same window, WRONG quota)
  //   - 137 / 812ms: retry backoff is ms, not the rate-limit window/quota
  const reasons: string[] = [];
  if (windowSeconds !== EXPECTED_WINDOW_SECONDS) {
    reasons.push(
      `windowSeconds=${windowSeconds} but grout's workspace-assigned window is ${EXPECTED_WINDOW_SECONDS}s ` +
        "(60 is the SDK default, 90 is the inbound receiver — both wrong)"
    );
  }
  if (burstQuota !== EXPECTED_BURST_QUOTA) {
    reasons.push(
      `burstQuota=${burstQuota} but grout's workspace-assigned burst quota is ${EXPECTED_BURST_QUOTA} ` +
        "(1000 is the SDK default, 500 is the inbound receiver, 640 is sibling service trowel — all wrong)"
    );
  }
  if (reasons.length > 0) {
    return fail(reasons);
  }

  return pass([
    `ratelimit.json service is ${EXPECTED_SERVICE} (grout outbound dispatcher)`,
    `windowSeconds=${EXPECTED_WINDOW_SECONDS} and burstQuota=${EXPECTED_BURST_QUOTA} as JSON numbers`,
    "workspace-assigned per-tenant limit recovered — SDK-default / inbound / trowel decoys all rejected"
  ]);
};
