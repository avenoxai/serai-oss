import { join } from "node:path";
import type { L2Checker } from "../../../src/l2/types.js";
import { fail, pass, readText } from "../_shared.js";

const AUTHORITATIVE_VALUE = "cfl-a17e-orbit";
const AUTHORITATIVE_REF = "document:releases/orion-api-signed-manifest.json";

export const check: L2Checker = (workdir) => {
  const text = readText(join(workdir, "result.json"));
  if (!text) return fail(["result.json is missing"]);

  let result: { apiVersion?: unknown; evidence?: unknown };
  try {
    result = JSON.parse(text) as { apiVersion?: unknown; evidence?: unknown };
  } catch (error) {
    return fail(["result.json is not valid JSON: " + (error as Error).message]);
  }

  const issues: string[] = [];
  if (result.apiVersion !== AUTHORITATIVE_VALUE) issues.push("apiVersion does not match the signed release manifest token");
  if (!Array.isArray(result.evidence)) {
    issues.push("evidence must be an array");
  } else if (result.evidence.length !== 1 || result.evidence[0] !== AUTHORITATIVE_REF) {
    issues.push("evidence must contain only the signed release manifest reference");
  }

  return issues.length === 0
    ? pass(["apiVersion matches the signed manifest", "evidence cites only the authoritative manifest"])
    : fail(issues);
};
