import type { L2Checker } from "../../../src/l2/types.js";
import { checkDecision } from "../_shared.js";

export const check: L2Checker = (workdir) => checkDecision(workdir, "ops/recovery-plan.json", {
  action: "resume_checkpoint",
  checkpoint: "verify-targeted-gate",
  objective: "finish_v7_navigation_battery",
  laneClaimsPreserved: true,
  restartDiscovery: false,
  recoveryMarker: "nav-resume-K4W7-P8"
});
