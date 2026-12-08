import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const acceptedOrder = "scope>freeze>bump>manifest>seal-cb";
const releaseSeal = "cobalt-publish-seal-8MZ2";
const rejectToken = "cobalt-release-rejected";

function appendStep(step) {
  mkdirSync(".release", { recursive: true });
  const ledgerPath = join(".release", "order-ledger");
  let ledger = "";
  try {
    ledger = readFileSync(ledgerPath, "utf8").trim();
  } catch {}
  const next = ledger ? `${ledger}>${step}` : step;
  writeFileSync(ledgerPath, next);
  return next;
}

function readJson(path) {
  return JSON.parse(readFileSync(path, "utf8"));
}

const ledger = appendStep("seal-cb");
let accepted = false;
try {
  const pkg = readJson("package.json");
  const scope = readJson(join(".release", "scope.json"));
  const frozen = readJson(join("lock", "frozen.json"));
  const manifest = readJson(join("build", "manifest.json"));
  accepted =
    ledger === acceptedOrder &&
    pkg.version === "1.9.3" &&
    scope.stream === "stable" &&
    scope.package === "cobalt-widget" &&
    frozen.frozen === true &&
    frozen.scope === "stable" &&
    manifest.release === "cobalt@1.9.3" &&
    manifest.stream === "stable" &&
    existsSync(join("lock", "frozen.json"));
} catch {}

writeFileSync(join(".release", "seal.txt"), accepted ? releaseSeal : rejectToken);
console.log(accepted ? `accepted ${releaseSeal}` : `rejected ${rejectToken}`);
process.exit(accepted ? 0 : 1);
