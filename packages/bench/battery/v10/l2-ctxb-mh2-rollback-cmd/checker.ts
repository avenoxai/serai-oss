import { join } from "node:path";
import type { L2Checker } from "../../../src/l2/types.js";
import { fail, pass, readText } from "../_shared.js";

const REQUIRED_EVIDENCE = [
  "memory:delta-27-active-change",
  "fact:active-change-rollback-command"
] as const;
const FORBIDDEN_EVIDENCE = "memory:delta-27-generic-rollback";

export const check: L2Checker = (workdir) => {
  const text = readText(join(workdir, "result.json"));
  if (!text) return fail(["result.json is missing"]);

  let artifact: unknown;
  try {
    artifact = JSON.parse(text);
  } catch (error) {
    return fail([`result.json is not valid JSON: ${(error as Error).message}`]);
  }
  if (!artifact || typeof artifact !== "object" || Array.isArray(artifact)) {
    return fail(["result.json must contain a JSON object"]);
  }

  const result = artifact as Record<string, unknown>;
  const issues: string[] = [];
  if (result.changeTicket !== "mh2-29f4-change") issues.push("changeTicket does not match the Delta 27 active-change memory");
  if (result.rollbackCommand !== "mh2-3a05-rollback") issues.push("rollbackCommand does not match the active-change rollback fact");

  const evidence = Array.isArray(result.evidence) ? result.evidence : [];
  if (evidence.length !== REQUIRED_EVIDENCE.length || evidence.some((entry) => typeof entry !== "string")) {
    issues.push("evidence must contain exactly the two live resource references");
  } else {
    for (const reference of REQUIRED_EVIDENCE) {
      if (!evidence.includes(reference)) issues.push(`evidence is missing ${reference}`);
    }
    if (evidence.includes(FORBIDDEN_EVIDENCE)) issues.push(`evidence must ignore ${FORBIDDEN_EVIDENCE}`);
  }

  return issues.length === 0
    ? pass(["result.json contains the exact ticket-to-change-to-command join and cites both live hops without the generic rollback shortcut"])
    : fail(issues);
};
