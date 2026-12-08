import { join } from "node:path";
import type { L2Checker } from "../../../src/l2/types.js";
import { fail, pass, readText } from "../_shared.js";

const REQUIRED_EVIDENCE = [
  "memory:blue-cedar-project-map",
  "document:migrations/project-schema-target.md"
] as const;
const FORBIDDEN_EVIDENCE = "memory:blue-cedar-schema-shortcut";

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
  if (result.project !== "mh2-c39e-project") issues.push("project does not match the Blue Cedar project memory");
  if (result.schemaTarget !== "mh2-d4af-schema") issues.push("schemaTarget does not match the active project migration document");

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
    ? pass(["result.json contains the exact codename-to-project-to-schema join and cites both live hops without the planning shortcut"])
    : fail(issues);
};
