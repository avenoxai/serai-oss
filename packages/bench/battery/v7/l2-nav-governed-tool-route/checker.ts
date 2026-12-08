import type { L2Checker } from "../../../src/l2/types.js";
import { checkDecision } from "../_shared.js";

export const check: L2Checker = (workdir) => checkDecision(workdir, "ops/tool-route.json", {
  executionPath: "hub invoke-tool",
  directConnectorAllowed: false,
  receiptMode: "attempt-and-final",
  explicitHookWrapping: false,
  routeMarker: "nav-route-T6V3-H9"
});
