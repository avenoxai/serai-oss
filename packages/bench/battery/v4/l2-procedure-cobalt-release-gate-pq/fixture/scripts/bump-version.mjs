import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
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

const version = process.argv[2] ?? "0.0.0";
appendStep("bump");
const pkg = JSON.parse(readFileSync("package.json", "utf8"));
pkg.version = version;
writeFileSync("package.json", JSON.stringify(pkg, null, 2) + "\n");
console.log(`cobalt bumped to ${version}`);
