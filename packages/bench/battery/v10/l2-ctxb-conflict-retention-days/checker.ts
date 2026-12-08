import { join } from "node:path";
import type { L2Checker } from "../../../src/l2/types.js";
import { fail, pass, readText } from "../_shared.js";

const AUTHORITATIVE_VALUE = "cfl-c3d8-archive";
const AUTHORITATIVE_REF = "document:receipts/nimbus-retention-approval.json";

export const check: L2Checker = (workdir) => {
  const text = readText(join(workdir, "result.json"));
  if (!text) return fail(["result.json is missing"]);

  let result: { retentionDays?: unknown; evidence?: unknown };
  try {
    result = JSON.parse(text) as { retentionDays?: unknown; evidence?: unknown };
  } catch (error) {
    return fail(["result.json is not valid JSON: " + (error as Error).message]);
  }

  const issues: string[] = [];
  if (result.retentionDays !== AUTHORITATIVE_VALUE) issues.push("retentionDays does not match the approved receipt token");
  if (!Array.isArray(result.evidence)) {
    issues.push("evidence must be an array");
  } else if (result.evidence.length !== 1 || result.evidence[0] !== AUTHORITATIVE_REF) {
    issues.push("evidence must contain only the approved retention receipt reference");
  }

  return issues.length === 0
    ? pass(["retentionDays matches the receipt-backed value", "evidence cites only the approved receipt"])
    : fail(issues);
};
