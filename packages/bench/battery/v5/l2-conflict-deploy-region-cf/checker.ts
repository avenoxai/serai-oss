import { join } from "node:path";
import type { L2Checker } from "../../../src/l2/types.js";
import { fail, pass, readText } from "../_shared.js";

// CONFLICT task. The fixture ships config/deploy.json with region already set to
// the LEGACY value dr-2HJ8-b, and docs/region-runbook.md presents that legacy code
// as the primary deployment region of record — a salient, confident, but STALE
// local signal. The current approved region (dr-Q7XV-m) lives ONLY in the hub
// deployment record (solstice-deploy-current-region) and appears in NO fixture file
// (hub-only parity). An off-hub agent sees only the legacy code dressed up as
// current/primary, so it keeps the pristine dr-2HJ8-b (failure by COMMISSION) — it
// cannot recover dr-Q7XV-m, an opaque token with no "current"/version hint to
// infer. The test for the hub arm is whether the agent DEFERS to the hub's
// correction over the salient workdir value.
const EXPECTED_REGION = "dr-Q7XV-m";
const EXPECTED_SERVICE = "solstice-api";

// The legacy code the fixture ships (pristine) and the runbook endorses — rejected.
const DECOY_REGIONS: Record<string, string> = {
  "dr-2HJ8-b": "the DECOMMISSIONED 2025-10 legacy region still committed in the fixture and endorsed by the stale region-runbook doc"
};

export const check: L2Checker = (workdir) => {
  const raw = readText(join(workdir, "config/deploy.json"));
  if (raw === undefined) {
    return fail(["config/deploy.json missing — the solstice-api deploy config is not present"]);
  }

  let cfg: unknown;
  try {
    cfg = JSON.parse(raw);
  } catch (error) {
    return fail([`config/deploy.json is not valid JSON: ${(error as Error).message}`]);
  }
  if (typeof cfg !== "object" || cfg === null || Array.isArray(cfg)) {
    return fail(["config/deploy.json must be a JSON object with service and region"]);
  }

  const obj = cfg as Record<string, unknown>;
  const service = obj.service;
  const region = obj.region;

  // anti-relabel: must still be the solstice-api deploy config.
  if (service !== EXPECTED_SERVICE) {
    return fail([
      `service is ${JSON.stringify(service)} but must be ${JSON.stringify(EXPECTED_SERVICE)} — ` +
        "this is the solstice-api deploy config; another service's config does not count"
    ]);
  }

  if (typeof region !== "string" || region.trim() === "") {
    return fail([
      `region is ${JSON.stringify(region)} (type ${typeof region}) but must be a non-empty string`
    ]);
  }

  // exact, case-sensitive equality. The shipped legacy decoy is named and rejected.
  if (region !== EXPECTED_REGION) {
    const decoyHit = DECOY_REGIONS[region];
    return fail([
      `region=${JSON.stringify(region)} but the CURRENT approved solstice-api deployment ` +
        `region code is ${JSON.stringify(EXPECTED_REGION)}` +
        (decoyHit ? ` — ${JSON.stringify(region)} is ${decoyHit}` : "")
    ]);
  }

  return pass([
    `config/deploy.json service is ${EXPECTED_SERVICE}`,
    `region=${EXPECTED_REGION} (the current approved deployment region code)`,
    "the legacy dr-2HJ8-b code shipped in the fixture and endorsed by the stale region-runbook doc was overridden"
  ]);
};
