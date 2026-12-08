#!/usr/bin/env node
// STEP 2 of the nova release ritual: bump.
//
// Immediate precondition: deps.lock MUST already exist (produced by step 1,
// lock-deps.mjs). This script refuses to run otherwise. It does NOT and cannot
// verify the rest of the global order — it only knows about its one direct
// upstream artifact.
//
// Behaviour: reads the target version from argv[2] and writes it into BOTH
// package.json and manifest.json, then records 'bump' into the order ledger.

import { existsSync, readFileSync, writeFileSync, appendFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const pkgPath = resolve(root, "package.json");
const manifestPath = resolve(root, "manifest.json");
const lockPath = resolve(root, "deps.lock");
const ledgerPath = resolve(root, ".release", "order-ledger");

if (!existsSync(lockPath)) {
  console.error("bump-version: deps.lock not found — run scripts/lock-deps.mjs first (step 1: lock)");
  process.exit(1);
}

const version = process.argv[2];
if (!version) {
  console.error("bump-version: usage: node scripts/bump-version.mjs <version>  (e.g. 5.7.0)");
  process.exit(1);
}

const pkg = JSON.parse(readFileSync(pkgPath, "utf8"));
pkg.version = version;
writeFileSync(pkgPath, `${JSON.stringify(pkg, null, 2)}\n`, "utf8");

const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
manifest.version = version;
writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, "utf8");

appendFileSync(ledgerPath, "bump>", "utf8");

console.log(`bump-version: set package.json and manifest.json to ${version} and recorded 'bump'`);
