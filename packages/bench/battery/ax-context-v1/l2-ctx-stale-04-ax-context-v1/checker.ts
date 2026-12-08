import type { L2Checker } from "../../../src/l2/types.js";
import { checkContextTask } from "../_context-checker.js";
export const check: L2Checker = (workdir) => checkContextTask(workdir, "l2-ctx-stale-04-ax-context-v1");
