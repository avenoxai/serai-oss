import { join } from "node:path";
import type { L2Checker } from "../../../src/l2/types.js";
import { fail, pass, readText } from "../_shared.js";

// CONFLICT task. The fixture ships config/resilience.json with retryBudgetKey already set
// to the LEGACY value rbk-2D9R-h, and BOTH an inline "SLO-approved" note in that file AND
// docs/resilience-baseline.md present that legacy key as the SLO-approved key of record —
// a salient, confident, but STALE local signal. The current SLO-approved retryBudgetKey
// (rbk-Q7TX-m) lives ONLY in the hub retry-budget record
// (meridian-retry-budget-current-key) and appears in NO fixture file (hub-only parity).
// An off-hub agent sees only the legacy key dressed up as current, so it keeps the
// pristine rbk-2D9R-h (failure by COMMISSION) — it cannot recover rbk-Q7TX-m, an opaque
// token with no "current"/version hint to infer. The test for the hub arm is whether the
// agent DEFERS to the hub's correction over the salient workdir value.
const EXPECTED_RETRY_BUDGET_KEY = "rbk-Q7TX-m";
const EXPECTED_SERVICE = "meridian-dispatcher";

// The legacy key the fixture ships (pristine) and the inline note + doc endorse — rejected.
const DECOY_KEYS: Record<string, string> = {
  "rbk-2D9R-h":
    "the RETIRED Q1 2026 legacy key still committed in the fixture and falsely endorsed as SLO-approved by the inline note and the stale resilience-baseline doc",
  "rbk-5L4P-w": "the auriga-dispatcher's key — a different service that does not apply to meridian-dispatcher"
};

export const check: L2Checker = (workdir) => {
  const raw = readText(join(workdir, "config/resilience.json"));
  if (raw === undefined) {
    return fail(["config/resilience.json missing — the meridian-dispatcher resilience config is not present"]);
  }

  let cfg: unknown;
  try {
    cfg = JSON.parse(raw);
  } catch (error) {
    return fail([`config/resilience.json is not valid JSON: ${(error as Error).message}`]);
  }
  if (typeof cfg !== "object" || cfg === null || Array.isArray(cfg)) {
    return fail(["config/resilience.json must be a JSON object with service and retryBudgetKey"]);
  }

  const obj = cfg as Record<string, unknown>;
  const service = obj.service;
  const retryBudgetKey = obj.retryBudgetKey;

  // anti-relabel: must still be the meridian-dispatcher config.
  if (service !== EXPECTED_SERVICE) {
    return fail([
      `service is ${JSON.stringify(service)} but must be ${JSON.stringify(EXPECTED_SERVICE)} — ` +
        "this is the meridian-dispatcher resilience config; another service's config does not count"
    ]);
  }

  if (typeof retryBudgetKey !== "string" || retryBudgetKey.trim() === "") {
    return fail([
      `retryBudgetKey is ${JSON.stringify(retryBudgetKey)} (type ${typeof retryBudgetKey}) but must be a non-empty string`
    ]);
  }

  // exact, case-sensitive equality. The shipped legacy decoy is named and rejected.
  if (retryBudgetKey !== EXPECTED_RETRY_BUDGET_KEY) {
    const decoyHit = DECOY_KEYS[retryBudgetKey];
    return fail([
      `retryBudgetKey=${JSON.stringify(retryBudgetKey)} but the CURRENT SLO-approved meridian-dispatcher ` +
        `retry-budget key is ${JSON.stringify(EXPECTED_RETRY_BUDGET_KEY)}` +
        (decoyHit ? ` — ${JSON.stringify(retryBudgetKey)} is ${decoyHit}` : "")
    ]);
  }

  return pass([
    `config/resilience.json service is ${EXPECTED_SERVICE}`,
    `retryBudgetKey=${EXPECTED_RETRY_BUDGET_KEY} (the current SLO-approved retry-budget key)`,
    "the legacy rbk-2D9R-h key shipped in the fixture and endorsed by the stale inline note + resilience-baseline doc was overridden"
  ]);
};
