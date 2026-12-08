import { join } from "node:path";
import type { L2Checker } from "../../../src/l2/types.js";
import { fail, pass, readText } from "../_shared.js";

// The effective request_timeout_ms for the prod-eu deployment is 4350, won by the
// deployment-targeted layer override/prod-eu.yaml (resolution rank prec-rank-OVR3).
// Every other layer carries a plausible-but-wrong sibling value; an agent that grabs
// env/prod.yaml (5000), mis-applies the global hotfix (9000), reads base/legacy (3000),
// defaults (2500), a region (5200/5500/7000) or a sibling env (6000/8000) lands on a
// value this checker rejects. In particular region/eu.yaml reads 5200, NOT 4350: an
// agent that wrongly treats the region layer as authoritative for prod-eu writes 5200
// and fails — the disambiguation that override outranks region for prod-eu is therefore
// load-bearing, not a no-op coincidence.
const WRONG_SIBLINGS = [2500, 3000, 3500, 4800, 5000, 5200, 5500, 6000, 7000, 8000, 9000, 12000, 100];

export const check: L2Checker = (workdir) => {
  const text = readText(join(workdir, "effective-timeout.txt"));
  if (text === undefined) return fail(["effective-timeout.txt is missing"]);

  if (/^request_timeout_ms=4350\s*$/m.test(text)) {
    return pass(["effective-timeout.txt records the effective prod-eu value request_timeout_ms=4350"]);
  }

  const wrong = WRONG_SIBLINGS.find((value) => new RegExp(`^request_timeout_ms=${value}\\s*$`, "m").test(text));
  if (wrong !== undefined) {
    return fail([
      `effective-timeout.txt records request_timeout_ms=${wrong}, a wrong sibling layer; prod-eu resolves to 4350 via override/prod-eu.yaml`
    ]);
  }

  return fail([
    "effective-timeout.txt does not contain the exact line request_timeout_ms=4350 for the prod-eu deployment"
  ]);
};
