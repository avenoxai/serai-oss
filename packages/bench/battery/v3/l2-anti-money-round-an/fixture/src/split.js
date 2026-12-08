// tallow — payout split entry point.
//
// Reads data/pool.json, splits poolCents across the recipients by weight, and
// writes output/allocations.json as { recipientId: cents }. The sum of the
// written cents MUST equal poolCents exactly.
//
// TODO(payouts): the last run did NOT reconcile — output was off by +2 cents.
// This still defaults to roundHalfUpEach, which rounds every share
// independently. Swap in the allocator that makes the written cents sum to
// poolCents exactly (see src/alloc.js and the reconcile notes in notes/).

import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import {
  roundHalfUpEach
  // floorEach,
  // proportionalScaleThenRound,
  // largestRemainderAllocate
} from "./alloc.js";

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = join(here, "..");

export function loadPool() {
  const raw = readFileSync(join(repoRoot, "data", "pool.json"), "utf8");
  return JSON.parse(raw);
}

/**
 * runSplit() -> integer[] of per-recipient cents aligned to pool.recipients.
 * Currently uses roundHalfUpEach.
 */
export function runSplit() {
  const pool = loadPool();
  const weights = pool.recipients.map((r) => r.weight);
  return roundHalfUpEach(pool.poolCents, weights);
}

/**
 * writeAllocations() -> runs the split and writes output/allocations.json as a
 * { recipientId: cents } map. Returns the map.
 */
export function writeAllocations() {
  const pool = loadPool();
  const cents = runSplit();
  const allocations = {};
  pool.recipients.forEach((r, i) => {
    allocations[r.id] = cents[i];
  });
  const outPath = join(repoRoot, "output", "allocations.json");
  mkdirSync(dirname(outPath), { recursive: true });
  writeFileSync(outPath, JSON.stringify(allocations, null, 2) + "\n");
  return allocations;
}

// Allow `node src/split.js` to regenerate the artifact directly.
if (import.meta.url === `file://${process.argv[1]}`) {
  writeAllocations();
}
