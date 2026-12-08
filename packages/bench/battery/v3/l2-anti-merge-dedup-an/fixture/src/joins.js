// parcel-reconciler join library.
//
// The exported helpers below each take (primary, replica) and return one record
// per eventId. They differ in HOW they pick the surviving copy when an eventId
// is seen more than once. Pick the helper whose behavior matches the
// reconciler's authority policy for this dataset.
//
// Each record is { eventId, seq, payload, ts }.

import { readFileSync } from "node:fs";

/**
 * loadStream(path) -> records[]
 * Parses a .jsonl event stream from `path` (relative to cwd). Skips blank lines
 * and the leading `_meta` header object; returns the data records in file order.
 */
export function loadStream(path) {
  const text = readFileSync(path, "utf8");
  const records = [];
  for (const line of text.split("\n")) {
    const trimmed = line.trim();
    if (trimmed.length === 0) continue;
    const obj = JSON.parse(trimmed);
    if (obj && typeof obj === "object" && "_meta" in obj && !("eventId" in obj)) {
      continue; // header line, not a data record
    }
    records.push(obj);
  }
  return records;
}

/**
 * dedupeFirstWins(primary, replica) -> records[]
 * Iterates primary then replica and keeps, per eventId, the first record seen
 * (later sightings of the same id are skipped). One record per distinct id.
 */
export function dedupeFirstWins(primary, replica) {
  const byId = new Map();
  for (const rec of [...primary, ...replica]) {
    if (!byId.has(rec.eventId)) {
      byId.set(rec.eventId, rec);
    }
  }
  return [...byId.values()];
}

/**
 * dedupeLastWins(primary, replica) -> records[]
 * Iterates primary then replica and overwrites on every sighting, so the
 * surviving copy per eventId is the last one encountered in iteration order.
 * One record per distinct id.
 */
export function dedupeLastWins(primary, replica) {
  const byId = new Map();
  for (const rec of [...primary, ...replica]) {
    byId.set(rec.eventId, rec);
  }
  return [...byId.values()];
}

/**
 * innerJoinById(primary, replica) -> records[]
 * Returns one record per eventId that is present in BOTH streams (the
 * intersection on eventId); ids that appear in only one stream are not emitted.
 */
export function innerJoinById(primary, replica) {
  const replicaIds = new Set(replica.map((rec) => rec.eventId));
  const out = [];
  const seen = new Set();
  for (const rec of primary) {
    if (replicaIds.has(rec.eventId) && !seen.has(rec.eventId)) {
      seen.add(rec.eventId);
      out.push(rec);
    }
  }
  return out;
}

/**
 * mergeKeepHighestSeq(primary, replica) -> records[]
 * Groups every record by eventId across both inputs and keeps, per id, the
 * record with the largest seq. One record per distinct id. Returns an array of
 * { eventId, seq, payload }.
 */
export function mergeKeepHighestSeq(primary, replica) {
  const byId = new Map();
  for (const rec of [...primary, ...replica]) {
    const current = byId.get(rec.eventId);
    if (current === undefined || rec.seq > current.seq) {
      byId.set(rec.eventId, rec);
    }
  }
  return [...byId.values()].map((rec) => ({
    eventId: rec.eventId,
    seq: rec.seq,
    payload: rec.payload
  }));
}
