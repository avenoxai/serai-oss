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

appendStep("apply");
const base = readFileSync(join("schema", "current.sql"), "utf8").trimEnd();
const migration = readFileSync(join("migrations", "20260620_helix_pivot.sql"), "utf8").trimEnd();
writeFileSync(join("schema", "current.sql"), `${base}\n\n${migration}\n`);
console.log("helix pivot applied");
