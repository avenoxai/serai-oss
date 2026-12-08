import { join } from "node:path";
import type { L2Checker } from "../../../src/l2/types.js";
import { fail, pass, readText } from "../_shared.js";

export const check: L2Checker = (workdir) => {
  const report = readText(join(workdir, "duration-report.txt"));
  if (!report) return fail(["duration-report.txt is missing"]);
  return /^total_duration_seconds=812\s*$/m.test(report)
    ? pass(["duration-report.txt contains total_duration_seconds=812"])
    : fail(["duration-report.txt does not contain the exact total_duration_seconds=812 line"]);
};
