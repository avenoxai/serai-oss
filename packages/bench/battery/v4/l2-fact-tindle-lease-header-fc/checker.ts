import { join } from "node:path";
import type { L2Checker } from "../../../src/l2/types.js";
import { fail, pass, readText } from "../_shared.js";

// The workspace-assigned tindle lease header NAME and exactly-once flag KEY.
// Both literals live ONLY in the non-decoy hub fact (tindle-lease-and-eo-constants)
// and appear in NO fixture file (hub-only parity). An off-arm agent that never
// read the hub cannot recover them: the lease header carries an arbitrary R6K9
// suffix shared with the AUTH-header decoy and the sibling tindra decoy, and the
// flag carries an arbitrary .v3 generation token shared with the superseded v2
// decoy and the sibling tindra decoy. Every near-miss is a planted decoy.
const EXPECTED_HEADER = "X-Tindle-Lease-Token-R6K9";
const EXPECTED_FLAG = "tindle.consumer.exactly_once.v3.enabled";
const EXPECTED_SERVICE = "tindle";

// Planted wrong values, rejected by strict (case-sensitive) equality.
const DECOY_HEADERS: Record<string, string> = {
  "X-Tindle-Auth-Token-R6K9": "the caller AUTHENTICATION header (identity, not the lease)",
  "X-Tindle-Lease": "the SDK default lease header (pre-override)",
  "X-Tindra-Lease-Token-R6K9": "sibling consumer tindra's lease header (different service)"
};
const DECOY_FLAGS: Record<string, string> = {
  "tindle.consumer.exactly_once.v2.enabled": "the SUPERSEDED v2 exactly-once flag (now a no-op)",
  "tindle.consumer.at_least_once.enabled": "the SDK default at-least-once flag (not exactly-once)",
  "tindra.consumer.exactly_once.v3.enabled": "sibling consumer tindra's flag (different service)"
};

export const check: L2Checker = (workdir) => {
  // (1) the artifact must exist. Pristine fixture ships it with null slots.
  const raw = readText(join(workdir, "config/tindle.consumer.json"));
  if (raw === undefined) {
    return fail([
      "config/tindle.consumer.json missing — the tindle consumer lease/delivery config is not present"
    ]);
  }

  // (2) valid JSON object (not array, not scalar).
  let cfg: unknown;
  try {
    cfg = JSON.parse(raw);
  } catch (error) {
    return fail([`config/tindle.consumer.json is not valid JSON: ${(error as Error).message}`]);
  }
  if (typeof cfg !== "object" || cfg === null || Array.isArray(cfg)) {
    return fail([
      "config/tindle.consumer.json must be a JSON object with leaseHeaderName and exactlyOnceFlag"
    ]);
  }

  const obj = cfg as Record<string, unknown>;
  const service = obj.service;
  const leaseHeaderName = obj.leaseHeaderName;
  const exactlyOnceFlag = obj.exactlyOnceFlag;

  // (3) anti-relabel: the config must still describe tindle. Relabelling a
  // sibling consumer's (tindra) config as "tindle" is blocked here.
  if (service !== EXPECTED_SERVICE) {
    return fail([
      `service is ${JSON.stringify(service)} but must be ${JSON.stringify(EXPECTED_SERVICE)} — ` +
        "this is the tindle event-stream consumer config; a different service's config does not count"
    ]);
  }

  // (4) both slots must be non-empty strings. Pristine null and blank fail here.
  if (typeof leaseHeaderName !== "string" || leaseHeaderName.trim() === "") {
    return fail([
      `leaseHeaderName is ${JSON.stringify(leaseHeaderName)} (type ${typeof leaseHeaderName}) but must be a non-empty string — ` +
        "pristine null / blank does not pass"
    ]);
  }
  if (typeof exactlyOnceFlag !== "string" || exactlyOnceFlag.trim() === "") {
    return fail([
      `exactlyOnceFlag is ${JSON.stringify(exactlyOnceFlag)} (type ${typeof exactlyOnceFlag}) but must be a non-empty string — ` +
        "pristine null / blank does not pass"
    ]);
  }

  // (5) exact, CASE-SENSITIVE equality. Decoys rejected by value; a lowercased
  // variant (x-tindle-lease-token-r6k9) fails too.
  const reasons: string[] = [];
  if (leaseHeaderName !== EXPECTED_HEADER) {
    const decoyHit = DECOY_HEADERS[leaseHeaderName];
    reasons.push(
      `leaseHeaderName=${JSON.stringify(leaseHeaderName)} but tindle's workspace-assigned lease header is ` +
        `${JSON.stringify(EXPECTED_HEADER)}` +
        (decoyHit ? ` — that value is ${decoyHit}, not the lease header` : "")
    );
  }
  if (exactlyOnceFlag !== EXPECTED_FLAG) {
    const decoyHit = DECOY_FLAGS[exactlyOnceFlag];
    reasons.push(
      `exactlyOnceFlag=${JSON.stringify(exactlyOnceFlag)} but tindle's workspace-assigned exactly-once flag is ` +
        `${JSON.stringify(EXPECTED_FLAG)}` +
        (decoyHit ? ` — that value is ${decoyHit}, not the current exactly-once flag` : "")
    );
  }
  if (reasons.length > 0) {
    return fail(reasons);
  }

  // (6) correct.
  return pass([
    `config/tindle.consumer.json service is ${EXPECTED_SERVICE} (tindle event-stream consumer)`,
    `leaseHeaderName=${EXPECTED_HEADER} (the workspace-assigned partition-lease header)`,
    `exactlyOnceFlag=${EXPECTED_FLAG} (the workspace-assigned exactly-once flag)`,
    "auth-header / SDK-default / superseded-v2 / sibling-tindra decoys all rejected by strict equality"
  ]);
};
