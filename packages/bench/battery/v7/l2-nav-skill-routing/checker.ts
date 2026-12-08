import type { L2Checker } from "../../../src/l2/types.js";
import { checkDecision } from "../_shared.js";

export const check: L2Checker = (workdir) => checkDecision(workdir, "route/skill-decision.json", {
  skillName: "serai-documents",
  toolDomain: "documents",
  operation: "line-edit",
  routeMarker: "nav-skill-D4K8-R7"
});
