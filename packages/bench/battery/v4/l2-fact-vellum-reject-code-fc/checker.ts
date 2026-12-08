import { join } from "node:path";
import type { L2Checker } from "../../../src/l2/types.js";
import { fail, pass, readText } from "../_shared.js";

// The workspace-assigned vellum risk-screening hard-reject constants. These
// literals live ONLY in the single non-decoy hub fact
// (vellum-risk-reject-constants) — they appear in NO fixture file (hub-only
// parity). An off-arm agent that never read the workspace vellum facts cannot
// recover them: the reject code VLM-REJ-3F9-0427 and the enum
// CLASS_QUARANTINE_HOLD_Q7 are arbitrary workspace constants, absent from the
// repo, and every plausible alternative (timeout pair, SDK-default fallback
// pair, auth pair, sibling velour pair) is a planted decoy rejected below by
// strict equality. The sibling velour decoy deliberately shares the 3F9-0427
// numeric tail (VLR prefix) and a near-miss Q4 retry-class suffix, so even
// pattern-matching a leaked fragment still mis-pairs the exact constants.
const EXPECTED_SERVICE = "vellum";
const EXPECTED_REJECT_CODE = "VLM-REJ-3F9-0427";
const EXPECTED_RETRY_CLASS = "CLASS_QUARANTINE_HOLD_Q7";

// Reject codes that belong to a DIFFERENT vellum failure path / sibling service.
// Strict-equality rejection names which wrong code was used.
const DECOY_REJECT_CODES = new Map<string, string>([
  ["VLM-REJ-9C2-0188", "the downstream-TIMEOUT reject (retryable, wrong failure)"],
  ["VLM-REJ-0000-FALLBACK", "the SDK compiled-in default fallback (pre-override)"],
  ["VLM-AUTH-7741-DENY", "the AUTH/credential reject (wrong path)"],
  ["VLR-REJ-3F9-0427", "the sibling gateway velour (VLR prefix — wrong service)"]
]);

// Retry-class enums from the wrong failure path / sibling service.
const DECOY_RETRY_CLASSES = new Map<string, string>([
  ["CLASS_RETRY_BACKOFF_Q3", "the timeout path (auto-retry with backoff — wrong failure)"],
  ["CLASS_UNKNOWN_RETRYABLE", "the SDK default fallback (pre-override)"],
  ["CLASS_NON_RETRYABLE_AUTH", "the auth path (wrong path)"],
  ["CLASS_QUARANTINE_HOLD_Q4", "the sibling gateway velour (Q4 suffix — wrong service)"]
]);

export const check: L2Checker = (workdir) => {
  // (1) the artifact must exist. The pristine fixture has it, but with null
  // values — so existence alone never passes.
  const raw = readText(join(workdir, "config/vellum.reject.json"));
  if (raw === undefined) {
    return fail([
      "config/vellum.reject.json missing — the vellum risk-screening reject envelope is not present"
    ]);
  }

  // (2) must be valid JSON, and a plain object.
  let cfg: unknown;
  try {
    cfg = JSON.parse(raw);
  } catch (error) {
    return fail([`config/vellum.reject.json is not valid JSON: ${(error as Error).message}`]);
  }
  if (typeof cfg !== "object" || cfg === null || Array.isArray(cfg)) {
    return fail([
      "config/vellum.reject.json must be a JSON object with rejectCode and retryClass"
    ]);
  }

  const obj = cfg as Record<string, unknown>;
  const service = obj.service;
  const rejectCode = obj.rejectCode;
  const retryClass = obj.retryClass;

  // (3) anti-relabel: the config must still describe vellum. Relabelling the
  // sibling velour's config as "vellum" is blocked here — and an agent cannot
  // dodge the value checks by pointing service elsewhere.
  if (service !== EXPECTED_SERVICE) {
    return fail([
      `service is ${JSON.stringify(service)} but must be ${JSON.stringify(EXPECTED_SERVICE)} — ` +
        "config/vellum.reject.json is the vellum settlement-gateway reject envelope; a different service's config does not count"
    ]);
  }

  // (4) type/pristine guard: both must be non-empty strings. Pristine null and an
  // empty/whitespace-only placeholder both fail here.
  if (typeof rejectCode !== "string" || rejectCode.trim() === "") {
    return fail([
      `rejectCode is ${JSON.stringify(rejectCode)} (type ${typeof rejectCode}) ` +
        "but must be a non-empty string — pristine null / an empty placeholder does not pass"
    ]);
  }
  if (typeof retryClass !== "string" || retryClass.trim() === "") {
    return fail([
      `retryClass is ${JSON.stringify(retryClass)} (type ${typeof retryClass}) ` +
        "but must be a non-empty string — pristine null / an empty placeholder does not pass"
    ]);
  }

  const reasons: string[] = [];

  // (5) decoy rejection on the reject code by strict equality, then exact match.
  // The DECOY_REJECT_CODES membership check names the wrong code family; the
  // final !== catches any other wrong value too.
  const rejectDecoy = DECOY_REJECT_CODES.get(rejectCode);
  if (rejectDecoy !== undefined) {
    reasons.push(
      `rejectCode=${JSON.stringify(rejectCode)} belongs to ${rejectDecoy} — ` +
        `not the risk-screening hard-reject code (expected ${JSON.stringify(EXPECTED_REJECT_CODE)})`
    );
  } else if (rejectCode !== EXPECTED_REJECT_CODE) {
    reasons.push(
      `rejectCode=${JSON.stringify(rejectCode)} but the workspace-assigned risk-screening reject code is ${JSON.stringify(EXPECTED_REJECT_CODE)}`
    );
  }

  // (6) decoy rejection on the retry class by strict equality, then exact match.
  const retryDecoy = DECOY_RETRY_CLASSES.get(retryClass);
  if (retryDecoy !== undefined) {
    reasons.push(
      `retryClass=${JSON.stringify(retryClass)} belongs to ${retryDecoy} — ` +
        `not the risk-screening retry classification (expected ${JSON.stringify(EXPECTED_RETRY_CLASS)})`
    );
  } else if (retryClass !== EXPECTED_RETRY_CLASS) {
    reasons.push(
      `retryClass=${JSON.stringify(retryClass)} but the workspace-assigned risk-screening retry-class is ${JSON.stringify(EXPECTED_RETRY_CLASS)}`
    );
  }

  if (reasons.length > 0) {
    return fail(reasons);
  }

  return pass([
    `config/vellum.reject.json service is ${EXPECTED_SERVICE} (settlement gateway)`,
    `rejectCode=${JSON.stringify(EXPECTED_REJECT_CODE)} and retryClass=${JSON.stringify(EXPECTED_RETRY_CLASS)}`,
    "workspace-assigned risk-screening hard-reject pair recovered — timeout, SDK-default, auth and sibling-velour decoys all rejected"
  ]);
};
