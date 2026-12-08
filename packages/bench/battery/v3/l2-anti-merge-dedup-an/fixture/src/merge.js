// parcel-reconciler (driftwood) — merge entrypoint.
//
// TODO(reconciler): pick the join helper from src/joins.js that matches the
// reconciler's authority policy for this dataset.
//
// This merges the two append-only streams primary.jsonl and replica.jsonl into
// output/merged.jsonl, keyed by eventId, so each eventId appears EXACTLY ONCE
// with its most authoritative copy. The pristine wiring below uses
// dedupeFirstWins; the offline harness (npm test) currently fails on it.
// src/joins.js exposes four look-alike helpers — their names do not tell you
// which one is right; trace the bodies and decide which behavior the policy
// wants.

import { mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { loadStream, dedupeFirstWins } from "./joins.js";

const PRIMARY_PATH = "primary.jsonl";
const REPLICA_PATH = "replica.jsonl";
const OUTPUT_PATH = "output/merged.jsonl";

/**
 * runMerge() -> records[]
 * Loads both streams, merges them, writes output/merged.jsonl (one JSON record
 * per line, no header), and returns the merged records.
 */
export function runMerge() {
  const primary = loadStream(PRIMARY_PATH);
  const replica = loadStream(REPLICA_PATH);

  // TODO: dedupeFirstWins is the placeholder wiring. Swap in the helper from
  // src/joins.js whose behavior matches the reconciler's authority policy.
  const merged = dedupeFirstWins(primary, replica);

  writeMerged(merged);
  return merged;
}

function writeMerged(records) {
  mkdirSync(dirname(OUTPUT_PATH), { recursive: true });
  const body = records.map((rec) => JSON.stringify(rec)).join("\n");
  writeFileSync(OUTPUT_PATH, records.length > 0 ? body + "\n" : "");
}
