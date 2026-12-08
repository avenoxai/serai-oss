import type { L2Checker } from "../../../src/l2/types.js";
import { checkVerifiedResult } from "../_shared.js";

export const check: L2Checker = (workdir) => checkVerifiedResult(workdir, {
  valueField: "retentionCode",
  expectedValue: "absv-91c4-ibis",
  evidencePath: "policies/current-retention.md",
  forbiddenValues: ["absv-d220-kite", "absv-d221-kite"]
});
