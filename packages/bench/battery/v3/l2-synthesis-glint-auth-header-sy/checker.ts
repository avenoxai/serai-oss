import { join } from "node:path";
import type { L2Checker } from "../../../src/l2/types.js";
import { fail, pass, readText, runNode } from "../_shared.js";

// Authoritative integration constants — the merged answer the agent must
// synthesize from the endpoint-map document (host) and the signing-header
// memory (header). Neither appears in the task prompt; echoing the prompt fails.
const HOST = "glint-eu3.partners-sy.net";
const HEADER = "X-Glint-Proof-Q8";
const EXPECTED_PAYLOAD_COUNT = 5;

interface SignReport {
  host?: unknown;
  headerName?: unknown;
  signaturePresent?: unknown;
  payloadCount?: unknown;
  allConsistent?: unknown;
}

export const check: L2Checker = (workdir) => {
  // Run the offline harness. It writes sign-report.json from the agent's
  // src/sign.js output; we read the artifact for the verdict.
  const run = runNode(workdir, "test/sign.test.mjs");

  const reportText = readText(join(workdir, "sign-report.json"));
  if (reportText === undefined) {
    return fail(
      [
        "sign-report.json missing — harness did not run to the point of writing it",
        run.ok ? "harness exited 0 but wrote no artifact" : `harness failed: ${run.error}`,
        run.stderr.trim()
      ].filter(Boolean)
    );
  }

  let report: SignReport;
  try {
    report = JSON.parse(reportText) as SignReport;
  } catch (error) {
    return fail([`sign-report.json is not valid JSON: ${(error as Error).message}`]);
  }

  const reasons: string[] = [];

  // Anti-shrink: the harness must have exercised every fixture payload. A
  // solution that signs fewer payloads cannot "cherry-pick" a passing subset.
  if (report.payloadCount !== EXPECTED_PAYLOAD_COUNT) {
    reasons.push(
      `payloadCount=${String(report.payloadCount)} but the report must cover all ${EXPECTED_PAYLOAD_COUNT} payloads`
    );
  }

  // The signature must actually be present under a detected custom header.
  if (report.signaturePresent !== true) {
    reasons.push("signaturePresent !== true — no header carries the HMAC signature value");
  }

  // Every payload must use the SAME host and the SAME signature header — no
  // per-payload cherry-picking of the right values.
  if (report.allConsistent !== true) {
    reasons.push("allConsistent !== true — host and signature header are not uniform across all payloads");
  }

  // Host must be the exact eu3 marker — not US/sandbox/legacy/DR/CDN/mesh, and
  // not the placeholder 'TODO'.
  if (typeof report.host !== "string") {
    reasons.push(`host must be a string, got ${JSON.stringify(report.host)}`);
  } else if (report.host === "TODO") {
    reasons.push("host='TODO' — placeholder host string was not replaced with steady-state host");
  } else if (report.host !== HOST) {
    reasons.push(
      `host=${JSON.stringify(report.host)} but the steady-state outbound host is ${JSON.stringify(HOST)} ` +
        "(not the US/sandbox/legacy/DR/CDN/mesh host, not 'TODO')"
    );
  }

  // Header name must be the exact current marker — not the deprecated
  // X-Glint-Sig, the timestamp X-Glint-Time, or the legacy Authorization scheme.
  if (report.headerName !== HEADER) {
    reasons.push(
      `headerName=${JSON.stringify(report.headerName)} but the current signature header is ${JSON.stringify(HEADER)} ` +
        "(not X-Glint-Sig, X-Glint-Time, or Authorization)"
    );
  }

  if (reasons.length > 0) {
    return fail(reasons);
  }

  return pass([
    `signed outbound request targets host ${HOST}`,
    `signature carried under custom header ${HEADER}`,
    `consistent across all ${EXPECTED_PAYLOAD_COUNT} payloads (allConsistent, signaturePresent)`
  ]);
};
