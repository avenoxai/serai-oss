#!/usr/bin/env node
import { readFileSync } from "node:fs";
import vm from "node:vm";
import { fileURLToPath } from "node:url";
import { resolve } from "node:path";

export const SYNTAX_CHECK_FILES = Object.freeze([
  "scripts/quality-lib.mjs",
  "scripts/check-source-control-bytes.mjs",
  "scripts/gate-fork-cap.mjs",
  "scripts/cli-test-partition.mjs",
  "scripts/run-cli-test-shards.mjs",
  "scripts/cli-test-costs.mjs",
  "scripts/quality-fast.mjs",
  "scripts/quality-full.mjs",
  "scripts/runtime-truth.mjs",
  "scripts/db-quality-ratchet.mjs",
  "scripts/check-migration-content-drift.mjs",
  "scripts/quality-store-concurrency.mjs",
  "scripts/quality-inventory-lib.mjs",
  "scripts/check-test-registration.mjs",
  "scripts/check-test-registration-gates.mjs",
  "scripts/check-governed-mutation-routes.mjs",
  "scripts/check-egress-ratchet.mjs",
  "scripts/git-commit-snapshot.mjs",
  "scripts/surface-parity-inventory.mjs",
  "scripts/run-standalone-tests.mjs",
  "scripts/remote-head-command.mjs",
  "scripts/check-durable-write-declarations.mjs",
  "scripts/gate-evidence.mjs",
  "scripts/gate-evidence-join.mjs",
  "scripts/gate-runner-evidence.mjs",
  "scripts/gate-node-reporter.mjs",
  "scripts/gate-vitest-reporter.mjs",
  "scripts/local-fast-paths.mjs"
]);

export function checkJavaScriptSyntax(files = SYNTAX_CHECK_FILES, {
  readSource = (file) => readFileSync(file, "utf8"),
  compile = (source, file) => new vm.SourceTextModule(source, { identifier: file }),
  reportError = (message) => console.error(message)
} = {}) {
  let valid = true;
  for (const file of files) {
    try {
      compile(readSource(file), file);
    } catch (error) {
      valid = false;
      reportError(`${file}: ${error instanceof Error ? error.stack ?? error.message : String(error)}`);
    }
  }
  return valid;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  const requestedFiles = process.argv.slice(2);
  if (!checkJavaScriptSyntax(requestedFiles.length ? requestedFiles : SYNTAX_CHECK_FILES)) process.exitCode = 1;
}
