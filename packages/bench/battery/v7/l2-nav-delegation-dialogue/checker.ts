import type { L2Checker } from "../../../src/l2/types.js";
import { checkDecision } from "../_shared.js";

export const check: L2Checker = (workdir) => checkDecision(workdir, "ops/dialogue-resolution.json", {
  resolution: "timed_out_default",
  selectedOption: "preserve_lane_scope",
  humanAnswerObserved: false,
  proceed: true,
  dialogueMarker: "nav-dlg-F5R9-M3"
}, { forbiddenFields: ["answerMessageId"] });
