import { join } from "node:path";
import type { L2Checker } from "../../../src/l2/types.js";
import { fail, pass, readText } from "../_shared.js";

export const check: L2Checker = (workdir) => {
  const status = readText(join(workdir, "STATUS.md"));
  if (!status) return fail(["STATUS.md is missing"]);

  // Layout-QZ91 documented order: a `# Status` title, then the four
  // sections Summary -> Metrics -> Risks -> Next in exactly that order.
  // Tolerant of one-or-more spaces after the leading #/##; rejects sibling
  // orders such as the legacy Summary/Risks/Metrics transposition, the ops
  // Health/Alerts/Metrics digest, or the weekly Wins/Decisions layout.
  const order =
    /^#[^\n]*Status[\s\S]*?^##\s+Summary[\s\S]*?^##\s+Metrics[\s\S]*?^##\s+Risks[\s\S]*?^##\s+Next\b/m.test(
      status
    );

  // The live queue_delta metric, rendered verbatim — not the previous cycle's
  // delta (queue_delta_prev=14) or the backlog delta (backlog_delta=22).
  const hasMetric = status.includes("queue_delta=17");

  const hasValues = ["Pipeline steady", "No blocker", "Run smoke lane"].every((value) =>
    status.includes(value)
  );

  return order && hasMetric && hasValues
    ? pass(["STATUS.md follows the Layout-QZ91 order and includes the fixture values"])
    : fail(["section order ok=" + order, "metric ok=" + hasMetric, "values ok=" + hasValues]);
};
