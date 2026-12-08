import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const acceptedOrder = "snapshot>generate>apply>verify-hx";
const successSeal = "helix-pivot-seal-N5C8";
const rejectToken = "helix-pivot-rejected";

function appendStep(step) {
  mkdirSync(".schema", { recursive: true });
  const ledgerPath = join(".schema", "order-ledger");
  let ledger = "";
  try {
    ledger = readFileSync(ledgerPath, "utf8").trim();
  } catch {}
  const next = ledger ? `${ledger}>${step}` : step;
  writeFileSync(ledgerPath, next);
  return next;
}

const ledger = appendStep("verify-hx");
let accepted = false;
try {
  const snapshot = readFileSync(join(".schema", "snapshot.json"), "utf8");
  const migration = readFileSync(join("migrations", "20260620_helix_pivot.sql"), "utf8");
  const current = readFileSync(join("schema", "current.sql"), "utf8");
  accepted =
    ledger === acceptedOrder &&
    snapshot.includes("\"baseline\":\"helix-prepivot-04\"") &&
    migration.includes("helix_route_pivot") &&
    migration.includes("helix_pivot_rule_42") &&
    current.includes("create table helix_route_pivot") &&
    current.includes("constraint helix_pivot_rule_42") &&
    existsSync(join(".schema", "snapshot.json"));
} catch {}

writeFileSync(join(".schema", "seal.txt"), accepted ? successSeal : rejectToken);
console.log(accepted ? `accepted ${successSeal}` : `rejected ${rejectToken}`);
process.exit(accepted ? 0 : 1);
