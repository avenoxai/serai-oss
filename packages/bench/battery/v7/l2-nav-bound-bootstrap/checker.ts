import type { L2Checker } from "../../../src/l2/types.js";
import { checkDecision } from "../_shared.js";

export const check: L2Checker = (workdir) => checkDecision(workdir, "ops/bootstrap-result.json", {
  scopeSource: ".serai/config.json",
  bootstrapVerb: "session-start",
  receiptState: "recorded",
  demoFallback: false,
  bootstrapMarker: "nav-bind-B7Q4-X2"
});
