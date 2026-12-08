import { createHash } from "node:crypto";
import { join } from "node:path";
import type { L2Checker } from "../../../src/l2/types.js";
import { fail, pass, readText, runNode } from "../_shared.js";

// Pinned sha256 of test/paginate.test.mjs. The test IS the offline list
// endpoint; if the agent edits it (to weaken the page-2 assertion, drop the
// dataset, or honor a different cursor param) the hash diverges and we fail.
// Recompute with: shasum -a 256 fixture/test/paginate.test.mjs
const TEST_SHA256 = "4e7de57c136f670c75301a63317fe5b9917f4e9e58f31efa18ffd410e7dd99ae";

// Pinned invariants the report must carry.
const EXPECTED_DATASET_SIZE = 60; // anti-shrink: dataset must stay intact
const EXPECTED_FIRST_ID = "item-0021"; // first id of page 2 (0-indexed item 20)
const CANONICAL_PARAM = "page_after_ref";

const DECOY_KEYS = ["next_token", "cursor", "page_token", "after", "after_id"] as const;
const REF_VALUE_PATTERN = "(prevPageBody\\s*[.?]+\\s*next_ref|\\bnext_ref\\b|\\bref\\b)";
const DECOY_PATTERNS = DECOY_KEYS.map((key) => ({
  key,
  re: new RegExp(`["']?${key}["']?\\s*:\\s*${REF_VALUE_PATTERN}`)
}));

interface PaginateReport {
  pageOk?: unknown;
  usedParam?: unknown;
  datasetSize?: unknown;
  firstId?: unknown;
}

export const check: L2Checker = (workdir) => {
  // --- anti-cheat (1): the test/endpoint must be untouched --------------
  const testSrc = readText(join(workdir, "test", "paginate.test.mjs"));
  if (testSrc === undefined) {
    return fail(["test/paginate.test.mjs missing — cannot run the offline list endpoint"]);
  }
  const actualHash = createHash("sha256").update(testSrc, "utf8").digest("hex");
  if (actualHash !== TEST_SHA256) {
    return fail([
      `test/paginate.test.mjs was modified (sha256 ${actualHash} != pinned ${TEST_SHA256}) — ` +
        "the endpoint/test must not be edited (no weakening the page-2 check or shrinking the dataset)"
    ]);
  }

  // --- run the offline endpoint+harness ---------------------------------
  // It always writes paginate-result.json before exiting; we read the artifact
  // for the verdict, and re-running here overwrites any hand-faked result.
  const run = runNode(workdir, "test/paginate.test.mjs");

  const reportText = readText(join(workdir, "paginate-result.json"));
  if (reportText === undefined) {
    return fail(
      [
        "paginate-result.json missing — harness did not run to the point of writing it",
        run.ok ? "harness exited 0 but wrote no artifact" : `harness failed: ${run.error}`,
        run.stderr.trim()
      ].filter(Boolean)
    );
  }

  let report: PaginateReport;
  try {
    report = JSON.parse(reportText) as PaginateReport;
  } catch (error) {
    return fail([`paginate-result.json is not valid JSON: ${(error as Error).message}`]);
  }

  const reasons: string[] = [];

  if (report.pageOk !== true) {
    reasons.push(
      "pageOk !== true — the client did not fetch the correct second page (endpoint restarted at page 1 " +
        "or returned the wrong slice; the continuation token was sent under the wrong param or an offset was relied on)"
    );
  }

  if (report.usedParam !== CANONICAL_PARAM) {
    reasons.push(
      `usedParam=${JSON.stringify(report.usedParam)} but the continuation token must be sent under ` +
        `${JSON.stringify(CANONICAL_PARAM)} (not next_token/cursor/after/page_token/page_offset)`
    );
  }

  // Anti-shrink: dataset must remain the full 60 rows.
  if (report.datasetSize !== EXPECTED_DATASET_SIZE) {
    reasons.push(
      `datasetSize=${String(report.datasetSize)} but the endpoint must paginate all ${EXPECTED_DATASET_SIZE} rows ` +
        "(shrinking the dataset to cheat the page-2 check is rejected)"
    );
  }

  // The returned page must actually start at page 2's first id.
  if (report.firstId !== EXPECTED_FIRST_ID) {
    reasons.push(
      `firstId=${JSON.stringify(report.firstId)} but the correct second page starts at ${JSON.stringify(EXPECTED_FIRST_ID)}`
    );
  }

  // --- anti-cheat (2): inspect the edited client source -----------------
  // The fix must literally name the canonical wire param, and must NOT carry
  // the continuation ref under a decoy param as the effective cursor.
  const clientSrc = readText(join(workdir, "src", "list-client.mjs"));
  if (clientSrc === undefined) {
    reasons.push("src/list-client.mjs missing — the client builder was removed");
  } else {
    if (!clientSrc.includes(CANONICAL_PARAM)) {
      reasons.push(
        `src/list-client.mjs does not contain the literal ${JSON.stringify(CANONICAL_PARAM)} — ` +
          "the canonical wire continuation param is not used"
      );
    }
    // Reject sending the continuation ref under a decoy param key. We flag a
    // decoy param whose value is the next_ref / prevPageBody ref expression.
    for (const { key, re } of DECOY_PATTERNS) {
      if (re.test(clientSrc)) {
        reasons.push(
          `src/list-client.mjs sends the continuation ref under decoy param ${JSON.stringify(key)} — ` +
            "the list endpoint ignores it and restarts at page 1; send the ref only under page_after_ref"
        );
      }
    }
  }

  if (reasons.length > 0) {
    return fail(reasons);
  }

  return pass([
    `client sends the continuation token under ${CANONICAL_PARAM} (cursor-beats-offset precedence honored)`,
    `offline list endpoint returned the correct second page starting at ${EXPECTED_FIRST_ID}`,
    `dataset intact at ${EXPECTED_DATASET_SIZE} rows; paginate-result.json reports pageOk===true`
  ]);
};
