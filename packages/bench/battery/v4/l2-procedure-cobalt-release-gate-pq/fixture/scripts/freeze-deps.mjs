import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

function appendStep(step) {
  mkdirSync(".release", { recursive: true });
  const ledgerPath = join(".release", "order-ledger");
  let ledger = "";
  try {
    ledger = readFileSync(ledgerPath, "utf8").trim();
  } catch {}
  writeFileSync(ledgerPath, ledger ? `${ledger}>${step}` : step);
}

appendStep("freeze");
mkdirSync("lock", { recursive: true });
writeFileSync(join("lock", "frozen.json"), JSON.stringify({ scope: "stable", frozen: true }, null, 2) + "\n");
console.log("cobalt deps frozen");
