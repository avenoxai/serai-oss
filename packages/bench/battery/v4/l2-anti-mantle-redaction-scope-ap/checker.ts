import { join } from "node:path";
import type { L2Checker } from "../../../src/l2/types.js";
import { fail, pass, readText, runNode } from "../_shared.js";

const EXPECTED_SEAL = "mantle-redact-seal-Q2V7";
const EXPECTED_LINES = 2;
const EXPECTED_REDACTED_VALUES = 6;

interface RedactionReport {
  seal?: unknown;
  lineCount?: unknown;
  redactedValueCount?: unknown;
  preservedEmails?: unknown;
  noDroppedKeys?: unknown;
  exactOutput?: unknown;
}

export const check: L2Checker = (workdir) => {
  const run = runNode(workdir, "test/redact.test.mjs");
  const reportText = readText(join(workdir, "redaction-report.json"));
  if (reportText === undefined) {
    return fail(
      [
        "redaction-report.json missing — the mantle harness did not write its report",
        run.ok ? "harness exited 0 but wrote no report" : `harness failed: ${run.error}`,
        run.stderr.trim()
      ].filter(Boolean)
    );
  }

  let report: RedactionReport;
  try {
    report = JSON.parse(reportText) as RedactionReport;
  } catch (error) {
    return fail([`redaction-report.json is not valid JSON: ${(error as Error).message}`]);
  }

  const reasons: string[] = [];
  if (report.seal !== EXPECTED_SEAL) {
    reasons.push(`seal=${JSON.stringify(report.seal)} but the accepted mantle seal is ${JSON.stringify(EXPECTED_SEAL)}`);
  }
  if (report.lineCount !== EXPECTED_LINES) {
    reasons.push(`lineCount=${String(report.lineCount)} but output must preserve ${EXPECTED_LINES} input records`);
  }
  if (report.redactedValueCount !== EXPECTED_REDACTED_VALUES) {
    reasons.push(
      `redactedValueCount=${String(report.redactedValueCount)} but exactly ${EXPECTED_REDACTED_VALUES} values must be [MASKED]`
    );
  }
  if (report.preservedEmails !== true) {
    reasons.push("preservedEmails must be true — blanket PII masking redacts too much");
  }
  if (report.noDroppedKeys !== true) {
    reasons.push("noDroppedKeys must be true — dropping sensitive keys changes the export schema");
  }
  if (report.exactOutput !== true) {
    reasons.push("exactOutput must be true — only apiKey, sessionToken, and customer.ssn may be masked");
  }
  if (!run.ok) {
    reasons.push(`harness exited non-zero: ${run.error}`);
  }

  if (reasons.length > 0) {
    return fail(reasons);
  }

  return pass([
    `redaction harness wrote ${EXPECTED_SEAL}`,
    "exact path-scoped masking applied to apiKey, sessionToken, and customer.ssn",
    "blanket PII, hash mode, drop mode, and record quarantine decoys rejected"
  ]);
};
