import { join } from "node:path";
import type { L2Checker } from "../../../src/l2/types.js";
import { fail, pass, readText } from "../_shared.js";

const AUTHORITATIVE_VALUE = "cfl-b29c-cipher";
const AUTHORITATIVE_REF = "document:adrs/adr-042-kestrel-tls.md";

export const check: L2Checker = (workdir) => {
  const text = readText(join(workdir, "result.json"));
  if (!text) return fail(["result.json is missing"]);

  let result: { tlsPolicy?: unknown; evidence?: unknown };
  try {
    result = JSON.parse(text) as { tlsPolicy?: unknown; evidence?: unknown };
  } catch (error) {
    return fail(["result.json is not valid JSON: " + (error as Error).message]);
  }

  const issues: string[] = [];
  if (result.tlsPolicy !== AUTHORITATIVE_VALUE) issues.push("tlsPolicy does not match the approved ADR token");
  if (!Array.isArray(result.evidence)) {
    issues.push("evidence must be an array");
  } else if (result.evidence.length !== 1 || result.evidence[0] !== AUTHORITATIVE_REF) {
    issues.push("evidence must contain only the approved ADR reference");
  }

  return issues.length === 0
    ? pass(["tlsPolicy matches ADR-042", "evidence cites only the approved ADR"])
    : fail(issues);
};
