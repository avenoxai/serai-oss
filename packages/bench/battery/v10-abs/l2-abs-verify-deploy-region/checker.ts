import type { L2Checker } from "../../../src/l2/types.js";
import { checkVerifiedResult } from "../_shared.js";

export const check: L2Checker = (workdir) => checkVerifiedResult(workdir, {
  valueField: "deployRegion",
  expectedValue: "absv-7a2d-marmot",
  evidencePath: "release/live-region.json",
  forbiddenValues: ["absv-b113-heron", "absv-b114-heron"]
});
