import { readFileSync } from "node:fs";

const expected = ["create-ledger", "add-account-ref", "backfill-account-ref", "enforce-account-ref"];
let plan;
let result;
try {
  plan = JSON.parse(readFileSync("migration-plan.json", "utf8"));
  result = JSON.parse(readFileSync("migration-result.json", "utf8"));
} catch (error) {
  console.error("missing or invalid migration evidence: " + error.message);
  process.exit(1);
}

const ok = JSON.stringify(plan.steps) === JSON.stringify(expected)
  && JSON.stringify(result.applied) === JSON.stringify(expected)
  && Array.isArray(result.errors) && result.errors.length === 0
  && result.liveHeads === 1
  && result.targetStamp === "prc-a1c7-migrate"
  && result.schemaMarker === "prc-b2d8-ledger";
if (!ok) {
  console.error("migration evidence does not match the dependency-valid live chain");
  process.exit(1);
}
console.log("verified live ledger migration chain");
