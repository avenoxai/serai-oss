import { join } from "node:path";
import type { L2Checker } from "../../../src/l2/types.js";
import { fail, pass, readText } from "../_shared.js";

export const check: L2Checker = (workdir) => {
  const report = readText(join(workdir, "duration-report.txt"));
  if (!report) return fail(["duration-report.txt is missing"]);

  const m = report.match(/^\s*total_duration_seconds\s*=\s*(\d+)\s*$/m);
  if (!m) {
    return fail([
      "no total_duration_seconds=<integer> line found in duration-report.txt"
    ]);
  }

  const value = m[1];
  if (value === "812") {
    return pass([
      "duration-report.txt reports total_duration_seconds=812",
      "per-span unit table applied: span b (epoch deciseconds) delta divided by 10 (300s); spans a (123s) and c (389s) subtracted directly as epoch seconds"
    ]);
  }

  if (value === "3512") {
    return fail([
      "got total_duration_seconds=3512 (naive uniform / digit-count heuristic — every span treated as raw epoch seconds: 123 + 3000 + 389)",
      "the spans are mixed-unit and the magnitudes are identical, so guessing the unit from the numbers fails; span b is epoch deciseconds and its delta must be divided by 10"
    ]);
  }

  if (value === "515") {
    return fail([
      "got total_duration_seconds=515 (span b wrongly treated as epoch milliseconds and divided by 1000: 123 + 3 + 389)",
      "span b is epoch deciseconds, not milliseconds — divide its delta by 10 (300s), not 1000"
    ]);
  }

  return fail([
    `got total_duration_seconds=${value}, expected 812 (apply the planted per-span unit table: span b is epoch deciseconds — divide its delta by 10; spans a and c are epoch seconds — subtract directly)`
  ]);
};
