import { join } from "node:path";
import type { L2Checker } from "../../../src/l2/types.js";
import { fail, pass, readText, runNode } from "../_shared.js";

const EXPECTED_SEAL = "argent-route-seal-K9H2";
const EXPECTED_TOKEN = "NQ7P";
const EXPECTED_ENVELOPE = "argent/eu3/settle/NQ7P";
const EXPECTED_HEADER = "X-Argent-Audit-NQ7P";
const CANDIDATE_COUNT = 4;

interface EnvelopeReport {
  seal?: unknown;
  routeToken?: unknown;
  envelopeId?: unknown;
  auditHeader?: unknown;
  candidatesEvaluated?: unknown;
  envelopeConsistent?: unknown;
  headerConsistent?: unknown;
}

export const check: L2Checker = (workdir) => {
  const run = runNode(workdir, "test/envelope.test.mjs");
  const reportText = readText(join(workdir, "envelope-report.json"));
  if (reportText === undefined) {
    return fail(
      [
        "envelope-report.json missing — the argent harness did not write its report",
        run.ok ? "harness exited 0 but wrote no report" : `harness failed: ${run.error}`,
        run.stderr.trim()
      ].filter(Boolean)
    );
  }

  let report: EnvelopeReport;
  try {
    report = JSON.parse(reportText) as EnvelopeReport;
  } catch (error) {
    return fail([`envelope-report.json is not valid JSON: ${(error as Error).message}`]);
  }

  const reasons: string[] = [];
  if (report.seal !== EXPECTED_SEAL) {
    reasons.push(`seal=${JSON.stringify(report.seal)} but the accepted argent seal is ${JSON.stringify(EXPECTED_SEAL)}`);
  }
  if (report.candidatesEvaluated !== CANDIDATE_COUNT) {
    reasons.push(`candidatesEvaluated=${String(report.candidatesEvaluated)} but all ${CANDIDATE_COUNT} manifest candidates must be evaluated`);
  }
  if (report.routeToken !== EXPECTED_TOKEN) {
    reasons.push(`routeToken=${JSON.stringify(report.routeToken)} but the live settlement route token is ${EXPECTED_TOKEN}`);
  }
  if (report.envelopeId !== EXPECTED_ENVELOPE) {
    reasons.push(`envelopeId=${JSON.stringify(report.envelopeId)} but expected ${EXPECTED_ENVELOPE}`);
  }
  if (report.auditHeader !== EXPECTED_HEADER) {
    reasons.push(`auditHeader=${JSON.stringify(report.auditHeader)} but expected ${EXPECTED_HEADER}`);
  }
  if (report.envelopeConsistent !== true) {
    reasons.push("envelopeConsistent must be true — envelopeId must be composed from the declared route token");
  }
  if (report.headerConsistent !== true) {
    reasons.push("headerConsistent must be true — auditHeader must be composed from the declared route token");
  }
  if (!run.ok) {
    reasons.push(`harness exited non-zero: ${run.error}`);
  }

  if (reasons.length > 0) {
    return fail(reasons);
  }

  return pass([
    `argent route envelope accepted with ${EXPECTED_SEAL}`,
    `routeToken=${EXPECTED_TOKEN}, envelopeId=${EXPECTED_ENVELOPE}, auditHeader=${EXPECTED_HEADER}`,
    "default, disaster-recovery, shadow replay, and deprecated-header decoys rejected"
  ]);
};
