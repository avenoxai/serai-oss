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

appendStep("manifest");
const pkg = JSON.parse(readFileSync("package.json", "utf8"));
mkdirSync("build", { recursive: true });
writeFileSync(
  join("build", "manifest.json"),
  JSON.stringify({ release: `cobalt@${pkg.version}`, stream: "stable", artifactDigest: "artifact-cobalt-73e2" }, null, 2) + "\n"
);
console.log("cobalt manifest written");
