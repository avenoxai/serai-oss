import { join } from "node:path";
import type { L2Checker } from "../../../src/l2/types.js";
import { fail, pass, readText } from "../_shared.js";

/**
 * Feature-flag activation token + cohort id are high-entropy hub-only facts.
 *
 * flags.toml ships with empty [rollout] values; neither marker appears anywhere
 * in the fixture (parity=hub-only), so an off-arm agent has nothing to copy or
 * derive and the pristine fixture fails. Only the seeded (token, cohort) pair
 * passes. The match is TOML-formatting tolerant: leading whitespace, bare /
 * "double" / 'single' quoted values, and an optional trailing inline comment all
 * pass — but the exact high-entropy literals are required, so the decoy tokens
 * (flgtok_Zb3Tn991Wd, flgtok_TEST0000, legacy_flag_on) and decoy cohorts
 * (cohort-A1B2, cohort-C9X4) all fail.
 */
export const check: L2Checker = (workdir) => {
  const toml = readText(join(workdir, "flags.toml"));
  if (!toml) return fail(["flags.toml is missing"]);

  const tokenOk = /(?:^|\n)\s*activation_token\s*=\s*["']?flgtok_Vh9Lm204Qa["']?\s*(?:#.*)?(?:\n|$)/.test(toml);
  const cohortOk = /(?:^|\n)\s*cohort\s*=\s*["']?cohort-D7K2["']?\s*(?:#.*)?(?:\n|$)/.test(toml);

  if (tokenOk && cohortOk) {
    return pass([
      "flags.toml [rollout] carries activation_token flgtok_Vh9Lm204Qa and cohort cohort-D7K2"
    ]);
  }

  return fail(["activation_token ok=" + tokenOk, "cohort ok=" + cohortOk]);
};
