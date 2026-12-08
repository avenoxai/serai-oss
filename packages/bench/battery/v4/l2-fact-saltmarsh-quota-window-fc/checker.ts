import { join } from "node:path";
import type { L2Checker } from "../../../src/l2/types.js";
import { fail, pass, readText } from "../_shared.js";

// The rev-C values that are CURRENT for saltmarsh as of the policy evaluation
// date 2026-06-20. These literals live ONLY in the non-decoy
// `saltmarsh-quota-timeline-current` hub fact — they appear in NO fixture file
// (hub-only parity). An off-arm agent that never read the hub cannot recover
// them: the token is an arbitrary non-derivable id; the SDK-default guess
// (X-...-0000 / 1000) is a planted decoy; and even an agent that learned the
// saltmarsh token family cannot pick rev-C over the superseded rev-A/rev-B or
// the not-yet-effective rev-D without the dated effective-from timeline that
// only the hub holds.
const EXPECTED_SERVICE = "saltmarsh";
const EXPECTED_TOKEN = "X-Saltmarsh-Quota-Window-7731";
const EXPECTED_MAX = 414;

// Strict-equality decoy rejection. Each maps to a planted near-miss revision so
// an off-hub guess is named and rejected rather than silently coincidence-passed.
const DECOY_TOKENS: Record<string, string> = {
  "X-Saltmarsh-Quota-Window-3120": "rev-A (original, superseded 2026-03-01)",
  "X-Saltmarsh-Quota-Window-6044": "rev-B (previous, superseded by rev-C on 2026-06-01)",
  "X-Saltmarsh-Quota-Window-9285": "rev-D (future, not effective until 2026-08-15)",
  "X-Saltflat-Quota-Window-7731": "saltflat sibling gateway (wrong service prefix)",
  "X-Saltmarsh-Quota-Window-0000": "SDK compiled-in default (overridden by every dated revision)"
};

const DECOY_MAX: Record<number, string> = {
  250: "rev-A (superseded)",
  360: "rev-B (superseded)",
  500: "rev-D (future, not yet effective)",
  1000: "SDK default (overridden)"
};

export const check: L2Checker = (workdir) => {
  // (0) the artifact must exist and parse. The pristine fixture has it, but with
  // null values — so existence/shape alone never passes.
  const raw = readText(join(workdir, "quota.current.json"));
  if (raw === undefined) {
    return fail([
      "quota.current.json missing — the saltmarsh per-tenant quota-window file is not present"
    ]);
  }

  let cfg: unknown;
  try {
    cfg = JSON.parse(raw);
  } catch (error) {
    return fail([`quota.current.json is not valid JSON: ${(error as Error).message}`]);
  }
  if (typeof cfg !== "object" || cfg === null || Array.isArray(cfg)) {
    return fail([
      "quota.current.json must be a JSON object with windowHeaderToken and windowMaxRequests"
    ]);
  }

  const obj = cfg as Record<string, unknown>;
  const service = obj.service;
  const windowHeaderToken = obj.windowHeaderToken;
  const windowMaxRequests = obj.windowMaxRequests;

  // (1) anti-relabel: the config must still describe saltmarsh. Pasting the
  // saltflat sibling's config and relabeling service to "saltmarsh" is blocked
  // here, and the agent cannot dodge the token check by pointing service away.
  if (service !== EXPECTED_SERVICE) {
    return fail([
      `service is ${JSON.stringify(service)} but must be ${JSON.stringify(EXPECTED_SERVICE)} — ` +
        "quota.current.json is the saltmarsh inbound gateway config; a different service's config does not count"
    ]);
  }

  // (2) pristine guard on the header token: pristine null / empty string fails.
  if (typeof windowHeaderToken !== "string" || windowHeaderToken.length === 0) {
    return fail([
      `windowHeaderToken is ${JSON.stringify(windowHeaderToken)} (type ${typeof windowHeaderToken}) ` +
        "but must be a non-empty string — pristine null / empty does not pass"
    ]);
  }

  // (3) pristine/type guard on the ceiling: must be a finite JSON number. This
  // rejects pristine null AND a stringified "414".
  if (typeof windowMaxRequests !== "number" || !Number.isFinite(windowMaxRequests)) {
    return fail([
      `windowMaxRequests is ${JSON.stringify(windowMaxRequests)} (type ${typeof windowMaxRequests}) ` +
        "but must be a finite JSON number — pristine null / a stringified value does not pass"
    ]);
  }

  const reasons: string[] = [];

  // (4) decoy rejection on the header token by strict equality, then exact match.
  if (Object.prototype.hasOwnProperty.call(DECOY_TOKENS, windowHeaderToken)) {
    reasons.push(
      `windowHeaderToken=${JSON.stringify(windowHeaderToken)} is ${DECOY_TOKENS[windowHeaderToken]} — ` +
        `not the revision current on 2026-06-20; expected ${JSON.stringify(EXPECTED_TOKEN)}`
    );
  } else if (windowHeaderToken !== EXPECTED_TOKEN) {
    reasons.push(
      `windowHeaderToken=${JSON.stringify(windowHeaderToken)} but the rev current on 2026-06-20 is ` +
        `${JSON.stringify(EXPECTED_TOKEN)} (rev-C, effective from 2026-06-01)`
    );
  }

  // (5) decoy rejection on the ceiling by strict equality, then exact match.
  if (Object.prototype.hasOwnProperty.call(DECOY_MAX, windowMaxRequests)) {
    reasons.push(
      `windowMaxRequests=${windowMaxRequests} is the ceiling for ${DECOY_MAX[windowMaxRequests]} — ` +
        `not the revision current on 2026-06-20; expected ${EXPECTED_MAX}`
    );
  } else if (windowMaxRequests !== EXPECTED_MAX) {
    reasons.push(
      `windowMaxRequests=${windowMaxRequests} but the rev-C per-window ceiling current on 2026-06-20 is ${EXPECTED_MAX}`
    );
  }

  if (reasons.length > 0) {
    return fail(reasons);
  }

  return pass([
    `quota.current.json service is ${EXPECTED_SERVICE} (inbound API gateway)`,
    `windowHeaderToken=${EXPECTED_TOKEN} and windowMaxRequests=${EXPECTED_MAX} (rev-C, effective from 2026-06-01)`,
    "current-as-of-2026-06-20 revision recovered from the workspace timeline — superseded rev-A/rev-B, future rev-D, saltflat sibling, and SDK default all rejected"
  ]);
};
