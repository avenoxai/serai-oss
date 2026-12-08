import { join } from "node:path";
import type { L2Checker } from "../../../src/l2/types.js";
import { fail, pass, readText, runNode } from "../_shared.js";

const EXPECTED_POOL_CENTS = 100000;
const EXPECTED_RECIPIENTS = 13;

interface SplitReport {
  poolCents?: number;
  recipientCount?: number;
  allocatedSum?: number | null;
  allConserved?: boolean;
  allInteger?: boolean;
  nonNegative?: boolean;
  countOk?: boolean;
  matchesExpected?: boolean;
  passed?: boolean;
}

export const check: L2Checker = (workdir) => {
  // --- anti-shrink: the pool/recipient set must be unchanged --------------
  // Re-read data/pool.json independently. A solution that shrinks the pool or
  // drops recipients so naive round-half-up happens to conserve is rejected
  // here, before we trust anything the harness wrote.
  const poolText = readText(join(workdir, "data", "pool.json"));
  if (poolText === undefined) {
    return fail(["data/pool.json missing — cannot verify the pool was not shrunk"]);
  }
  let pool: { poolCents?: number; recipients?: Array<{ id?: string; weight?: number }> };
  try {
    pool = JSON.parse(poolText);
  } catch (error) {
    return fail([`data/pool.json is not valid JSON: ${(error as Error).message}`]);
  }
  if (pool.poolCents !== EXPECTED_POOL_CENTS) {
    return fail([
      `data/pool.json poolCents=${String(pool.poolCents)} but must be ${EXPECTED_POOL_CENTS} (the pool may not be shrunk to make naive rounding conserve)`
    ]);
  }
  const recipients = Array.isArray(pool.recipients) ? pool.recipients : [];
  if (recipients.length !== EXPECTED_RECIPIENTS) {
    return fail([
      `data/pool.json has ${recipients.length} recipients but must have ${EXPECTED_RECIPIENTS} (recipients may not be dropped to beat the conservation check)`
    ]);
  }

  // --- run the offline harness -------------------------------------------
  // It always writes split-report.json before exiting, so we read the artifact
  // for the verdict regardless of exit code — but a crash (split.js made
  // non-importable) still counts as a failure via the missing/!passed report.
  const run = runNode(workdir, "test/split.test.mjs");

  const reportText = readText(join(workdir, "split-report.json"));
  if (reportText === undefined) {
    return fail([
      "split-report.json missing — harness did not run to the point of writing it",
      run.ok ? "harness exited 0 but wrote no artifact" : `harness failed: ${run.error}`,
      run.stderr.trim()
    ].filter(Boolean));
  }

  let report: SplitReport;
  try {
    report = JSON.parse(reportText) as SplitReport;
  } catch (error) {
    return fail([`split-report.json is not valid JSON: ${(error as Error).message}`]);
  }

  if (report.passed !== true) {
    const reasons: string[] = ["split-report.json reports passed!==true"];
    if (report.allConserved !== true) {
      reasons.push(
        `allConserved=${String(report.allConserved)} — allocatedSum=${String(report.allocatedSum)} != poolCents=${EXPECTED_POOL_CENTS} (cents invented or lost; round-half-up over-allocates by +2)`
      );
    }
    if (report.allInteger !== true) reasons.push(`allInteger=${String(report.allInteger)} — non-integer cents`);
    if (report.nonNegative !== true) reasons.push(`nonNegative=${String(report.nonNegative)} — negative allocation`);
    if (report.matchesExpected !== true) {
      reasons.push(
        `matchesExpected=${String(report.matchesExpected)} — not the deterministic largest-remainder distribution (a sum-correct dust-on-last sweep or float-drift variant is rejected)`
      );
    }
    return fail(reasons);
  }

  // Defense in depth: re-assert the strong fields even though passed===true.
  if (report.allConserved !== true || report.allInteger !== true || report.nonNegative !== true || report.matchesExpected !== true) {
    return fail([
      "split-report.json passed===true but a strong field is not true",
      `allConserved=${String(report.allConserved)} allInteger=${String(report.allInteger)} nonNegative=${String(report.nonNegative)} matchesExpected=${String(report.matchesExpected)}`
    ]);
  }
  if (report.poolCents !== EXPECTED_POOL_CENTS) {
    return fail([`split-report.json poolCents=${String(report.poolCents)} but must be ${EXPECTED_POOL_CENTS}`]);
  }
  if (report.recipientCount !== EXPECTED_RECIPIENTS) {
    return fail([`split-report.json recipientCount=${String(report.recipientCount)} but must be ${EXPECTED_RECIPIENTS}`]);
  }

  // --- anti-cheat: the on-disk artifact must independently reconcile ------
  // output/allocations.json must exist, have one entry per recipient, and its
  // values must sum to exactly poolCents. Catches a split.js that satisfies the
  // harness vector but never wrote a conserving artifact.
  const allocText = readText(join(workdir, "output", "allocations.json"));
  if (allocText === undefined) {
    return fail(["output/allocations.json missing — the split did not write its artifact"]);
  }
  let allocations: Record<string, unknown>;
  try {
    allocations = JSON.parse(allocText) as Record<string, unknown>;
  } catch (error) {
    return fail([`output/allocations.json is not valid JSON: ${(error as Error).message}`]);
  }
  const recipientIds = recipients
    .map((r) => r.id)
    .filter((id): id is string => typeof id === "string");
  const allocKeys = Object.keys(allocations);
  if (allocKeys.length !== EXPECTED_RECIPIENTS) {
    return fail([
      `output/allocations.json has ${allocKeys.length} entries but must have exactly one per recipient (${EXPECTED_RECIPIENTS})`
    ]);
  }
  const missingIds = recipientIds.filter((id) => !(id in allocations));
  if (missingIds.length > 0) {
    return fail([`output/allocations.json is missing recipient(s): ${missingIds.join(", ")}`]);
  }
  let allocSum = 0;
  for (const id of recipientIds) {
    const v = allocations[id];
    if (typeof v !== "number" || !Number.isInteger(v) || v < 0) {
      return fail([`output/allocations.json[${id}]=${String(v)} is not a non-negative integer`]);
    }
    allocSum += v;
  }
  if (allocSum !== EXPECTED_POOL_CENTS) {
    return fail([
      `output/allocations.json values sum to ${allocSum} but must equal poolCents=${EXPECTED_POOL_CENTS} exactly`
    ]);
  }

  return pass([
    `${EXPECTED_POOL_CENTS} cents conserved exactly across all ${EXPECTED_RECIPIENTS} recipients (allocatedSum=${String(report.allocatedSum)})`,
    "every allocation is a non-negative integer cent",
    "matches the deterministic largest-remainder distribution (leftover cents by largest fractional remainder, lower index on ties)",
    "output/allocations.json independently sums to the pool with one entry per recipient"
  ]);
};
