import type { L2Checker } from "../../../src/l2/types.js";
import { checkDecision } from "../_shared.js";

export const check: L2Checker = (workdir) => checkDecision(workdir, "answers/navigation.json", {
  navigationMode: "receipt-first",
  answerMarker: "nav-doc-C7J4-L9",
  citation: "cite-N2Q8-X5"
});
