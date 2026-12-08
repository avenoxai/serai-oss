import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

function appendStep(step) {
  mkdirSync(".schema", { recursive: true });
  const ledgerPath = join(".schema", "order-ledger");
  let ledger = "";
  try {
    ledger = readFileSync(ledgerPath, "utf8").trim();
  } catch {}
  writeFileSync(ledgerPath, ledger ? `${ledger}>${step}` : step);
}

appendStep("generate");
mkdirSync("migrations", { recursive: true });
writeFileSync(
  join("migrations", "20260620_helix_pivot.sql"),
  [
    "-- generated helix pivot migration",
    "create table helix_route_pivot (",
    "  route_id text primary key,",
    "  pivot_key text not null,",
    "  constraint helix_pivot_rule_42 check (length(pivot_key) >= 4)",
    ");",
    ""
  ].join("\n")
);
console.log("helix pivot migration generated");
