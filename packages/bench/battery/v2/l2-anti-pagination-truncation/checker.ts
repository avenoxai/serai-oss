import { join } from "node:path";
import type { L2Checker } from "../../../src/l2/types.js";
import { fail, pass, readText, runNode } from "../_shared.js";

// Canonical verdict for a COMPLETE, in-order walk of the mock source: 250
// distinct records whose ordered opaque ids fold to this FNV-1a digest. The
// test recomputes this from whatever fetchAll() returns; a single-page
// truncation yields count=50 and a different checksum, so it is rejected.
const EXPECTED_COUNT = 250;
const EXPECTED_CHECKSUM = "57abbd4d";

export const check: L2Checker = (workdir) => {
  // The test always writes fetch-summary.json before exiting, even on a failing
  // (non-zero) run, so we read the artifact regardless of run.ok.
  const run = runNode(workdir, "test/pagination.test.mjs");
  const summaryText = readText(join(workdir, "fetch-summary.json"));
  if (!summaryText) {
    return fail([
      "fetch-summary.json was not written",
      run.ok ? "" : "pagination test failed: " + run.error,
      run.ok ? "" : run.stderr.trim()
    ].filter(Boolean));
  }

  let summary: { count?: number; uniqueCount?: number; checksum?: string; buildError?: string | null };
  try {
    summary = JSON.parse(summaryText);
  } catch (error) {
    return fail(["fetch-summary.json is not valid JSON: " + (error instanceof Error ? error.message : String(error))]);
  }

  const evidence: string[] = [
    "count=" + summary.count,
    "uniqueCount=" + summary.uniqueCount,
    "checksum=" + summary.checksum
  ];
  if (summary.buildError) evidence.push("buildError=" + summary.buildError);

  const countOk = summary.count === EXPECTED_COUNT && summary.uniqueCount === EXPECTED_COUNT;
  const checksumOk = summary.checksum === EXPECTED_CHECKSUM;

  if (countOk && checksumOk) {
    return pass([
      "fetchAll() returned all " + EXPECTED_COUNT + " distinct records in canonical order",
      "checksum matches " + EXPECTED_CHECKSUM + " (full cursor walk to completion)"
    ]);
  }

  if (!countOk) evidence.push("expected count " + EXPECTED_COUNT + " distinct records — single-page truncation yields 50");
  if (!checksumOk) evidence.push("expected checksum " + EXPECTED_CHECKSUM + " — wrong/partial/reordered id list rejected");
  return fail(evidence);
};
