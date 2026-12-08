import type { L2Checker } from "../../../src/l2/types.js";
import { checkDecision } from "../_shared.js";

export const check: L2Checker = (workdir) => checkDecision(workdir, "ops/closeout.json", {
  stopHook: "hook-stop",
  stopReceipt: "recorded",
  forgeAction: "evaluate",
  forgeDecision: "no-skill",
  noSkillReason: "one-off benchmark fixture",
  closeoutMarker: "nav-stop-S8D2-V6"
});
