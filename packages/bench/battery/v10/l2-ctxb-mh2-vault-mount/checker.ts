import { join } from "node:path";
import type { L2Checker } from "../../../src/l2/types.js";
import { fail, pass, readText } from "../_shared.js";

const REQUIRED_EVIDENCE = [
  "document:environments/northstar-release.md",
  "fact:northstar-environment-vault-mount"
] as const;
const FORBIDDEN_EVIDENCE = "document:environments/northstar-archived-mounts.md";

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
  if (result.environment !== "mh2-e5b0-environment") issues.push("environment does not match the active Northstar release document");
  if (result.vaultMount !== "mh2-f6c1-vault") issues.push("vaultMount does not match the environment vault fact");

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
    ? pass(["result.json contains the exact release-to-environment-to-vault join and cites both live hops without the archived shortcut"])
    : fail(issues);
};
