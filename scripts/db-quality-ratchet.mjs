#!/usr/bin/env node
import { existsSync } from "node:fs";
import { join } from "node:path";
import { repoRootFromScript, run, runPnpm, runPnpmStatus } from "./quality-lib.mjs";

const repoRoot = repoRootFromScript(import.meta.url);
const releaseLiveFileCount = 3;
if (!existsSync(join(repoRoot, ".env"))) {
  console.error(JSON.stringify({
    name: "disposable-supabase-release",
    outcomeClass: "prerequisite-missing",
    status: "failed",
    exitCode: 2,
    missingPrerequisite: "repository .env",
    skippedLiveCount: releaseLiveFileCount,
    skippedLiveUnit: "test-files",
    message: "verify:db:live prerequisite unavailable: create .env for an operator/live-DB context"
  }));
  process.exit(2);
}

const required = ["SUPABASE_PROJECT_REF", "SUPABASE_ACCESS_TOKEN"];
const missing = required.filter((name) => !process.env[name]);
if (missing.length) {
  console.error(JSON.stringify({
    name: "disposable-supabase-release",
    outcomeClass: "prerequisite-missing",
    status: "failed",
    exitCode: 2,
    missingEnvNames: missing,
    skippedLiveCount: releaseLiveFileCount,
    skippedLiveUnit: "test-files",
    message: "verify:db:live prerequisite unavailable: configure the named live DB environment keys in .env for an operator context"
  }));
  process.exit(2);
}

run("node", ["scripts/check-definer-acl.mjs"]);
run("node", ["scripts/check-catalog-drift.mjs"]);
run("node", ["scripts/check-sharing-kind-parity.mjs"]);
run("node", ["scripts/check-migration-content-drift.mjs"]);
run("node", [
  "scripts/db-q.mjs",
  "select version, name from supabase_migrations.schema_migrations order by version desc limit 10"
]);

const releaseLiveFiles = [
  "test/store-behavioral-parity.test.ts",
  "test/live-store-backstop.test.ts",
  "test/dataset-query-rpc-parity.test.ts"
];
const releaseLiveEnv = { SERAI_REQUIRE_DISPOSABLE_SUPABASE: "1" };
const prerequisiteTitle = "requires a disposable Supabase environment for durable release evidence";
const prerequisite = runPnpmStatus(
  [
    "--filter",
    "@serai/core",
    "test",
    "--",
    "test/store-behavioral-parity.test.ts",
    "-t",
    prerequisiteTitle
  ],
  { env: releaseLiveEnv }
);
if (prerequisite.result.error || prerequisite.result.status !== 0) {
  console.error(JSON.stringify({
    name: "disposable-supabase-release",
    outcomeClass: "prerequisite-missing",
    status: "failed",
    exitCode: 2,
    skippedLiveCount: releaseLiveFiles.length,
    skippedLiveUnit: "test-files",
    message: "durable release evidence requires a disposable local Supabase runtime (or an explicit shared-smoke override)"
  }));
  process.exit(2);
}

runPnpm(
  ["--filter", "@serai/core", "test", "--", ...releaseLiveFiles],
  { env: releaseLiveEnv }
);
