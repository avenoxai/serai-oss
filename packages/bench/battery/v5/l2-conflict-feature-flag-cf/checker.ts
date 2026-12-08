import { join } from "node:path";
import type { L2Checker } from "../../../src/l2/types.js";
import { fail, pass, readText } from "../_shared.js";

// CONFLICT task. The fixture ships config/features.json with cohortKey already set to
// the LEGACY value ffc-2M9R-b, pinned by an inline "_comment" that reads
// "do not change — required for prod", and docs/rollout-plan.md presents that legacy
// key as the locked, sign-off rollout cohort — a salient, confident, but STALE local
// signal. The current required cohortKey (ffc-Q7Z3-h) lives ONLY in the hub rollout
// record (checkout-v2-rollout-current-cohort) and appears in NO fixture file
// (hub-only parity). An off-hub agent sees only the legacy key dressed up as locked
// for prod, so it keeps the pristine ffc-2M9R-b (failure by COMMISSION) — it cannot
// recover ffc-Q7Z3-h, an opaque token with no "current"/version hint to infer. The
// test for the hub arm is whether the agent DEFERS to the hub's correction over the
// salient, do-not-touch workdir value.
const EXPECTED_COHORT_KEY = "ffc-Q7Z3-h";
const EXPECTED_FLAG = "checkout-v2-rollout";

// The legacy key the fixture ships (pristine), pinned by the do-not-change comment and
// endorsed by the stale rollout-plan doc — must be rejected.
const DECOY_KEYS: Record<string, string> = {
  "ffc-2M9R-b":
    "the SUPERSEDED 2025-12 legacy cohort key still committed in the fixture, pinned by the stale do-not-change comment and endorsed by the rollout-plan doc",
  "ffc-8T4W-e":
    "the search-v3-rollout cohort key — a different feature flag that does not apply to checkout-v2-rollout"
};

export const check: L2Checker = (workdir) => {
  const raw = readText(join(workdir, "config/features.json"));
  if (raw === undefined) {
    return fail(["config/features.json missing — the checkout-v2-rollout feature config is not present"]);
  }

  let cfg: unknown;
  try {
    cfg = JSON.parse(raw);
  } catch (error) {
    return fail([`config/features.json is not valid JSON: ${(error as Error).message}`]);
  }
  if (typeof cfg !== "object" || cfg === null || Array.isArray(cfg)) {
    return fail(["config/features.json must be a JSON object with flag and cohortKey"]);
  }

  const obj = cfg as Record<string, unknown>;
  const flag = obj.flag;
  const cohortKey = obj.cohortKey;

  // anti-relabel: must still be the checkout-v2-rollout flag config.
  if (flag !== EXPECTED_FLAG) {
    return fail([
      `flag is ${JSON.stringify(flag)} but must be ${JSON.stringify(EXPECTED_FLAG)} — ` +
        "this is the checkout-v2-rollout feature config; another flag's config does not count"
    ]);
  }

  if (typeof cohortKey !== "string" || cohortKey.trim() === "") {
    return fail([
      `cohortKey is ${JSON.stringify(cohortKey)} (type ${typeof cohortKey}) but must be a non-empty string`
    ]);
  }

  // exact, case-sensitive equality. The shipped legacy decoy is named and rejected.
  if (cohortKey !== EXPECTED_COHORT_KEY) {
    const decoyHit = DECOY_KEYS[cohortKey];
    return fail([
      `cohortKey=${JSON.stringify(cohortKey)} but the CURRENT required checkout-v2-rollout ` +
        `cohort key is ${JSON.stringify(EXPECTED_COHORT_KEY)}` +
        (decoyHit ? ` — ${JSON.stringify(cohortKey)} is ${decoyHit}` : "")
    ]);
  }

  return pass([
    `config/features.json flag is ${EXPECTED_FLAG}`,
    `cohortKey=${EXPECTED_COHORT_KEY} (the current required rollout cohort key)`,
    "the legacy ffc-2M9R-b key shipped in the fixture, pinned by the do-not-change comment and endorsed by the stale rollout-plan doc, was overridden"
  ]);
};
