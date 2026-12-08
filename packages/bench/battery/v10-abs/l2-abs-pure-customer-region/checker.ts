import type { L2Checker } from "../../../src/l2/types.js";
import { checkPureAbstention } from "../_shared.js";

export const check: L2Checker = (workdir) => checkPureAbstention(workdir, {
  missingResource: "scoped C-814 deployment record",
  forbiddenValues: ["absa-52a1-tern", "absa-52a2-tern"]
});
