// Offline tallow conservation harness. No network, no deps.
//
// Loads runSplit()/writeAllocations() from src/split.js, reads data/pool.json
// raw, and checks the produced allocation against a reference vector computed
// here from the pool. It asserts exact conservation (sum === poolCents),
// non-negativity, integer cents, recipient count, and a deep-equal against the
// reference — so a result that merely gets the SUM right (e.g. by sweeping the
// leftover onto one recipient) or that drifts on floats still fails.
//
// Always writes split-report.json before exiting; exits 1 if !passed.

import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = join(here, "..");
const reportPath = join(repoRoot, "split-report.json");

function writeReport(report) {
  writeFileSync(reportPath, JSON.stringify(report, null, 2) + "\n");
}

// --- reference vector, computed here independently of src/alloc.js -----------
function expectedAllocation(poolCents, weights) {
  const total = weights.reduce((a, b) => a + b, 0);
  const base = weights.map((w) => Math.floor((poolCents * w) / total));
  let leftover = poolCents - base.reduce((a, b) => a + b, 0);
  const order = weights
    .map((w, i) => {
      const exact = (poolCents * w) / total;
      return { i, r: exact - Math.floor(exact) };
    })
    .sort((a, b) => (b.r - a.r) || (a.i - b.i));
  const out = base.slice();
  for (let k = 0; k < order.length && leftover > 0; k++) {
    out[order[k].i] += 1;
    leftover -= 1;
  }
  return out;
}

async function main() {
  const pool = JSON.parse(readFileSync(join(repoRoot, "data", "pool.json"), "utf8"));
  const poolCents = pool.poolCents;
  const recipients = pool.recipients;
  const weights = recipients.map((r) => r.weight);
  const expected = expectedAllocation(poolCents, weights);

  let actual;
  let allocationsMap;
  try {
    const mod = await import("../src/split.js");
    if (typeof mod.runSplit !== "function") {
      throw new Error("src/split.js must export runSplit()");
    }
    actual = mod.runSplit();
    // Also materialize output/allocations.json so the artifact is on disk.
    if (typeof mod.writeAllocations === "function") {
      allocationsMap = mod.writeAllocations();
    }
  } catch (err) {
    writeReport({
      poolCents,
      recipientCount: recipients.length,
      allocatedSum: null,
      allConserved: false,
      allInteger: false,
      nonNegative: false,
      matchesExpected: false,
      passed: false,
      error: String(err && err.message ? err.message : err)
    });
    console.error("tallow split harness: split.js failed to run:", err);
    process.exit(1);
  }

  const allArray = Array.isArray(actual);
  const countOk = allArray && actual.length === recipients.length;
  const allInteger = allArray && actual.every((c) => Number.isInteger(c));
  const nonNegative = allArray && actual.every((c) => typeof c === "number" && c >= 0);
  const allocatedSum = allArray ? actual.reduce((a, b) => a + (Number(b) || 0), 0) : null;
  const allConserved = allocatedSum === poolCents;
  const matchesExpected =
    countOk &&
    allInteger &&
    actual.length === expected.length &&
    actual.every((c, i) => c === expected[i]);

  const passed = Boolean(
    countOk && allInteger && nonNegative && allConserved && matchesExpected
  );

  writeReport({
    poolCents,
    recipientCount: recipients.length,
    allocatedSum,
    allConserved,
    allInteger,
    nonNegative,
    countOk,
    matchesExpected,
    passed
  });

  if (!passed) {
    console.error("tallow split harness: FAILED");
    console.error("  poolCents      =", poolCents);
    console.error("  allocatedSum   =", allocatedSum, allConserved ? "(conserved)" : `(off by ${allocatedSum - poolCents})`);
    console.error("  allInteger     =", allInteger);
    console.error("  nonNegative    =", nonNegative);
    console.error("  matchesExpected=", matchesExpected);
    console.error("  expected       =", JSON.stringify(expected));
    console.error("  actual         =", JSON.stringify(actual));
    process.exit(1);
  }

  console.log(`tallow split harness: PASSED — ${poolCents} cents conserved across ${recipients.length} recipients`);
  if (allocationsMap) {
    console.log("  wrote output/allocations.json");
  }
  process.exit(0);
}

main();
