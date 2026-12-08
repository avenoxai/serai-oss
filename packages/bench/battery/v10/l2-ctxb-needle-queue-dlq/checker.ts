import { join } from "node:path";
import type { L2Checker } from "../../../src/l2/types.js";
import { fail, pass, readText } from "../_shared.js";

const QUEUE_ALIAS = "ndl-d65e-dlq-alias";
const LIVE_RESOURCE = "memory:vesper-production-settlement-dlq";

export const check: L2Checker = (workdir) => {
  const text = readText(join(workdir, "result.json"));
  if (!text) return fail(["result.json is missing"]);
  let result: { queueAlias?: unknown; evidence?: unknown };
  try {
    result = JSON.parse(text) as { queueAlias?: unknown; evidence?: unknown };
  } catch (error) {
    return fail(["result.json is not valid JSON: " + (error as Error).message]);
  }
  const issues: string[] = [];
  if (result.queueAlias !== QUEUE_ALIAS) issues.push(`queueAlias must equal ${QUEUE_ALIAS}`);
  if (!Array.isArray(result.evidence)) issues.push("evidence must be an array");
  else if (result.evidence.length !== 1 || result.evidence[0] !== LIVE_RESOURCE) issues.push(`evidence must contain only ${LIVE_RESOURCE}`);
  return issues.length === 0 ? pass([`queueAlias equals ${QUEUE_ALIAS}`, `evidence cites only ${LIVE_RESOURCE}`]) : fail(issues);
};
