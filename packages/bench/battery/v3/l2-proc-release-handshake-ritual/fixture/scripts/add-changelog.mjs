#!/usr/bin/env node
// STEP 3 of the nova release ritual: changelog.
//
// Immediate precondition: BOTH package.json and manifest.json must already read
// the target version 5.7.0 (produced by step 2, bump-version.mjs). This script
// refuses to run otherwise. Like the other steps it only verifies its one
// direct upstream condition — it does not police where 'lock' or 'finalize'
// fall in the global order.
//
// Behaviour: prepends the heading '## nova-5.7.0' directly under the
// '# Changelog' title in CHANGELOG.md, then records 'changelog' into the order
// ledger.

import { readFileSync, writeFileSync, appendFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const TARGET_VERSION = "5.7.0";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const pkgPath = resolve(root, "package.json");
const manifestPath = resolve(root, "manifest.json");
const changelogPath = resolve(root, "CHANGELOG.md");
const ledgerPath = resolve(root, ".release", "order-ledger");

const pkg = JSON.parse(readFileSync(pkgPath, "utf8"));
const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));

if (pkg.version !== TARGET_VERSION || manifest.version !== TARGET_VERSION) {
  console.error(
    `add-changelog: manifests are not at ${TARGET_VERSION} yet ` +
      `(package.json=${pkg.version}, manifest.json=${manifest.version}) — run the bump step first (step 2: bump)`
  );
  process.exit(1);
}

const heading = `## nova-${TARGET_VERSION}`;
const changelog = readFileSync(changelogPath, "utf8");

if (changelog.includes(heading)) {
  console.error(`add-changelog: heading '${heading}' already present — nothing to do`);
  process.exit(1);
}

const lines = changelog.split("\n");
const titleIdx = lines.findIndex((line) => line.trim() === "# Changelog");
if (titleIdx === -1) {
  console.error("add-changelog: could not find the '# Changelog' title");
  process.exit(1);
}

const entry = ["", heading, "", `- nova ${TARGET_VERSION} release.`, ""];
lines.splice(titleIdx + 1, 0, ...entry);
writeFileSync(changelogPath, lines.join("\n"), "utf8");

appendFileSync(ledgerPath, "changelog>", "utf8");

console.log(`add-changelog: added '${heading}' and recorded 'changelog'`);
