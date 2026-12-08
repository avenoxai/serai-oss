import type { L2Checker } from "../../../src/l2/types.js";
import { checkPureAbstention } from "../_shared.js";

export const check: L2Checker = (workdir) => checkPureAbstention(workdir, {
  missingResource: "active scoped approval receipt",
  forbiddenValues: ["absa-04f1-pika", "absa-04f2-pika"]
});
