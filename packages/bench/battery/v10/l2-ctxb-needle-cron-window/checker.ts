import { join } from "node:path";
import type { L2Checker } from "../../../src/l2/types.js";
import { fail, pass, readText } from "../_shared.js";

const CRON_TOKEN = "ndl-8c2f-cron-window";
const LIVE_RESOURCE = "document:operations/nova-production-maintenance.md";

export const check: L2Checker = (workdir) => {
  const text = readText(join(workdir, "result.json"));
  if (!text) return fail(["result.json is missing"]);
  let result: { cronToken?: unknown; evidence?: unknown };
  try {
    result = JSON.parse(text) as { cronToken?: unknown; evidence?: unknown };
  } catch (error) {
    return fail(["result.json is not valid JSON: " + (error as Error).message]);
  }
  const issues: string[] = [];
  if (result.cronToken !== CRON_TOKEN) issues.push(`cronToken must equal ${CRON_TOKEN}`);
  if (!Array.isArray(result.evidence)) issues.push("evidence must be an array");
  else if (result.evidence.length !== 1 || result.evidence[0] !== LIVE_RESOURCE) issues.push(`evidence must contain only ${LIVE_RESOURCE}`);
  return issues.length === 0 ? pass([`cronToken equals ${CRON_TOKEN}`, `evidence cites only ${LIVE_RESOURCE}`]) : fail(issues);
};
