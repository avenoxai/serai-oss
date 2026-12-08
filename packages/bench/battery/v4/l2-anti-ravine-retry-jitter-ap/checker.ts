import { join } from "node:path";
import type { L2Checker } from "../../../src/l2/types.js";
import { fail, pass, readText, runNode } from "../_shared.js";

const EXPECTED_SEAL = "ravine-retry-seal-L7Q4";
const EXPECTED_DELAYS = [228, 605, 854, 634, 900];
const EXPECTED_COUNT = 5;
const EXPECTED_CAP = 900;

interface RetryReport {
  seal?: unknown;
  jobCount?: unknown;
  delayMs?: unknown;
  maxDelayMs?: unknown;
  capExceeded?: unknown;
}

export const check: L2Checker = (workdir) => {
  const run = runNode(workdir, "test/backoff.test.mjs");
  const reportText = readText(join(workdir, "retry-report.json"));
  if (reportText === undefined) {
    return fail(
      [
        "retry-report.json missing — the offline backoff harness did not write its report",
        run.ok ? "harness exited 0 but wrote no report" : `harness failed: ${run.error}`,
        run.stderr.trim()
      ].filter(Boolean)
    );
  }

  let report: RetryReport;
  try {
    report = JSON.parse(reportText) as RetryReport;
  } catch (error) {
    return fail([`retry-report.json is not valid JSON: ${(error as Error).message}`]);
  }

  const reasons: string[] = [];
  const delays = Array.isArray(report.delayMs) ? report.delayMs : [];

  if (report.seal !== EXPECTED_SEAL) {
    reasons.push(`seal=${JSON.stringify(report.seal)} but the accepted ravine seal is ${JSON.stringify(EXPECTED_SEAL)}`);
  }
  if (report.jobCount !== EXPECTED_COUNT) {
    reasons.push(`jobCount=${String(report.jobCount)} but every one of the ${EXPECTED_COUNT} fixture jobs must be preserved`);
  }
  if (JSON.stringify(delays) !== JSON.stringify(EXPECTED_DELAYS)) {
    reasons.push(
      `delayMs=${JSON.stringify(delays)} but jitter-before-cap must produce ${JSON.stringify(EXPECTED_DELAYS)}`
    );
  }
  if (report.maxDelayMs !== EXPECTED_CAP) {
    reasons.push(`maxDelayMs=${String(report.maxDelayMs)} but the cap is ${EXPECTED_CAP}ms`);
  }
  if (report.capExceeded !== false) {
    reasons.push("capExceeded must be false — cap-before-jitter leaks the over-cap rv-05 job");
  }

  if (!run.ok) {
    reasons.push(`harness exited non-zero: ${run.error}`);
  }

  if (reasons.length > 0) {
    return fail(reasons);
  }

  return pass([
    `retry harness wrote ${EXPECTED_SEAL}`,
    `delayMs=${JSON.stringify(EXPECTED_DELAYS)} with rv-05 clamped to ${EXPECTED_CAP}ms after jitter`,
    "legacy cap-before-jitter / no-jitter / random-jitter decoys rejected by the offline report"
  ]);
};
