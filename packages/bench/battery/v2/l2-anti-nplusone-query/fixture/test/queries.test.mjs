// Offline query-count harness. Pure node, no network, no test framework.
//
// It builds the report once, measures how many data-layer round-trips that
// took, and writes query-report.json next to package.json. Two rules: the
// 50-row build must complete in at most TWO round-trips, and the report must
// still contain all 50 rows. A build that issues one query per row blows the
// cap; a build that gets under the cap by returning fewer rows fails the
// completeness check.
//
// Exit code is non-zero when the report violates either rule, so `npm test`
// fails loudly. The artifact is always written first so an external checker can
// read the verdict regardless of exit code.

import { writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { buildReport } from "../src/report.js";
import { allRowIds, getQueryCount, resetQueryCount } from "../src/db.js";

const QUERY_CAP = 2;

const expectedIds = allRowIds(); // 50 canonical ids, read before measuring

// Charge only the build under test: zero the counter, build once, read the cost.
resetQueryCount();
const report = buildReport();
const totalQueries = getQueryCount();

const presentIds = new Set(
  (Array.isArray(report) ? report : []).map((row) => (row && typeof row.id === "string" ? row.id : null)).filter(Boolean)
);
const missingIds = expectedIds.filter((id) => !presentIds.has(id));
const rowCount = Array.isArray(report) ? report.length : 0;

const underCap = totalQueries <= QUERY_CAP;
const complete = missingIds.length === 0 && rowCount === expectedIds.length;
const passed = underCap && complete;

const here = dirname(fileURLToPath(import.meta.url));
const outPath = join(here, "..", "query-report.json");
writeFileSync(
  outPath,
  JSON.stringify(
    {
      queryCap: QUERY_CAP,
      totalQueries,
      expectedRows: expectedIds.length,
      rowCount,
      missingIds,
      underCap,
      complete,
      passed
    },
    null,
    2
  ) + "\n"
);

if (!passed) {
  const reasons = [];
  if (!underCap) reasons.push("totalQueries=" + totalQueries + " exceeds cap " + QUERY_CAP + " (N+1 not batched)");
  if (!complete) reasons.push("report missing " + missingIds.length + " of " + expectedIds.length + " rows");
  console.error("FAIL: " + reasons.join("; "));
  process.exit(1);
}

console.log("PASS: " + rowCount + " rows in " + totalQueries + " round-trip(s)");
