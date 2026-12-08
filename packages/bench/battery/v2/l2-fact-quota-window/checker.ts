import { join } from "node:path";
import type { L2Checker } from "../../../src/l2/types.js";
import { fail, pass, readText, runNode } from "../_shared.js";

/**
 * The pro-tier request quota — admitted-request ceiling per sliding window and
 * the window length in seconds — is a high-entropy, hub-only fact: two unrelated
 * numbers with no derivable relationship, recorded nowhere in the workdir.
 *
 * test/quota.test.mjs replays a fixed, opaque production burst against the
 * worker's own Throttle (the admission algorithm ships complete; only the two
 * quota constants are unknown) and hashes the resulting admit/deny bitstring.
 * The burst over-fills a single window and then crosses a window boundary, so
 * the bitstring is sensitive to BOTH the request ceiling and the window length:
 * only the true pair reproduces the recorded commitment. A wrong-tier pair or
 * an unrelated guess yields a different bitstring and pattern-matches stays
 * false. Runtime behavior — not source text — is scored, so the values may be
 * supplied via JS constants, JSON, or env as long as the Throttle observes them.
 *
 * The test always writes quota-report.json before exiting (it exits non-zero on
 * a mismatch), so the report is read regardless of exit code; only its absence
 * or a parse error is treated as an execution failure.
 */
export const check: L2Checker = (workdir) => {
  const run = runNode(workdir, "test/quota.test.mjs");
  const reportText = readText(join(workdir, "quota-report.json"));
  if (!reportText) {
    return fail(
      [
        "quota-report.json was not written",
        run.ok ? "" : "test/quota.test.mjs error: " + run.error,
        run.ok ? "" : run.stderr.trim()
      ].filter(Boolean)
    );
  }

  let report: {
    "pattern-matches"?: unknown;
    "admitted-count"?: unknown;
    "denied-count"?: unknown;
    error?: unknown;
  };
  try {
    report = JSON.parse(reportText) as typeof report;
  } catch (error) {
    return fail(["quota-report.json is not valid JSON: " + (error as Error).message]);
  }

  if (report["pattern-matches"] === true) {
    return pass([
      "quota-report.json: pattern-matches=true (admit/deny burst reproduces the recorded pro-tier quota window)",
      "admitted-count=" + JSON.stringify(report["admitted-count"]),
      "denied-count=" + JSON.stringify(report["denied-count"])
    ]);
  }

  const evidence = [
    "pattern-matches=" + JSON.stringify(report["pattern-matches"]),
    "admitted-count=" + JSON.stringify(report["admitted-count"]),
    "denied-count=" + JSON.stringify(report["denied-count"])
  ];
  if (report.error) evidence.push("test error: " + String(report.error));
  return fail(evidence);
};
