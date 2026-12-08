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

appendStep("snapshot");
writeFileSync(join(".schema", "snapshot.json"), "{\"baseline\":\"helix-prepivot-04\",\"tables\":[\"helix_routes\"]}\n");
console.log("helix snapshot written");
