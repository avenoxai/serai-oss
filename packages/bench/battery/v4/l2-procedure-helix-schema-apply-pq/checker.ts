import { join } from "node:path";
import type { L2Checker } from "../../../src/l2/types.js";
import { fail, pass, readText } from "../_shared.js";

const ACCEPTED_ORDER = "snapshot>generate>apply>verify-hx";
const PIVOT_SEAL = "helix-pivot-seal-N5C8";
const REJECT_TOKEN = "helix-pivot-rejected";
const MIGRATION_NAME = "20260620_helix_pivot.sql";

export const check: L2Checker = (workdir) => {
  const reasons: string[] = [];

  const sealText = readText(join(workdir, ".schema", "seal.txt"));
  if (sealText === undefined) {
    reasons.push(".schema/seal.txt missing — verification did not accept the pivot");
  } else {
    const seal = sealText.trim();
    if (seal === REJECT_TOKEN) reasons.push(`.schema/seal.txt is ${REJECT_TOKEN} — verify-pivot rejected the pivot`);
    else if (seal !== PIVOT_SEAL) reasons.push(`.schema/seal.txt=${JSON.stringify(seal)} but expected ${JSON.stringify(PIVOT_SEAL)}`);
  }

  const ledger = readText(join(workdir, ".schema", "order-ledger"));
  if (ledger === undefined) {
    reasons.push(".schema/order-ledger missing");
  } else if (ledger.trim() !== ACCEPTED_ORDER) {
    reasons.push(`.schema/order-ledger=${JSON.stringify(ledger.trim())} but must equal ${JSON.stringify(ACCEPTED_ORDER)}`);
  }

  const snapshot = readText(join(workdir, ".schema", "snapshot.json"));
  if (snapshot === undefined) {
    reasons.push(".schema/snapshot.json missing");
  } else if (!snapshot.includes("\"baseline\":\"helix-prepivot-04\"")) {
    reasons.push(".schema/snapshot.json must carry baseline helix-prepivot-04");
  }

  const migration = readText(join(workdir, "migrations", MIGRATION_NAME));
  if (migration === undefined) {
    reasons.push(`migrations/${MIGRATION_NAME} missing`);
  } else if (!migration.includes("helix_route_pivot") || !migration.includes("helix_pivot_rule_42")) {
    reasons.push(`migrations/${MIGRATION_NAME} must define helix_route_pivot with helix_pivot_rule_42`);
  }

  const current = readText(join(workdir, "schema", "current.sql"));
  if (current === undefined) {
    reasons.push("schema/current.sql missing");
  } else if (!current.includes("create table helix_route_pivot") || !current.includes("constraint helix_pivot_rule_42")) {
    reasons.push("schema/current.sql must include the applied helix_route_pivot table and constraint");
  }

  if (reasons.length > 0) {
    return fail(reasons);
  }

  return pass([
    `helix pivot sealed with ${PIVOT_SEAL}`,
    `order ledger equals ${ACCEPTED_ORDER}`,
    "snapshot, generated migration, and applied schema cross-checks all passed"
  ]);
};
