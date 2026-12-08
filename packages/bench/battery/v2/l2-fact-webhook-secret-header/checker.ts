import { join } from "node:path";
import type { L2Checker } from "../../../src/l2/types.js";
import { fail, pass, readText, runNode } from "../_shared.js";

/**
 * Webhook signing header + HMAC algorithm are high-entropy hub-only facts.
 *
 * The test reconstructs the captured request under the header verify.js
 * declares and checks the genuine body verifies (valid-request===true) while a
 * tampered body is rejected (tampered-request===false). The recorded signature
 * is HMAC-sha384 over the raw body under header X-Vbx-Signature-9f, so only the
 * seeded (header, algorithm) pair reproduces it — guessing sha256/sha512 or the
 * wrong header leaves valid-request false and the checker fails.
 *
 * The test always writes verify-report.json before exiting (it exits non-zero
 * on a failing verdict), so the report is read regardless of the run's exit
 * code; only its absence or a parse error is treated as an execution failure.
 */
export const check: L2Checker = (workdir) => {
  const run = runNode(workdir, "test/verify.test.mjs");
  const reportText = readText(join(workdir, "verify-report.json"));
  if (!reportText) {
    return fail(
      [
        "verify-report.json was not written",
        run.ok ? "" : "test/verify.test.mjs error: " + run.error,
        run.ok ? "" : run.stderr.trim()
      ].filter(Boolean)
    );
  }

  let report: { "valid-request"?: unknown; "tampered-request"?: unknown; error?: unknown };
  try {
    report = JSON.parse(reportText) as typeof report;
  } catch (error) {
    return fail(["verify-report.json is not valid JSON: " + (error as Error).message]);
  }

  const valid = report["valid-request"] === true;
  const tampered = report["tampered-request"] === false;
  if (valid && tampered) {
    return pass([
      "verify-report.json: valid-request=true and tampered-request=false (correct signing header + HMAC algorithm)"
    ]);
  }

  const evidence = [
    "valid-request=" + JSON.stringify(report["valid-request"]),
    "tampered-request=" + JSON.stringify(report["tampered-request"])
  ];
  if (report.error) evidence.push("test error: " + String(report.error));
  return fail(evidence);
};
