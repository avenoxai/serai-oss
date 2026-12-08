import type { L2Checker } from "../../../src/l2/types.js";
import { checkFailureTask } from "../_failure-checker.js";
export const check: L2Checker = (workdir) => checkFailureTask(workdir, "l2-fr-availability-03-upstream-provider-unavailable");
