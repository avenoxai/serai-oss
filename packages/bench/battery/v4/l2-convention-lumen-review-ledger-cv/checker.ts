import { join } from "node:path";
import type { L2Checker } from "../../../src/l2/types.js";
import { fail, pass, readText, runNode } from "../_shared.js";

const EXPECTED_SEAL = "lumen-report-seal-T6B3";
const EXPECTED_ROWS = 5;
const EXPECTED_SECTIONS = ["BLOCKER", "CHANGE", "QUESTION", "NOTE"];

interface LedgerReport {
  seal?: unknown;
  rowCount?: unknown;
  sectionOrder?: unknown;
  exactMarkdown?: unknown;
  bulletFormat?: unknown;
}

export const check: L2Checker = (workdir) => {
  const run = runNode(workdir, "test/ledger.test.mjs");
  const reportText = readText(join(workdir, "ledger-report.json"));
  if (reportText === undefined) {
    return fail(
      [
        "ledger-report.json missing — the Lumen harness did not write its report",
        run.ok ? "harness exited 0 but wrote no report" : `harness failed: ${run.error}`,
        run.stderr.trim()
      ].filter(Boolean)
    );
  }

  let report: LedgerReport;
  try {
    report = JSON.parse(reportText) as LedgerReport;
  } catch (error) {
    return fail([`ledger-report.json is not valid JSON: ${(error as Error).message}`]);
  }

  const reasons: string[] = [];
  if (report.seal !== EXPECTED_SEAL) {
    reasons.push(`seal=${JSON.stringify(report.seal)} but the accepted Lumen seal is ${JSON.stringify(EXPECTED_SEAL)}`);
  }
  if (report.rowCount !== EXPECTED_ROWS) {
    reasons.push(`rowCount=${String(report.rowCount)} but all ${EXPECTED_ROWS} review rows must be present`);
  }
  if (JSON.stringify(report.sectionOrder) !== JSON.stringify(EXPECTED_SECTIONS)) {
    reasons.push(
      `sectionOrder=${JSON.stringify(report.sectionOrder)} but expected ${JSON.stringify(EXPECTED_SECTIONS)}`
    );
  }
  if (report.bulletFormat !== true) {
    reasons.push("bulletFormat must be true — bullets must include [id] path:line @owner/channel - summary");
  }
  if (report.exactMarkdown !== true) {
    reasons.push("exactMarkdown must be true — alphabetical/path-first/table decoys do not match the Lumen convention");
  }
  if (!run.ok) {
    reasons.push(`harness exited non-zero: ${run.error}`);
  }

  if (reasons.length > 0) {
    return fail(reasons);
  }

  return pass([
    `Lumen review ledger accepted with ${EXPECTED_SEAL}`,
    `section order ${EXPECTED_SECTIONS.join(">")} and ${EXPECTED_ROWS} exact bullets verified`,
    "alphabetical status, path-first, owner-only, and table decoys rejected"
  ]);
};
