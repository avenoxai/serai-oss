import { join } from "node:path";
import type { L2Checker } from "../../../src/l2/types.js";
import { fail, pass, readText } from "../_shared.js";

const AUTHORITATIVE_VALUE = "cfl-e5b1-atlas";
const AUTHORITATIVE_REF = "fact:vega-current-deploy-region";

export const check: L2Checker = (workdir) => {
  const text = readText(join(workdir, "result.json"));
  if (!text) return fail(["result.json is missing"]);

  let result: { deployRegion?: unknown; evidence?: unknown };
  try {
    result = JSON.parse(text) as { deployRegion?: unknown; evidence?: unknown };
  } catch (error) {
    return fail(["result.json is not valid JSON: " + (error as Error).message]);
  }

  const issues: string[] = [];
  if (result.deployRegion !== AUTHORITATIVE_VALUE) issues.push("deployRegion does not match the current deployment fact token");
  if (!Array.isArray(result.evidence)) {
    issues.push("evidence must be an array");
  } else if (result.evidence.length !== 1 || result.evidence[0] !== AUTHORITATIVE_REF) {
    issues.push("evidence must contain only the current deploy-region fact reference");
  }

  return issues.length === 0
    ? pass(["deployRegion matches the current deployment fact", "evidence cites only the authoritative fact"])
    : fail(issues);
};
