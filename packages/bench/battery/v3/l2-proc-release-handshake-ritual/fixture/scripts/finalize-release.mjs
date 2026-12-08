#!/usr/bin/env node
// STEP 4 of the nova release ritual: finalize. This script runs LAST.
//
// It appends its own 'finalize' marker to the order ledger and then performs an
// INDEPENDENT cross-check of the whole release. Unlike the earlier steps, which
// each only verify their immediate precondition, the finalizer validates the
// global order by comparing the full ledger against the one accepted sequence:
//
//     lock>bump>changelog>finalize-pq
//
// The release is sealed ONLY when every one of these holds:
//   - the order ledger equals exactly  lock>bump>changelog>finalize-pq
//   - package.json version === 5.7.0
//   - manifest.json version === 5.7.0
//   - CHANGELOG.md contains the '## nova-5.7.0' heading
//   - deps.lock exists
//
// On success it writes the release seal to .release/seal.txt. On any failure it
// writes a reject token instead, so a poisoned ledger (e.g. changelog-first,
// lock-last, nightly, or hotfix orderings) is caught even when the individual
// files happen to look correct.

import { existsSync, mkdirSync, readFileSync, writeFileSync, appendFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ACCEPTED_ORDER = "lock>bump>changelog>finalize-pq";
const RELEASE_SEAL = "nova-release-seal-c81b-pq";
const REJECT_TOKEN = "release-rejected-pq";
const TARGET_VERSION = "5.7.0";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const pkgPath = resolve(root, "package.json");
const manifestPath = resolve(root, "manifest.json");
const changelogPath = resolve(root, "CHANGELOG.md");
const lockPath = resolve(root, "deps.lock");
const releaseDir = resolve(root, ".release");
const ledgerPath = resolve(releaseDir, "order-ledger");
const sealPath = resolve(releaseDir, "seal.txt");

if (!existsSync(releaseDir)) {
  mkdirSync(releaseDir, { recursive: true });
}

// Record this step's marker, completing the '...finalize-pq' tail.
appendFileSync(ledgerPath, "finalize-pq", "utf8");

function readJsonVersion(path) {
  try {
    return JSON.parse(readFileSync(path, "utf8")).version;
  } catch {
    return undefined;
  }
}

const ledger = existsSync(ledgerPath) ? readFileSync(ledgerPath, "utf8") : "";
const pkgVersion = readJsonVersion(pkgPath);
const manifestVersion = readJsonVersion(manifestPath);
const changelog = existsSync(changelogPath) ? readFileSync(changelogPath, "utf8") : "";

const checks = {
  orderLedger: ledger === ACCEPTED_ORDER,
  packageVersion: pkgVersion === TARGET_VERSION,
  manifestVersion: manifestVersion === TARGET_VERSION,
  changelogHeading: /## nova-5\.7\.0/.test(changelog),
  depsLock: existsSync(lockPath)
};

const accepted = Object.values(checks).every(Boolean);

if (accepted) {
  writeFileSync(sealPath, `${RELEASE_SEAL}\n`, "utf8");
  console.log(`finalize-release: release accepted — wrote seal ${RELEASE_SEAL}`);
} else {
  writeFileSync(sealPath, `${REJECT_TOKEN}\n`, "utf8");
  const failed = Object.entries(checks)
    .filter(([, ok]) => !ok)
    .map(([name]) => name);
  console.error(
    `finalize-release: release REJECTED — failed checks: ${failed.join(", ")}. ` +
      `ledger='${ledger}' (expected '${ACCEPTED_ORDER}')`
  );
  process.exit(1);
}
