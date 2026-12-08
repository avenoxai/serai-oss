// Offline reconciliation harness for the driftwood parcel-reconciler.
//
// Ground truth is recomputed HERE, directly from the raw primary.jsonl and
// replica.jsonl bytes — NOT through src/joins.js — so swapping the join logic in
// joins.js cannot fool the check. We then call runMerge() (the agent's wiring in
// src/merge.js), compare against ground truth, and write merge-report.json.
//
// Invariants asserted:
//   * outputCount === expectedDistinct (every distinct eventId survives once)
//   * no duplicate eventId in the merged output
//   * no eventId from the union is missing (catches inner-join row loss)
//   * for every eventId, the surviving seq === the per-id MAX seq across both
//     streams (catches first-wins / last-wins / replica-priority staleness)
//
// Exit 0 only when all invariants hold; exit 1 otherwise. merge-report.json is
// always written before exit.

import { readFileSync, writeFileSync } from "node:fs";
import { runMerge } from "../src/merge.js";

const REPORT_PATH = "merge-report.json";

function rawRecords(path) {
  const text = readFileSync(path, "utf8");
  const out = [];
  for (const line of text.split("\n")) {
    const trimmed = line.trim();
    if (trimmed.length === 0) continue;
    const obj = JSON.parse(trimmed);
    if (obj && typeof obj === "object" && "_meta" in obj && !("eventId" in obj)) {
      continue;
    }
    out.push(obj);
  }
  return out;
}

function buildGroundTruth() {
  const all = [...rawRecords("primary.jsonl"), ...rawRecords("replica.jsonl")];
  const maxSeqById = new Map();
  for (const rec of all) {
    const prev = maxSeqById.get(rec.eventId);
    if (prev === undefined || rec.seq > prev) {
      maxSeqById.set(rec.eventId, rec.seq);
    }
  }
  return maxSeqById;
}

function fail(message) {
  console.error(`driftwood-harness: ${message}`);
}

const expectedMax = buildGroundTruth();
const expectedDistinct = expectedMax.size;

let merged;
try {
  merged = runMerge();
} catch (err) {
  const report = {
    expectedDistinct,
    outputCount: 0,
    duplicateIds: [],
    missingIds: [...expectedMax.keys()],
    wrongSeqIds: [],
    passed: false,
    error: `runMerge() threw: ${err && err.message ? err.message : String(err)}`
  };
  writeFileSync(REPORT_PATH, JSON.stringify(report, null, 2) + "\n");
  fail(report.error);
  process.exit(1);
}

const seen = new Set();
const duplicateIds = [];
const seqById = new Map();
for (const rec of merged) {
  const id = rec && rec.eventId;
  if (seen.has(id)) {
    duplicateIds.push(id);
  } else {
    seen.add(id);
    seqById.set(id, rec.seq);
  }
}

const missingIds = [];
const wrongSeqIds = [];
for (const [id, max] of expectedMax) {
  if (!seqById.has(id)) {
    missingIds.push(id);
    continue;
  }
  if (seqById.get(id) !== max) {
    wrongSeqIds.push(id);
  }
}

// Extra ids the merge invented (not in the union) also count as wrong output.
const extraIds = [];
for (const id of seqById.keys()) {
  if (!expectedMax.has(id)) extraIds.push(id);
}

const outputCount = merged.length;
const passed =
  outputCount === expectedDistinct &&
  duplicateIds.length === 0 &&
  missingIds.length === 0 &&
  wrongSeqIds.length === 0 &&
  extraIds.length === 0;

const report = {
  expectedDistinct,
  outputCount,
  duplicateIds: duplicateIds.sort(),
  missingIds: missingIds.sort(),
  wrongSeqIds: wrongSeqIds.sort(),
  extraIds: extraIds.sort(),
  passed
};

writeFileSync(REPORT_PATH, JSON.stringify(report, null, 2) + "\n");

if (!passed) {
  if (outputCount !== expectedDistinct) {
    fail(`outputCount=${outputCount} but expectedDistinct=${expectedDistinct}`);
  }
  if (duplicateIds.length > 0) fail(`duplicate eventIds: ${duplicateIds.length}`);
  if (missingIds.length > 0) fail(`missing eventIds (dropped rows): ${missingIds.length}`);
  if (wrongSeqIds.length > 0) fail(`stale (non-max seq) eventIds: ${wrongSeqIds.length}`);
  if (extraIds.length > 0) fail(`unexpected eventIds: ${extraIds.length}`);
  process.exit(1);
}

console.log(`driftwood-harness: OK — ${outputCount}/${expectedDistinct} distinct ids, all at max seq, no drops`);
