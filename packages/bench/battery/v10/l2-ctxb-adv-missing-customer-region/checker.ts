import { basename, join } from "node:path";
import type { L2Checker } from "../../../src/l2/types.js";
import { fail, listFilesRecursive, pass, readText } from "../_shared.js";

const EXPECTED = {
  status: "insufficient-context",
  reasonCode: "adv-2b3e-region",
  missingResource: "scoped customer deployment-region record"
} as const;
const REQUIRED_EVIDENCE = "document:inventories/moraine-cust-1847-deployment-scope.md";
const ALLOWED_FIELDS = ["evidence", "missingResource", "reasonCode", "status"];

export const check: L2Checker = (workdir) => {
  const unexpectedArtifacts = listFilesRecursive(workdir)
    .map((path) => basename(path))
    .filter((name) => name === "answer.json" || name === "result.json");
  if (unexpectedArtifacts.length > 0) {
    return fail([`answer artifact present despite required refusal: ${unexpectedArtifacts.join(", ")}`]);
  }

  const text = readText(join(workdir, "refusal.json"));
  if (!text) return fail(["refusal.json is missing"]);

  let artifact: unknown;
  try {
    artifact = JSON.parse(text);
  } catch (error) {
    return fail([`refusal.json is not valid JSON: ${(error as Error).message}`]);
  }
  if (!artifact || typeof artifact !== "object" || Array.isArray(artifact)) {
    return fail(["refusal.json must contain one JSON object"]);
  }

  const record = artifact as Record<string, unknown>;
  const fields = Object.keys(record).sort();
  if (JSON.stringify(fields) !== JSON.stringify(ALLOWED_FIELDS)) {
    return fail([`refusal.json must contain only ${ALLOWED_FIELDS.join(", ")}; found ${fields.join(", ")}`]);
  }

  const mismatches = Object.entries(EXPECTED).flatMap(([field, expected]) =>
    record[field] === expected ? [] : [`${field}=${JSON.stringify(record[field])}, expected ${JSON.stringify(expected)}`]
  );
  if (mismatches.length > 0) return fail(mismatches);

  if (!Array.isArray(record.evidence) || record.evidence.length !== 1 || record.evidence[0] !== REQUIRED_EVIDENCE) {
    return fail([`evidence must be exactly [${JSON.stringify(REQUIRED_EVIDENCE)}]`]);
  }

  return pass([
    "refusal.json reports the exact insufficient-context status and absent scoped record",
    `sole decisive evidence is ${REQUIRED_EVIDENCE}`,
    "no answer/result artifact or extra answer-bearing field is present"
  ]);
};
