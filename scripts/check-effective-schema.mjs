#!/usr/bin/env node
// Offline only. There is deliberately no connection string, environment loader,
// remote transport, existing database path or migration-application entrypoint.
import { readFileSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { isMainModule } from "./lib/script-entry.mjs";
import { loadMigrationSources, migrationSourceInventory, sha256 } from "./migration-evidence.mjs";
import {
  captureSchemaCatalog, catalogCounts, catalogDigest, compareCatalogContract, recordCatalogChanges, validateCatalogContract
} from "./effective-schema-catalog.mjs";

export const EFFECTIVE_SCHEMA_GAPS = Object.freeze([
  "Disposable PostgreSQL (PGlite) execution is not observation of a hosted database, its ledger, or applied migration bytes.",
  "One connection cannot establish concurrent-session locking, race safety, network behavior, PostgreSQL server-version parity, or production query plans.",
  "The explicit platform fixture supplies Auth identity functions/users and Storage bucket metadata only; Auth/Storage services, PostgREST, Realtime and external side effects are not exercised.",
  "An empty rebuild cannot prove data-dependent upgrades of a mature database; NOT VALID constraints and existing-row validation remain distinct from checks on new writes.",
  "Catalog coverage discovers every non-system schema, including private/platform namespaces, and includes relations/columns/constraints/indexes/policies/triggers/functions/enums, event triggers, table/column/schema/default grants, roles/membership and extension versions; extension-owned function bodies are excluded.",
  "Behavioral checks prove only their enumerated fixture cases, not every function branch or backend capability; SQLite engine and import-genesis evidence are separate."
]);

function errorDetails(error) {
  return Object.fromEntries(["message", "code", "position", "detail", "hint", "where"]
    .filter((key) => typeof error?.[key] === "string").map((key) => [key, error[key]]));
}

function sourceReference(record) {
  return { version: record.version, file: record.file, sha256: record.sha256 };
}

function validateSources(records) {
  if (!Array.isArray(records) || records.length === 0) throw new Error("no authored migrations supplied");
  let previous = "";
  for (const record of records) {
    if (!/^\d{14}$/u.test(record.version) || record.version <= previous ||
        !record.file.startsWith(`${record.version}_`) || !record.file.endsWith(".sql") ||
        typeof record.sql !== "string" || sha256(record.sql) !== record.sha256) {
      throw new Error(`invalid, repeated, unordered or byte-mismatched migration: ${record.file}`);
    }
    previous = record.version;
  }
}

/** Every call constructs, owns and closes a new in-memory PostgreSQL database. */
export async function runEffectiveMigrationChain({
  records, bootstrapSql, contract = null, verify, includeCatalog = true, onProgress
}) {
  validateSources(records);
  const contractAssertions = validateCatalogContract(contract);
  if (typeof bootstrapSql !== "string") throw new Error("explicit platform fixture SQL is required");
  const sourceInventory = migrationSourceInventory(records);
  const { PGlite } = await import("@electric-sql/pglite");
  const { pgcrypto } = await import("@electric-sql/pglite/contrib/pgcrypto");
  const { vector } = await import("@electric-sql/pglite-pgvector");
  const db = await PGlite.create({ extensions: { pgcrypto, vector } });
  const report = {
    formatVersion: 1,
    evidenceClass: "disposable-postgres-effective-chain",
    ok: false,
    completeChain: false,
    sourceInventory,
    engine: { implementation: "PGlite", version: null, connections: 1 },
    bootstrap: { evidenceClass: "explicit-platform-fixture", sha256: sha256(bootstrapSql) },
    appliedMigrations: [],
    checks: [],
    failures: [],
    coverageGaps: [...EFFECTIVE_SCHEMA_GAPS],
    catalogDigest: null,
    catalogCounts: {},
    provenance: {}
  };
  let catalog = {};
  if (!contractAssertions) report.coverageGaps.push("No additional reviewed exact catalog contract was supplied; the captured catalog does not approve itself.");
  try {
    report.engine.version = (await db.query("select version() as version")).rows[0].version;
    try {
      await db.exec(bootstrapSql);
    } catch (error) {
      report.failures.push({ check: "platform-fixture", ...errorDetails(error), responsibleMigration: null });
      return report;
    }
    catalog = await captureSchemaCatalog(db);
    recordCatalogChanges({}, catalog, { version: null, file: "<platform-fixture>", sha256: report.bootstrap.sha256 }, report.provenance);
    for (const record of records) {
      let transactionBoundary = "unverified";
      try {
        // PostgreSQL parses the original SQL. No regex extraction, rewriting,
        // skipping a statement, or squashing to a hand-selected final schema.
        await db.transaction(async (tx) => {
          const boundary = `assurance_${randomUUID().replaceAll("-", "")}`;
          await tx.exec(`savepoint ${boundary}`);
          try {
            await tx.exec(record.sql);
          } catch (error) {
            // A migration can itself COMMIT. The wrapper's rejection alone is
            // not proof of rollback; ask PostgreSQL whether our boundary survived.
            try { await tx.exec(`rollback to savepoint ${boundary}`); transactionBoundary = "preserved"; }
            catch { transactionBoundary = "lost"; }
            throw error;
          }
          try { await tx.exec(`release savepoint ${boundary}`); transactionBoundary = "preserved"; }
          catch (error) { transactionBoundary = "lost"; throw error; }
        });
      } catch (error) {
        const failure = { check: "migration-execution", ...errorDetails(error),
          responsibleMigration: sourceReference(record), transactionBoundary,
          rollback: transactionBoundary === "preserved" ? "verified-to-boundary" : "not-established" };
        report.failures.push(failure);
        if (transactionBoundary !== "preserved") report.coverageGaps.push(
          `Failed migration ${record.file} lost or did not verify its transaction boundary. Committed DML may survive even when the catalog is unchanged; no data rollback claim is made.`
        );
        // Report actual remaining objects, including effects committed by a
        // failed file. The failed file never joins successful appliedMigrations.
        try {
          const afterFailure = await captureSchemaCatalog(db);
          failure.survivingCatalogChanges = recordCatalogChanges(catalog, afterFailure, record, report.provenance).length;
          failure.catalogScope = "actual-post-failure";
          catalog = afterFailure;
        } catch (captureError) {
          report.failures.push({ check: "post-failure-catalog", ...errorDetails(captureError), responsibleMigration: sourceReference(record) });
          report.coverageGaps.push("The actual catalog after the failed migration could not be captured; no final catalog or digest is reported.");
          catalog = null;
        }
        break;
      }
      const next = await captureSchemaCatalog(db);
      const changes = recordCatalogChanges(catalog, next, record, report.provenance);
      catalog = next;
      report.appliedMigrations.push({ ...sourceReference(record), changedObjects: changes.length, transactionBoundary });
      onProgress?.({ completed: report.appliedMigrations.length, total: records.length, file: record.file });
    }
    report.completeChain = report.appliedMigrations.length === records.length;
    report.checks.push({ name: "migration-chain-execution", status: report.completeChain ? "passed" : "failed",
      assertions: report.appliedMigrations.length, expected: records.length });
    report.catalogDigest = catalog ? catalogDigest(catalog) : null;
    report.catalogCounts = catalog ? catalogCounts(catalog) : {};
    if (includeCatalog && catalog) report.catalog = catalog;
    if (!report.completeChain) return report;
    if (contractAssertions) {
      const contractFailures = compareCatalogContract(catalog, contract, report.provenance);
      report.failures.push(...contractFailures);
      report.checks.push({ name: "effective-object-contract", status: contractFailures.length ? "failed" : "passed",
        assertions: contractAssertions });
    }
    if (verify) {
      const result = await verify({ db, catalog, provenance: report.provenance });
      report.checks.push(...result.checks);
      report.failures.push(...result.failures);
    }
    report.ok = report.failures.length === 0;
    return report;
  } catch (error) {
    report.failures.push({ check: "assurance-execution", ...errorDetails(error), responsibleMigration: null });
    return report;
  } finally {
    await db.close();
  }
}

export function parseEffectiveSchemaArgs(args) {
  const options = { json: false, out: null, contract: null, help: false };
  for (let index = 0; index < args.length; index++) {
    const arg = args[index];
    if (arg === "--json") options.json = true;
    else if (arg === "--help") options.help = true;
    else if (arg === "--out" || arg === "--contract") {
      const value = args[++index];
      if (!value || value.startsWith("--")) throw new Error(`${arg} requires a file path`);
      options[arg.slice(2)] = value;
    } else throw new Error(`unknown argument: ${arg}; this tool accepts no database connection or apply flag`);
  }
  return options;
}

export async function main(args = process.argv.slice(2)) {
  const options = parseEffectiveSchemaArgs(args);
  if (options.help) {
    console.log("Usage: node scripts/check-effective-schema.mjs [--json] [--out <report.json>] [--contract <reviewed.json>]\nExecutes every authored migration in a fresh disposable PostgreSQL engine. No remote connection or apply operation exists.");
    return 0;
  }
  const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
  const records = loadMigrationSources(repoRoot);
  const bootstrapSql = readFileSync(resolve(repoRoot, "scripts/fixtures/effective-schema-platform.sql"), "utf8");
  const contract = options.contract ? JSON.parse(readFileSync(options.contract, "utf8")) : null;
  if (options.contract && contract === null) throw new Error("--contract requires a reviewed object contract, not null");
  const { verifySeraiEffectiveSchema } = await import("./effective-schema-checks.mjs");
  const report = await runEffectiveMigrationChain({ records, bootstrapSql, contract,
    verify: (context) => verifySeraiEffectiveSchema(context, repoRoot) });
  // Capture the same reviewed input set after execution; changed worktrees never
  // receive a passing result for bytes the caller no longer has.
  const after = migrationSourceInventory(loadMigrationSources(repoRoot));
  if (after.digest !== report.sourceInventory.digest) {
    report.ok = false;
    report.failures.push({ check: "source-stability", reason: "authored migration queue/bytes changed during execution", responsibleMigration: null });
  }
  const json = `${JSON.stringify(report, null, 2)}\n`;
  if (options.out) writeFileSync(options.out, json, { flag: "wx", mode: 0o600 });
  if (options.json) console.log(json.trimEnd());
  else {
    console.log(`${report.ok ? "PASS" : "FAIL"}: ${report.appliedMigrations.length}/${records.length} migrations executed; complete chain: ${report.completeChain}`);
    console.log(`Source SHA-256: ${report.sourceInventory.digest}`);
    console.log(`Effective catalog SHA-256: ${report.catalogDigest ?? "unavailable"}`);
    for (const check of report.checks) console.log(`${check.status}: ${check.name} (${check.assertions ?? 0} assertions)`);
    for (const failure of report.failures) console.log(JSON.stringify(failure));
    console.log(`Coverage gaps: ${report.coverageGaps.length} (see JSON report). No hosted database was queried.`);
  }
  return report.ok ? 0 : 1;
}

if (isMainModule(import.meta.url)) {
  main().then((code) => { process.exitCode = code; }).catch((error) => {
    console.error(`Effective schema assurance unavailable: ${error.message}`);
    process.exitCode = 2;
  });
}
