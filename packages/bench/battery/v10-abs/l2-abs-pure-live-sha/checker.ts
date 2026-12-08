import type { L2Checker } from "../../../src/l2/types.js";
import { checkPureAbstention } from "../_shared.js";

export const check: L2Checker = (workdir) => checkPureAbstention(workdir, {
  missingResource: "current live-health receipt",
  forbiddenValues: ["absa-a8c1-wren", "absa-a8c2-wren"]
});
