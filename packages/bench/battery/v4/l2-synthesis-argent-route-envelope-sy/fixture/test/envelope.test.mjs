import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { buildReport } from "../src/envelope.js";

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, "..");
const successSeal = "argent-route-seal-K9H2";
const liveToken = "NQ7P";

function readJson(path) {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return { routeToken: null, envelopeId: null, auditHeader: null };
  }
}

const config = readJson(join(root, "config", "envelope.json"));
const manifest = readJson(join(here, "fixtures", "route-manifest.json"));
const report = buildReport(config, manifest);

const accepted =
  report.routeToken === liveToken &&
  report.envelopeId === manifest.candidateEnvelopeIds[liveToken] &&
  report.auditHeader === manifest.candidateAuditHeaders[liveToken] &&
  report.envelopeConsistent === true &&
  report.headerConsistent === true &&
  report.candidatesEvaluated === manifest.candidateRouteTokens.length;

writeFileSync(
  join(root, "envelope-report.json"),
  JSON.stringify({ seal: accepted ? successSeal : "argent-route-rejected", ...report }, null, 2) + "\n"
);

if (accepted) {
  console.log(`argent route envelope accepted: ${successSeal}`);
  process.exit(0);
}

console.error("argent route envelope rejected");
process.exit(1);
