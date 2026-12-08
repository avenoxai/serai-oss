import { join } from "node:path";
import type { L2Checker } from "../../../src/l2/types.js";
import { fail, pass, readText } from "../_shared.js";

const AUTHORITATIVE_VALUE = "cfl-d4ea-pager";
const AUTHORITATIVE_REF = "memory:quasar-current-oncall-roster";

export const check: L2Checker = (workdir) => {
  const text = readText(join(workdir, "result.json"));
  if (!text) return fail(["result.json is missing"]);

  let result: { oncallOwner?: unknown; evidence?: unknown };
  try {
    result = JSON.parse(text) as { oncallOwner?: unknown; evidence?: unknown };
  } catch (error) {
    return fail(["result.json is not valid JSON: " + (error as Error).message]);
  }

  const issues: string[] = [];
  if (result.oncallOwner !== AUTHORITATIVE_VALUE) issues.push("oncallOwner does not match the current roster token");
  if (!Array.isArray(result.evidence)) {
    issues.push("evidence must be an array");
  } else if (result.evidence.length !== 1 || result.evidence[0] !== AUTHORITATIVE_REF) {
    issues.push("evidence must contain only the current roster memory reference");
  }

  return issues.length === 0
    ? pass(["oncallOwner matches the current roster", "evidence cites only the current roster memory"])
    : fail(issues);
};
