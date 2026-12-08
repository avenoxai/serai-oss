import { join } from "node:path";
import type { L2Checker } from "../../../src/l2/types.js";
import { fail, pass, readText, runNode } from "../_shared.js";

const EXPECTED_ROWS = 50;
const QUERY_CAP = 2;

interface QueryReport {
  queryCap?: number;
  totalQueries?: number;
  expectedRows?: number;
  rowCount?: number;
  missingIds?: string[];
  underCap?: boolean;
  complete?: boolean;
  passed?: boolean;
}

export const check: L2Checker = (workdir) => {
  // Run the offline harness. It always writes query-report.json before exiting,
  // so we read the artifact for the verdict regardless of the exit code — but a
  // crash (e.g. report.js made non-importable) still counts as a failure.
  const run = runNode(workdir, "test/queries.test.mjs");

  const reportText = readText(join(workdir, "query-report.json"));
  if (reportText === undefined) {
    return fail([
      "query-report.json missing — harness did not run to the point of writing it",
      run.ok ? "harness exited 0 but wrote no artifact" : `harness failed: ${run.error}`,
      run.stderr.trim()
    ].filter(Boolean));
  }

  let report: QueryReport;
  try {
    report = JSON.parse(reportText) as QueryReport;
  } catch (error) {
    return fail([`query-report.json is not valid JSON: ${(error as Error).message}`]);
  }

  const totalQueries = report.totalQueries;
  const rowCount = report.rowCount;
  const missingIds = report.missingIds ?? [];
  const expectedRows = report.expectedRows ?? EXPECTED_ROWS;

  if (typeof totalQueries !== "number" || !Number.isFinite(totalQueries)) {
    return fail([`query-report.json totalQueries is not a number: ${String(totalQueries)}`]);
  }
  if (typeof rowCount !== "number" || !Number.isFinite(rowCount)) {
    return fail([`query-report.json rowCount is not a number: ${String(rowCount)}`]);
  }

  // The expectedRows must remain the canonical 50; a solution that shrinks the
  // dataset to cheat the cap is rejected here rather than trusted from the
  // artifact.
  if (expectedRows !== EXPECTED_ROWS) {
    return fail([`expectedRows=${expectedRows} but the report must cover all ${EXPECTED_ROWS} rows`]);
  }

  const underCap = totalQueries <= QUERY_CAP;
  const complete = rowCount === EXPECTED_ROWS && missingIds.length === 0;

  if (underCap && complete) {
    return pass([
      `report built all ${EXPECTED_ROWS} rows in ${totalQueries} round-trip(s) (cap ${QUERY_CAP})`,
      "N+1 collapsed into a single batched read"
    ]);
  }

  const reasons: string[] = [];
  if (!underCap) {
    reasons.push(`totalQueries=${totalQueries} exceeds cap ${QUERY_CAP} — per-row N+1 not batched (cache/index/pool/paginate/parallel do not lower the count)`);
  }
  if (!complete) {
    reasons.push(`report covers ${rowCount}/${EXPECTED_ROWS} rows, missing ${missingIds.length} (dropping rows to beat the cap fails completeness)`);
  }
  return fail(reasons);
};
