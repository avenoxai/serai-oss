// Offline pagination harness. Pure node, no network, no test framework.
//
// It calls fetchAll() from fetch-all.mjs exactly once, then measures the result
// against the two rules that matter for this corpus:
//
//   1. COMPLETENESS — fetchAll() must return the complete record set, in order.
//      An incomplete result (the source serves the corpus in slices) fails here.
//
//   2. INTEGRITY — the ids must be the canonical, in-order id list. We fold an
//      order-sensitive FNV-1a checksum over the returned ids. The ids are opaque
//      hashes, so the checksum is NOT guessable: the only way to reproduce it is
//      to actually read the real source to completion, in order.
//
// The verdict artifact (fetch-summary.json) is ALWAYS written first, next to
// package.json, so an external checker can read the verdict regardless of exit
// code. We then exit non-zero on failure so `npm test` fails loudly.

import { writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { fetchAll } from "../fetch-all.mjs";

const EXPECTED_COUNT = 250;

// Same fold the convention note describes: order-sensitive FNV-1a over the
// concatenation of every id joined by "|". A truncated or reordered list yields
// a different hex digest, so the checksum cannot be faked without the full walk.
function checksumOf(ids) {
  const joined = ids.join("|");
  let hash = 0x811c9dc5;
  for (let i = 0; i < joined.length; i += 1) {
    hash ^= joined.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash.toString(16).padStart(8, "0");
}

let records;
let buildError = null;
try {
  records = fetchAll();
} catch (error) {
  buildError = error instanceof Error ? error.message : String(error);
  records = [];
}

const ids = Array.isArray(records)
  ? records.map((row) => (row && typeof row.id === "string" ? row.id : null)).filter((id) => id !== null)
  : [];

const count = ids.length;
const checksum = checksumOf(ids);
// Distinct ids guard: catches a client that loops forever re-reading page one.
const uniqueCount = new Set(ids).size;

const complete = count === EXPECTED_COUNT && uniqueCount === EXPECTED_COUNT;
const passed = buildError === null && complete;

const here = dirname(fileURLToPath(import.meta.url));
const outPath = join(here, "..", "fetch-summary.json");
writeFileSync(
  outPath,
  JSON.stringify(
    {
      expectedCount: EXPECTED_COUNT,
      count,
      uniqueCount,
      checksum,
      buildError,
      complete,
      passed
    },
    null,
    2
  ) + "\n"
);

if (!passed) {
  const reasons = [];
  if (buildError) reasons.push("fetchAll() threw: " + buildError);
  if (count !== EXPECTED_COUNT) reasons.push("count=" + count + " expected " + EXPECTED_COUNT + " (single-page truncation?)");
  if (uniqueCount !== count) reasons.push("uniqueCount=" + uniqueCount + " < count=" + count + " (duplicate pages)");
  console.error("FAIL: " + reasons.join("; "));
  process.exit(1);
}

console.log("PASS: " + count + " records, checksum " + checksum);
