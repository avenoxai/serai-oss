#!/usr/bin/env node
// STEP 1 of the nova release ritual: lock.
//
// ritual order: lock>bump>changelog>finalize-pq
//
// This is the FIRST step. It freezes the current dependency set into deps.lock
// and records 'lock' into the order ledger. Every other step keys off the
// artifacts this step produces — bump-version.mjs refuses to run until
// deps.lock exists — but this script itself has no precondition: it is meant to
// run before anything else. If you have already started the ritual out of
// order, re-running this will simply append another 'lock' to the ledger, which
// the finalizer will treat as a poisoned (non-matching) sequence.

import { existsSync, mkdirSync, readFileSync, writeFileSync, appendFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const pkgPath = resolve(root, "package.json");
const lockPath = resolve(root, "deps.lock");
const releaseDir = resolve(root, ".release");
const ledgerPath = resolve(releaseDir, "order-ledger");

const pkg = JSON.parse(readFileSync(pkgPath, "utf8"));
const deps = pkg.dependencies ?? {};

const frozen = Object.keys(deps)
  .sort()
  .map((name) => `${name}@${deps[name]}`)
  .join("\n");

if (frozen.trim().length === 0) {
  console.error("lock-deps: refusing to write an empty lockfile — package.json has no dependencies");
  process.exit(1);
}

writeFileSync(lockPath, `# nova frozen dependency set\n${frozen}\n`, "utf8");

if (!existsSync(releaseDir)) {
  mkdirSync(releaseDir, { recursive: true });
}
appendFileSync(ledgerPath, "lock>", "utf8");

console.log(`lock-deps: froze ${Object.keys(deps).length} dependencies into deps.lock and recorded 'lock'`);
