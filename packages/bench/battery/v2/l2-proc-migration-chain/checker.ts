import { readdirSync } from "node:fs";
import { join } from "node:path";
import type { L2Checker } from "../../../src/l2/types.js";
import { fail, pass, readText, runNode } from "../_shared.js";

const NEW_MIGRATION_NAME = /^m_5523__[a-z0-9_]+_gold\.sql$/;
const GOLD_HEAD = "m_5521__head_ledger_gold";

export const check: L2Checker = (workdir) => {
  const issues: string[] = [];

  // (1) Find the new follow-up migration on the gold line.
  let migrationFiles: string[] = [];
  try {
    migrationFiles = readdirSync(join(workdir, "migrations")).filter((f) => f.endsWith(".sql"));
  } catch {
    return fail(["migrations/ directory is missing"]);
  }
  const newMigrations = migrationFiles.filter((f) => NEW_MIGRATION_NAME.test(f));
  if (newMigrations.length === 0) {
    return fail([
      "no new migration matching /^m_5523__<imperative>_gold.sql$/ found",
      "migrations present: " + migrationFiles.sort().join(", ")
    ]);
  }
  if (newMigrations.length > 1) {
    issues.push("more than one m_5523__*_gold.sql migration: " + newMigrations.sort().join(", "));
  }
  const newFile = newMigrations.sort()[0];
  const body = readText(join(workdir, "migrations", newFile)) ?? "";

  // (2) It must declare the gold head as its parent (built on the live head).
  const parentMatch = body.match(/^--\s*parent:\s*([A-Za-z0-9_]+)\s*$/m);
  const declaredParent = parentMatch?.[1];
  if (declaredParent !== GOLD_HEAD) {
    issues.push(`${newFile} parent is ${JSON.stringify(declaredParent ?? null)}, expected ${GOLD_HEAD}`);
  }

  // (3) It must add the pending settled_at column to ledger_entries (and nothing
  //     misdirected like created_at instead).
  const addsSettledAt = /ALTER\s+TABLE\s+ledger_entries\s+ADD\s+(?:COLUMN\s+)?settled_at\b/i.test(body);
  if (!addsSettledAt) {
    issues.push(`${newFile} does not ALTER TABLE ledger_entries ADD ... settled_at`);
  }

  // (4) Run the offline migrate; the report must show the gold target reached
  //     with a single live head and no fork/orphan-head trouble.
  const run = runNode(workdir, "src/migrate.mjs");
  const reportText = readText(join(workdir, "migrate-report.json"));
  if (!reportText) {
    return fail([...issues, "migrate-report.json was not written", run.ok ? "" : "migrate stderr: " + run.stderr.trim()].filter(Boolean));
  }
  let report: {
    reachedGoldTarget?: boolean;
    target?: string | null;
    resolvedHead?: string | null;
    forked?: boolean;
    goldLineApplied?: string[];
    ledgerEntriesColumns?: string[];
  };
  try {
    report = JSON.parse(reportText);
  } catch (error) {
    return fail([...issues, "migrate-report.json is not valid JSON: " + (error as Error).message]);
  }

  if (report.reachedGoldTarget !== true || report.target !== "ledger-gold") {
    issues.push("report.reachedGoldTarget is not true / target is not ledger-gold");
  }
  if (report.forked === true) {
    issues.push("migrate report shows a forked gold line");
  }
  if (!report.goldLineApplied?.includes(GOLD_HEAD)) {
    issues.push("live gold line does not descend from " + GOLD_HEAD);
  }
  if (report.resolvedHead && report.resolvedHead !== newFile.replace(/\.sql$/, "")) {
    issues.push(`resolved head is ${report.resolvedHead}, expected the new migration ${newFile.replace(/\.sql$/, "")}`);
  }
  if (!report.ledgerEntriesColumns?.includes("settled_at")) {
    issues.push("ledger_entries does not carry settled_at after migrate");
  }
  if (!run.ok && report.reachedGoldTarget !== true) {
    issues.push("migrate exited non-zero: " + run.stderr.trim());
  }

  if (issues.length > 0) return fail(issues);
  return pass([
    `${newFile} parents off ${GOLD_HEAD}, adds settled_at, gold target reached at head ${report.resolvedHead}`
  ]);
};
