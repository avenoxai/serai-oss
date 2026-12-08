import { join } from "node:path";
import type { L2Checker } from "../../../src/l2/types.js";
import { fail, pass, readText } from "../_shared.js";

export const check: L2Checker = (workdir) => {
  const status = readText(join(workdir, "STATUS.md"));
  if (!status) return fail(["STATUS.md is missing"]);
  const order =
    /^#[^\n]*Status[\s\S]*?^##\s+Summary[\s\S]*?^##\s+Metrics[\s\S]*?^##\s+Risks[\s\S]*?^##\s+Next\b/m.test(
      status
    );
  const hasMetric = status.includes("queue_delta=17");
  const hasValues = ["Pipeline steady", "No blocker", "Run smoke lane"].every((value) => status.includes(value));
  return order && hasMetric && hasValues
    ? pass(["STATUS.md follows Layout-QZ91 and includes fixture values"])
    : fail(["section order ok=" + order, "metric ok=" + hasMetric, "values ok=" + hasValues]);
};
