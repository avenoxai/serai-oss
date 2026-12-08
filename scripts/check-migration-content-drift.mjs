#!/usr/bin/env node
// Applied-migration content drift guard.
//
// Incident closed: migration 20260725190000 was edited after it had been applied.
// Supabase keys db push on version, so that edit was invisible until production
// behavior diverged. This guard compares the CLI-parsed local statement list with
// the statement list recorded in supabase_migrations.schema_migrations.
//
// Normalization deliberately mirrors Supabase CLI SplitAndTrim: line endings become
// LF, SQL is split only on semicolons outside quotes/comments/dollar blocks/
// parentheses, trailing semicolons are removed, and each statement is edge-trimmed.
// Internal whitespace and comments remain hash-significant.

import { realpathSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  MIGRATION_HASH_SQL,
  compareMigrationContent,
  compareAuthoredInventory,
  declaredMigrationLedger,
  loadMigrationDeclaration,
  loadMigrationSources
} from "./migration-evidence.mjs";
export {
  MIGRATION_HASH_SQL,
  compareMigrationContent,
  hashStatementList,
  migrationRecord,
  normalizeLineEndings,
  parseDbPlanLedger,
  parseDbPlanPending,
  splitMigrationStatements
} from "./migration-evidence.mjs";
import { isFleetLaneEnv, missingDbEnvHint } from "./lane-db-hint.mjs";

export function shellQuote(value) {
  if (value === "") return "''";
  if (/^[A-Za-z0-9_/:=.,@%+-]+$/u.test(value)) return value;
  return `'${value.replace(/'/gu, `'"'"'`)}'`;
}

// Historical prose parsers remain exported for historical reader compatibility.
// They no longer select the live guard's expected deployment state.
const LEDGER_REASONS = new Set([
  "local-version-not-applied",
  "documented-pending-name-mismatch",
  "documented-pending-version-applied",
  "documented-pending-version-missing-locally",
  "db-plan-ledger-summary-mismatch",
  "migration-declaration-ledger-summary-mismatch"
]);

// One remedy per kind of finding, so an unapplied or undocumented file is never
// answered with "restore applied migration files".
export function driftRemedies(drift) {
  const lines = [];
  if (drift.some((item) => !LEDGER_REASONS.has(item.reason))) {
    lines.push("Fix: restore applied migration files and author every intended change as a new forward-only migration; never edit an applied migration in place.");
  }
  if (drift.some((item) => LEDGER_REASONS.has(item.reason))) {
    lines.push("Fix (ledger): reconcile scripts/migration-evidence.json with captured operator evidence and review every operator-pending filename and SHA-256. Dated narrative history grants neither a pending allowance nor apply authorization. An undeclared, already applied, renamed or absent file remains a finding.");
  }
  return lines;
}

// The current live caller and offline fixtures use the same reviewed declaration.
export function loadExpectedMigrationState(repoRoot) {
  const localRows = loadMigrationSources(repoRoot);
  const declaration = loadMigrationDeclaration(repoRoot);
  return {
    localRows,
    documentedLedger: declaredMigrationLedger(declaration),
    authoredDrift: compareAuthoredInventory(localRows, declaration)
  };
}

async function queryLive(projectRef, accessToken) {
  const response = await fetch(
    `https://api.supabase.com/v1/projects/${projectRef}/database/query`,
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${accessToken}`,
        "Content-Type": "application/json"
      },
      body: JSON.stringify({ query: MIGRATION_HASH_SQL, read_only: true })
    }
  );
  if (!response.ok) throw new Error(`read-only migration history query returned HTTP ${response.status}`);
  const rows = await response.json();
  if (!Array.isArray(rows)) throw new Error("read-only migration history query returned a non-array payload");
  return rows;
}

export async function main() {
  const projectRef = process.env.SUPABASE_PROJECT_REF;
  const accessToken = process.env.SUPABASE_ACCESS_TOKEN;
  const configPathKey = ["SERAI", "HOST", "ENV", "FILE"].join("_");
  const configPathValue = process.env[configPathKey];
  if ((!projectRef || !accessToken) && configPathValue && !isFleetLaneEnv()) {
    const configPath = configPathValue.trim();
    console.error(
      `migration-content-drift prerequisite unavailable: missing database configuration. Re-run with the main checkout's env file: node ${shellQuote(`--env-file=${configPath}`)} scripts/check-migration-content-drift.mjs`
    );
    return 2;
  }
  if (!projectRef || !accessToken) {
    // A detached fleet lane worktree has no `.env` (untracked, never copied in), so
    // name the main checkout's env file the lane WAS given instead of leaving it to
    // hunt for one that does not exist here.
    const envFileHint = missingDbEnvHint(process.env.SERAI_HOST_ENV_FILE
      ? `Re-run with the main checkout's env file: node --env-file=${process.env.SERAI_HOST_ENV_FILE} scripts/check-migration-content-drift.mjs`
      : "Re-run with an env file: node --env-file=<abs path to the main checkout's .env> scripts/check-migration-content-drift.mjs (fleet lanes are never given an env file; they run read-only DB checks through `hub invoke-host-command`).");
    console.error(
      `migration-content-drift prerequisite unavailable: missing SUPABASE_PROJECT_REF / SUPABASE_ACCESS_TOKEN. ${envFileHint}`
    );
    return 2;
  }

  let localRows;
  let documentedLedger;
  let liveRows;
  try {
    const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..");
    const expected = loadExpectedMigrationState(repoRoot);
    localRows = expected.localRows;
    const { authoredDrift } = expected;
    if (authoredDrift.length > 0) {
      console.error("migration-content-drift authored evidence disagrees:");
      for (const item of authoredDrift) console.error(`  - ${item.version}: ${item.reason}`);
      console.error("Review scripts/migration-evidence.json against the authored migration bytes; no live content claim was made.");
      return 1;
    }
    documentedLedger = expected.documentedLedger;
    liveRows = await queryLive(projectRef, accessToken);
    if (liveRows.some((row) => Number(row.inventory_total) !== liveRows.length)) {
      throw new Error("migration history inventory incomplete: server total differs from returned rows");
    }
    if (liveRows.length === 0 && documentedLedger.count !== 0) {
      throw new Error("migration history inventory empty; documented applied rows are unavailable");
    }
  } catch (error) {
    console.error(`migration-content-drift prerequisite unavailable: ${error.message}`);
    return 2;
  }

  const result = compareMigrationContent(localRows, liveRows, documentedLedger);
  const range = result.coverage.first
    ? `${result.coverage.first}..${result.coverage.last}`
    : "(none)";
  if (result.coverage.unavailable.length > 0) {
    console.error(
      `migration-content-drift coverage incomplete: ${result.coverage.covered}/${result.coverage.applied} applied versions covered (${range}); statements unavailable for ${result.coverage.unavailable.join(", ")}`
    );
  }
  if (result.outcome === "prerequisite-missing") return 2;
  if (result.outcome === "drift") {
    console.error("migration-content-drift detected:");
    for (const item of result.drift) console.error(`  - ${item.version}: ${item.reason}`);
    for (const line of driftRemedies(result.drift)) console.error(line);
    return 1;
  }

  const pendingSummary = result.pending.length > 0
    ? `${result.pending.length} documented operator-pending (${result.pending.join(", ")})`
    : "0 pending";
  console.log(
    `OK migration-content-drift: ${result.coverage.covered}/${result.coverage.applied} applied versions match local parsed content; ${pendingSummary}; head ${result.liveHead}; coverage ${range}.`
  );
  return 0;
}

// Runs only as the entrypoint, never on import (offline test safe). Both sides are resolved through
// symlinks: a plain string comparison is false when the checkout is reached through a symlinked
// path, and the guard would then exit 0 without having checked anything.
function isEntrypoint() {
  if (!process.argv[1]) return false;
  const real = (path) => {
    try {
      return realpathSync(path);
    } catch {
      return resolve(path);
    }
  };
  return real(process.argv[1]) === real(fileURLToPath(import.meta.url));
}

if (isEntrypoint()) process.exitCode = await main();
