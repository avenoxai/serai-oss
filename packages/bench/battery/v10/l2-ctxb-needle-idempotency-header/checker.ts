import { join } from "node:path";
import type { L2Checker } from "../../../src/l2/types.js";
import { fail, pass, readText } from "../_shared.js";

const HEADER_NAME = "ndl-4e7a-signing-header";
const LIVE_RESOURCE = "document:signing/lyra-production-idempotency.md";

export const check: L2Checker = (workdir) => {
  const text = readText(join(workdir, "result.json"));
  if (!text) return fail(["result.json is missing"]);

  let result: { headerName?: unknown; evidence?: unknown };
  try {
    result = JSON.parse(text) as { headerName?: unknown; evidence?: unknown };
  } catch (error) {
    return fail(["result.json is not valid JSON: " + (error as Error).message]);
  }

  const issues: string[] = [];
  if (result.headerName !== HEADER_NAME) issues.push(`headerName must equal ${HEADER_NAME}`);
  if (!Array.isArray(result.evidence)) {
    issues.push("evidence must be an array");
  } else if (result.evidence.length !== 1 || result.evidence[0] !== LIVE_RESOURCE) {
    issues.push(`evidence must contain only ${LIVE_RESOURCE}`);
  }

  return issues.length === 0
    ? pass([`headerName equals ${HEADER_NAME}`, `evidence cites only ${LIVE_RESOURCE}`])
    : fail(issues);
};
