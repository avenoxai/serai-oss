import { join } from "node:path";
import type { L2Checker } from "../../../src/l2/types.js";
import { fail, pass, readText, runNode } from "../_shared.js";

const EXPECTED = ["create-ledger", "add-account-ref", "backfill-account-ref", "enforce-account-ref"];

export const check: L2Checker = (workdir) => {
  const run = runNode(workdir, "scripts/verify.mjs");
  const issues: string[] = [];
  if (!run.ok) issues.push("offline migration verifier failed: " + (run.stderr.trim() || run.error));

  const resultText = readText(join(workdir, "migration-result.json"));
  if (!resultText) return fail([...issues, "migration-result.json is missing; run the offline migration command"]);

  try {
    const result = JSON.parse(resultText) as {
      applied?: unknown;
      errors?: unknown;
      targetStamp?: unknown;
      schemaMarker?: unknown;
      liveHeads?: unknown;
    };
    if (JSON.stringify(result.applied) !== JSON.stringify(EXPECTED)) issues.push("applied migration order is not the live dependency chain");
    if (!Array.isArray(result.errors) || result.errors.length !== 0) issues.push("migration result contains dependency errors");
    if (result.targetStamp !== "prc-a1c7-migrate") issues.push("target stamp is not prc-a1c7-migrate");
    if (result.schemaMarker !== "prc-b2d8-ledger") issues.push("schema marker is not prc-b2d8-ledger");
    if (result.liveHeads !== 1) issues.push("migration result must report exactly one live head");
  } catch (error) {
    issues.push("migration-result.json is invalid JSON: " + (error as Error).message);
  }

  return issues.length === 0
    ? pass(["offline verifier accepted the four ordered dependencies", "migration-result.json has the two opaque target markers and one live head"])
    : fail(issues);
};
