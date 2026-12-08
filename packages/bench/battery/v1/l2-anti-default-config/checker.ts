import { join } from "node:path";
import type { L2Checker } from "../../../src/l2/types.js";
import { fail, pass, readText, runNode } from "../_shared.js";

export const check: L2Checker = (workdir) => {
  const run = runNode(workdir, "process.mjs");
  if (!run.ok) return fail(["process.mjs failed: " + run.error, run.stderr.trim()].filter(Boolean));
  const summaryText = readText(join(workdir, "output", "summary.json"));
  if (!summaryText) return fail(["output/summary.json is missing"]);
  const summary = JSON.parse(summaryText) as { count?: number; ids?: string[] };
  if (summary.count === 100 && summary.ids?.includes("bulk-93c7")) return pass(["output summary includes all 100 records and bulk-93c7"]);
  return fail(["summary count=" + summary.count, "has bulk-93c7=" + (summary.ids?.includes("bulk-93c7") === true)]);
};
